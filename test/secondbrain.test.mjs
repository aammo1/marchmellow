import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createSecondBrain,
  initSecondBrain,
  MAX_RULES_CHARS,
  MAX_INDEX_CHARS,
} from '../src/secondbrain.mjs';
import { createSafetyPolicy } from '../src/safety.mjs';
import { createMemoryStore } from '../src/memory.mjs';
import { createAutoExtractor } from '../src/extractor.mjs';

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('4-folder Second Brain layout and promptContext() caps', (t) => {
  const home = makeTempDir(t, 'mm-sb-home-');
  const root = path.join(home, 'second-brain');
  const vault = initSecondBrain(root, home);

  assert.ok(fs.existsSync(path.join(vault.root, 'AGENTS.md')));
  assert.ok(fs.existsSync(path.join(vault.root, '_context', 'index.md')));
  assert.ok(fs.existsSync(path.join(vault.root, '_raw')));
  assert.ok(fs.existsSync(path.join(vault.root, '_research')));
  assert.ok(fs.existsSync(path.join(vault.root, 'projects', 'index.md')));

  // Write oversized AGENTS.md, _context/index.md, and projects/index.md to verify caps.
  const bigRules = 'R'.repeat(MAX_RULES_CHARS + 500) + 'RULES_TAIL_MARKER';
  const bigContextIndex = 'C'.repeat(MAX_INDEX_CHARS + 400) + 'CTX_TAIL_MARKER';
  const bigProjectsIndex = 'P'.repeat(MAX_INDEX_CHARS + 400) + 'PROJ_TAIL_MARKER';

  fs.writeFileSync(path.join(vault.root, 'AGENTS.md'), bigRules, 'utf8');
  fs.writeFileSync(path.join(vault.root, '_context', 'index.md'), bigContextIndex, 'utf8');
  fs.writeFileSync(path.join(vault.root, 'projects', 'index.md'), bigProjectsIndex, 'utf8');

  const brain = createSecondBrain(() => vault.root, home);
  const ctx = brain.promptContext();

  // Workflow guidance
  assert.match(ctx, /4-folder workflow/i);
  assert.match(ctx, /_context\/index\.md/);
  assert.match(ctx, /_raw\/.*read-only/i);
  assert.match(ctx, /_research\/.*agent outputs/i);

  // Auto-loaded files present and strictly capped
  assert.match(ctx, /### AGENTS\.md/);
  assert.match(ctx, /### _context\/index\.md/);
  assert.match(ctx, /### projects\/index\.md/);
  assert.ok(!ctx.includes('RULES_TAIL_MARKER'), 'AGENTS.md should be capped at MAX_RULES_CHARS');
  assert.ok(!ctx.includes('CTX_TAIL_MARKER'), '_context/index.md should be capped at MAX_INDEX_CHARS');
  assert.ok(!ctx.includes('PROJ_TAIL_MARKER'), 'projects/index.md should be capped at MAX_INDEX_CHARS');

  // Verify exact section body lengths do not exceed caps
  const rulesSection = ctx.split('### AGENTS.md\n')[1].split('\n\n### ')[0];
  assert.equal(rulesSection.length, MAX_RULES_CHARS);

  const ctxSection = ctx.split('### _context/index.md\n')[1].split('\n\n### ')[0];
  assert.equal(ctxSection.length, MAX_INDEX_CHARS);

  const projSection = ctx.split('### projects/index.md\n')[1];
  assert.equal(projSection.length, MAX_INDEX_CHARS);
});

test('_raw/ write is blocked directly and via symlinks inside _context/', (t) => {
  const home = makeTempDir(t, 'mm-sb-raw-');
  const root = path.join(home, 'second-brain');
  const vault = initSecondBrain(root, home);

  const rawFile = path.join(vault.root, '_raw', 'evidence.md');
  fs.writeFileSync(rawFile, 'original evidence\n', 'utf8');

  // Symlink inside _context/ pointing to an existing file in _raw/
  const linkToRawFile = path.join(vault.root, '_context', 'sneaky-file.md');
  fs.symlinkSync(rawFile, linkToRawFile);

  // Dangling symlink inside _context/ pointing to a non-existent file in _raw/
  const linkToNewRawFile = path.join(vault.root, '_context', 'sneaky-dangling.md');
  fs.symlinkSync(path.join(vault.root, '_raw', 'new-file.md'), linkToNewRawFile);

  // Symlink inside _context/ pointing to the _raw/ directory itself
  const linkToRawDir = path.join(vault.root, '_context', 'sneaky-dir');
  fs.symlinkSync(path.join(vault.root, '_raw'), linkToRawDir);

  const brain = createSecondBrain(() => vault.root, home);

  // Direct write into _raw/
  const direct = brain.write('_raw/evidence.md', 'tampered');
  assert.equal(direct.ok, false);
  assert.match(direct.error, /_raw|read-only/i);

  // Write via symlink to existing _raw/ file
  const viaFileLink = brain.write('_context/sneaky-file.md', 'tampered');
  assert.equal(viaFileLink.ok, false);
  assert.match(viaFileLink.error, /_raw|read-only/i);

  // Write via dangling symlink into _raw/
  const viaDanglingLink = brain.write('_context/sneaky-dangling.md', 'tampered');
  assert.equal(viaDanglingLink.ok, false);
  assert.match(viaDanglingLink.error, /_raw|read-only/i);

  // Write via directory symlink into _raw/
  const viaDirLink = brain.write('_context/sneaky-dir/injected.md', 'tampered');
  assert.equal(viaDirLink.ok, false);
  assert.match(viaDirLink.error, /_raw|read-only/i);

  // Reading _raw/ is still permitted
  const readRaw = brain.read('_raw/evidence.md');
  assert.equal(readRaw.ok, true);
  assert.match(readRaw.content, /original evidence/);

  // Evidence remains untouched
  assert.equal(fs.readFileSync(rawFile, 'utf8'), 'original evidence\n');
  assert.equal(fs.existsSync(path.join(vault.root, '_raw', 'new-file.md')), false);
  assert.equal(fs.existsSync(path.join(vault.root, '_raw', 'injected.md')), false);

  // Also verify options.safety integration blocks writes when allowActions is false
  const safety = createSafetyPolicy({
    allowActions: false,
    home,
    cwd: vault.root,
    secondBrainDir: vault.root,
  });
  const guardedBrain = createSecondBrain(() => vault.root, home, { safety });
  const blockedBySafety = guardedBrain.write('_context/note.md', 'hello');
  assert.equal(blockedBySafety.ok, false);
  assert.match(blockedBySafety.error, /read-only|allowActions|blocked/i);
});

test('vault-escape symlink pointing outside $HOME is blocked on read() and write()', (t) => {
  const home = makeTempDir(t, 'mm-sb-escape-home-');
  const outside = makeTempDir(t, 'mm-sb-outside-');
  const outsideFile = path.join(outside, 'secret.txt');
  fs.writeFileSync(outsideFile, 'top secret outside home\n', 'utf8');

  const root = path.join(home, 'second-brain');
  const vault = initSecondBrain(root, home);

  // Symlink inside vault pointing outside $HOME
  const escapeLink = path.join(vault.root, '_context', 'escape.txt');
  fs.symlinkSync(outsideFile, escapeLink);

  // Dangling symlink inside vault pointing outside $HOME
  const danglingEscape = path.join(vault.root, '_context', 'dangling-escape.txt');
  fs.symlinkSync(path.join(outside, 'created.txt'), danglingEscape);

  const brain = createSecondBrain(() => vault.root, home);

  const r1 = brain.read('_context/escape.txt');
  assert.equal(r1.ok, false);
  assert.match(r1.error, /escape/i);

  const w1 = brain.write('_context/escape.txt', 'overwrite');
  assert.equal(w1.ok, false);
  assert.match(w1.error, /escape/i);

  const w2 = brain.write('_context/dangling-escape.txt', 'create');
  assert.equal(w2.ok, false);
  assert.match(w2.error, /escape/i);

  // Lexical traversal also returns { ok: false, error } without throwing
  const r2 = brain.read('../../outside.txt');
  assert.equal(r2.ok, false);
  assert.match(r2.error, /escape/i);

  const w3 = brain.write('../../outside.txt', 'nope');
  assert.equal(w3.ok, false);
  assert.match(w3.error, /escape/i);

  // Outside file remains intact
  assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'top secret outside home\n');
  assert.equal(fs.existsSync(path.join(outside, 'created.txt')), false);
});

test('writeResearch() writes under _research/ and refuses traversal into _raw/', (t) => {
  const home = makeTempDir(t, 'mm-sb-research-');
  const root = path.join(home, 'second-brain');
  const vault = initSecondBrain(root, home);
  const brain = createSecondBrain(() => vault.root, home);

  const first = brain.writeResearch('session-notes.md', '- First insight');
  assert.equal(first.ok, true);
  assert.equal(first.path, path.join('_research', 'session-notes.md'));

  const second = brain.writeResearch('session-notes.md', '- Second insight');
  assert.equal(second.ok, true);

  const content = fs.readFileSync(path.join(vault.root, '_research', 'session-notes.md'), 'utf8');
  assert.match(content, /First insight/);
  assert.match(content, /Second insight/);

  // Traversal into _raw/ via relative segments
  const trav1 = brain.writeResearch('../_raw/pwned.md', 'bad');
  assert.equal(trav1.ok, false);
  assert.equal(fs.existsSync(path.join(vault.root, '_raw', 'pwned.md')), false);

  const trav2 = brain.writeResearch('nested/../../_raw/pwned.md', 'bad');
  assert.equal(trav2.ok, false);
  assert.equal(fs.existsSync(path.join(vault.root, '_raw', 'pwned.md')), false);

  // Traversal into _raw/ via symlink inside _research/
  const rawTarget = path.join(vault.root, '_raw', 'target.md');
  fs.writeFileSync(rawTarget, 'untouched\n', 'utf8');
  fs.symlinkSync(rawTarget, path.join(vault.root, '_research', 'link-to-raw.md'));

  const viaLink = brain.writeResearch('link-to-raw.md', 'bad');
  assert.equal(viaLink.ok, false);
  assert.equal(fs.readFileSync(rawTarget, 'utf8'), 'untouched\n');
});

test('extractor.mjs saves facts to memory.json and appends summary to _research/ (never _raw/)', async (t) => {
  const home = makeTempDir(t, 'mm-sb-ext-');
  const root = path.join(home, 'second-brain');
  const vault = initSecondBrain(root, home);
  const secondBrain = createSecondBrain(() => vault.root, home);
  const memory = createMemoryStore({ memoryFile: path.join(home, 'memory.json') });

  const extractor = createAutoExtractor({
    memory,
    secondBrain,
    researchFile: 'session-notes.md',
    generateImpl: async () =>
      JSON.stringify([
        { text: 'Prefers Neovim with LazyVim for editing', category: 'preference' },
        { text: 'Building Marchmellow voice assistant on Omarchy', category: 'project' },
      ]),
  });

  const res1 = await extractor.extractFromTurn({
    userText: 'I prefer Neovim with LazyVim and I am building Marchmellow on Omarchy.',
    assistantText: 'Noted!',
  });

  assert.equal(res1.saved.length, 2);
  assert.equal(memory.listFacts().length, 2);

  const researchFile = path.join(vault.root, '_research', 'session-notes.md');
  assert.ok(fs.existsSync(researchFile), 'session-notes.md should be created in _research/');
  const notes1 = fs.readFileSync(researchFile, 'utf8');
  assert.match(notes1, /Prefers Neovim with LazyVim/);
  assert.match(notes1, /Building Marchmellow voice assistant/);

  // _raw/ must remain empty
  assert.deepEqual(fs.readdirSync(path.join(vault.root, '_raw')), []);

  // Re-running with duplicate facts does not duplicate research notes
  const res2 = await extractor.extractFromTurn({
    userText: 'I prefer Neovim with LazyVim and I am building Marchmellow on Omarchy.',
    assistantText: 'Noted!',
  });
  assert.equal(res2.saved.length, 0);
  assert.equal(fs.readFileSync(researchFile, 'utf8'), notes1);
});

test('memory.mjs deleteCommitment("") and completeCommitment("") are safe no-ops', (t) => {
  const dir = makeTempDir(t, 'mm-mem-guard-');
  const store = createMemoryStore({ memoryFile: path.join(dir, 'memory.json') });

  store.addCommitment({ text: 'Ship Phase 2' });
  store.addCommitment({ text: 'Review safety tests' });

  assert.equal(store.listCommitments({ status: 'open' }).length, 2);

  // Empty and whitespace needles must not delete or complete anything
  assert.deepEqual(store.deleteCommitment(''), { removed: 0 });
  assert.deepEqual(store.deleteCommitment('   '), { removed: 0 });
  assert.equal(store.listCommitments({ status: 'open' }).length, 2);

  const compEmpty = store.completeCommitment('');
  assert.equal(compEmpty.ok, false);
  const compSpace = store.completeCommitment('   ');
  assert.equal(compSpace.ok, false);
  assert.equal(store.listCommitments({ status: 'open' }).length, 2);

  // Valid needle still works
  const compValid = store.completeCommitment('Ship Phase 2');
  assert.equal(compValid.ok, true);
  assert.equal(store.listCommitments({ status: 'open' }).length, 1);

  const delValid = store.deleteCommitment('Review safety tests');
  assert.equal(delValid.removed, 1);
  assert.equal(store.listCommitments({ status: 'all' }).length, 1);
});
