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
});
