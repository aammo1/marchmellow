import { spawn } from 'node:child_process';

export const IN_RATE = 16000;
export const OUT_RATE = 24000;
const ECHO_TAIL_MS = 650;

/**
 * Native PipeWire microphone capture (16 kHz mono s16le raw PCM) and speaker playback (24 kHz mono s16le raw PCM).
 * Includes an automatic echo gate: tracks buffered playback duration + 650ms room tail so the mic never feeds
 * Marchmellow's own speaker output back into Gemini Live.
 */
export function createPipeWireAudio({ onMicChunk, onError, echoTailMs = ECHO_TAIL_MS, now = () => Date.now() } = {}) {
  let rec = null;
  let play = null;
  let playRate = OUT_RATE;
  let muted = false;
  let running = false;
  let playbackUntilMs = 0;

  const isEchoGated = () => now() < playbackUntilMs;

  function ensurePlayer(rate = OUT_RATE) {
    if (play && !play.killed && playRate === rate && play.stdin && !play.stdin.destroyed && play.stdin.writable) {
      return play;
    }
    if (play) {
      try { play.kill('SIGKILL'); } catch {}
      play = null;
    }
    playRate = rate;
    const p = spawn('pw-play', ['--raw', `--rate=${rate}`, '--channels=1', '--format=s16', '-'], {
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    play = p;
    p.stdin?.on('error', () => {});
    p.stderr?.on('data', () => {});
    p.on('error', (err) => onError?.(`pw-play error: ${err.message}`));
    p.on('exit', () => {
      if (play === p) play = null;
    });
    return p;
  }

  return {
    get running() {
      return running;
    },
    get muted() {
      return muted;
    },
    get echoGated() {
      return isEchoGated();
    },

    setMuted(v) {
      muted = Boolean(v);
    },

    startMic() {
      if (running) return;
      running = true;
      const r = spawn('pw-record', ['--raw', `--rate=${IN_RATE}`, '--channels=1', '--format=s16', '-'], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      rec = r;
      r.stdout.on('data', (chunk) => {
        if (rec === r && !muted && running && chunk.length && !isEchoGated()) {
          onMicChunk?.(chunk);
        }
      });
      r.stderr.on('data', () => {});
      r.on('error', (err) => {
        if (rec === r) {
          running = false;
          rec = null;
        }
        onError?.(`pw-record error: ${err.message}`);
      });
      r.on('exit', () => {
        if (rec === r) {
          running = false;
          rec = null;
        }
      });
    },

    playPcm(base64OrBuf, rate = OUT_RATE) {
      const buf = typeof base64OrBuf === 'string' ? Buffer.from(base64OrBuf, 'base64') : Buffer.from(base64OrBuf);
      if (!buf.length) return;
      // 16-bit mono = 2 bytes per sample. Advance the echo-gate window by exact audio duration + room tail.
      const durationMs = Math.ceil((buf.length / (rate * 2)) * 1000);
      const t = now();
      const audioEnd = Math.max(t, playbackUntilMs - echoTailMs) + durationMs;
      playbackUntilMs = audioEnd + echoTailMs;

      const p = ensurePlayer(rate);
      if (p?.stdin && !p.stdin.destroyed && p.stdin.writable) {
        try {
          p.stdin.write(buf);
        } catch {}
      }
    },

    /** Immediately stop playback on user barge-in or stop. */
    flushPlayback() {
      playbackUntilMs = 0;
      if (!play) return;
      const p = play;
      play = null;
      try {
        p.stdin?.end();
        p.kill('SIGKILL');
      } catch {}
    },

    stop() {
      running = false;
      playbackUntilMs = 0;
      if (rec) {
        const r = rec;
        rec = null;
        try {
          r.kill('SIGTERM');
        } catch {}
      }
      this.flushPlayback();
    },
  };
}

/**
 * Strip lightweight markdown formatting into clean spoken text.
 */
export function cleanForSpeech(text) {
  let s = String(text ?? '');
  if (!s) return '';
  s = s.replace(/```[\w-]*\r?\n?/g, ' ');
  s = s.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1');
  s = s.replace(/^\s{0,3}#{1,6}\s+/gm, '');
  s = s.replace(/^\s{0,3}>\s?/gm, '');
  s = s.replace(/^\s*[-*+•]\s+/gm, '');
  s = s.replace(/^\s*\d+[.)]\s+/gm, '');
  s = s.replace(/`([^`]+)`/g, '$1');
  s = s.replace(/\*\*([^*]+)\*\*/g, '$1');
  s = s.replace(/__([^_]+)__/g, '$1');
  s = s.replace(/~~([^~]+)~~/g, '$1');
  s = s.replace(/\*([^*]+)\*/g, '$1');
  s = s.replace(/(?<!\w)_([^_]+)_(?!\w)/g, '$1');
  s = s.replace(/`+/g, '');
  s = s.replace(/\*{2,}/g, '');
  return s.replace(/\s+/g, ' ').trim();
}

function isSpeakable(s) {
  return Boolean(s && /[\p{L}\p{N}]/u.test(s));
}

/**
 * Accumulates streamed text deltas and emits cleaned, speakable sentences
 * as soon as sentence boundaries arrive.
 */
export function createSentenceChunker({ onSentence, minChars = 8 } = {}) {
  let buffer = '';

  function drainComplete() {
    const boundaryRe = /([.!?](?:\s+|$)|\n)/g;
    let match;
    while ((match = boundaryRe.exec(buffer)) !== null) {
      const end = match.index + match[0].length;
      const candidate = buffer.slice(0, end);
      const cleaned = cleanForSpeech(candidate);
      if (!isSpeakable(cleaned)) {
        buffer = buffer.slice(end);
        boundaryRe.lastIndex = 0;
        continue;
      }
      if (cleaned.length < minChars) {
        continue;
      }
      buffer = buffer.slice(end);
      boundaryRe.lastIndex = 0;
      onSentence?.(cleaned);
    }
  }

  return {
    push(delta) {
      if (delta === undefined || delta === null) return;
      const text = String(delta);
      if (!text) return;
      buffer += text;
      drainComplete();
    },

    flush() {
      const raw = buffer;
      buffer = '';
      const cleaned = cleanForSpeech(raw);
      if (isSpeakable(cleaned)) {
        onSentence?.(cleaned);
      }
    },

    reset() {
      buffer = '';
    },

    pending() {
      return buffer;
    },
  };
}

/**
 * FIFO streaming TTS queue with instant barge-in interrupt support.
 * Defaults to Piper (--output-raw) piped into PipeWire pw-play.
 */
export function createStreamingTts({
  getTtsBin = () => 'piper',
  getTtsModel = () => '',
  getRate = () => 22050,
  synthesizeImpl,
  spawnImpl = spawn,
  onSpeakingChange,
  onError,
} = {}) {
  const queue = [];
  const activeProcs = new Set();
  const reportedErrors = new Set();
  const idleWaiters = [];

  let speaking = false;
  let draining = false;
  let generation = 0;
  let activeAbort = null;

  function setSpeaking(next) {
    const v = Boolean(next);
    if (speaking === v) return;
    speaking = v;
    try {
      onSpeakingChange?.(v);
    } catch {}
  }

  function reportOnce(key, message) {
    if (reportedErrors.has(key)) return;
    reportedErrors.add(key);
    try {
      onError?.(message);
    } catch {}
  }

  function resolveIdleWaiters() {
    if (draining || queue.length > 0 || speaking) return;
    const waiters = idleWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  function killProc(proc) {
    if (!proc) return;
    activeProcs.delete(proc);
    try {
      proc.stdin?.destroy?.();
    } catch {}
    try {
      proc.kill('SIGKILL');
    } catch {}
  }

  async function speakWithPiper(sentence, signal, gen) {
    const ttsBin = String(getTtsBin?.() ?? 'piper').trim() || 'piper';
    const ttsModel = String(getTtsModel?.() ?? '').trim();
    const rate = Number(getRate?.()) || 22050;

    if (!ttsModel) {
      return;
    }
    if (signal.aborted || gen !== generation) return;

    setSpeaking(true);

    let tts;
    let player;
    try {
      tts = spawnImpl(ttsBin, ['--model', ttsModel, '--output-raw'], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      player = spawnImpl('pw-play', ['--raw', `--rate=${rate}`, '--channels=1', '--format=s16', '-'], {
        stdio: ['pipe', 'ignore', 'pipe'],
      });
    } catch (err) {
      killProc(tts);
      killProc(player);
      const code = err?.code;
      if (code === 'ENOENT') {
        reportOnce(`enoent:${ttsBin}`, `TTS binary not found: ${ttsBin}`);
      } else {
        onError?.(`TTS spawn error: ${err?.message || err}`);
      }
      return;
    }

    activeProcs.add(tts);
    activeProcs.add(player);

    tts.stdin?.on('error', () => {});
    tts.stdout?.on('error', () => {});
    tts.stderr?.on('data', () => {});
    player.stdin?.on('error', () => {});
    player.stderr?.on('data', () => {});

    if (tts.stdout && player.stdin) {
      tts.stdout.pipe(player.stdin);
    }

    await new Promise((resolve) => {
      let settled = false;

      const finish = () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        activeProcs.delete(tts);
        activeProcs.delete(player);
        resolve();
      };

      const onAbort = () => {
        killProc(tts);
        killProc(player);
        finish();
      };

      if (signal.aborted || gen !== generation) {
        onAbort();
        return;
      }

      signal.addEventListener('abort', onAbort, { once: true });

      tts.on('error', (err) => {
        if (err?.code === 'ENOENT') {
          reportOnce(`enoent:${ttsBin}`, `TTS binary not found: ${ttsBin}`);
        } else if (!signal.aborted && gen === generation) {
          onError?.(`TTS error: ${err?.message || err}`);
        }
        killProc(tts);
        killProc(player);
        finish();
      });

      player.on('error', (err) => {
        if (err?.code === 'ENOENT') {
          reportOnce('enoent:pw-play', 'pw-play binary not found');
        } else if (!signal.aborted && gen === generation) {
          onError?.(`pw-play error: ${err?.message || err}`);
        }
        killProc(tts);
        killProc(player);
        finish();
      });

      tts.on('exit', () => {
        activeProcs.delete(tts);
      });

      tts.on('close', () => {
        activeProcs.delete(tts);
        try {
          player.stdin?.end?.();
        } catch {}
      });

      player.on('exit', () => {
        activeProcs.delete(player);
        finish();
      });

      try {
        tts.stdin?.write(`${sentence}\n`);
        tts.stdin?.end();
      } catch {}
    });
  }

  async function speakOne(sentence, signal, gen) {
    if (signal.aborted || gen !== generation) return;
    if (synthesizeImpl) {
      setSpeaking(true);
      await new Promise((resolve, reject) => {
        if (signal.aborted || gen !== generation) return resolve();
        const onAbort = () => resolve();
        signal.addEventListener('abort', onAbort, { once: true });
        Promise.resolve()
          .then(() => synthesizeImpl(sentence, { signal }))
          .then(
            () => {
              signal.removeEventListener('abort', onAbort);
              resolve();
            },
            (err) => {
              signal.removeEventListener('abort', onAbort);
              reject(err);
            },
          );
      });
      return;
    }
    await speakWithPiper(sentence, signal, gen);
  }

  async function drain() {
    if (draining) return;
    draining = true;
    try {
      while (queue.length > 0) {
        const gen = generation;
        const sentence = queue.shift();
        const ac = new AbortController();
        activeAbort = ac;
        try {
          await speakOne(sentence, ac.signal, gen);
        } catch (err) {
          if (gen === generation && !ac.signal.aborted) {
            onError?.(err instanceof Error ? err.message : String(err));
          }
        } finally {
          if (activeAbort === ac) activeAbort = null;
        }
      }
    } finally {
      draining = false;
      if (queue.length === 0) {
        setSpeaking(false);
        resolveIdleWaiters();
      } else {
        void drain();
      }
    }
  }

  return {
    get speaking() {
      return speaking;
    },
    get queueLength() {
      return queue.length;
    },

    enqueue(sentence) {
      const text = String(sentence ?? '').trim();
      if (!text) return;
      queue.push(text);
      void drain();
    },

    interrupt() {
      generation += 1;
      queue.length = 0;
      if (activeAbort) {
        const ac = activeAbort;
        activeAbort = null;
        try {
          ac.abort();
        } catch {}
      }
      for (const proc of [...activeProcs]) {
        killProc(proc);
      }
      activeProcs.clear();
      setSpeaking(false);
      resolveIdleWaiters();
    },

    whenIdle() {
      if (!draining && queue.length === 0 && !speaking) {
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        idleWaiters.push(resolve);
      });
    },
  };
}
