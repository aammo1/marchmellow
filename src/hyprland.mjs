import { execFile } from 'node:child_process';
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
      if (id.toLowerCase() === q) return id;
      let text = '';
      try { text = readFileSync(path.join(dir, file), 'utf8'); } catch { continue; }
      if (/^NoDisplay=true$/m.test(text)) continue;
      const nameMatch = /^Name=(.+)$/m.exec(text);
      const appName = nameMatch ? nameMatch[1].trim().toLowerCase() : '';
      if (appName === q) return id;
      if (!partial && (appName.includes(q) || id.toLowerCase().includes(q))) {
        partial = id;
      }
    }
  }
  return partial;
}

export function createHyprlandTools({ exec = runBin, allowShell = () => true, findDesktop = findDesktopEntry } = {}) {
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
        return exec('hyprctl', ['dispatch', 'exec', `xdg-open ${JSON.stringify(expanded)}`]);
      }
      // 2. Direct binary if it exists in PATH
      const binName = t.split(/\s+/)[0];
      if (await hasBin(binName)) {
        return exec('hyprctl', ['dispatch', 'exec', t]);
      }
      // 3. Common aliases (Chrome, Files, Terminal, VS Code, etc.)
      const lower = t.toLowerCase();
      for (const candidate of APP_ALIASES[lower] ?? []) {
        if (await hasBin(candidate)) {
          return exec('hyprctl', ['dispatch', 'exec', candidate]);
        }
      }
      // 4. Installed .desktop application lookup via gtk-launch
      const desktopId = findDesktop(t);
      if (desktopId) {
        const res = await exec('hyprctl', ['dispatch', 'exec', `gtk-launch ${JSON.stringify(desktopId)}`]);
        return res.ok ? { ok: true, launched: desktopId } : res;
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
