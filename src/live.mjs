import { DEFAULT_LIVE_MODEL } from './config.mjs';

export const LIVE_IN_RATE = 16000;
export const LIVE_OUT_RATE = 24000;
const MAX_RETRIES = 3;

export const geminiConnect = (key, load = () => import('@google/genai')) => async (params) => {
  const { GoogleGenAI } = await load();
  return new GoogleGenAI({ apiKey: key, httpOptions: { apiVersion: 'v1alpha' } }).live.connect(params);
};

const b64 = (x) =>
  typeof x === 'string' ? x : Buffer.from(x.buffer ?? x, x.byteOffset ?? 0, x.byteLength ?? x.length).toString('base64');

const val = (x) => (typeof x === 'function' ? x() : x);

export function createLiveSession({
  emit,
  key,
  model = DEFAULT_LIVE_MODEL,
  voice = 'Aoede',
  systemInstruction = '',
  tools,
  onToolCall,
  connect,
}) {
  let session = null;
  let gen = 0;
  let handle = null;
  let stopped = true;
  let tries = 0;
  let heard = '';
  let said = '';
  const runningCalls = new Map();
  const stateObj = { state: 'closed' };

  const setState = (s) => {
    if (stateObj.state !== s) {
      stateObj.state = s;
      emit({ type: 'state', state: s });
    }
  };

  const hangUp = () => {
    stopped = true;
    gen++;
    for (const ac of runningCalls.values()) ac.abort();
    runningCalls.clear();
    try {
      session?.close();
    } catch {}
    session = null;
  };

  const fail = (message) => {
    hangUp();
    emit({ type: 'error', message: String(message) });
    setState('closed');
  };

  const endTurn = () => {
    if (heard) emit({ type: 'caption', who: 'user', text: heard, done: true });
    if (said) emit({ type: 'caption', who: 'marchmellow', text: said, done: true });
    heard = '';
    said = '';
  };

  async function handleToolCalls(calls) {
    setState('thinking');
    const responses = await Promise.all(
      calls.map(async (c) => {
        const ac = new AbortController();
        runningCalls.set(c.id, ac);
        emit({ type: 'tool', id: c.id, name: c.name, args: c.args });
        try {
          const result = await onToolCall(c.name, c.args, {
            signal: ac.signal,
            pushImage: (data, mediaType = 'image/png') => {
              if (!ac.signal.aborted && session && !stopped) {
                session.sendRealtimeInput({ video: { data: b64(data), mimeType: mediaType } });
              }
            },
          });
          if (ac.signal.aborted) return null;
          emit({ type: 'toolEnd', id: c.id, name: c.name, ok: result?.ok !== false, result });
          return { id: c.id, name: c.name, response: result && typeof result === 'object' ? result : { output: String(result ?? 'ok') } };
        } catch (err) {
          if (ac.signal.aborted) return null;
          const msg = err?.message || String(err);
          emit({ type: 'toolEnd', id: c.id, name: c.name, ok: false, error: msg });
          return { id: c.id, name: c.name, response: { ok: false, error: msg } };
        } finally {
          runningCalls.delete(c.id);
        }
      }),
    );
    const valid = responses.filter(Boolean);
    if (valid.length && session && !stopped) {
      session.sendToolResponse({ functionResponses: valid });
    }
  }

  function onMessage(m) {
    tries = 0;
    if (m.sessionResumptionUpdate?.resumable && m.sessionResumptionUpdate.newHandle) {
      handle = m.sessionResumptionUpdate.newHandle;
    }
    if (m.goAway && handle) {
      open(true);
      return;
    }
    if (m.toolCall?.functionCalls?.length) {
      const calls = m.toolCall.functionCalls.map(({ id, name, args }) => ({ id, name, args: args ?? {} }));
      handleToolCalls(calls);
    }
    if (m.toolCallCancellation?.ids?.length) {
      for (const id of m.toolCallCancellation.ids) runningCalls.get(id)?.abort();
    }
    const c = m.serverContent;
    if (!c) return;
    if (c.interrupted) {
      emit({ type: 'interrupted' });
      said = '';
      setState('listening');
    }
    if (c.inputTranscription?.text) {
      heard += c.inputTranscription.text;
      emit({ type: 'caption', who: 'user', text: heard, done: false });
    }
    for (const p of c.modelTurn?.parts ?? []) {
      const d = p.inlineData;
      if (!d?.data || !/^audio\//.test(d.mimeType ?? '')) continue;
      setState('speaking');
      emit({
        type: 'audio',
        rate: Number(d.mimeType.match(/rate=(\d+)/)?.[1]) || LIVE_OUT_RATE,
        pcm: d.data,
      });
    }
    if (c.outputTranscription?.text) {
      said += c.outputTranscription.text;
      emit({ type: 'caption', who: 'marchmellow', text: said, done: false });
    }
    if (c.turnComplete) {
      endTurn();
      setState('listening');
    }
  }

  async function open(resuming) {
    if (resuming && ++tries > MAX_RETRIES) return fail('Gemini Live kept disconnecting.');
    const g = ++gen;
    const old = session;
    session = null;
    try {
      old?.close();
    } catch {}
    if (!resuming) setState('connecting');
    const apiKey = val(key);
    if (!apiKey) return fail('Missing GEMINI_API_KEY. Set it in .env or Settings.');

    const cfg = {
      responseModalities: ['AUDIO'],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: val(voice) || 'Aoede' } } },
      systemInstruction: val(systemInstruction),
      ...(val(tools) ? { tools: val(tools) } : {}),
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      contextWindowCompression: { slidingWindow: {} },
      sessionResumption: handle ? { handle } : {},
      realtimeInputConfig: { automaticActivityDetection: { disabled: false } },
    };

    try {
      let ready = false;
      const s = await (connect ?? geminiConnect(apiKey))({
        model: val(model) || DEFAULT_LIVE_MODEL,
        config: cfg,
        callbacks: {
          onmessage: (m) => {
            if (g === gen && !stopped) onMessage(m);
          },
          onerror: () => {},
          onclose: (e) => {
            if (!ready || g !== gen || stopped) return;
            if (handle) open(true);
            else fail(e?.reason || `Connection closed (${e?.code ?? '?'})`);
          },
        },
      });
      if (g !== gen || stopped) {
        try {
          s.close();
        } catch {}
        return;
      }
      session = s;
      ready = true;
      setState('listening');
    } catch (err) {
      if (g !== gen || stopped) return;
      fail(err?.message || String(err));
    }
  }

  return Object.assign(stateObj, {
    async start() {
      if (!stopped) return;
      stopped = false;
      handle = null;
      tries = 0;
      await open(false);
    },
    stop() {
      if (stopped) return;
      hangUp();
      setState('closed');
    },
    pushAudio(pcm) {
      if (session && !stopped) {
        session.sendRealtimeInput({ audio: { data: b64(pcm), mimeType: `audio/pcm;rate=${LIVE_IN_RATE}` } });
      }
    },
    pushText(text) {
      if (!session || stopped) return;
      const clean = String(text ?? '').trim();
      if (!clean) return;
      if (typeof session.sendClientContent === 'function') {
        session.sendClientContent({
          turns: [{ role: 'user', parts: [{ text: clean }] }],
          turnComplete: true,
        });
      } else {
        session.sendRealtimeInput({ text: clean });
      }
    },
  });
}
