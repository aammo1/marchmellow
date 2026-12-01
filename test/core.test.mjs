import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMemoryStore, parseDue, parseRepeat } from '../src/memory.mjs';
import { createAutoExtractor } from '../src/extractor.mjs';
import { createSecondBrain, initSecondBrain } from '../src/secondbrain.mjs';
import { createSkillStore } from '../src/skills.mjs';
import { createBrowserClient } from '../src/browser.mjs';
import { createStdioMcpClient } from '../src/mcp-stdio.mjs';
import { createHyprlandTools } from '../src/hyprland.mjs';
import { createToolRegistry, buildSystemPrompt } from '../src/tools.mjs';
import { createSafetyPolicy } from '../src/safety.mjs';
import { createStreamingTts } from '../src/audio.mjs';
import { canonicalCallKey, createLoopGuard } from '../src/live.mjs';

test('atomic memory.json: facts, smart pickFacts, repeating commitments, and due reminders', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-mem-'));
  const memFile = path.join(dir, 'memory.json');
  const store = createMemoryStore({ memoryFile: memFile });

  const r1 = store.addFact('Prefers Ghostty terminal on Omarchy', { category: 'preference', tags: ['omarchy'] });
  assert.equal(r1.saved, true);
  assert.equal(store.searchFacts('ghostty').length, 1);
  assert.ok(fs.existsSync(memFile));

  // Deduplication
  const dup = store.addFact('prefers ghostty terminal on omarchy!');
  assert.equal(dup.updated, true);
  assert.equal(store.listFacts().length, 1);

  // Due & repeat parsing
  const now = Date.now();
  assert.ok(parseDue('in 10m', now) > now);
  assert.equal(parseRepeat('weekdays').spec, 'weekdays');

  const c1 = store.addCommitment({ text: 'Standup', due: now - 1000, kind: 'reminder', repeat: 'daily' });
  assert.equal(c1.added, true);
  const due = store.takeDueReminders(now);
  assert.equal(due.length, 1);
  // Repeating reminder advances into the future instead of closing
  const open = store.listCommitments({ status: 'open' });
  assert.equal(open.length, 1);
  assert.ok(open[0].due > now);

  assert.match(store.promptContext('ghostty'), /Prefers Ghostty terminal/);
  assert.equal(store.forgetFact(r1.fact.id).removed, 1);
});

test('automatic background fact extractor saves new facts and skips duplicates', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-ext-'));
  const memory = createMemoryStore({ memoryFile: path.join(dir, 'memory.json') });
  const extractor = createAutoExtractor({
    memory,
    generateImpl: async () => JSON.stringify([{ text: 'Uses Omarchy with Hyprland', category: 'workflow' }]),
  });

  const first = await extractor.extractFromTurn({
    userText: 'I always run Omarchy with Hyprland on my laptop.',
    assistantText: 'Got it.',
  });
  assert.equal(first.saved.length, 1);
  assert.equal(first.saved[0].source, 'auto');

  const second = await extractor.extractFromTurn({
    userText: 'I always run Omarchy with Hyprland on my laptop.',
    assistantText: 'Got it.',
  });
  assert.equal(second.saved.length, 0);
});

test('4-pillar Second Brain + Skills engine (read-only brain skills vs writable personal skills)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-home-'));
  const root = path.join(home, 'tal7a marchmelowOS');
  const vault = initSecondBrain(root, home);
  assert.ok(vault.root);
  assert.ok(vault.skills);

  const brain = createSecondBrain(() => vault.root, home);
  const w1 = brain.write('_context/omarchy.md', '# Omarchy\nHyprland scratchpad notes.');
  assert.equal(w1.ok, true);
  assert.equal(brain.write('_raw/proof.md', 'no').ok, false);

  // Add a read-only skill in Second Brain .agents/skills/
  const brainSkillDir = path.join(vault.skills, 'daily-review');
  fs.mkdirSync(brainSkillDir, { recursive: true });
  fs.writeFileSync(
    path.join(brainSkillDir, 'SKILL.md'),
    '---\nname: "Daily Review"\ndescription: "Review open tasks and notes"\n---\n\n1. Check tasks\n2. Check index\n',
  );

  const ownSkillsDir = path.join(home, 'marchmellow', 'Skills');
  const skills = createSkillStore({ ownSkillsDir, getBrainSkillsDir: () => brain.skillsDir() });
  const saved = skills.saveSkill({ name: 'Quick Note', description: 'Capture a quick note', steps: 'Write to _context/inbox.md' });
  assert.equal(saved.ok, true);

  const listed = skills.listSkills();
  assert.equal(listed.length, 2);
  assert.equal(skills.readSkill('daily-review').readonly, true);
  assert.equal(skills.deleteSkill('daily-review').ok, false);
  assert.match(skills.promptIndex(), /daily-review/);
  assert.match(brain.promptContext(), /AGENTS\.md/);
  assert.match(brain.promptContext(), /_context\/index\.md/);
});

test('Hypruse stdio MCP client discovers and calls tools over JSON-RPC stdio', async () => {
  const mockScript = `
    process.stdin.setEncoding('utf8');
    let buf = '';
    process.stdin.on('data', (c) => {
      buf += c;
      let nl;
      while ((nl = buf.indexOf('\\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26' } }) + '\\n');
        } else if (msg.method === 'tools/list') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'desktop', description: 'Snapshot Hyprland tree', inputSchema: { type: 'object', properties: {} } }] } }) + '\\n');
        } else if (msg.method === 'tools/call') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'Workspace 1: Ghostty' }] } }) + '\\n');
        }
      }
    });
  `;
  const client = createStdioMcpClient({
    name: 'hypruse',
    prefix: 'hypruse_',
    getCommand: () => process.execPath,
    args: ['-e', mockScript],
  });
  const conn = await client.connect();
  assert.equal(conn.ok, true);
  assert.equal(conn.count, 1);
  assert.equal(client.asTools()[0].slow, false);
  const res = await client.callTool('desktop', {});
  assert.equal(res.ok, true);
  assert.match(res.output, /Ghostty/);
  client.stop();
});

test('BrowserOS Neo MCP + unified registry declarations', async () => {
  const fakeFetch = async (_url, opts) => {
    const req = JSON.parse(opts.body);
    const result =
      req.method === 'initialize'
        ? { protocolVersion: '2025-03-26' }
        : req.method === 'tools/list'
          ? { tools: [{ name: 'tabs', description: 'List tabs', inputSchema: { type: 'object', properties: {} } }] }
          : { content: [{ type: 'text', text: 'Tab 1: GitHub' }] };
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({ jsonrpc: '2.0', id: req.id, result }),
    };
  };
  const browser = createBrowserClient({ getUrl: () => 'http://127.0.0.1:9100/mcp', fetchImpl: fakeFetch });
  await browser.connect();
  assert.equal(browser.asTools()[0].slow, false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-reg-'));
  const memory = createMemoryStore({ memoryFile: path.join(dir, 'memory.json') });
  const secondBrain = createSecondBrain(() => '');
  const skills = createSkillStore({ ownSkillsDir: path.join(dir, 'Skills') });
  const hyprland = createHyprlandTools({ exec: async () => ({ ok: true, stdout: '[]', stderr: '' }) });
  assert.equal((await hyprland.runShell('rm -rf /')).ok, false);

  const registry = createToolRegistry({ memory, secondBrain, skills, hyprland, browser });
  const names = registry.declarations()[0].functionDeclarations.map((d) => d.name);
  assert.ok(names.includes('remember'));
  assert.ok(names.includes('add_commitment'));
  assert.ok(names.includes('use_skill'));
  assert.ok(names.includes('browser_tabs'));

  const sys = buildSystemPrompt({ memory, secondBrain, skills, browser });
  assert.match(sys, /BrowserOS Neo is CONNECTED/);
  assert.match(sys, /NEVER invent fake APIs like browser\.open\(\) inside browser_run/);
  assert.match(sys, /browser_tabs/);
  assert.match(sys, /browser_navigate/);
  assert.match(sys, /browser_snapshot/);
  assert.match(sys, /browser_act/);
  assert.match(sys, /browser_read/);

  const offlineSys = buildSystemPrompt({
    memory,
    secondBrain,
    skills,
    browser: { status: () => ({ connected: false, toolCount: 0 }) },
  });
  assert.match(offlineSys, /BrowserOS Neo is currently offline/);
  assert.ok(offlineSys.includes('open_app_or_url({"target": "browseros-neo"})'));
});

test('createBrowserClient.callTool reconnects and retries ONCE on HTTP 404 Session not found', async () => {
  let initCount = 0;
  let toolCallCount = 0;
  const seenSessionIds = [];
  const fakeFetch = async (_url, opts) => {
    const req = JSON.parse(opts.body);
    if (req.method === 'initialize') {
      initCount += 1;
      const newSid = `sess-${initCount}`;
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json', 'mcp-session-id': newSid }),
        text: async () => JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2025-03-26' } }),
      };
    }
    if (req.method === 'notifications/initialized') {
      return {
        ok: true,
        status: 202,
        headers: new Headers(),
        text: async () => '',
      };
    }
    if (req.method === 'tools/list') {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () =>
          JSON.stringify({
            jsonrpc: '2.0',
            id: req.id,
            result: { tools: [{ name: 'tabs', description: 'List tabs', inputSchema: { type: 'object', properties: {} } }] },
          }),
      };
    }
    if (req.method === 'tools/call') {
      toolCallCount += 1;
      seenSessionIds.push(opts.headers['mcp-session-id']);
      if (toolCallCount === 1) {
        return {
          ok: false,
          status: 404,
          headers: new Headers({ 'content-type': 'text/plain' }),
          text: async () => 'Session not found',
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () =>
          JSON.stringify({
            jsonrpc: '2.0',
            id: req.id,
            result: { content: [{ type: 'text', text: 'Tab 1: Recovered' }] },
          }),
      };
    }
    throw new Error(`Unexpected method: ${req.method}`);
  };

  const browser = createBrowserClient({ getUrl: () => 'http://127.0.0.1:9100/mcp', fetchImpl: fakeFetch });
  await browser.connect();
  assert.equal(initCount, 1);

  const res = await browser.callTool('tabs', { action: 'list' });
  assert.equal(res.ok, true);
  assert.equal(res.output, 'Tab 1: Recovered');
  assert.equal(initCount, 2);
  assert.equal(toolCallCount, 2);
  assert.deepEqual(seenSessionIds, ['sess-1', 'sess-2']);
});

test('switch_workspace accepts target and numeric workspace', async () => {
  const calls = [];
  const hyprland = createHyprlandTools({
    exec: async (bin, args) => {
      calls.push([bin, args]);
      return { ok: true, stdout: 'ok', stderr: '' };
    },
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-ws-'));
  const registry = createToolRegistry({
    memory: createMemoryStore({ memoryFile: path.join(dir, 'memory.json') }),
    secondBrain: createSecondBrain(() => ''),
    skills: createSkillStore({ ownSkillsDir: path.join(dir, 'Skills') }),
    hyprland,
  });

  const r1 = await registry.execute('switch_workspace', { target: '5' });
  assert.equal(r1.ok, true);
  assert.match(calls[0][1][1], /workspace = "5"/);

  const r2 = await registry.execute('switch_workspace', { workspace: 5 });
  assert.equal(r2.ok, true);
  assert.match(calls[1][1][1], /workspace = "5"/);
});

test('open_app_or_url resolves browser-neo, browser-os-neo, kcalc, qalc via APP_ALIASES', async () => {
  const availableBins = new Set(['browseros-neo', 'omacalc']);
  const launched = [];
  const hyprland = createHyprlandTools({
    exec: async (bin, args) => {
      if (bin === 'bash' && args[0] === '-lc') {
        const m = /command -v "([^"]+)"/.exec(args[1]);
        if (m && availableBins.has(m[1])) return { ok: true, stdout: `/usr/bin/${m[1]}`, stderr: '' };
        return { ok: false, stdout: '', stderr: '' };
      }
      return { ok: true, stdout: '', stderr: '' };
    },
    launch: async (cmd) => {
      launched.push(cmd);
      return { ok: true, launched: cmd };
    },
    findDesktop: () => null,
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-alias-'));
  const registry = createToolRegistry({
    memory: createMemoryStore({ memoryFile: path.join(dir, 'memory.json') }),
    secondBrain: createSecondBrain(() => ''),
    skills: createSkillStore({ ownSkillsDir: path.join(dir, 'Skills') }),
    hyprland,
  });

  for (const alias of ['browser-neo', 'browser-os-neo']) {
    const res = await registry.execute('open_app_or_url', { target: alias });
    assert.equal(res.ok, true);
    assert.equal(res.launched, 'browseros-neo');
  }

  for (const alias of ['kcalc', 'qalc']) {
    const res = await registry.execute('open_app_or_url', { target: alias });
    assert.equal(res.ok, true);
    assert.equal(res.launched, 'omacalc');
  }

  assert.deepEqual(launched, ['browseros-neo', 'browseros-neo', 'omacalc', 'omacalc']);
});

test('closeWindow uses hyprctl eval directly and falls back to hyprctl dispatch closewindow only when eval fails', async () => {
  const windowJson = JSON.stringify([
    { address: '0xdeadbeef', class: 'omacalc', title: 'Calculator', workspace: { id: 2, name: '2' }, focusHistoryID: 1 },
  ]);

  // 1. Hyprland Lua succeeds: calls eval directly, no 0ms re-check, no classic dispatch fallback
  const okCalls = [];
  const hyprlandOk = createHyprlandTools({
    exec: async (bin, args) => {
      okCalls.push([bin, args]);
      if (bin === 'hyprctl' && args[0] === 'clients') {
        return { ok: true, stdout: windowJson, stderr: '' };
      }
      return { ok: true, stdout: 'ok', stderr: '' };
    },
  });

  const okRes = await hyprlandOk.closeWindow('omacalc');
  assert.equal(okRes.ok, true);
  assert.equal(okRes.closed.address, '0xdeadbeef');
  assert.equal(okCalls.filter(([b, a]) => b === 'hyprctl' && a[0] === 'clients').length, 1);
  assert.ok(okCalls.some(([b, a]) => b === 'hyprctl' && a[0] === 'eval' && a[1] === 'hl.dispatch(hl.dsp.window.close({ window = "address:0xdeadbeef" }))'));
  assert.equal(okCalls.some(([b, a]) => b === 'hyprctl' && a[0] === 'dispatch'), false);

  // 2. Hyprland Lua fails: falls back to classic hyprctl dispatch closewindow
  const fallbackCalls = [];
  const hyprlandFallback = createHyprlandTools({
    exec: async (bin, args) => {
      fallbackCalls.push([bin, args]);
      if (bin === 'hyprctl' && args[0] === 'clients') {
        return { ok: true, stdout: windowJson, stderr: '' };
      }
      if (bin === 'hyprctl' && args[0] === 'eval') {
        return { ok: false, stdout: '', stderr: 'unknown request', error: 'eval failed' };
      }
      return { ok: true, stdout: 'ok', stderr: '' };
    },
  });

  const fbRes = await hyprlandFallback.closeWindow('omacalc');
  assert.equal(fbRes.ok, true);
  assert.equal(fbRes.closed.address, '0xdeadbeef');
  assert.ok(fallbackCalls.some(([b, a]) => b === 'hyprctl' && a[0] === 'eval' && a[1] === 'hl.dispatch(hl.dsp.window.close({ window = "address:0xdeadbeef" }))'));
  assert.ok(fallbackCalls.some(([b, a]) => b === 'hyprctl' && a[0] === 'dispatch' && a[1] === 'closewindow' && a[2] === 'address:0xdeadbeef'));
});

test('see_screen captures compact JPEG, pushes image to ctx, strips images from return value, and is allowed read-only in safety policy', async () => {
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  const hyprland = createHyprlandTools({
    execBuffer: async (bin, args) => {
      assert.equal(bin, 'grim');
      assert.deepEqual(args, ['-t', 'jpeg', '-q', '65', '-']);
      return { ok: true, buffer: fakeJpeg };
    },
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-screen-'));
  const registry = createToolRegistry({
    memory: createMemoryStore({ memoryFile: path.join(dir, 'memory.json') }),
    secondBrain: createSecondBrain(() => ''),
    skills: createSkillStore({ ownSkillsDir: path.join(dir, 'Skills') }),
    hyprland,
  });

  const pushed = [];
  const res = await registry.execute('see_screen', {}, {
    pushImage: (data, mediaType) => pushed.push({ data, mediaType }),
  });
  assert.equal(res.ok, true);
  assert.equal(res.output, 'Captured current screen image. Describe what you see.');
  assert.equal('images' in res, false);
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].mediaType, 'image/jpeg');
  assert.equal(pushed[0].data, fakeJpeg.toString('base64'));

  const safety = createSafetyPolicy({ allowActions: false });
  const verdict = safety.evaluateToolCall({ toolName: 'see_screen', args: {} });
  assert.equal(verdict.decision, 'allow');
});

test('createStreamingTts silently skips synthesis without onError when ttsModel is empty', async () => {
  const errors = [];
  const tts = createStreamingTts({
    getTtsModel: () => '',
    onError: (msg) => errors.push(msg),
  });
  tts.enqueue('Hello there.');
  await tts.whenIdle();
  assert.deepEqual(errors, []);
});

test('typeText calls wtype safely, presses Return when requested, and focuses target window', async () => {
  const windowJson = JSON.stringify([
    { address: '0xcalc123', class: 'omacalc', title: 'Calculator', workspace: { id: 1, name: '1' }, focusHistoryID: 1 },
  ]);
  const calls = [];
  const hyprland = createHyprlandTools({
    exec: async (bin, args) => {
      calls.push([bin, args]);
      if (bin === 'hyprctl' && args[0] === 'clients') {
        return { ok: true, stdout: windowJson, stderr: '' };
      }
      return { ok: true, stdout: 'ok', stderr: '' };
    },
  });

  // Basic typeText without window or pressEnter
  const r1 = await hyprland.typeText('54');
  assert.deepEqual(r1, { ok: true, typed: '54', pressEnter: false });
  assert.deepEqual(calls, [['wtype', ['--', '54']]]);

  // typeText with window + pressEnter: true
  calls.length = 0;
  const r2 = await hyprland.typeText('54', { window: 'omacalc', pressEnter: true });
  assert.deepEqual(r2, { ok: true, typed: '54', pressEnter: true });
  assert.deepEqual(calls[0], ['hyprctl', ['clients', '-j']]);
  assert.equal(calls[1][0], 'hyprctl');
  assert.equal(calls[1][1][0], 'eval');
  assert.deepEqual(calls[2], ['wtype', ['--', '54']]);
  assert.deepEqual(calls[3], ['wtype', ['-k', 'Return']]);

  // typeText returns error when target window is not found
  calls.length = 0;
  const r3 = await hyprland.typeText('54', { window: 'nonexistent' });
  assert.equal(r3.ok, false);
  assert.equal(calls.some(([b]) => b === 'wtype'), false);
});

test('pressKey normalizes keys and modifiers into exact safe wtype argv arrays', async () => {
  const calls = [];
  const hyprland = createHyprlandTools({
    exec: async (bin, args) => {
      calls.push([bin, args]);
      return { ok: true, stdout: 'ok', stderr: '' };
    },
  });

  const r1 = await hyprland.pressKey('ctrl+c');
  assert.deepEqual(r1, { ok: true, key: 'c', modifiers: ['ctrl'] });
  assert.deepEqual(calls[0], ['wtype', ['-M', 'ctrl', 'c', '-m', 'ctrl']]);

  const r2 = await hyprland.pressKey('enter');
  assert.deepEqual(r2, { ok: true, key: 'Return', modifiers: [] });
  assert.deepEqual(calls[1], ['wtype', ['-k', 'Return']]);

  const r3 = await hyprland.pressKey('alt+f4');
  assert.deepEqual(r3, { ok: true, key: 'F4', modifiers: ['alt'] });
  assert.deepEqual(calls[2], ['wtype', ['-M', 'alt', '-k', 'F4', '-m', 'alt']]);

  const r4 = await hyprland.pressKey('t', { modifiers: ['control', 'shift'] });
  assert.deepEqual(r4, { ok: true, key: 't', modifiers: ['ctrl', 'shift'] });
  assert.deepEqual(calls[3], ['wtype', ['-M', 'ctrl', '-M', 'shift', 't', '-m', 'ctrl', '-m', 'shift']]);
});

test('safety policy blocks type_text/press_key on HANDS_OFF apps and enforces allowActions', () => {
  const readOnly = createSafetyPolicy({ allowActions: false, skipAllow: false });
  assert.equal(
    readOnly.evaluateToolCall({ toolName: 'type_text', args: { text: '54', window: 'omacalc' } }).decision,
    'block',
  );
  assert.equal(
    readOnly.evaluateToolCall({ toolName: 'press_key', args: { key: 'enter' } }).decision,
    'block',
  );

  const gated = createSafetyPolicy({ allowActions: true, skipAllow: false });
  assert.equal(
    gated.evaluateToolCall({ toolName: 'type_text', args: { text: 'secret', window: '1password' } }).decision,
    'block',
  );
  assert.equal(
    gated.evaluateToolCall({ toolName: 'type_text', args: { text: 'rm -rf', window: 'ghostty' } }).decision,
    'block',
  );
  assert.equal(
    gated.evaluateToolCall({ toolName: 'press_key', args: { key: 'ctrl+c', app: 'ghostty' } }).decision,
    'block',
  );
  assert.equal(
    gated.evaluateToolCall({ toolName: 'type_text', args: { text: '54', window: 'omacalc' } }).decision,
    'approve',
  );
  assert.equal(
    gated.evaluateToolCall({ toolName: 'press_key', args: { key: 'enter', window: 'omacalc' } }).decision,
    'approve',
  );

  const autoAllow = createSafetyPolicy({ allowActions: true, skipAllow: true });
  assert.equal(
    autoAllow.evaluateToolCall({ toolName: 'type_text', args: { text: 'secret', window: '1password' } }).decision,
    'block',
  );
  assert.equal(
    autoAllow.evaluateToolCall({ toolName: 'type_text', args: { text: '54', window: 'omacalc' } }).decision,
    'allow',
  );
});

test('press_key accepts plural keys string/array and buildSystemPrompt includes explicit see_screen instruction', async () => {
  const calls = [];
  const hyprland = createHyprlandTools({
    exec: async (bin, args) => {
      calls.push([bin, args]);
      return { ok: true, stdout: 'ok', stderr: '' };
    },
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-keys-'));
  const memory = createMemoryStore({ memoryFile: path.join(dir, 'memory.json') });
  const secondBrain = createSecondBrain(() => '');
  const skills = createSkillStore({ ownSkillsDir: path.join(dir, 'Skills') });
  const registry = createToolRegistry({ memory, secondBrain, skills, hyprland });

  const r1 = await registry.execute('press_key', { keys: 'Escape' });
  assert.deepEqual(r1, { ok: true, key: 'Escape', modifiers: [] });
  assert.deepEqual(calls[0], ['wtype', ['-k', 'Escape']]);

  const r2 = await registry.execute('press_key', { keys: ['ctrl', 'c'] });
  assert.deepEqual(r2, { ok: true, key: 'c', modifiers: ['ctrl'] });
  assert.deepEqual(calls[1], ['wtype', ['-M', 'ctrl', 'c', '-m', 'ctrl']]);

  const sys = buildSystemPrompt({ memory, secondBrain, skills });
  assert.ok(
    sys.includes(
      'When the user asks what is on the screen or asks you to look at/see the screen, ALWAYS call see_screen immediately before answering — never say you cannot see the screen.',
    ),
  );
});

test('canonicalCallKey and createLoopGuard block duplicate tool calls within 15s and reset properly', () => {
  const k1 = canonicalCallKey('hypruse_click_ui', { name: 'ritual', then: 'screenshot' });
  const k2 = canonicalCallKey('hypruse_click_ui', { then: 'screenshot', name: 'ritual' });
  assert.equal(k1, k2);

  // Recursively sorts nested objects too
  const n1 = canonicalCallKey('hypruse_desktop', { opts: { b: 2, a: 1 }, mode: 'full' });
  const n2 = canonicalCallKey('hypruse_desktop', { mode: 'full', opts: { a: 1, b: 2 } });
  assert.equal(n1, n2);

  let clock = 1_000;
  const guard = createLoopGuard({ maxRepeats: 2, windowMs: 15_000, now: () => clock });

  // Calls #1 and #2 allowed (even with reordered keys)
  assert.equal(guard.check('hypruse_click_ui', { name: 'ritual', then: 'screenshot' }).allowed, true);
  clock += 1_000;
  assert.equal(guard.check('hypruse_click_ui', { then: 'screenshot', name: 'ritual' }).allowed, true);

  // Call #3 within 15s blocked
  clock += 1_000;
  assert.equal(guard.check('hypruse_click_ui', { name: 'ritual', then: 'screenshot' }).allowed, false);

  // Reset allows calls again immediately
  guard.reset();
  assert.equal(guard.check('hypruse_click_ui', { name: 'ritual', then: 'screenshot' }).allowed, true);
  assert.equal(guard.check('hypruse_click_ui', { then: 'screenshot', name: 'ritual' }).allowed, true);
  assert.equal(guard.check('hypruse_click_ui', { name: 'ritual', then: 'screenshot' }).allowed, false);

  // Expiring 15s window allows calls again
  clock += 15_000;
  assert.equal(guard.check('hypruse_click_ui', { name: 'ritual', then: 'screenshot' }).allowed, true);
});
