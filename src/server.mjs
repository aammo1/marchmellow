import http from 'node:http';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { loadConfig, saveConfigPatch, expandHome } from './config.mjs';
import { createMemoryStore } from './memory.mjs';
import { createAutoExtractor } from './extractor.mjs';
import { createSecondBrain, initSecondBrain } from './secondbrain.mjs';
import { createSkillStore } from './skills.mjs';
import { createBrowserClient } from './browser.mjs';
import { createHypruseClient } from './mcp-stdio.mjs';
import { createHyprlandTools } from './hyprland.mjs';
import { createPipeWireAudio, createStreamingTts } from './audio.mjs';
import { createLiveSession } from './live.mjs';
import { createSafetyPolicy } from './safety.mjs';
import { createBrain } from './brain.mjs';
import { buildSystemPrompt, createToolRegistry } from './tools.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_DIR = path.resolve(__dirname, '..');
const HUD_HTML = path.join(PROJECT_DIR, 'ui', 'index.html');

export async function startServer({
  projectDir = PROJECT_DIR,
  portOverride,
  homeOverride,
  brainFactory,
  ttsFactory,
  skipInitialMcpProbe = false,
} = {}) {
  const home = homeOverride ?? os.homedir();
  let config = loadConfig({ projectDir, home });
  const memory = createMemoryStore({ memoryFile: config.paths.memoryFile });

  const safety = createSafetyPolicy({
    allowActions: config.allowActions,
    skipAllow: config.skipAllow,
    home,
    cwd: projectDir,
    getSecondBrainDir: () => config.secondBrainDir,
    getAllowedRoots: () =>
      [projectDir, config.secondBrainDir, config.paths.dataDir, config.paths.skillsDir].filter(Boolean),
  });

  const secondBrain = createSecondBrain(() => config.secondBrainDir, home, { safety });
  const skills = createSkillStore({
    ownSkillsDir: config.paths.skillsDir,
    getBrainSkillsDir: () => secondBrain.skillsDir(),
  });
  const browser = createBrowserClient({ getUrl: () => config.browserosMcpUrl });
  const hypruse = createHypruseClient({
    getCommand: () => config.hypruseBin,
    getBackground: () => config.hypruseBackground,
    // Exclude Hypruse's classic-Hyprland launch/hypr tools (incompatible with Omarchy's Hyprland Lua);
    // Marchmellow's native open_app_or_url, focus_window, close_window, fullscreen_window handle those.
    exclude: ['launch', 'hypr'],
  });
  const hyprland = createHyprlandTools({ allowShell: () => config.allowShell });
  const extractor = createAutoExtractor({
    getApiKey: () => config.geminiApiKey,
    getModel: () => config.extractorModel,
    memory,
    secondBrain,
  });
  const tools = createToolRegistry({ memory, secondBrain, skills, hyprland, browser, hypruse });

  const clients = new Set();
  const broadcast = (event) => {
    const payload = JSON.stringify(event);
    for (const ws of clients) {
      if (ws.readyState === 1) ws.send(payload);
    }
  };

  let live = null;
  let audio = null;
  let brain = null;
  let brainInitPromise = null;
  let lastUserTurn = '';
  let assistantState = 'idle';
  const pendingApprovals = new Map();

  const tts = (ttsFactory ?? createStreamingTts)({
    getTtsBin: () => config.ttsBin,
    getTtsModel: () => config.ttsModel,
    getRate: () => config.ttsRate,
    onSpeakingChange: (speaking) => {
      broadcast({ type: 'state', state: speaking ? 'speaking' : assistantState });
    },
    onError: (message) => broadcast({ type: 'error', message }),
  });

  function effectiveLiveState() {
    if (config.voiceMode === 'gemini-live' || (live && live.state !== 'closed')) {
      return live?.state ?? 'closed';
    }
    return tts.speaking ? 'speaking' : assistantState;
  }

  function statePayload() {
    return {
      type: 'snapshot',
      liveState: effectiveLiveState(),
      muted: audio?.muted ?? false,
      hasApiKey: Boolean(config.geminiApiKey),
      voiceName: config.voiceName,
      voiceMode: config.voiceMode,
      ttsBin: config.ttsBin,
      ttsModel: config.ttsModel,
      liveModel: config.liveModel,
      browserosMcpUrl: config.browserosMcpUrl,
      hypruseBin: config.hypruseBin,
      hypruseBackground: config.hypruseBackground,
      allowActions: safety.getConfig().allowActions,
      rawReadOnly: true,
      pendingApprovals: Array.from(pendingApprovals.values()),
      memoryFile: memory.filePath,
      browser: browser.status(),
      hypruse: hypruse.status(),
      secondBrain: secondBrain.status(),
      skills: skills.listSkills(),
      facts: memory.listFacts({ limit: 80 }),
      commitments: memory.listCommitments({ status: 'all' }),
    };
  }

  function attachBrainListeners(instance) {
    instance.on('thinking', ({ active } = {}) => {
      assistantState = active ? 'thinking' : 'idle';
      broadcast({ type: 'state', state: tts.speaking ? 'speaking' : assistantState });
    });

    instance.on('text_delta', ({ text, delta } = {}) => {
      broadcast({ type: 'caption', who: 'marchmellow', text: text ?? delta ?? '', done: false });
    });

    instance.on('sentence', ({ text } = {}) => {
      if (text) tts.enqueue(text);
    });

    instance.on('tool_call', (ev = {}) => {
      const { phase, toolName, args, result, isError, toolCallId } = ev;
      if (phase === 'start') {
        broadcast({ type: 'tool', name: toolName, args, toolCallId });
        broadcast({ type: 'tool_call', ...ev });
      } else if (phase === 'end') {
        broadcast({ type: 'toolEnd', name: toolName, ok: !isError, result, toolCallId });
        broadcast({ type: 'tool_call', ...ev });
        if (['remember', 'forget_memory', 'add_commitment', 'complete_commitment', 'save_skill'].includes(toolName)) {
          broadcast(statePayload());
        }
      } else {
        broadcast({ type: 'tool_call', ...ev });
      }
    });

    instance.on('approval_required', (ev = {}) => {
      const approval = {
        id: ev.id,
        toolName: ev.toolName,
        args: ev.args ?? {},
        reason: ev.reason ?? '',
        cwd: ev.cwd ?? projectDir,
        createdAt: ev.createdAt ?? new Date().toISOString(),
      };
      pendingApprovals.set(approval.id, approval);
      broadcast({ type: 'approval_required', approval });
      broadcast(statePayload());
    });

    instance.on('done', ({ text } = {}) => {
      broadcast({ type: 'caption', who: 'marchmellow', text: text ?? '', done: true });
      assistantState = 'idle';
      if (!tts.speaking) {
        broadcast({ type: 'state', state: 'idle' });
      }
      if (lastUserTurn && config.autoExtractFacts) {
        const u = lastUserTurn;
        lastUserTurn = '';
        extractor
          .extractFromTurn({ userText: u, assistantText: text ?? '' })
          .then(({ saved }) => {
            if (saved?.length) broadcast(statePayload());
          })
          .catch(() => {});
      }
    });

    instance.on('error', ({ message } = {}) => {
      broadcast({ type: 'error', message: message || 'Brain error' });
    });
  }

  async function ensureBrain() {
    if (brain) return brain;
    if (brainInitPromise) return brainInitPromise;
    brainInitPromise = (async () => {
      const factory = brainFactory ?? createBrain;
      const instance = factory({
        provider: config.brainProvider,
        model: config.brainModel,
        baseUrl: config.brainBaseUrl,
        apiKey: config.brainApiKey,
        thinkingLevel: config.brainThinkingLevel,
        cwd: projectDir,
        sessionsDir: config.paths.sessionsDir,
        systemPrompt: buildSystemPrompt({
          memory,
          secondBrain,
          skills,
          browser,
          hypruse,
          speechLang: config.speechLang,
        }),
        customTools: tools.asPiTools(),
        safety,
      });
      attachBrainListeners(instance);
      if (typeof instance.init === 'function') {
        await instance.init();
      }
      brain = instance;
      return brain;
    })();
    try {
      return await brainInitPromise;
    } finally {
      brainInitPromise = null;
    }
  }

  // Background reminder checker (every 30s)
  const reminderTimer = setInterval(async () => {
    const due = memory.takeDueReminders();
    if (!due.length) return;
    for (const c of due) {
      hyprland.notify('Marchmellow Reminder', c.text).catch(() => {});
      if (live && live.state === 'listening') {
        live.pushText(`[Reminder due now]: ${c.text}`);
      }
      broadcast({ type: 'reminder', commitment: c });
    }
    broadcast(statePayload());
  }, 30_000);
  reminderTimer.unref?.();

  async function startLive() {
    if (live && live.state !== 'closed') return { ok: true, state: live.state };
    config = loadConfig({ projectDir, home });
    if (!config.geminiApiKey) {
      broadcast({ type: 'error', message: 'Missing GEMINI_API_KEY. Add it in Settings or .env.' });
      return { ok: false, error: 'Missing GEMINI_API_KEY' };
    }
    await Promise.all([
      browser.connect().catch(() => {}),
      hypruse.connect().catch(() => {}),
    ]);

    audio = createPipeWireAudio({
      onMicChunk: (chunk) => live?.pushAudio(chunk),
      onError: (message) => broadcast({ type: 'error', message }),
    });

    live = createLiveSession({
      key: () => config.geminiApiKey,
      model: () => config.liveModel,
      voice: () => config.voiceName,
      systemInstruction: () =>
        buildSystemPrompt({ memory, secondBrain, skills, browser, hypruse, speechLang: config.speechLang }),
      tools: () => tools.declarations(),
      onToolCall: async (name, args, ctx) => {
        const res = await tools.execute(name, args, { ...ctx, emitEvent: broadcast });
        if (['remember', 'forget_memory', 'add_commitment', 'complete_commitment', 'save_skill'].includes(name)) {
          broadcast(statePayload());
        }
        return res;
      },
      emit: (e) => {
        if (e.type === 'audio') {
          audio?.playPcm(e.pcm, e.rate);
          return;
        }
        if (e.type === 'interrupted') {
          audio?.flushPlayback();
        }
        if (e.type === 'state' && e.state === 'listening') {
          audio?.startMic();
        }
        if (e.type === 'state' && e.state === 'closed') {
          audio?.stop();
        }
        if (e.type === 'caption' && e.done) {
          if (e.who === 'user') {
            lastUserTurn = e.text;
          } else if (e.who === 'marchmellow' && lastUserTurn && config.autoExtractFacts) {
            const u = lastUserTurn;
            lastUserTurn = '';
            extractor
              .extractFromTurn({ userText: u, assistantText: e.text })
              .then(({ saved }) => {
                if (saved.length) broadcast(statePayload());
              })
              .catch(() => {});
          }
        }
        broadcast(e);
      },
    });

    await live.start();
    broadcast(statePayload());
    return { ok: true, state: live.state };
  }

  function stopLive() {
    live?.stop();
    audio?.stop();
    live = null;
    audio = null;
    broadcast(statePayload());
    return { ok: true, state: 'closed' };
  }

  async function readBody(req) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    if (!chunks.length) return {};
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }

  const sendJson = (res, status, data) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
  };

  let boundPort = portOverride ?? config.port;

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://127.0.0.1:${boundPort || config.port}`);

      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(readFileSync(HUD_HTML, 'utf8'));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/health') {
        return sendJson(res, 200, { ok: true, liveState: effectiveLiveState() });
      }
      if (req.method === 'GET' && url.pathname === '/api/state') {
        return sendJson(res, 200, statePayload());
      }
      if (req.method === 'POST' && url.pathname === '/api/live/start') {
        return sendJson(res, 200, await startLive());
      }
      if (req.method === 'POST' && url.pathname === '/api/live/stop') {
        return sendJson(res, 200, stopLive());
      }
      if (req.method === 'POST' && url.pathname === '/api/live/toggle') {
        tts.interrupt();
        audio?.flushPlayback();
        await brain?.abort?.();
        return sendJson(res, 200, live && live.state !== 'closed' ? stopLive() : await startLive());
      }
      if (req.method === 'POST' && url.pathname === '/api/live/mute') {
        const body = await readBody(req);
        if (audio) audio.setMuted(Boolean(body.muted));
        broadcast(statePayload());
        return sendJson(res, 200, { ok: true, muted: audio?.muted ?? false });
      }
      if (req.method === 'POST' && url.pathname === '/api/live/text') {
        const body = await readBody(req);
        tts.interrupt();
        audio?.flushPlayback();

        if (config.voiceMode === 'gemini-live' || (live && live.state !== 'closed')) {
          if (!live || live.state === 'closed') await startLive();
          if (body.text) {
            lastUserTurn = String(body.text);
            live?.pushText(body.text);
            broadcast({ type: 'caption', who: 'user', text: String(body.text), done: true });
          }
          return sendJson(res, 200, { ok: true });
        }

        if (body.text) {
          const text = String(body.text);
          lastUserTurn = text;
          broadcast({ type: 'caption', who: 'user', text, done: true });
          const activeBrain = await ensureBrain();
          await activeBrain.prompt(text);
        }
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/api/brain/interrupt') {
        tts.interrupt();
        audio?.flushPlayback();
        await brain?.abort?.();
        pendingApprovals.clear();
        assistantState = 'idle';
        broadcast({ type: 'interrupted' });
        broadcast({ type: 'state', state: 'idle' });
        broadcast(statePayload());
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname.startsWith('/api/approvals/')) {
        const match = /^\/api\/approvals\/([^/]+)\/(approve|deny)$/.exec(url.pathname);
        if (match) {
          const id = decodeURIComponent(match[1]);
          const approved = match[2] === 'approve';
          if (!pendingApprovals.has(id)) {
            return sendJson(res, 404, { ok: false, error: 'Approval not found' });
          }
          brain?.resolveApproval?.(id, approved);
          pendingApprovals.delete(id);
          broadcast({ type: 'approval_resolved', id, approved });
          broadcast(statePayload());
          return sendJson(res, 200, { ok: true, id, approved });
        }
      }
      if (req.method === 'POST' && url.pathname === '/api/safety/allow-actions') {
        const body = await readBody(req);
        const next = Boolean(body.allowActions);
        safety.setAllowActions(next);
        saveConfigPatch({ allowActions: next }, { home });
        config = loadConfig({ projectDir, home });
        broadcast(statePayload());
        return sendJson(res, 200, { ok: true, allowActions: safety.getConfig().allowActions });
      }
      if (req.method === 'POST' && url.pathname === '/api/hypruse/background') {
        const body = await readBody(req);
        const next = Boolean(body.hypruseBackground);
        saveConfigPatch({ hypruseBackground: next }, { home });
        config = loadConfig({ projectDir, home });
        if (hypruse.status().connected) {
          await hypruse.connect({ force: true }).catch(() => {});
        }
        broadcast(statePayload());
        return sendJson(res, 200, { ok: true, hypruseBackground: config.hypruseBackground });
      }
      if (req.method === 'POST' && url.pathname === '/api/browser/connect') {
        let body = {};
        try {
          body = await readBody(req);
        } catch {
          body = {};
        }
        let out = await browser.connect();
        if (!out.ok && body?.autoLaunch !== false) {
          const launched = await hyprland.openTarget('browseros-neo').catch(() => ({ ok: false }));
          if (launched?.ok) {
            for (let attempt = 0; attempt < 6; attempt++) {
              await new Promise((r) => setTimeout(r, 1000));
              out = await browser.connect();
              if (out.ok) break;
            }
          }
        }
        if (out.ok) {
          if (live && live.state !== 'closed') {
            stopLive();
            await startLive();
          }
        } else {
          broadcast({
            type: 'error',
            message: `BrowserOS Neo connect failed (${config.browserosMcpUrl}): ${out.error}. Open BrowserOS Neo -> MCP Connections -> Manual Setup and verify the URL in Settings.`,
          });
        }
        broadcast(statePayload());
        return sendJson(res, 200, out);
      }
      if (req.method === 'POST' && url.pathname === '/api/hypruse/connect') {
        const out = await hypruse.connect();
        if (!out.ok) {
          broadcast({
            type: 'error',
            message: `Hypruse connect failed (${config.hypruseBin}): ${out.error}. Make sure Hypruse is installed and available.`,
          });
        } else if (live && live.state !== 'closed') {
          stopLive();
          await startLive();
        }
        broadcast(statePayload());
        return sendJson(res, 200, out);
      }
      if (req.method === 'POST' && url.pathname === '/api/memories') {
        const body = await readBody(req);
        const out = memory.addFact(body.content ?? body.text, { category: body.category, tags: body.tags });
        broadcast(statePayload());
        return sendJson(res, 200, out);
      }
      if (req.method === 'DELETE' && url.pathname.startsWith('/api/memories/')) {
        const id = decodeURIComponent(url.pathname.slice('/api/memories/'.length));
        const out = memory.forgetFact(id);
        broadcast(statePayload());
        return sendJson(res, 200, out);
      }
      if (req.method === 'POST' && url.pathname === '/api/commitments') {
        const body = await readBody(req);
        const out = memory.addCommitment(body);
        broadcast(statePayload());
        return sendJson(res, 200, out);
      }
      if (req.method === 'POST' && url.pathname.startsWith('/api/commitments/') && url.pathname.endsWith('/complete')) {
        const id = decodeURIComponent(url.pathname.slice('/api/commitments/'.length, -'/complete'.length));
        const out = memory.completeCommitment(id);
        broadcast(statePayload());
        return sendJson(res, 200, out);
      }
      if (req.method === 'DELETE' && url.pathname.startsWith('/api/commitments/')) {
        const id = decodeURIComponent(url.pathname.slice('/api/commitments/'.length));
        const out = memory.deleteCommitment(id);
        broadcast(statePayload());
        return sendJson(res, 200, out);
      }
      if (req.method === 'POST' && url.pathname === '/api/skills') {
        const body = await readBody(req);
        const out = skills.saveSkill(body);
        broadcast(statePayload());
        return sendJson(res, 200, out);
      }
      if (req.method === 'DELETE' && url.pathname.startsWith('/api/skills/')) {
        const slug = decodeURIComponent(url.pathname.slice('/api/skills/'.length));
        const out = skills.deleteSkill(slug);
        broadcast(statePayload());
        return sendJson(res, 200, out);
      }
      if (req.method === 'POST' && url.pathname === '/api/brain/init') {
        const body = await readBody(req);
        const dir = expandHome(body.dir || config.paths.defaultSecondBrainDir, home);
        const vault = initSecondBrain(dir, home);
        saveConfigPatch({ secondBrainDir: vault.root }, { home });
        config = loadConfig({ projectDir, home });
        broadcast(statePayload());
        return sendJson(res, 200, { ok: true, vault });
      }
      if (req.method === 'GET' && url.pathname === '/api/brain/search') {
        return sendJson(res, 200, secondBrain.search(url.searchParams.get('q') || ''));
      }
      if (req.method === 'POST' && url.pathname === '/api/settings') {
        const body = await readBody(req);
        if (typeof body.secondBrainDir === 'string') body.secondBrainDir = expandHome(body.secondBrainDir, home);
        if (typeof body.allowActions === 'boolean') safety.setAllowActions(body.allowActions);
        saveConfigPatch(body, { home });
        config = loadConfig({ projectDir, home });
        await Promise.all([
          browser.connect().catch(() => {}),
          hypruse.connect().catch(() => {}),
        ]);
        broadcast(statePayload());
        return sendJson(res, 200, { ok: true });
      }
      sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err?.message || String(err) });
    }
  });

  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (ws) => {
    clients.add(ws);
    ws.send(JSON.stringify(statePayload()));
    ws.on('close', () => clients.delete(ws));
  });

  if (!skipInitialMcpProbe) {
    // Non-blocking initial MCP probes
    browser.connect().catch(() => {});
    hypruse.connect().catch(() => {});
  }

  const listenPort = portOverride ?? config.port;
  await new Promise((resolve) => server.listen(listenPort, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : listenPort;
  boundPort = port;
  if (portOverride === undefined) {
    console.log(`Marchmellow running at http://127.0.0.1:${port}`);
  }

  return {
    server,
    port,
    close: () => {
      clearInterval(reminderTimer);
      tts.interrupt();
      pendingApprovals.clear();
      if (brain) {
        try {
          brain.dispose?.();
        } catch {}
        brain = null;
      }
      stopLive();
      hypruse.stop();
      for (const ws of [...clients]) {
        try {
          ws.terminate();
        } catch {}
      }
      clients.clear();
      try {
        wss.close();
      } catch {}
      server.close();
    },
    brain: () => brain,
    ensureBrain,
    safety,
    tts,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
