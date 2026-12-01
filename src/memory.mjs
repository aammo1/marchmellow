import { copyFileSync, existsSync, mkdirSync, openSync, closeSync, fsyncSync, readFileSync, renameSync, writeSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const FACT_CAP = 150;
const COMMITMENT_CAP = 200;
const MIN_REPEAT_MS = 5 * 60_000;

const STOP = new Set(
  'the a an and or but to of in on at for with is are was were be it this that my me i you your his her its our their what how when where why can do does just like about from have has had will would should could not no yes so if then than'.split(' '),
);

const normKey = (t) => String(t ?? '').toLowerCase().replace(/[^a-z0-9\u0600-\u06ff ]/g, '').replace(/\s+/g, ' ').trim();
const words = (t) =>
  new Set(
    String(t ?? '')
      .toLowerCase()
      .match(/[a-z0-9\u0600-\u06ff]{3,}/g)
      ?.filter((w) => !STOP.has(w)) ?? [],
  );

// ---------- Atomic JSON I/O with .bak + .corrupt quarantine ----------
function readJsonSafe(file) {
  const tryRead = (f) => JSON.parse(readFileSync(f, 'utf8'));
  try {
    return tryRead(file);
  } catch (e) {
    if (e.code === 'ENOENT') {
      if (existsSync(`${file}.bak`)) {
        try { return tryRead(`${file}.bak`); } catch {}
      }
      return null;
    }
    try { renameSync(file, `${file}.corrupt-${Date.now()}`); } catch {}
    if (existsSync(`${file}.bak`)) {
      try { return tryRead(`${file}.bak`); } catch {}
    }
    return null;
  }
}

function writeJsonAtomic(file, data) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'w', 0o600);
  try {
    writeSync(fd, JSON.stringify(data, null, 2) + '\n', null, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  if (existsSync(file)) {
    try { copyFileSync(file, `${file}.bak`); } catch {}
  }
  renameSync(tmp, file);
}

// ---------- Natural due & repeat parsing ----------
const UNIT = {
  s: 1e3, sec: 1e3, secs: 1e3, second: 1e3, seconds: 1e3,
  m: 6e4, min: 6e4, mins: 6e4, minute: 6e4, minutes: 6e4,
  h: 36e5, hr: 36e5, hrs: 36e5, hour: 36e5, hours: 36e5,
  d: 864e5, day: 864e5, days: 864e5,
};
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY_WORDS = {
  sun: 0, sunday: 0, sundays: 0, mon: 1, monday: 1, mondays: 1,
  tue: 2, tues: 2, tuesday: 2, tuesdays: 2, wed: 3, wednesday: 3, wednesdays: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4, thursdays: 4, fri: 5, friday: 5, fridays: 5,
  sat: 6, saturday: 6, saturdays: 6,
};

export function parseDue(due, now = Date.now()) {
  if (due == null || due === '') return null;
  if (typeof due === 'number' && Number.isFinite(due)) return due;
  const s = String(due).trim().toLowerCase();
  const rel = /^in\s+((?:\d+(?:\.\d+)?\s*[a-z]+\s*)+)$/.exec(s);
  if (rel) {
    let ms = 0;
    for (const [, n, u] of rel[1].matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/g)) {
      if (!UNIT[u]) return undefined;
      ms += parseFloat(n) * UNIT[u];
    }
    return ms > 0 ? now + ms : undefined;
  }
  const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T10:00`) : new Date(String(due).trim());
  return Number.isNaN(d.getTime()) ? undefined : d.getTime();
}

export function parseRepeat(text) {
  if (text == null) return null;
  let s = String(text).trim().toLowerCase().replace(/\s+/g, ' ').replace(/^(?:repeat(?:s|ing)?|recurring)\s+/, '');
  if (!s || ['none', 'never', 'no', 'off'].includes(s)) return null;
  const named = {
    daily: 'daily', 'every day': 'daily', weekdays: 'weekdays', 'every weekday': 'weekdays',
    weekly: 'weekly', 'every week': 'weekly', monthly: 'monthly', 'every month': 'monthly',
    yearly: 'yearly', hourly: 'every 1 hour', 'every hour': 'every 1 hour', weekends: 'sat,sun',
  };
  if (named[s]) s = named[s];
  if (s === 'daily') return { spec: s, rule: { days: 1 } };
  if (s === 'weekdays') return { spec: s, rule: { days: 1, on: [1, 2, 3, 4, 5] } };
  if (s === 'weekly') return { spec: s, rule: { days: 7 } };
  if (s === 'monthly') return { spec: s, rule: { months: 1 } };
  if (s === 'yearly') return { spec: s, rule: { months: 12 } };
  const every = /^every (\d+) ?([a-z]+)$/.exec(s);
  if (every) {
    const n = parseInt(every[1], 10);
    const u = every[2].replace(/s$/, '');
    if (!(n >= 1 && n <= 1000)) return undefined;
    if (['m', 'min', 'minute', 'h', 'hr', 'hour'].includes(u)) {
      const unit = u.startsWith('h') ? 'hour' : 'minute';
      const ms = n * (unit === 'hour' ? 36e5 : 6e4);
      return ms < MIN_REPEAT_MS ? undefined : { spec: `every ${n} ${unit}${n === 1 ? '' : 's'}`, rule: { ms } };
    }
    if (['d', 'day'].includes(u)) return { spec: n === 1 ? 'daily' : `every ${n} days`, rule: { days: n } };
    if (['w', 'wk', 'week'].includes(u)) return { spec: n === 1 ? 'weekly' : `every ${n} weeks`, rule: { days: 7 * n } };
    if (['mo', 'month'].includes(u)) return { spec: n === 1 ? 'monthly' : `every ${n} months`, rule: { months: n } };
    return undefined;
  }
  const dayList = s.replace(/^(?:every|on|each) /, '').split(/\s*(?:,|\band\b|&|\/|\s)\s*/).filter(Boolean);
  if (dayList.length && dayList.every((w) => w in DAY_WORDS)) {
    const on = [...new Set(dayList.map((w) => DAY_WORDS[w]))].sort((a, b) => a - b);
    return { spec: on.map((d) => DAYS[d]).join(','), rule: { days: 1, on } };
  }
  return undefined;
}

function nextOccurrence(rule, start, after) {
  if (rule.ms) return start > after ? start : start + (Math.floor((after - start) / rule.ms) + 1) * rule.ms;
  const s = new Date(start);
  if (rule.months) {
    for (let k = rule.months; k < 1200; k += rule.months) {
      const t = new Date(s.getFullYear(), s.getMonth() + k, s.getDate(), s.getHours(), s.getMinutes()).getTime();
      if (t > after) return t;
    }
    return null;
  }
  for (let k = rule.days; k < 400; k += rule.days) {
    const t = new Date(s.getFullYear(), s.getMonth(), s.getDate() + k, s.getHours(), s.getMinutes()).getTime();
    if (t > after && (!rule.on || rule.on.includes(new Date(t).getDay()))) return t;
  }
  return null;
}

export function createMemoryStore({ memoryFile }) {
  function load() {
    const raw = readJsonSafe(memoryFile);
    if (raw && raw.version === 1) {
      if (!Array.isArray(raw.facts)) raw.facts = [];
      if (!Array.isArray(raw.commitments)) raw.commitments = [];
      return raw;
    }
    return { version: 1, facts: [], commitments: [] };
  }

  function save(data) {
    writeJsonAtomic(memoryFile, data);
  }

  function newId(prefix, data) {
    const taken = new Set([...data.facts, ...data.commitments].map((x) => x.id));
    for (;;) {
      const id = `${prefix}${crypto.randomBytes(3).toString('hex')}`;
      if (!taken.has(id)) return id;
    }
  }

  return {
    filePath: memoryFile,

    // ---------- Facts (Long-Term Memory) ----------
    listFacts({ category, limit = 150 } = {}) {
      let list = load().facts.slice();
      if (category) list = list.filter((f) => f.category === category);
      return list.sort((a, b) => (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt)).slice(0, limit);
    },

    addFact(text, { category = 'fact', tags = [], source = 'manual' } = {}) {
      const clean = String(text ?? '').trim().replace(/\s+/g, ' ').slice(0, 240);
      if (!clean) throw new Error('Fact text cannot be empty.');
      const data = load();
      const key = normKey(clean);
      const same = data.facts.find((f) => normKey(f.text) === key);
      if (same) {
        same.updatedAt = Date.now();
        if (tags.length) same.tags = Array.from(new Set([...(same.tags ?? []), ...tags]));
        save(data);
        return { saved: true, updated: true, fact: same };
      }
      const fact = {
        id: newId('f', data),
        text: clean,
        category: String(category || 'fact').trim(),
        tags: Array.isArray(tags) ? tags.map((t) => String(t).trim()).filter(Boolean) : [],
        source,
        createdAt: Date.now(),
      };
      data.facts.push(fact);
      if (data.facts.length > FACT_CAP) data.facts.splice(0, data.facts.length - FACT_CAP);
      save(data);
      return { saved: true, updated: false, fact };
    },

    /** Jarvis-style smart retrieval: 8 newest + keyword overlap + recency (usedAt). */
    pickFacts(context = '', limit = 40) {
      const data = load();
      const facts = data.facts;
      if (facts.length <= limit) return facts.slice();
      const ctx = words(context);
      const byNew = facts.slice().sort((a, b) => (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt));
      const chosen = new Set(byNew.slice(0, 8).map((f) => f.id));
      const scored = facts
        .filter((f) => !chosen.has(f.id))
        .map((f) => {
          let hit = 0;
          for (const w of words(`${f.text} ${(f.tags ?? []).join(' ')}`)) if (ctx.has(w)) hit++;
          return { f, score: hit * 10 + (f.usedAt ?? f.updatedAt ?? f.createdAt) / 1e12 };
        })
        .sort((a, b) => b.score - a.score);
      for (const { f } of scored) {
        if (chosen.size >= limit) break;
        chosen.add(f.id);
      }
      return facts.filter((f) => chosen.has(f.id));
    },

    touchFacts(ids) {
      if (!ids?.length) return;
      const data = load();
      const set = new Set(ids);
      const now = Date.now();
      let changed = false;
      for (const f of data.facts) {
        if (set.has(f.id)) {
          f.usedAt = now;
          changed = true;
        }
      }
      if (changed) save(data);
    },

    searchFacts(query, { limit = 15 } = {}) {
      const q = words(query);
      const list = load().facts;
      if (!q.size) return list.slice(-limit).reverse();
      return list
        .map((f) => {
          let score = 0;
          const lower = `${f.text} ${f.category} ${(f.tags ?? []).join(' ')}`.toLowerCase();
          for (const w of q) if (lower.includes(w)) score++;
          return { f, score };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map((x) => x.f);
    },

    forgetFact(idOrQuery) {
      const needle = String(idOrQuery ?? '').trim().toLowerCase();
      if (!needle) return { removed: 0 };
      const data = load();
      const kept = data.facts.filter((f) => f.id.toLowerCase() !== needle && !f.text.toLowerCase().includes(needle));
      const removed = data.facts.length - kept.length;
      if (removed > 0) {
        data.facts = kept;
        save(data);
      }
      return { removed };
    },

    // ---------- Commitments & Reminders ----------
    listCommitments({ status = 'open' } = {}) {
      const list = load().commitments;
      if (status === 'all') return list.slice().reverse();
      return list.filter((c) => c.status === status).sort((a, b) => (a.due ?? Infinity) - (b.due ?? Infinity));
    },

    addCommitment({ text, due = null, kind = 'commitment', repeat = null, priority = 'normal' }) {
      const clean = String(text ?? '').trim().slice(0, 200);
      if (!clean) throw new Error('Commitment text cannot be empty.');
      const dueMs = parseDue(due);
      if (due && dueMs === undefined) throw new Error(`Could not understand due time: "${due}".`);
      const rep = repeat ? parseRepeat(repeat) : null;
      if (repeat && rep === undefined) throw new Error(`Could not understand repeat rule: "${repeat}".`);

      const data = load();
      const item = {
        id: newId('c', data),
        text: clean,
        kind: kind === 'reminder' ? 'reminder' : 'commitment',
        priority: ['low', 'normal', 'high'].includes(priority) ? priority : 'normal',
        due: dueMs ?? null,
        repeat: rep && dueMs != null ? rep.spec : null,
        repeatFrom: rep && dueMs != null ? dueMs : null,
        status: 'open',
        remindedAt: null,
        createdAt: Date.now(),
      };
      data.commitments.push(item);
      if (data.commitments.length > COMMITMENT_CAP) {
        const done = data.commitments.filter((x) => x.status !== 'open').sort((a, b) => (a.doneAt ?? a.createdAt) - (b.doneAt ?? b.createdAt));
        const drop = new Set(done.slice(0, data.commitments.length - COMMITMENT_CAP).map((x) => x.id));
        data.commitments = data.commitments.filter((x) => !drop.has(x.id));
      }
      save(data);
      return { added: true, commitment: item };
    },

    completeCommitment(idOrText, now = Date.now()) {
      const needle = String(idOrText ?? '').trim().toLowerCase();
      if (!needle) return { ok: false, error: 'Commitment identifier cannot be empty.' };
      const data = load();
      const c = data.commitments.find(
        (x) => x.status === 'open' && (x.id.toLowerCase() === needle || x.text.toLowerCase().includes(needle)),
      );
      if (!c) return { ok: false, error: `No open commitment matching "${idOrText}".` };
      let advanced = false;
      if (c.repeat && c.due != null) {
        const rep = parseRepeat(c.repeat);
        const next = rep ? nextOccurrence(rep.rule, c.repeatFrom ?? c.due, Math.max(now, c.due)) : null;
        if (next != null) {
          c.due = next;
          c.remindedAt = null;
          c.lastDoneAt = now;
          c.timesDone = (c.timesDone ?? 0) + 1;
          advanced = true;
        }
      }
      if (!advanced) {
        c.status = 'done';
        c.doneAt = now;
      }
      save(data);
      return { ok: true, advanced, commitment: c };
    },

    deleteCommitment(idOrText) {
      const needle = String(idOrText ?? '').trim().toLowerCase();
      if (!needle) return { removed: 0 };
      const data = load();
      const kept = data.commitments.filter((c) => c.id.toLowerCase() !== needle && !c.text.toLowerCase().includes(needle));
      const removed = data.commitments.length - kept.length;
      if (removed > 0) {
        data.commitments = kept;
        save(data);
      }
      return { removed };
    },

    takeDueReminders(now = Date.now()) {
      const data = load();
      const due = data.commitments.filter((c) => c.status === 'open' && c.due != null && c.due <= now && !c.remindedAt);
      if (!due.length) return [];
      const fired = due.map((c) => ({ ...c }));
      for (const c of due) {
        c.remindedAt = now;
        if (c.kind === 'reminder' && c.repeat) {
          const rep = parseRepeat(c.repeat);
          const next = rep ? nextOccurrence(rep.rule, c.repeatFrom ?? c.due, now) : null;
          if (next != null) {
            c.due = next;
            c.remindedAt = null;
            continue;
          }
        }
        if (c.kind === 'reminder') {
          c.status = 'done';
          c.doneAt = now;
        }
      }
      save(data);
      return fired;
    },

    // ---------- Prompt Injection ----------
    promptContext(context = '') {
      const parts = [];
      const facts = this.pickFacts(context, 40);
      if (facts.length) {
        this.touchFacts(facts.map((f) => f.id));
        parts.push(
          `## Automatic Memory (${memoryFile})\n` +
            facts.map((f) => `- (${f.id}) [${f.category}] ${f.text}`).join('\n'),
        );
      }
      const open = this.listCommitments({ status: 'open' }).slice(0, 20);
      if (open.length) {
        parts.push(
          '## Open Commitments & Reminders\n' +
            open
              .map((c) => {
                const when = c.due ? ` due ${new Date(c.due).toLocaleString()}` : '';
                const rep = c.repeat ? ` (${c.repeat})` : '';
                return `- (${c.id}) [${c.kind}/${c.priority}] ${c.text}${when}${rep}`;
              })
              .join('\n'),
        );
      }
      return parts.join('\n\n');
    },
  };
}
