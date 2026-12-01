import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBrowserClient } from '../src/browser.mjs';
import { createStdioMcpClient, createHypruseClient } from '../src/mcp-stdio.mjs';
import { createBrain } from '../src/brain.mjs';
import { createSafetyPolicy } from '../src/safety.mjs';
import { createToolRegistry, buildSystemPrompt } from '../src/tools.mjs';
import { createMemoryStore } from '../src/memory.mjs';
import { createSecondBrain } from '../src/secondbrain.mjs';
import { createSkillStore } from '../src/skills.mjs';
import { createHyprlandTools } from '../src/hyprland.mjs';

function writeMockStdioServer(dir, filename, { tools, onCallSource }) {
  const scriptPath = path.join(dir, filename);
  const src = `#!${process.execPath}
process.stdin.setEncoding('utf8');
let buf = '';
const tools = ${JSON.stringify(tools)};
function handleCall(name, args) {
${onCallSource}
}
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } },
      }) + '\\n');
    } else if (msg.method === 'tools/list') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { tools },
      }) + '\\n');
    } else if (msg.method === 'tools/call') {
      const result = handleCall(msg.params?.name, msg.params?.arguments ?? {});
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result,
      }) + '\\n');
    }
  }
});
`;
  fs.writeFileSync(scriptPath, src, { mode: 0o755 });
  fs.chmodSync(scriptPath, 0o755);
  return scriptPath;
}

const HYPRUSE_MOCK_TOOLS = [
  {
    name: 'ui',
    description: 'Inspect Hyprland UI tree',
    inputSchema: { type: 'object', properties: { app: { type: 'string' } } },
  },
  {
    name: 'marks',
    description: 'List UI marks',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'click_ui',
    description: 'Click a UI element by mark or selector',
    inputSchema: { type: 'object', properties: { mark: { type: 'string' }, app: { type: 'string' } } },
  },
  {
    name: 'screenshot',
    description: 'Capture a screenshot image',
    inputSchema: { type: 'object', properties: {} },
  },
];

const HYPRUSE_MOCK_CALL_SOURCE = `
  if (name === 'ui') {
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          tool: 'ui',
          hasBgEnv: Object.prototype.hasOwnProperty.call(process.env, 'HYPRUSE_BACKGROUND'),
          bgEnv: process.env.HYPRUSE_BACKGROUND ?? null,
          args,
        }),
      }],
    };
  }
  if (name === 'marks') {
    return { content: [{ type: 'text', text: 'marks: [A1, B2]' }] };
  }
  if (name === 'click_ui') {
    return { content: [{ type: 'text', text: 'clicked ' + (args.mark || 'default') }] };
  }
  if (name === 'screenshot') {
    return {
      content: [{
        type: 'image',
        data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        mimeType: 'image/png',
      }],
    };
  }
  return { isError: true, content: [{ type: 'text', text: 'Unknown tool: ' + name }] };
`;

test('createHypruseClient: HYPRUSE_BACKGROUND env toggle, tool discovery, image-only output, and asPiTools()', async (t) => {
  const prevBg = process.env.HYPRUSE_BACKGROUND;
  delete process.env.HYPRUSE_BACKGROUND;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-hypruse-mock-'));
  const mockBin = writeMockStdioServer(tmpDir, 'mock-hypruse.mjs', {
    tools: HYPRUSE_MOCK_TOOLS,
    onCallSource: HYPRUSE_MOCK_CALL_SOURCE,
  });

  let bgEnabled = true;
  const clientBgOn = createHypruseClient({
    getCommand: () => mockBin,
    getBackground: () => bgEnabled,
  });
  const clientBgOff = createHypruseClient({
    getCommand: () => mockBin,
    getBackground: () => false,
  });

  t.after(() => {
    clientBgOn.stop();
    clientBgOff.stop();
    if (prevBg !== undefined) process.env.HYPRUSE_BACKGROUND = prevBg;
    else delete process.env.HYPRUSE_BACKGROUND;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Background ON
  assert.equal(clientBgOn.status().background, true);
  const connOn = await clientBgOn.connect();
  assert.equal(connOn.ok, true);
  assert.deepEqual(connOn.tools, ['ui', 'marks', 'click_ui', 'screenshot']);

  const uiOn = await clientBgOn.callTool('ui', { app: 'files' });
  assert.equal(uiOn.ok, true);
  const uiOnData = JSON.parse(uiOn.output);
  assert.equal(uiOnData.hasBgEnv, true);
  assert.equal(uiOnData.bgEnv, '1');

  // Toggle status reflects live getter
  bgEnabled = false;
  assert.equal(clientBgOn.status().background, false);
  bgEnabled = true;
  assert.equal(clientBgOn.status().background, true);

  // Background OFF
  assert.equal(clientBgOff.status().background, false);
  const connOff = await clientBgOff.connect();
  assert.equal(connOff.ok, true);

  const uiOff = await clientBgOff.callTool('ui', {});
  assert.equal(uiOff.ok, true);
  const uiOffData = JSON.parse(uiOff.output);
  assert.equal(uiOffData.hasBgEnv, false);
  assert.equal(uiOffData.bgEnv, null);

  // Image-only response returns output '[image]' without dumping base64 into output text
  const shot = await clientBgOn.callTool('screenshot', {});
  assert.equal(shot.ok, true);
  assert.equal(shot.output, '[image]');
  assert.equal(shot.images?.length, 1);
  assert.equal(shot.images[0].mediaType, 'image/png');
  assert.doesNotMatch(shot.output, /iVBORw0KGgo/);

  // asPiTools() execution
  const piTools = clientBgOn.asPiTools();
  assert.deepEqual(
    piTools.map((tool) => tool.name),
    ['hypruse_ui', 'hypruse_marks', 'hypruse_click_ui', 'hypruse_screenshot'],
  );

  const marksTool = piTools.find((tool) => tool.name === 'hypruse_marks');
  const marksRes = await marksTool.execute('call-1', {});
  assert.equal(marksRes.isError, false);
  assert.equal(marksRes.content[0].type, 'text');
  assert.match(marksRes.content[0].text, /marks: \[A1, B2\]/);

  const clickTool = piTools.find((tool) => tool.name === 'hypruse_click_ui');
  const clickRes = await clickTool.execute('call-2', { mark: 'A1' });
  assert.equal(clickRes.isError, false);
  assert.match(clickRes.content[0].text, /clicked A1/);

  const shotTool = piTools.find((tool) => tool.name === 'hypruse_screenshot');
  const shotPiRes = await shotTool.execute('call-3', {});
  assert.equal(shotPiRes.isError, false);
  assert.equal(shotPiRes.content[0].type, 'text');
  assert.equal(shotPiRes.content[0].text, '[image]');
  assert.equal(shotPiRes.content[1].type, 'image');
  assert.equal(shotPiRes.content[1].mimeType, 'image/png');
});

test('browseros-neo MCP discovery over HTTP (createBrowserClient) and stdio (createStdioMcpClient), including asPiTools()', async (t) => {
  const browserTools = [
    { name: 'tabs', description: 'List open browser tabs', inputSchema: { type: 'object', properties: {} } },
    { name: 'snapshot', description: 'Capture DOM snapshot', inputSchema: { type: 'object', properties: { tabId: { type: 'string' } } } },
    { name: 'click', description: 'Click DOM element', inputSchema: { type: 'object', properties: { ref: { type: 'string' } } } },
  ];

  // 1. HTTP via createBrowserClient
  const fakeFetch = async (_url, opts) => {
    const req = JSON.parse(opts.body);
    if (req.method === 'notifications/initialized') {
      return { ok: true, status: 202, headers: new Headers(), text: async () => '' };
    }
    const result =
      req.method === 'initialize'
        ? { protocolVersion: '2025-03-26' }
        : req.method === 'tools/list'
          ? { tools: browserTools }
          : { content: [{ type: 'text', text: `http:${req.params.name}:${JSON.stringify(req.params.arguments)}` }] };
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json', 'mcp-session-id': 'sess-1' }),
      text: async () => JSON.stringify({ jsonrpc: '2.0', id: req.id, result }),
    };
  };

  const httpClient = createBrowserClient({
    getUrl: () => 'http://127.0.0.1:9100/mcp',
    fetchImpl: fakeFetch,
  });

  const httpConn = await httpClient.connect();
  assert.equal(httpConn.ok, true);
  assert.deepEqual(httpConn.tools, ['tabs', 'snapshot', 'click']);

  const httpPiTools = httpClient.asPiTools();
  assert.deepEqual(
    httpPiTools.map((tool) => tool.name),
    ['browser_tabs', 'browser_snapshot', 'browser_click'],
  );
  const snapTool = httpPiTools.find((tool) => tool.name === 'browser_snapshot');
  const snapRes = await snapTool.execute('b-1', { tabId: 'tab-7' });
  assert.equal(snapRes.isError, false);
  assert.match(snapRes.content[0].text, /http:snapshot:\{"tabId":"tab-7"\}/);

  // 2. Stdio via createStdioMcpClient with prefix browser_
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-browser-stdio-'));
  const mockBrowserBin = writeMockStdioServer(tmpDir, 'mock-browseros.mjs', {
    tools: browserTools,
    onCallSource: `
      return { content: [{ type: 'text', text: 'stdio:' + name + ':' + JSON.stringify(args) }] };
    `,
  });

  const stdioBrowser = createStdioMcpClient({
    name: 'browseros-neo',
    prefix: 'browser_',
    getCommand: () => mockBrowserBin,
  });

  t.after(() => {
    stdioBrowser.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const stdioConn = await stdioBrowser.connect();
  assert.equal(stdioConn.ok, true);
  assert.deepEqual(stdioConn.tools, ['tabs', 'snapshot', 'click']);

  const stdioPiTools = stdioBrowser.asPiTools();
  assert.deepEqual(
    stdioPiTools.map((tool) => tool.name),
    ['browser_tabs', 'browser_snapshot', 'browser_click'],
  );
  const clickTool = stdioPiTools.find((tool) => tool.name === 'browser_click');
  const clickRes = await clickTool.execute('b-2', { ref: 'btn-login' });
  assert.equal(clickRes.isError, false);
  assert.match(clickRes.content[0].text, /stdio:click:\{"ref":"btn-login"\}/);
});

test('graceful fallback when hypruse binary is missing (ENOENT) and browseros-neo HTTP endpoint fails', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-brain-fallback-'));
  const missingHypruse = createHypruseClient({
    getCommand: () => path.join(tmpDir, 'definitely-missing-hypruse-bin'),
    getBackground: () => false,
  });
  const offlineBrowser = createBrowserClient({
    getUrl: () => 'http://127.0.0.1:1/mcp',
    fetchImpl: async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:1');
    },
  });

  // Direct ENOENT check
  const directMissing = await missingHypruse.connect();
  assert.equal(directMissing.ok, false);
  assert.equal(directMissing.skipped, true);

  const safety = createSafetyPolicy({ allowActions: false, secondBrainDir: tmpDir });
  const brain = createBrain({
    brainProvider: 'google',
    brainModel: 'gemini-2.5-flash',
    brainApiKey: 'test-key',
    cwd: tmpDir,
    agentDir: path.join(tmpDir, 'pi-agent'),
    inMemory: true,
    safety,
    mcpClients: [missingHypruse, offlineBrowser],
  });

  t.after(() => {
    brain.dispose();
    missingHypruse.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await brain.init();
  const state = brain.getState();
  assert.equal(state.initialized, true);
  assert.equal(Array.isArray(state.mcp), true);
  assert.equal(state.mcp.length, 2);

  assert.equal(state.mcp[0].ok, false);
  assert.equal(state.mcp[0].skipped, true);
  assert.equal(state.mcp[0].toolCount, 0);
  assert.match(state.mcp[0].error, /not installed/i);

  assert.equal(state.mcp[1].ok, false);
  assert.equal(state.mcp[1].skipped, false);
  assert.equal(state.mcp[1].toolCount, 0);
  assert.match(state.mcp[1].error, /ECONNREFUSED/);
});

test('createBrain registers live mock hypruse_* tools and safety enforces HANDS_OFF and allowActions policies', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-brain-hypruse-'));
  const mockBin = writeMockStdioServer(tmpDir, 'mock-hypruse.mjs', {
    tools: HYPRUSE_MOCK_TOOLS,
    onCallSource: HYPRUSE_MOCK_CALL_SOURCE,
  });

  const hypruse = createHypruseClient({
    getCommand: () => mockBin,
    getBackground: () => true,
  });
  const safety = createSafetyPolicy({ allowActions: false, secondBrainDir: tmpDir });
  const initialCustomTools = [
    {
      name: 'custom_ping',
      label: 'custom_ping',
      description: 'Ping',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ content: [{ type: 'text', text: 'pong' }], details: {} }),
    },
  ];

  const brain = createBrain({
    brainProvider: 'google',
    brainModel: 'gemini-2.5-flash',
    brainApiKey: 'test-key',
    cwd: tmpDir,
    agentDir: path.join(tmpDir, 'pi-agent'),
    inMemory: true,
    safety,
    customTools: initialCustomTools,
    mcpClients: [hypruse],
  });

  t.after(() => {
    brain.dispose();
    hypruse.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await brain.init();

  // Verify customTools was not mutated
  assert.equal(initialCustomTools.length, 1);

  // Verify hypruse_* tools are registered on the Pi session
  const registeredNames = brain.session.getAllTools().map((tool) => tool.name);
  assert.ok(registeredNames.includes('custom_ping'));
  assert.ok(registeredNames.includes('hypruse_ui'));
  assert.ok(registeredNames.includes('hypruse_marks'));
  assert.ok(registeredNames.includes('hypruse_click_ui'));

  const state = brain.getState();
  assert.equal(state.mcp.length, 1);
  assert.equal(state.mcp[0].ok, true);
  assert.equal(state.mcp[0].skipped, false);
  assert.equal(state.mcp[0].toolCount, 4);
  assert.equal(state.mcp[0].status.background, true);

  // Safety checks: HANDS_OFF targets hard-blocked regardless of allowActions
  const block1Password = safety.evaluateToolCall({
    toolName: 'hypruse_click_ui',
    args: { app: '1password', mark: 'A1' },
  });
  assert.equal(block1Password.decision, 'block');

  const blockGhostty = safety.evaluateToolCall({
    toolName: 'hypruse_click_ui',
    args: { app: 'ghostty', mark: 'B2' },
  });
  assert.equal(blockGhostty.decision, 'block');

  // Read-only hypruse inspection allowed even with allowActions: false
  assert.equal(
    safety.evaluateToolCall({ toolName: 'hypruse_ui', args: { app: 'files' } }).decision,
    'allow',
  );
  assert.equal(
    safety.evaluateToolCall({ toolName: 'hypruse_marks', args: {} }).decision,
    'allow',
  );

  // Mutating hypruse_click_ui blocked when allowActions: false
  const blockedWhenOff = safety.evaluateToolCall({
    toolName: 'hypruse_click_ui',
    args: { app: 'files', mark: 'A1' },
  });
  assert.equal(blockedWhenOff.decision, 'block');

  // Mutating hypruse_click_ui requires approval when allowActions: true
  safety.setAllowActions(true);
  const approveWhenOn = safety.evaluateToolCall({
    toolName: 'hypruse_click_ui',
    args: { app: 'files', mark: 'A1' },
  });
  assert.equal(approveWhenOn.decision, 'approve');

  // HANDS_OFF still blocked even when allowActions: true
  assert.equal(
    safety.evaluateToolCall({ toolName: 'hypruse_click_ui', args: { app: '1password', mark: 'A1' } }).decision,
    'block',
  );
  assert.equal(
    safety.evaluateToolCall({ toolName: 'hypruse_click_ui', args: { app: 'ghostty', mark: 'B2' } }).decision,
    'block',
  );
});

test('buildSystemPrompt includes strict BrowserOS Neo, hypruse, and safety.mjs routing rules + registry asPiTools & fullscreen_window fix', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-prompt-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const memory = createMemoryStore({ memoryFile: path.join(tmpDir, 'memory.json') });
  const secondBrain = createSecondBrain(() => '');
  const skills = createSkillStore({ ownSkillsDir: path.join(tmpDir, 'Skills') });

  let lastFullscreenCall = null;
  const hyprland = {
    ...createHyprlandTools({ exec: async () => ({ ok: true, stdout: '[]', stderr: '' }) }),
    fullscreenWindow: async (query, mode) => {
      lastFullscreenCall = { query, mode };
      return { ok: true, query, mode };
    },
  };

  const mockBrowser = {
    status: () => ({ connected: true, toolCount: 3, tools: ['tabs', 'snapshot', 'click'] }),
    asTools: () => [],
    asPiTools: () => [
      {
        name: 'browser_snapshot',
        label: 'BrowserOS Neo: snapshot',
        description: 'DOM snapshot',
        parameters: { type: 'object', properties: {} },
        execute: async () => ({ content: [{ type: 'text', text: 'dom' }], details: {} }),
      },
    ],
  };

  const mockHypruseBgOn = {
    status: () => ({ connected: true, toolCount: 3, tools: ['ui', 'marks', 'click_ui'], background: true }),
    asTools: () => [],
    asPiTools: () => [
      {
        name: 'hypruse_ui',
        label: 'hypruse: ui',
        description: 'UI tree',
        parameters: { type: 'object', properties: {} },
        execute: async () => ({ content: [{ type: 'text', text: 'tree' }], details: {} }),
      },
    ],
  };

  const promptBgOn = buildSystemPrompt({
    memory,
    secondBrain,
    skills,
    browser: mockBrowser,
    hypruse: mockHypruseBgOn,
  });

  // Web / Browser routing rule
  assert.match(promptBgOn, /BrowserOS Neo/i);
  assert.match(promptBgOn, /browser_\*/);
  assert.match(promptBgOn, /NEVER guess screen coordinates/i);

  // Desktop / Hyprland routing rule + workspaces 90–99 when background: true
  assert.match(promptBgOn, /hypruse/i);
  assert.match(promptBgOn, /ui,\s*marks,\s*click_ui/);
  assert.match(promptBgOn, /90[–-]99/);

  // Safety enforcement notice
  assert.match(promptBgOn, /src\/safety\.mjs/);
  assert.match(promptBgOn, /_raw\//);
  assert.match(promptBgOn, /HANDS_OFF/);

  // When background: false, workspaces 90-99 note is omitted
  const promptBgOff = buildSystemPrompt({
    memory,
    secondBrain,
    skills,
    browser: mockBrowser,
    hypruse: { status: () => ({ connected: true, toolCount: 3, background: false }) },
  });
  assert.doesNotMatch(promptBgOff, /90[–-]99/);

  // Tool registry asPiTools() + fullscreen_window({ mode: 'maximized' }) fix
  const registry = createToolRegistry({
    memory,
    secondBrain,
    skills,
    hyprland,
    browser: mockBrowser,
    hypruse: mockHypruseBgOn,
  });

  const piTools = registry.asPiTools();
  const piNames = piTools.map((tool) => tool.name);
  assert.ok(piNames.includes('remember'));
  assert.ok(piNames.includes('fullscreen_window'));
  assert.ok(piNames.includes('browser_snapshot'));
  assert.ok(piNames.includes('hypruse_ui'));

  const fsTool = piTools.find((tool) => tool.name === 'fullscreen_window');
  const fsRes = await fsTool.execute('fs-1', { mode: 'maximized' });
  assert.equal(fsRes.isError, false);
  assert.deepEqual(lastFullscreenCall, { query: '', mode: 'maximized' });

  await fsTool.execute('fs-2', { app: 'chrome', mode: 'fullscreen' });
  assert.deepEqual(lastFullscreenCall, { query: 'chrome', mode: 'fullscreen' });
});
