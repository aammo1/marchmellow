import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { cleanForSpeech, createSentenceChunker, createStreamingTts } from '../src/audio.mjs';
import { startServer } from '../src/server.mjs';

function makeMockBrain() {
  const emitter = new EventEmitter();
  const pending = new Map();
  let nextId = 1;

  emitter.abortedCount = 0;
  emitter.disposed = false;
  emitter.prompts = [];

  emitter.init = async () => emitter;
  emitter.prompt = async (text) => {
    emitter.prompts.push(text);
    emitter.emit('thinking', { active: true });
    emitter.emit('text_delta', { delta: 'Working on it.', text: 'Working on it.' });
    emitter.emit('sentence', { text: 'Working on it.' });
    emitter.emit('thinking', { active: false });
    emitter.emit('done', { text: 'Working on it.' });
    return { text: 'Working on it.' };
  };
  emitter.abort = async () => {
    emitter.abortedCount += 1;
    for (const [id, resolve] of pending.entries()) {
      pending.delete(id);
      resolve(false);
    }
  };
  emitter.dispose = () => {
    emitter.disposed = true;
    for (const [id, resolve] of pending.entries()) {
      pending.delete(id);
      resolve(false);
    }
  };
  emitter.requestApproval = ({ toolName, args = {}, reason = '', cwd = '' } = {}) => {
    const id = `appr-${nextId++}`;
    return new Promise((resolve) => {
      pending.set(id, resolve);
      emitter.emit('approval_required', { id, toolName, args, reason, cwd });
    });
  };
  emitter.resolveApproval = (id, approved) => {
    const resolve = pending.get(id);
    if (!resolve) return false;
    pending.delete(id);
    resolve(Boolean(approved));
    return true;
  };

  return emitter;
}

function connectWs(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const messages = [];
    const waiters = [];

    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      messages.push(msg);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(msg)) {
          const w = waiters.splice(i, 1)[0];
          clearTimeout(w.timer);
          w.resolve(msg);
        }
      }
    });

    ws.once('open', () => {
      resolve({
        ws,
        messages,
        waitFor(pred, timeoutMs = 3000) {
          const existing = messages.find(pred);
          if (existing) return Promise.resolve(existing);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const idx = waiters.findIndex((w) => w.resolve === res);
              if (idx >= 0) waiters.splice(idx, 1);
              rej(new Error('Timed out waiting for WebSocket message'));
            }, timeoutMs);
            waiters.push({ pred, resolve: res, timer });
          });
        },
        close() {
          try {
            ws.terminate();
          } catch {}
        },
      });
    });

    ws.once('error', reject);
  });
}

async function apiJson(port, urlPath, method = 'GET', body) {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  return { status: res.status, data };
}

test('createSentenceChunker: streams partial deltas across boundaries, strips markdown, flush and reset', () => {
  assert.equal(
    cleanForSpeech('## Title\n- **Bold** and _italic_ with `code` and [link](https://example.com)'),
    'Title Bold and italic with code and link',
  );

  const emitted = [];
  const chunker = createSentenceChunker({ onSentence: (s) => emitted.push(s) });

  chunker.push('Hello **world');
  assert.deepEqual(emitted, []);

  chunker.push('**. How are ');
  assert.deepEqual(emitted, ['Hello world.']);

  chunker.push('you doing today? That is great!\n');
  assert.deepEqual(emitted, ['Hello world.', 'How are you doing today?', 'That is great!']);

  chunker.push('Line one without punctuation\nTrailing partial');
  assert.deepEqual(emitted, [
    'Hello world.',
    'How are you doing today?',
    'That is great!',
    'Line one without punctuation',
  ]);
  assert.equal(chunker.pending(), 'Trailing partial');

  chunker.flush();
  assert.deepEqual(emitted, [
    'Hello world.',
    'How are you doing today?',
    'That is great!',
    'Line one without punctuation',
    'Trailing partial',
  ]);
  assert.equal(chunker.pending(), '');

  chunker.push('Should be discarded');
  assert.equal(chunker.pending(), 'Should be discarded');
  chunker.reset();
  assert.equal(chunker.pending(), '');
  chunker.flush();
  assert.equal(emitted.length, 5);
});

test('createStreamingTts: FIFO ordering, speaking transitions, and instant barge-in interrupt', async () => {
  const spoken = [];
  const speakingChanges = [];

  const tts = createStreamingTts({
    synthesizeImpl: async (sentence) => {
      spoken.push(sentence);
      await new Promise((r) => setTimeout(r, 15));
    },
    onSpeakingChange: (v) => speakingChanges.push(v),
  });

  tts.enqueue('First sentence.');
  tts.enqueue('Second sentence.');
  tts.enqueue('Third sentence.');

  await tts.whenIdle();
  assert.deepEqual(spoken, ['First sentence.', 'Second sentence.', 'Third sentence.']);
  assert.deepEqual(speakingChanges, [true, false]);
  assert.equal(tts.speaking, false);
  assert.equal(tts.queueLength, 0);

  // Now test instant barge-in interrupt aborting an in-flight sentence and clearing the queue
  const started = [];
  let abortedInFlight = false;
  let releaseFirst = null;

  const bargeTts = createStreamingTts({
    synthesizeImpl: (sentence, { signal }) =>
      new Promise((resolve) => {
        started.push(sentence);
        releaseFirst = resolve;
        signal.addEventListener(
          'abort',
          () => {
            abortedInFlight = true;
            resolve();
          },
          { once: true },
        );
      }),
    onSpeakingChange: () => {},
  });

  bargeTts.enqueue('In-flight sentence.');
  bargeTts.enqueue('Queued sentence two.');
  bargeTts.enqueue('Queued sentence three.');

  // Let drain pick up the first sentence
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(bargeTts.speaking, true);
  assert.deepEqual(started, ['In-flight sentence.']);
  assert.equal(bargeTts.queueLength, 2);

  bargeTts.interrupt();
  await bargeTts.whenIdle();

  assert.equal(abortedInFlight, true);
  assert.equal(bargeTts.speaking, false);
  assert.equal(bargeTts.queueLength, 0);
  assert.deepEqual(started, ['In-flight sentence.']);
  if (releaseFirst) releaseFirst();
});

test('server approval-card state flow: approve, deny, WS broadcast, and 404 for unknown ID', async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'marchmellow-proj-'));
  const tmpHome = mkdtempSync(path.join(os.tmpdir(), 'marchmellow-home-'));
  const mockBrain = makeMockBrain();

  const srv = await startServer({
    projectDir: tmpDir,
    homeOverride: tmpHome,
    portOverride: 0,
    skipInitialMcpProbe: true,
    brainFactory: () => mockBrain,
    ttsFactory: (opts) =>
      createStreamingTts({
        ...opts,
        synthesizeImpl: async () => {},
      }),
  });

  const wsClient = await connectWs(srv.port);

  t.after(() => {
    wsClient.close();
    srv.close();
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(tmpHome, { recursive: true, force: true });
  });

  // Initialize brain via ensureBrain()
  await srv.ensureBrain();
  await wsClient.waitFor((m) => m.type === 'snapshot');

  // 1. Trigger approval_required -> verify /api/state & WS event -> approve
  const approvalPromise1 = mockBrain.requestApproval({
    toolName: 'bash',
    args: { command: 'ls -la' },
    reason: 'Shell execution requires explicit approval',
    cwd: tmpDir,
  });

  const wsApproval1 = await wsClient.waitFor((m) => m.type === 'approval_required');
  assert.equal(wsApproval1.approval.toolName, 'bash');
  const id1 = wsApproval1.approval.id;

  const stateWithPending = await apiJson(srv.port, '/api/state');
  assert.equal(stateWithPending.status, 200);
  assert.equal(stateWithPending.data.pendingApprovals.length, 1);
  assert.equal(stateWithPending.data.pendingApprovals[0].id, id1);

  const approveRes = await apiJson(srv.port, `/api/approvals/${encodeURIComponent(id1)}/approve`, 'POST');
  assert.equal(approveRes.status, 200);
  assert.deepEqual(approveRes.data, { ok: true, id: id1, approved: true });

  const resolved1 = await approvalPromise1;
  assert.equal(resolved1, true);

  const wsResolved1 = await wsClient.waitFor((m) => m.type === 'approval_resolved' && m.id === id1);
  assert.equal(wsResolved1.approved, true);

  const stateAfterApprove = await apiJson(srv.port, '/api/state');
  assert.equal(stateAfterApprove.data.pendingApprovals.length, 0);

  // 2. Trigger second approval_required -> deny
  const approvalPromise2 = mockBrain.requestApproval({
    toolName: 'write',
    args: { path: 'notes.md', content: 'hello' },
    reason: 'Write requires explicit approval',
    cwd: tmpDir,
  });

  const wsApproval2 = await wsClient.waitFor(
    (m) => m.type === 'approval_required' && m.approval.id !== id1,
  );
  const id2 = wsApproval2.approval.id;

  const denyRes = await apiJson(srv.port, `/api/approvals/${encodeURIComponent(id2)}/deny`, 'POST');
  assert.equal(denyRes.status, 200);
  assert.deepEqual(denyRes.data, { ok: true, id: id2, approved: false });

  const resolved2 = await approvalPromise2;
  assert.equal(resolved2, false);

  const stateAfterDeny = await apiJson(srv.port, '/api/state');
  assert.equal(stateAfterDeny.data.pendingApprovals.length, 0);

  // 3. Unknown approval ID returns 404
  const unknownRes = await apiJson(srv.port, '/api/approvals/nonexistent-id/approve', 'POST');
  assert.equal(unknownRes.status, 404);
  assert.equal(unknownRes.data.ok, false);
});

test('HUD quick toggles & interrupt: allowActions persistence, hypruseBackground, and barge-in interrupt', async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'marchmellow-proj-'));
  const tmpHome = mkdtempSync(path.join(os.tmpdir(), 'marchmellow-home-'));
  const mockBrain = makeMockBrain();

  let ttsAborted = false;
  const srv = await startServer({
    projectDir: tmpDir,
    homeOverride: tmpHome,
    portOverride: 0,
    skipInitialMcpProbe: true,
    brainFactory: () => mockBrain,
    ttsFactory: (opts) =>
      createStreamingTts({
        ...opts,
        synthesizeImpl: (_sentence, { signal }) =>
          new Promise((resolve) => {
            signal.addEventListener(
              'abort',
              () => {
                ttsAborted = true;
                resolve();
              },
              { once: true },
            );
          }),
      }),
  });

  t.after(() => {
    srv.close();
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(tmpHome, { recursive: true, force: true });
  });

  // Initial state: allowActions=false, rawReadOnly=true, hypruseBackground=false
  const initial = await apiJson(srv.port, '/api/state');
  assert.equal(initial.data.allowActions, false);
  assert.equal(initial.data.rawReadOnly, true);
  assert.equal(initial.data.hypruseBackground, false);

  // Toggle allowActions: false -> true
  const enableRes = await apiJson(srv.port, '/api/safety/allow-actions', 'POST', { allowActions: true });
  assert.equal(enableRes.status, 200);
  assert.equal(enableRes.data.allowActions, true);
  assert.equal(srv.safety.getConfig().allowActions, true);
  assert.equal(srv.safety.getConfig().rawReadOnly, true);

  const configPath = path.join(tmpHome, '.config', 'marchmellow', 'config.json');
  const savedAfterEnable = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(savedAfterEnable.allowActions, true);

  // Toggle allowActions: true -> false
  const disableRes = await apiJson(srv.port, '/api/safety/allow-actions', 'POST', { allowActions: false });
  assert.equal(disableRes.status, 200);
  assert.equal(disableRes.data.allowActions, false);
  assert.equal(srv.safety.getConfig().allowActions, false);

  const stateAfterDisable = await apiJson(srv.port, '/api/state');
  assert.equal(stateAfterDisable.data.allowActions, false);
  assert.equal(stateAfterDisable.data.rawReadOnly, true);

  const savedAfterDisable = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(savedAfterDisable.allowActions, false);

  // Toggle hypruseBackground: false -> true
  const bgRes = await apiJson(srv.port, '/api/hypruse/background', 'POST', { hypruseBackground: true });
  assert.equal(bgRes.status, 200);
  assert.equal(bgRes.data.hypruseBackground, true);

  const stateAfterBg = await apiJson(srv.port, '/api/state');
  assert.equal(stateAfterBg.data.hypruseBackground, true);
  assert.equal(stateAfterBg.data.hypruse.background, true);

  // Trigger a turn so brain is initialized & TTS is actively speaking, then interrupt
  const textRes = await apiJson(srv.port, '/api/live/text', 'POST', { text: 'Hello Marchmellow' });
  assert.equal(textRes.status, 200);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(srv.tts.speaking, true);

  const intRes = await apiJson(srv.port, '/api/brain/interrupt', 'POST');
  assert.equal(intRes.status, 200);
  assert.deepEqual(intRes.data, { ok: true });
  assert.equal(ttsAborted, true);
  assert.equal(srv.tts.speaking, false);
  assert.equal(mockBrain.abortedCount, 1);
});

test('POST /api/browser/connect: returns cleanly when autoLaunch is false and broadcasts error when offline', async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'marchmellow-proj-'));
  const tmpHome = mkdtempSync(path.join(os.tmpdir(), 'marchmellow-home-'));
  const offlineUrl = 'http://127.0.0.1:1/mcp';
  const cfgDir = path.join(tmpHome, '.config', 'marchmellow');
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({ browserosMcpUrl: offlineUrl }));

  const srv = await startServer({
    projectDir: tmpDir,
    homeOverride: tmpHome,
    portOverride: 0,
    skipInitialMcpProbe: true,
    brainFactory: () => makeMockBrain(),
    ttsFactory: (opts) =>
      createStreamingTts({
        ...opts,
        synthesizeImpl: async () => {},
      }),
  });

  const wsClient = await connectWs(srv.port);

  t.after(() => {
    wsClient.close();
    srv.close();
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(tmpHome, { recursive: true, force: true });
  });

  await wsClient.waitFor((m) => m.type === 'snapshot');

  const res = await apiJson(srv.port, '/api/browser/connect', 'POST', { autoLaunch: false });
  assert.equal(res.status, 200);
  assert.equal(res.data.ok, false);
  assert.ok(typeof res.data.error === 'string' && res.data.error.length > 0);

  const errEvent = await wsClient.waitFor((m) => m.type === 'error');
  assert.match(errEvent.message, /BrowserOS Neo connect failed/);
  assert.match(errEvent.message, /Open BrowserOS Neo -> MCP Connections -> Manual Setup and verify the URL in Settings\./);
  assert.ok(errEvent.message.includes(offlineUrl));
});
