import { execFile, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const DANGEROUS_RE = /(?:^|[;&|\s])(rm\s+-[a-z]*r[a-z]*f[a-z]*\s+\/(?:\s|$)|mkfs\.|dd\s+if=|shutdown\b|reboot\b|poweroff\b|:\(\)\{:|chmod\s+-R\s+777\s+\/(?:\s|$))/i;

const APP_ALIASES = {
  chrome: ['google-chrome-stable', 'google-chrome', 'chromium'],
  'google chrome': ['google-chrome-stable', 'google-chrome', 'chromium'],
  'chrome browser': ['google-chrome-stable', 'google-chrome', 'chromium'],
  chromium: ['chromium', 'google-chrome-stable'],
  browser: ['google-chrome-stable', 'chromium', 'zen-browser', 'firefox'],
  'default browser': ['google-chrome-stable', 'chromium', 'zen-browser', 'firefox'],
  zen: ['zen-browser', 'zen'],
  files: ['nautilus', 'thunar', 'dolphin', 'nemo'],
  'file manager': ['nautilus', 'thunar', 'dolphin', 'nemo'],
  terminal: ['ghostty', 'alacritty', 'kitty', 'foot'],
  vscode: ['code'],
  'vs code': ['code'],
  'visual studio code': ['code'],
  calculator: ['omacalc', 'gnome-calculator', 'qalculate-gtk'],
  'calculator app': ['omacalc', 'gnome-calculator', 'qalculate-gtk'],
  'gnome-calculator': ['omacalc', 'gnome-calculator'],
  omacalc: ['omacalc'],
  kcalc: ['omacalc', 'gnome-calculator', 'qalculate-gtk'],
  qalc: ['omacalc', 'gnome-calculator', 'qalculate-gtk'],
  calc: ['omacalc', 'gnome-calculator', 'qalculate-gtk'],
  omakcalc: ['omacalc', 'gnome-calculator', 'qalculate-gtk'],
  browseros: ['browseros-neo', 'browseros', 'browserclaw'],
  'browseros neo': ['browseros-neo', 'browseros', 'browserclaw'],
  'browser os neo': ['browseros-neo', 'browseros', 'browserclaw'],
  'browser-neo': ['browseros-neo', 'browseros', 'browserclaw'],
  'browser-os-neo': ['browseros-neo', 'browseros', 'browserclaw'],
  'browser new': ['browseros-neo', 'browseros', 'browserclaw'],
  browserclaw: ['browseros-neo', 'browseros', 'browserclaw'],
};

async function runBin(bin, args = [], opts = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      timeout: opts.timeoutMs ?? 15_000,
      maxBuffer: 2 * 1024 * 1024,
      ...opts,
    });
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    return {
      ok: false,
      stdout: String(err.stdout ?? '').trim(),
      stderr: String(err.stderr ?? '').trim(),
      error: err.message,
    };
  }
}

async function runBinBuffer(bin, args = [], opts = {}) {
  try {
    const { stdout } = await execFileAsync(bin, args, {
      timeout: opts.timeoutMs ?? 15_000,
      maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024,
      encoding: 'buffer',
      ...opts,
    });
    return { ok: true, buffer: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout) };
  } catch (err) {
    return {
      ok: false,
      stderr: err.stderr ? String(err.stderr).trim() : '',
      error: err.message,
    };
  }
}

function parseDesktopExec(text) {
  const m = /^Exec=(.+)$/m.exec(text);
  if (!m) return null;
  return m[1]
    .replace(/%[fFuUdDnNickvm]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function findDesktopEntry(query, home = os.homedir()) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return null;
  const dirs = [
    path.join(home, '.local', 'share', 'applications'),
    '/usr/local/share/applications',
    '/usr/share/applications',
  ];
  let partial = null;
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    let files = [];
    try { files = readdirSync(dir); } catch { continue; }
    for (const file of files) {
      if (!file.endsWith('.desktop')) continue;
      const id = file.slice(0, -'.desktop'.length);
      let text = '';
      try { text = readFileSync(path.join(dir, file), 'utf8'); } catch { continue; }
      if (/^NoDisplay=true$/m.test(text)) continue;
      const execCmd = parseDesktopExec(text);
      const nameMatch = /^Name=(.+)$/m.exec(text);
      const appName = nameMatch ? nameMatch[1].trim().toLowerCase() : '';
      if (id.toLowerCase() === q || appName === q) return { id, execCmd };
      if (!partial && (appName.includes(q) || id.toLowerCase().includes(q))) {
        partial = { id, execCmd };
      }
    }
  }
  return partial;
}

function spawnDetached(cmd) {
  return new Promise((resolve) => {
    try {
      const child = spawn('bash', ['-lc', cmd], {
        detached: true,
        stdio: 'ignore',
      });
      child.once('error', (err) => resolve({ ok: false, error: err.message }));
      child.unref();
      resolve({ ok: true, launched: cmd, pid: child.pid });
    } catch (err) {
      resolve({ ok: false, error: err.message });
    }
  });
}

const MATCH_NOISE = new Set(['app', 'apps', 'browser', 'window', 'stable', 'the', 'my']);
const normTokens = (s) =>
  String(s ?? '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2 && !MATCH_NOISE.has(w));

function matchWindow(windows, query) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return null;
  const direct = windows.find(
    (w) =>
      w.address.toLowerCase() === q ||
      w.class.toLowerCase().includes(q) ||
      w.title.toLowerCase().includes(q),
  );
  if (direct) return direct;
  const qTokens = normTokens(q);
  if (!qTokens.length) return null;
  let best = null;
  let bestScore = 0;
  for (const w of windows) {
    const hay = `${w.class} ${w.title}`.toLowerCase();
    const score = qTokens.reduce((n, tok) => n + (hay.includes(tok) ? 1 : 0), 0);
    if (score > bestScore) {
      bestScore = score;
      best = w;
    }
  }
  return bestScore > 0 ? best : null;
}

const luaStr = (s) => JSON.stringify(String(s));

const KEY_ALIASES = {
  enter: 'Return',
  return: 'Return',
  esc: 'Escape',
  escape: 'Escape',
  backspace: 'BackSpace',
  tab: 'Tab',
  space: 'space',
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right',
  delete: 'Delete',
  del: 'Delete',
  home: 'Home',
  end: 'End',
  pageup: 'Prior',
  pgup: 'Prior',
  pagedown: 'Next',
  pgdn: 'Next',
};

const MOD_ALIASES = {
  ctrl: 'ctrl',
  control: 'ctrl',
  alt: 'alt',
  mod1: 'alt',
  shift: 'shift',
  logo: 'logo',
  super: 'logo',
  meta: 'logo',
  win: 'logo',
  mod4: 'logo',
  altgr: 'altgr',
};

function normalizeKeyName(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  const lower = s.toLowerCase();
  if (KEY_ALIASES[lower]) return KEY_ALIASES[lower];
  const fnMatch = /^f(\d{1,2})$/i.exec(s);
  if (fnMatch) return `F${fnMatch[1]}`;
  return s;
}

function normalizeModifier(raw) {
  const lower = String(raw ?? '').trim().toLowerCase();
  return MOD_ALIASES[lower] ?? lower;
}

export function createHyprlandTools({ exec = runBin, execBuffer = runBinBuffer, launch = spawnDetached, allowShell = () => true, findDesktop = findDesktopEntry } = {}) {
  async function hasBin(bin) {
    const r = await exec('bash', ['-lc', `command -v ${JSON.stringify(bin)} >/dev/null 2>&1`]);
    return r.ok;
  }

  /** Try Hyprland Lua (`hyprctl eval`) first, fall back to classic `hyprctl dispatch`. */
  async function hyprLuaOrClassic(luaCode, classicArgs) {
    const luaRes = await exec('hyprctl', ['eval', luaCode]);
    if (luaRes.ok && !/error:/i.test(luaRes.stdout)) return luaRes;
    return exec('hyprctl', ['dispatch', ...classicArgs]);
  }

  return {
    async listWindows() {
      const res = await exec('hyprctl', ['clients', '-j']);
      if (!res.ok) return { ok: false, error: res.error || res.stderr };
      try {
        const list = JSON.parse(res.stdout).map((w) => ({
          address: w.address,
          class: w.class,
          title: w.title,
          workspace: w.workspace?.name ?? w.workspace?.id,
          focused: Boolean(w.focusHistoryID === 0),
        }));
        return { ok: true, windows: list };
      } catch (err) {
        return { ok: false, error: `Failed to parse hyprctl clients: ${err.message}` };
      }
    },

    async focusWindow(query) {
      const listed = await this.listWindows();
      if (!listed.ok) return listed;
      const hit = matchWindow(listed.windows, query);
      if (!hit) return { ok: false, error: `No window matching "${query}".` };
      const addr = `address:${hit.address}`;
      const res = await hyprLuaOrClassic(
        `hl.dispatch(hl.dsp.focus({ window = ${luaStr(addr)} }))`,
        ['focuswindow', addr],
      );
      return res.ok ? { ok: true, focused: hit } : res;
    },

    async closeWindow(query) {
      const listed = await this.listWindows();
      if (!listed.ok) return listed;
      const hit = matchWindow(listed.windows, query);
      if (!hit) return { ok: false, error: `No window matching "${query}".` };
      const addr = `address:${hit.address}`;
      const res = await hyprLuaOrClassic(
        `hl.dispatch(hl.dsp.window.close({ window = ${luaStr(addr)} }))`,
        ['closewindow', addr],
      );
      return res.ok ? { ok: true, closed: hit } : res;
    },

    async fullscreenWindow(query, mode = 'fullscreen') {
      const targetMode = mode === 'maximized' ? 'maximized' : 'fullscreen';
      if (query) {
        const f = await this.focusWindow(query);
        if (!f.ok) return f;
      }
      const res = await hyprLuaOrClassic(
        `hl.dispatch(hl.dsp.window.fullscreen({ mode = ${luaStr(targetMode)} }))`,
        ['fullscreen', targetMode === 'maximized' ? '1' : '0'],
      );
      return res.ok ? { ok: true, mode: targetMode, target: query || 'active' } : res;
    },

    async switchWorkspace(workspace) {
      const ws = String(workspace ?? '').trim();
      if (!ws) return { ok: false, error: 'Workspace number or name is required.' };
      if (ws.startsWith('special:')) {
        const name = ws.slice('special:'.length);
        return hyprLuaOrClassic(
          `hl.dispatch(hl.dsp.workspace.toggle_special(${luaStr(name)}))`,
          ['togglespecialworkspace', name],
        );
      }
      return hyprLuaOrClassic(
        `hl.dispatch(hl.dsp.focus({ workspace = ${luaStr(ws)} }))`,
        ['workspace', ws],
      );
    },

    async openTarget(target) {
      const t = String(target ?? '').trim();
      if (!t) return { ok: false, error: 'App name, URL, or path is required.' };
      // 1. URLs and filesystem paths
      if (/^https?:\/\//i.test(t) || t.startsWith('/') || t.startsWith('~')) {
        const expanded = t.startsWith('~') ? path.join(os.homedir(), t.slice(1)) : t;
        return launch(`xdg-open ${JSON.stringify(expanded)}`);
      }
      // Clean casual suffixes like "concat app", "flea apps", "Chrome browser"
      const cleaned = t.replace(/\s+(?:apps?|browser|window)$/i, '').trim() || t;
      const lower = cleaned.toLowerCase();
      // 2. Direct binary (exact or lowercase, including ~/.local/bin)
      const binName = cleaned.split(/\s+/)[0];
      if (await hasBin(binName)) {
        return launch(cleaned);
      }
      const lowerBin = binName.toLowerCase();
      if (lowerBin !== binName && (await hasBin(lowerBin))) {
        return launch(cleaned.replace(binName, lowerBin));
      }
      // 3. Common aliases (Chrome, Files, Terminal, VS Code, default browser, etc.)
      for (const candidate of APP_ALIASES[t.toLowerCase()] ?? APP_ALIASES[lower] ?? []) {
        if (await hasBin(candidate)) {
          return launch(candidate);
        }
      }
      // 4. Installed .desktop application lookup (use its real Exec= command directly)
      const entry = findDesktop(cleaned);
      if (entry) {
        const cmd = entry.execCmd || `gtk-launch ${entry.id}`;
        const res = await launch(cmd);
        return res.ok ? { ...res, desktop: entry.id } : res;
      }
      return { ok: false, error: `Could not find app or command "${t}" on this system.` };
    },

    async notify(title, body = '') {
      return exec('notify-send', [String(title || 'Marchmellow'), String(body || '')]);
    },

    async clipboardCopy(text) {
      return exec('wl-copy', [String(text ?? '')]);
    },

    async clipboardPaste() {
      return exec('wl-paste', ['--no-newline']);
    },

    async captureScreen() {
      const res = await execBuffer('grim', ['-t', 'jpeg', '-q', '65', '-'], { timeoutMs: 10_000, maxBuffer: 16 * 1024 * 1024 });
      if (!res.ok || !res.buffer?.length) {
        return { ok: false, error: res.error || res.stderr || 'Failed to capture screen with grim.' };
      }
      return {
        ok: true,
        output: 'Captured current screen image. Describe what you see.',
        images: [{ data: res.buffer.toString('base64'), mediaType: 'image/jpeg' }],
      };
    },

    async typeText(text, { window, pressEnter = false } = {}) {
      const str = String(text ?? '');
      if (!str) return { ok: false, error: 'Text to type is required.' };
      if (window) {
        const focused = await this.focusWindow(window);
        if (!focused.ok) return focused;
        await new Promise((r) => setTimeout(r, 120));
      }
      const res = await exec('wtype', ['--', str]);
      if (!res.ok) {
        return { ok: false, error: res.error || res.stderr || 'Failed to type text with wtype.' };
      }
      if (pressEnter) {
        const enterRes = await exec('wtype', ['-k', 'Return']);
        if (!enterRes.ok) {
          return { ok: false, error: enterRes.error || enterRes.stderr || 'Failed to press Return with wtype.' };
        }
      }
      return { ok: true, typed: str, pressEnter: Boolean(pressEnter) };
    },

    async pressKey(key, { modifiers = [], window } = {}) {
      const rawKey = String(key ?? '').trim();
      if (!rawKey) return { ok: false, error: 'Key is required.' };

      const comboParts = rawKey.includes('+') && rawKey !== '+'
        ? rawKey.split('+').map((p) => p.trim()).filter(Boolean)
        : [rawKey];

      const keyPart = comboParts.pop();
      const rawMods = [
        ...(Array.isArray(modifiers) ? modifiers : []),
        ...comboParts,
      ];

      const resolvedKey = normalizeKeyName(keyPart);
      if (!resolvedKey) return { ok: false, error: 'Key is required.' };

      const resolvedMods = [];
      for (const m of rawMods) {
        const norm = normalizeModifier(m);
        if (norm && !resolvedMods.includes(norm)) {
          resolvedMods.push(norm);
        }
      }

      if (window) {
        const focused = await this.focusWindow(window);
        if (!focused.ok) return focused;
        await new Promise((r) => setTimeout(r, 120));
      }

      const keyArgs =
        resolvedMods.length > 0 && resolvedKey.length === 1
          ? [resolvedKey]
          : resolvedKey.length === 1
            ? ['--', resolvedKey]
            : ['-k', resolvedKey];

      const argv = [
        ...resolvedMods.flatMap((m) => ['-M', m]),
        ...keyArgs,
        ...resolvedMods.flatMap((m) => ['-m', m]),
      ];

      const res = await exec('wtype', argv);
      if (!res.ok) {
        return { ok: false, error: res.error || res.stderr || 'Failed to press key with wtype.' };
      }
      return { ok: true, key: resolvedKey, modifiers: resolvedMods };
    },

    async runShell(command, { cwd } = {}) {
      if (!allowShell()) return { ok: false, error: 'Shell execution is disabled in settings.' };
      const cmd = String(command ?? '').trim();
      if (!cmd) return { ok: false, error: 'Command is empty.' };
      if (DANGEROUS_RE.test(cmd)) {
        return { ok: false, error: 'Blocked destructive shell command for safety.' };
      }
      const res = await exec('bash', ['-lc', cmd], { cwd, timeoutMs: 25_000 });
      return {
        ok: res.ok,
        stdout: res.stdout.slice(0, 8000),
        stderr: res.stderr.slice(0, 2000),
        ...(res.error ? { error: res.error } : {}),
      };
    },
  };
}
