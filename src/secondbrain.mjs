import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const RULE_FILES = ['AGENTS.md', 'CLAUDE.md'];
const MAX_RULES_CHARS = 6000;
const MAX_INDEX_CHARS = 2500;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.obsidian', '.trash', 'dist', 'target']);
const TEXT_EXTS = new Set(['.md', '.txt', '.json', '.yaml', '.yml', '.toml', '.csv']);

const fileCache = new Map();
function readCached(filePath, maxChars) {
  let st;
  try {
    st = statSync(filePath);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  const key = `${st.mtimeMs}:${st.size}`;
  const hit = fileCache.get(filePath);
  if (hit?.key === key) return hit.text;
  try {
    const text = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').trim().slice(0, maxChars);
    fileCache.set(filePath, { key, text });
    return text;
  } catch {
    return null;
  }
}

export function resolveVault(rootDir, home = os.homedir()) {
  if (!rootDir) return null;
  const resolved = path.resolve(rootDir);
  if (!existsSync(resolved)) return null;
  let real, realHome;
  try {
    if (!statSync(resolved).isDirectory()) return null;
    real = realpathSync(resolved);
    realHome = realpathSync(home);
  } catch {
    return null;
  }
  if (real === realHome || !real.startsWith(realHome + path.sep)) return null;

  const findSub = (...names) => {
    for (const n of names) {
      const p = path.join(real, n);
      if (existsSync(p) && statSync(p).isDirectory()) return p;
    }
    return '';
  };

  const agents = findSub('.agents', 'agents');
  const skills = agents ? path.join(agents, 'skills') : findSub('skills', 'Skills');

  return {
    root: real,
    raw: findSub('_raw', 'raw'),
    context: findSub('_context', 'wiki', 'context'),
    research: findSub('_research', 'research'),
    projects: findSub('projects', 'Projects'),
    agents,
    skills: skills && existsSync(skills) ? skills : '',
  };
}

/** Creates the 4-pillar Second Brain layout: NOTES (_raw, _context, _research, projects), INDEX, AGENTS.md, and .agents/skills. */
export function initSecondBrain(rootDir, home = os.homedir()) {
  const resolved = path.resolve(rootDir);
  const realHome = realpathSync(home);
  if (resolved === realHome || !resolved.startsWith(realHome + path.sep)) {
    throw new Error('Second Brain folder must be inside your home directory.');
  }
  for (const sub of ['', '_raw', '_context', '_research', 'projects', '.agents/skills']) {
    mkdirSync(path.join(resolved, sub), { recursive: true });
  }
  const writeIfMissing = (rel, body) => {
    const target = path.join(resolved, rel);
    if (!existsSync(target)) writeFileSync(target, body, 'utf8');
  };
  writeIfMissing(
    'AGENTS.md',
    `# AGENTS.md

My Second Brain — 4 Pillars:
1. **NOTES**:
   - \`_raw/\`: raw evidence, transcripts, clippings, exports. **Read-only — cite it, never edit it.**
   - \`_context/\`: synthesized wiki and long-term notes (text only).
   - \`_research/\`: deeper research write-ups built from \`_context/\`.
   - \`projects/\`: active project folders, each self-contained with its own notes/rules.
2. **INDEX**: \`_context/index.md\`, \`_context/source-map.md\`, and \`projects/index.md\`.
3. **RULES**: This \`AGENTS.md\` file governs every session.
4. **SKILLS**: \`.agents/skills/<name>/SKILL.md\` reusable how-to procedures.

## Rules
- Knowledge flows one way: \`_raw/\` → \`_context/\` → \`_research/\`. Never write synthesis into \`_raw/\`.
- Keep \`_context/index.md\` updated whenever you create a new topic note.
`,
  );
  writeIfMissing('_context/index.md', `# Index\n\nStart here. One line per topic with a link to its note.\n`);
  writeIfMissing('_context/source-map.md', `# Source Map\n\nTopic → proof path in \`_raw/\`.\n`);
  writeIfMissing('projects/index.md', `# Projects\n\nActive projects and goals.\n`);
  return resolveVault(resolved, home);
}

function safeVaultPath(vault, relPath) {
  const cleaned = String(relPath ?? '').replace(/^\/+/, '');
  const full = path.resolve(vault.root, cleaned);
  if (full !== vault.root && !full.startsWith(vault.root + path.sep)) {
    throw new Error('Path escapes the Second Brain folder.');
  }
  return full;
}

function walkFiles(dir, out = [], depth = 0) {
  if (depth > 6 || out.length > 500) return out;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (SKIP_DIRS.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      walkFiles(full, out, depth + 1);
    } else if (e.isFile() && TEXT_EXTS.has(path.extname(e.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

export function createSecondBrain(getRootDir, home = os.homedir()) {
  const getVault = () => resolveVault(getRootDir(), home);

  return {
    getVault,
    skillsDir() {
      return getVault()?.skills || '';
    },

    status() {
      const vault = getVault();
      if (!vault) return { configured: false, root: getRootDir() || '' };
      return { configured: true, ...vault };
    },

    promptContext() {
      const vault = getVault();
      if (!vault) return '';
      const lines = [
        `## Second Brain (${vault.root})`,
        'Check your Second Brain (brain_search, brain_read, brain_write) before saying you do not know something about the user.',
      ];
      if (vault.raw) lines.push(`- Read-only raw folder: ${path.relative(vault.root, vault.raw)}/ (never edit).`);
      if (vault.context) lines.push(`- Context wiki folder: ${path.relative(vault.root, vault.context)}/.`);
      if (vault.research) lines.push(`- Research folder: ${path.relative(vault.root, vault.research)}/.`);
      if (vault.projects) lines.push(`- Projects folder: ${path.relative(vault.root, vault.projects)}/.`);

      // Pillar 3: AGENTS.md rules
      for (const name of RULE_FILES) {
        const text = readCached(path.join(vault.root, name), MAX_RULES_CHARS);
        if (text) {
          lines.push(`### ${name}\n${text}`);
          break;
        }
      }

      // Pillar 2: INDEX files auto-loaded
      const indexPaths = [
        vault.context ? path.join(vault.context, 'index.md') : '',
        vault.projects ? path.join(vault.projects, 'index.md') : '',
      ].filter(Boolean);
      for (const idxFile of indexPaths) {
        const text = readCached(idxFile, MAX_INDEX_CHARS);
        if (text) {
          lines.push(`### ${path.relative(vault.root, idxFile)}\n${text}`);
        }
      }

      return lines.join('\n\n');
    },

    search(query, { limit = 8 } = {}) {
      const vault = getVault();
      if (!vault) return { ok: false, error: 'Second Brain is not configured.' };
      const tokens = String(query ?? '')
        .toLowerCase()
        .split(/\s+/)
        .filter((w) => w.length >= 2);
      const files = walkFiles(vault.root);
      const hits = [];
      for (const file of files) {
        const rel = path.relative(vault.root, file);
        let content = '';
        try {
          content = readFileSync(file, 'utf8');
        } catch {
          continue;
        }
        const hay = `${rel}\n${content}`.toLowerCase();
        const score = tokens.length ? tokens.reduce((n, t) => n + (hay.includes(t) ? 1 : 0), 0) : 1;
        if (score > 0) {
          const idx = tokens.length ? content.toLowerCase().indexOf(tokens[0]) : 0;
          const start = Math.max(0, idx - 80);
          const snippet = content.slice(start, start + 260).replace(/\s+/g, ' ').trim();
          hits.push({ path: rel, score, snippet });
        }
      }
      hits.sort((a, b) => b.score - a.score);
      return { ok: true, count: hits.length, results: hits.slice(0, limit) };
    },

    read(relPath) {
      const vault = getVault();
      if (!vault) return { ok: false, error: 'Second Brain is not configured.' };
      const full = safeVaultPath(vault, relPath);
      if (!existsSync(full) || !statSync(full).isFile()) {
        return { ok: false, error: `Note not found: ${relPath}` };
      }
      const text = readFileSync(full, 'utf8');
      return { ok: true, path: path.relative(vault.root, full), content: text.slice(0, 12000) };
    },

    write(relPath, content, { append = false } = {}) {
      const vault = getVault();
      if (!vault) return { ok: false, error: 'Second Brain is not configured.' };
      const full = safeVaultPath(vault, relPath);
      if (vault.raw && (full === vault.raw || full.startsWith(vault.raw + path.sep))) {
        return { ok: false, error: 'Refused: _raw is read-only evidence. Write synthesis to _context/ instead.' };
      }
      mkdirSync(path.dirname(full), { recursive: true });
      const body = append && existsSync(full) ? `${readFileSync(full, 'utf8').trimEnd()}\n\n${content}\n` : `${content}\n`;
      writeFileSync(full, body, 'utf8');
      return { ok: true, path: path.relative(vault.root, full), append };
    },
  };
}
