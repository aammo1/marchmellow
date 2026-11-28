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
  chromium: ['chromium', 'google-chrome-stable'],
  browser: ['chromium', 'google-chrome-stable', 'zen-browser', 'firefox'],
  zen: ['zen-browser', 'zen'],
  files: ['nautilus', 'thunar', 'dolphin', 'nemo'],
  'file manager': ['nautilus', 'thunar', 'dolphin', 'nemo'],
  terminal: ['ghostty', 'alacritty', 'kitty', 'foot'],
  vscode: ['code'],
  'vs code': ['code'],
  'visual studio code': ['code'],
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

export function createHyprlandTools({ exec = runBin, launch = spawnDetached, allowShell = () => true, findDesktop = findDesktopEntry } = {}) {
  async function hasBin(bin) {
    const r = await exec('bash', ['-lc', `command -v ${JSON.stringify(bin)} >/dev/null 2>&1`]);
    return r.ok;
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
      const q = String(query ?? '').trim().toLowerCase();
      if (!q) return { ok: false, error: 'Window query is required.' };
      const listed = await this.listWindows();
      if (!listed.ok) return listed;
      const hit = listed.windows.find(
        (w) =>
          w.address.toLowerCase() === q ||
          w.class.toLowerCase().includes(q) ||
          w.title.toLowerCase().includes(q),
      );
      if (!hit) return { ok: false, error: `No window matching "${query}".` };
      const res = await exec('hyprctl', ['dispatch', 'focuswindow', `address:${hit.address}`]);
      return res.ok ? { ok: true, focused: hit } : res;
    },

    async closeWindow(query) {
      const q = String(query ?? '').trim().toLowerCase();
      if (!q) return { ok: false, error: 'Window query is required.' };
      const listed = await this.listWindows();
      if (!listed.ok) return listed;
      const hit = listed.windows.find(
        (w) =>
          w.address.toLowerCase() === q ||
          w.class.toLowerCase().includes(q) ||
          w.title.toLowerCase().includes(q),
      );
      if (!hit) return { ok: false, error: `No window matching "${query}".` };
      const res = await exec('hyprctl', ['dispatch', 'closewindow', `address:${hit.address}`]);
      return res.ok ? { ok: true, closed: hit } : res;
    },

    async switchWorkspace(workspace) {
      const ws = String(workspace ?? '').trim();
      if (!ws) return { ok: false, error: 'Workspace number or name is required.' };
      return exec('hyprctl', ['dispatch', 'workspace', ws]);
    },

    async openTarget(target) {
      const t = String(target ?? '').trim();
      if (!t) return { ok: false, error: 'App name, URL, or path is required.' };
      // 1. URLs and filesystem paths
      if (/^https?:\/\//i.test(t) || t.startsWith('/') || t.startsWith('~')) {
        const expanded = t.startsWith('~') ? path.join(os.homedir(), t.slice(1)) : t;
        return launch(`xdg-open ${JSON.stringify(expanded)}`);
      }
      // Clean casual suffixes like "concat app" or "flea apps"
      const cleaned = t.replace(/\s+apps?$/i, '').trim();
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
      // 3. Common aliases (Chrome, Files, Terminal, VS Code, etc.)
      for (const candidate of APP_ALIASES[lower] ?? []) {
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
