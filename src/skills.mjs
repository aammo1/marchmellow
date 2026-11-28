import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const MAX_DESC = 200;
const MAX_STEPS = 8000;
const MAX_SKILL_BYTES = 60_000;

export const slugOf = (name) =>
  String(name ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');

const oneLine = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

export function parseSkillFile(text, fallback = '') {
  const m = /^---\r?\n([^]*?)\r?\n---\r?\n?([^]*)$/.exec(String(text));
  const head = {};
  const lines = (m?.[1] ?? '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([a-z_-]+):\s*(.*)$/i.exec(lines[i]);
    if (!kv) continue;
    let v = kv[2].trim();
    if (/^[>|][-+]?$/.test(v)) {
      const more = [];
      while (i + 1 < lines.length && /^\s+\S|^\s*$/.test(lines[i + 1])) more.push(lines[++i].trim());
      v = more.join(' ');
    }
    if (/^".*"$/.test(v)) {
      try { v = JSON.parse(v); } catch {}
    } else if (/^'.*'$/.test(v)) {
      v = v.slice(1, -1).replace(/''/g, "'");
    }
    head[kv[1].toLowerCase()] = v;
  }
  return {
    name: oneLine(head.name || fallback, 60),
    description: oneLine(head.description, MAX_DESC),
    steps: String(m ? m[2] : text).trim(),
  };
}

function scanSkillsDir(dir, { readonly = false } = {}) {
  if (!dir || !existsSync(dir)) return [];
  let names = [];
  try {
    names = readdirSync(dir).sort();
  } catch {
    return [];
  }
  const out = [];
  for (const folder of names) {
    if (folder.startsWith('.')) continue;
    const slug = slugOf(folder);
    if (!slug) continue;
    const file = path.join(dir, folder, 'SKILL.md');
    try {
      const st = statSync(file);
      if (!st.isFile() || st.size > MAX_SKILL_BYTES) continue;
      const parsed = parseSkillFile(readFileSync(file, 'utf8'), folder);
      out.push({
        slug,
        name: parsed.name,
        description: parsed.description,
        path: file,
        readonly,
        updatedAt: st.mtimeMs,
      });
    } catch {}
  }
  return out;
}

export function createSkillStore({ ownSkillsDir, getBrainSkillsDir = () => '' }) {
  return {
    listSkills() {
      const own = scanSkillsDir(ownSkillsDir, { readonly: false });
      const seen = new Set(own.map((s) => s.slug));
      const brain = scanSkillsDir(getBrainSkillsDir(), { readonly: true }).filter((s) => !seen.has(s.slug));
      return [...own, ...brain];
    },

    readSkill(nameOrSlug) {
      const target = slugOf(nameOrSlug);
      if (!target) return null;
      const hit = this.listSkills().find((s) => s.slug === target || slugOf(s.name) === target);
      if (!hit) return null;
      try {
        const parsed = parseSkillFile(readFileSync(hit.path, 'utf8'), hit.slug);
        return { ...hit, steps: parsed.steps };
      } catch {
        return null;
      }
    },

    saveSkill({ name, description, steps }) {
      const slug = slugOf(name);
      if (!slug) throw new Error('Skill needs a short name.');
      const desc = oneLine(description, MAX_DESC);
      const body = String(steps ?? '').trim();
      if (!desc) throw new Error('Skill needs a one-line description.');
      if (!body) throw new Error('Skill needs steps.');
      if (body.length > MAX_STEPS) throw new Error(`Keep skill steps under ${MAX_STEPS} characters.`);
      const dir = path.join(ownSkillsDir, slug);
      mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'SKILL.md');
      const content = `---\nname: ${JSON.stringify(oneLine(name, 60))}\ndescription: ${JSON.stringify(desc)}\n---\n\n${body}\n`;
      writeFileSync(file, content, 'utf8');
      return { ok: true, slug, name: oneLine(name, 60), description: desc, path: file };
    },

    deleteSkill(nameOrSlug) {
      const hit = this.readSkill(nameOrSlug);
      if (!hit) return { ok: false, error: `Skill "${nameOrSlug}" not found.` };
      if (hit.readonly) {
        return { ok: false, error: `"${hit.slug}" is a read-only skill in your Second Brain (${hit.path}).` };
      }
      rmSync(path.dirname(hit.path), { recursive: true, force: true });
      return { ok: true, slug: hit.slug };
    },

    promptIndex() {
      const list = this.listSkills();
      if (!list.length) return '';
      return (
        '## Available Skills (call use_skill with the slug to load full steps)\n' +
        list.map((s) => `- ${s.slug}: ${s.description || s.name}`).join('\n')
      );
    },
  };
}
