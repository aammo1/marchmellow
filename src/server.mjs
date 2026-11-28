import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { loadConfig, saveConfigPatch, expandHome } from './config.mjs';
import { createMemoryStore } from './memory.mjs';
import { createAutoExtractor } from './extractor.mjs';
import { createSecondBrain, initSecondBrain } from './secondbrain.mjs';
import { createSkillStore } from './skills.mjs';
import { createBrowserClient } from './browser.mjs';
import { createStdioMcpClient } from './mcp-stdio.mjs';
import { createHyprlandTools } from './hyprland.mjs';
import { createPipeWireAudio } from './audio.mjs';
import { createLiveSession } from './live.mjs';
import { buildSystemPrompt, createToolRegistry } from './tools.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_DIR = path.resolve(__dirname, '..');
const HUD_HTML = path.join(PROJECT_DIR, 'ui', 'index.html');

export async function startServer({ projectDir = PROJECT_DIR, portOverride } = {}) {
  let config = loadConfig({ projectDir });
  const memory = createMemoryStore({ memoryFile: config.paths.memoryFile });
  const secondBrain = createSecondBrain(() => config.secondBrainDir);
  const skills = createSkillStore({
    ownSkillsDir: config.paths.skillsDir,
    getBrainSkillsDir: () => secondBrain.skillsDir(),
  });
  const browser = createBrowserClient({ getUrl: () => config.browserosMcpUrl });
  const hypruse = createStdioMcpClient({
    name: 'hypruse',
    prefix: 'hypruse_',
    getCommand: () => config.hypruseBin,
    // Exclude Hypruse's classic-Hyprland launch/hypr tools (incompatible with Omarchy's Hyprland Lua);
    // Marchmellow's native open_app_or_url, focus_window, close_window, fullscreen_window handle those.
    exclude: ['launch', 'hypr'],
  });
  const hyprland = createHyprlandTools({ allowShell: () => config.allowShell });
  const extractor = createAutoExtractor({
    getApiKey: () => config.geminiApiKey,
    getModel: () => config.extractorModel,
    memory,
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
  let lastUserTurn = '';

  function statePayload() {
    return {
      type: 'snapshot',
      liveState: live?.state ?? 'closed',
      muted: audio?.muted ?? false,
      hasApiKey: Boolean(config.geminiApiKey),
      voiceName: config.voiceName,
      liveModel: config.liveModel,
      browserosMcpUrl: config.browserosMcpUrl,
      hypruseBin: config.hypruseBin,
      memoryFile: memory.filePath,
      browser: browser.status(),
      hypruse: hypruse.status(),
      secondBrain: secondBrain.status(),
      skills: skills.listSkills(),
      facts: memory.listFacts({ limit: 80 }),
      commitments: memory.listCommitments({ status: 'all' }),
    };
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
    config = loadConfig({ projectDir });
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
            extractor.extractFromTurn({ userText: u, assistantText: e.text }).then(({ saved }) => {
              if (saved.length) broadcast(statePayload());
            });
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

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${config.port}`);
    try {
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(readFileSync(HUD_HTML, 'utf8'));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/health') {
        return sendJson(res, 200, { ok: true, liveState: live?.state ?? 'closed' });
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
        if (!live || live.state === 'closed') await startLive();
        if (body.text) {
          lastUserTurn = String(body.text);
          live?.pushText(body.text);
          broadcast({ type: 'caption', who: 'user', text: String(body.text), done: true });
        }
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/api/browser/connect') {
        const out = await browser.connect();
        if (out.ok && live && live.state !== 'closed') { stopLive(); await startLive(); }
        broadcast(statePayload());
        return sendJson(res, 200, out);
      }
      if (req.method === 'POST' && url.pathname === '/api/hypruse/connect') {
        const out = await hypruse.connect();
        if (out.ok && live && live.state !== 'closed') { stopLive(); await startLive(); }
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
        const dir = expandHome(body.dir || config.paths.defaultSecondBrainDir);
        const vault = initSecondBrain(dir);
        saveConfigPatch({ secondBrainDir: vault.root });
        config = loadConfig({ projectDir });
        broadcast(statePayload());
        return sendJson(res, 200, { ok: true, vault });
      }
      if (req.method === 'GET' && url.pathname === '/api/brain/search') {
        return sendJson(res, 200, secondBrain.search(url.searchParams.get('q') || ''));
      }
      if (req.method === 'POST' && url.pathname === '/api/settings') {
        const body = await readBody(req);
        if (typeof body.secondBrainDir === 'string') body.secondBrainDir = expandHome(body.secondBrainDir);
        saveConfigPatch(body);
        config = loadConfig({ projectDir });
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

  // Non-blocking initial MCP probes
  browser.connect().catch(() => {});
  hypruse.connect().catch(() => {});

  const port = portOverride ?? config.port;
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  console.log(`Marchmellow running at http://127.0.0.1:${port}`);
  return {
    server,
    close: () => {
      clearInterval(reminderTimer);
      stopLive();
      hypruse.stop();
      server.close();
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
