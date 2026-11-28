import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const DANGEROUS_RE = /(?:^|[;&|\s])(rm\s+-[a-z]*r[a-z]*f[a-z]*\s+\/(?:\s|$)|mkfs\.|dd\s+if=|shutdown\b|reboot\b|poweroff\b|:\(\)\{:|chmod\s+-R\s+777\s+\/(?:\s|$))/i;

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

export function createHyprlandTools({ exec = runBin, allowShell = () => true } = {}) {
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
        (w) => w.address.toLowerCase() === q || w.class.toLowerCase().includes(q) || w.title.toLowerCase().includes(q),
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
      if (/^https?:\/\//i.test(t) || t.startsWith('/') || t.startsWith('~')) {
        return exec('hyprctl', ['dispatch', 'exec', `xdg-open ${JSON.stringify(t)}`]);
      }
      return exec('hyprctl', ['dispatch', 'exec', t]);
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
