import { accessSync, constants as fsConstants, existsSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_OLLAMA_BASE_URL, loadConfig } from './config.mjs';
import { resolveVault } from './secondbrain.mjs';

const PROBE_TIMEOUT_MS = 1500;

function defaultWhich(bin, env = process.env) {
  const target = String(bin || '').trim();
  if (!target) return null;
  if (target.includes(path.sep)) {
    try {
      accessSync(target, fsConstants.X_OK);
      return target;
    } catch {
      return null;
    }
  }
  try {
    const out = execFileSync('which', [target], {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

async function fetchWithTimeout(fetchImpl, url, timeoutMs = PROBE_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { method: 'GET', signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function parseNodeMajor(nodeVersion) {
  const raw = String(nodeVersion || '').trim().replace(/^v/i, '');
  const major = Number(raw.split('.')[0]);
  return Number.isFinite(major) ? major : NaN;
}

export async function runDoctor({
  projectDir = process.cwd(),
  home = os.homedir(),
  env = process.env,
  nodeVersion = process.versions.node,
  whichImpl,
  fetchImpl = globalThis.fetch,
} = {}) {
  const config = loadConfig({ projectDir, home, env });
  const which = whichImpl ?? ((bin) => defaultWhich(bin, env));
  const checks = [];

  // 1. Node.js >= 22.0.0
  const displayNode = String(nodeVersion || '').startsWith('v') ? String(nodeVersion) : `v${nodeVersion}`;
  const major = parseNodeMajor(nodeVersion);
  if (Number.isFinite(major) && major >= 22) {
    checks.push({
      id: 'node',
      label: 'Node.js',
      status: 'ok',
      detail: `${displayNode} (>= 22.0.0)`,
    });
  } else {
    checks.push({
      id: 'node',
      label: 'Node.js',
      status: 'fail',
      detail: `${displayNode || 'unknown'} (requires >= 22.0.0)`,
    });
  }

  // 2. PipeWire (pw-record + pw-play)
  const pwRecord = await which('pw-record');
  const pwPlay = await which('pw-play');
  if (pwRecord && pwPlay) {
    checks.push({
      id: 'pipewire',
      label: 'PipeWire audio',
      status: 'ok',
      detail: `pw-record, pw-play found`,
    });
  } else {
    const missing = [];
    if (!pwRecord) missing.push('pw-record');
    if (!pwPlay) missing.push('pw-play');
    checks.push({
      id: 'pipewire',
      label: 'PipeWire audio',
      status: 'fail',
      detail: `missing ${missing.join(', ')} on PATH (install pipewire)`,
    });
  }

  // 3. Hyprland (hyprctl)
  const hyprctl = await which('hyprctl');
  if (hyprctl) {
    checks.push({
      id: 'hyprctl',
      label: 'Hyprland (hyprctl)',
      status: 'ok',
      detail: String(hyprctl),
    });
  } else {
    checks.push({
      id: 'hyprctl',
      label: 'Hyprland (hyprctl)',
      status: 'warn',
      detail: 'hyprctl not found on PATH (window control disabled outside Hyprland)',
    });
  }

  // 4. HyprUse
  const hypruseBin = config.hypruseBin || 'hypruse';
  const hyprusePath = await which(hypruseBin);
  if (hyprusePath) {
    const bgNote = config.hypruseBackground ? ' (HYPRUSE_BACKGROUND=1)' : '';
    checks.push({
      id: 'hypruse',
      label: 'HyprUse agent',
      status: 'ok',
      detail: `${hyprusePath}${bgNote}`,
    });
  } else {
    const bgNote = config.hypruseBackground ? '; HYPRUSE_BACKGROUND=1 set' : '';
    checks.push({
      id: 'hypruse',
      label: 'HyprUse agent',
      status: 'warn',
      detail: `${hypruseBin} not found on PATH (install: yay -S hypruse${bgNote})`,
    });
  }

  // 5. BrowserOS MCP
  if (config.browserosMcpBin) {
    const binPath = await which(config.browserosMcpBin);
    if (binPath) {
      checks.push({
        id: 'browseros',
        label: 'BrowserOS MCP',
        status: 'ok',
        detail: `stdio binary ${binPath}`,
      });
    } else {
      checks.push({
        id: 'browseros',
        label: 'BrowserOS MCP',
        status: 'warn',
        detail: `${config.browserosMcpBin} not found on PATH`,
      });
    }
  } else if (config.browserosMcpUrl) {
    try {
      const res = await fetchWithTimeout(fetchImpl, config.browserosMcpUrl);
      const reachable = Boolean(res && (res.ok || (typeof res.status === 'number' && res.status >= 200 && res.status < 500)));
      if (reachable) {
        checks.push({
          id: 'browseros',
          label: 'BrowserOS MCP',
          status: 'ok',
          detail: `${config.browserosMcpUrl} (HTTP ${res.status ?? 200})`,
        });
      } else {
        checks.push({
          id: 'browseros',
          label: 'BrowserOS MCP',
          status: 'warn',
          detail: `${config.browserosMcpUrl} unavailable (HTTP ${res?.status ?? 'error'})`,
        });
      }
    } catch (err) {
      checks.push({
        id: 'browseros',
        label: 'BrowserOS MCP',
        status: 'warn',
        detail: `${config.browserosMcpUrl} offline (${err?.name === 'AbortError' ? 'timeout' : err?.message || 'unreachable'})`,
      });
    }
  } else {
    checks.push({
      id: 'browseros',
      label: 'BrowserOS MCP',
      status: 'warn',
      detail: 'not configured',
    });
  }

  // 6. Second Brain vault
  const vault = resolveVault(config.secondBrainDir, home);
  if (!vault) {
    checks.push({
      id: 'secondBrain',
      label: 'Second Brain vault',
      status: 'warn',
      detail: `${config.secondBrainDir || '(unset)'} missing or outside home`,
    });
  } else {
    const missing = [];
    if (!existsSync(path.join(vault.root, 'AGENTS.md'))) missing.push('AGENTS.md');
    if (!vault.raw) missing.push('_raw');
    if (!vault.context) missing.push('_context');
    if (!vault.research) missing.push('_research');
    if (!vault.projects) missing.push('projects');
    if (missing.length === 0) {
      checks.push({
        id: 'secondBrain',
        label: 'Second Brain vault',
        status: 'ok',
        detail: `${vault.root} (4-folder layout ready)`,
      });
    } else {
      checks.push({
        id: 'secondBrain',
        label: 'Second Brain vault',
        status: 'warn',
        detail: `${vault.root} partial layout (missing ${missing.join(', ')})`,
      });
    }
  }

  // 7. LLM provider credentials / reachability
  if (config.brainProvider === 'ollama' || config.brainBaseUrl) {
    const base = (config.brainBaseUrl || DEFAULT_OLLAMA_BASE_URL).replace(/\/+$/, '');
    const modelsUrl = `${base}/models`;
    let okReachable = false;
    let detail = '';
    try {
      const res = await fetchWithTimeout(fetchImpl, modelsUrl);
      if (res && res.ok) {
        okReachable = true;
        detail = `${config.brainProvider}/${config.brainModel} reachable at ${modelsUrl}`;
      } else if (config.brainProvider === 'ollama') {
        const tagsUrl = `${base.replace(/\/v1$/, '')}/api/tags`;
        const resTags = await fetchWithTimeout(fetchImpl, tagsUrl);
        if (resTags && resTags.ok) {
          okReachable = true;
          detail = `${config.brainProvider}/${config.brainModel} reachable at ${tagsUrl}`;
        } else {
          detail = `${config.brainProvider} unreachable at ${modelsUrl} (HTTP ${res?.status ?? 'error'})`;
        }
      } else {
        detail = `${config.brainProvider} unreachable at ${modelsUrl} (HTTP ${res?.status ?? 'error'})`;
      }
    } catch (err) {
      detail = `${config.brainProvider} unreachable at ${modelsUrl} (${err?.name === 'AbortError' ? 'timeout' : err?.message || 'error'})`;
    }
    checks.push({
      id: 'llm',
      label: 'LLM provider',
      status: okReachable ? 'ok' : 'fail',
      detail,
    });
  } else {
    const apiKey = config.brainApiKey || config.geminiApiKey;
    if (apiKey) {
      checks.push({
        id: 'llm',
        label: 'LLM provider',
        status: 'ok',
        detail: `${config.brainProvider}/${config.brainModel} (API key configured)`,
      });
    } else {
      checks.push({
        id: 'llm',
        label: 'LLM provider',
        status: 'fail',
        detail: `missing API key for ${config.brainProvider} (set GEMINI_API_KEY or BRAIN_API_KEY)`,
      });
    }
  }

  const ok = checks.every((c) => c.status !== 'fail');
  return { ok, checks };
}

export function formatDoctorReport(report) {
  const tagMap = {
    ok: '[OK]  ',
    warn: '[WARN]',
    fail: '[FAIL]',
  };
  const labelWidth = Math.max(
    ...report.checks.map((c) => String(c.label || c.id).length),
    18,
  );
  const lines = [
    'Marchmellow Doctor',
    '──────────────────',
  ];
  let okCount = 0;
  let warnCount = 0;
  let failCount = 0;
  for (const check of report.checks) {
    if (check.status === 'ok') okCount += 1;
    else if (check.status === 'warn') warnCount += 1;
    else if (check.status === 'fail') failCount += 1;
    const tag = tagMap[check.status] || `[${String(check.status).toUpperCase()}]`;
    const label = String(check.label || check.id).padEnd(labelWidth, ' ');
    lines.push(`${tag} ${label}  ${check.detail}`);
  }
  const verdict = report.ok
    ? warnCount > 0
      ? 'Ready (with warnings)'
      : 'Ready'
    : 'Failed';
  lines.push('');
  lines.push(`Summary: ${okCount} ok, ${warnCount} warn, ${failCount} fail — ${verdict}`);
  return lines.join('\n');
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isExecutedDirectly()) {
  const report = await runDoctor();
  process.stdout.write(`${formatDoctorReport(report)}\n`);
  process.exitCode = report.ok ? 0 : 1;
}
