import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_SAFETY_CONFIG = Object.freeze({
  allowActions: false,
  skipAllow: false,
  rawReadOnly: true,
});

export const HANDS_OFF_APPS = Object.freeze([
  'ghostty',
  'alacritty',
  'kitty',
  'foot',
  'wezterm',
  'konsole',
  'gnome-terminal',
  'xterm',
  'urxvt',
  'tmux',
  '1password',
  'bitwarden',
  'keepass',
  'keepassxc',
  'pass',
  'gopass',
  'enpass',
  'dashlane',
  'lastpass',
  'proton-pass',
  'gnome-keyring',
  'seahorse',
  'polkit',
]);

const BOUNDARY_ONLY_APPS = new Set(['pass', 'foot']);

const SENSITIVE_HOME_DIRS = Object.freeze([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  path.join('.mozilla', 'firefox'),
  path.join('.config', 'google-chrome'),
  path.join('.config', 'chromium'),
  path.join('.config', 'BraveSoftware'),
  path.join('.config', 'BrowserOS'),
  path.join('.config', 'microsoft-edge'),
]);

const SENSITIVE_HOME_FILES = Object.freeze([
  path.join('.gg', 'auth.json'),
]);

const SENSITIVE_BROWSER_BASENAMES = new Set([
  'cookies',
  'login data',
  'web data',
  'local state',
  'key4.db',
  'logins.json',
  'cookies.sqlite',
  'cert9.db',
]);

const SAFE_ENV_READ_BASENAMES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
]);

const READ_ONLY_MCP_HINTS = [
  'tabs',
  'list',
  'get',
  'read',
  'snapshot',
  'desktop',
  'ui',
  'marks',
  'screenshot',
  'content',
  'text',
  'html',
  'title',
  'info',
  'status',
  'search',
  'find',
  'query',
  'inspect',
  'tree',
  'windows',
  'workspaces',
];

const MUTATING_MCP_HINTS = [
  'click',
  'type',
  'fill',
  'input',
  'press',
  'key',
  'submit',
  'navigate',
  'goto',
  'open',
  'launch',
  'close',
  'kill',
  'new',
  'create',
  'delete',
  'remove',
  'write',
  'edit',
  'update',
  'set',
  'eval',
  'execute',
  'exec',
  'run',
  'scroll',
  'move',
  'drag',
  'hover',
  'select',
  'check',
  'uncheck',
  'upload',
  'download',
  'reload',
  'back',
  'forward',
  'switch',
  'focus',
  'dispatch',
  'resize',
  'toggle',
  'send',
  'post',
  'put',
  'patch',
  'clear',
  'paste',
  'copy',
];

const MAX_SYMLINK_DEPTH = 40;

function expandTilde(p, home = os.homedir()) {
  const s = String(p ?? '').trim();
  if (!s) return '';
  if (s === '~') return home;
  if (s.startsWith('~/')) return path.join(home, s.slice(2));
  return s;
}

function resolveRealPathInternal(targetPath, baseDir, home, depth) {
  if (depth > MAX_SYMLINK_DEPTH) {
    return path.resolve(baseDir, targetPath);
  }

  const expandedBase = expandTilde(baseDir || process.cwd(), home) || process.cwd();
  const expandedTarget = expandTilde(targetPath, home);
  const resolved = expandedTarget
    ? path.resolve(expandedBase, expandedTarget)
    : path.resolve(expandedBase);

  let current = resolved;
  const tail = [];

  while (true) {
    if (existsSync(current)) {
      let realAncestor;
      try {
        realAncestor = realpathSync(current);
      } catch {
        realAncestor = current;
      }
      return tail.length ? path.join(realAncestor, ...tail.reverse()) : realAncestor;
    }

    // Handle dangling symlinks so a symlink pointing to a non-existent file
    // inside _raw/ or ~/.ssh/ cannot bypass realpath resolution.
    try {
      const st = lstatSync(current);
      if (st.isSymbolicLink()) {
        const linkTarget = readlinkSync(current);
        const nextBase = path.dirname(current);
        const combined = tail.length
          ? path.join(linkTarget, ...tail.reverse())
          : linkTarget;
        return resolveRealPathInternal(combined, nextBase, home, depth + 1);
      }
    } catch {
      // Not a symlink / does not exist; walk up.
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return tail.length ? path.join(current, ...tail.reverse()) : current;
    }
    tail.push(path.basename(current));
    current = parent;
  }
}

export function resolveRealPathSafe(targetPath, baseDir = process.cwd(), home = os.homedir()) {
  return resolveRealPathInternal(targetPath, baseDir, home, 0);
}

function isPathInside(childPath, parentPath) {
  const rel = path.relative(parentPath, childPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collectStrings(value, out = []) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed) out.push(trimmed);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
    return out;
  }
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) collectStrings(v, out);
  }
  return out;
}

function pickArgString(args, keys) {
  if (!args || typeof args !== 'object') return '';
  for (const key of keys) {
    if (typeof args[key] === 'string' && args[key].trim()) {
      return args[key].trim();
    }
  }
  return '';
}

function isReadOnlyMcpToolName(toolName) {
  const lower = String(toolName ?? '').toLowerCase();
  const tokens = lower.split(/[^a-z0-9]+/).filter(Boolean);
  const hasMutating = tokens.some((t) => MUTATING_MCP_HINTS.includes(t));
  if (hasMutating) return false;
  return tokens.some((t) => READ_ONLY_MCP_HINTS.includes(t));
}

export function createSafetyPolicy(options = {}) {
  let allowActions = Boolean(options.allowActions ?? DEFAULT_SAFETY_CONFIG.allowActions);
  const skipAllow = Boolean(options.skipAllow ?? DEFAULT_SAFETY_CONFIG.skipAllow);
  // rawReadOnly is fixed to true and cannot be disabled.
  const rawReadOnly = true;

  const home = options.home ?? os.homedir();
  const defaultCwd = options.cwd ?? process.cwd();
  const resolvedHome = resolveRealPathSafe(home, defaultCwd, home);

  function getSecondBrainDir() {
    const raw =
      typeof options.getSecondBrainDir === 'function'
        ? options.getSecondBrainDir()
        : options.secondBrainDir;
    if (!raw) return '';
    return resolveRealPathSafe(raw, defaultCwd, home);
  }

  function getAllowedRoots() {
    const rawRoots =
      typeof options.getAllowedRoots === 'function'
        ? options.getAllowedRoots()
        : options.allowedRoots;
    const list = Array.isArray(rawRoots)
      ? rawRoots
      : [defaultCwd, getSecondBrainDir()].filter(Boolean);
    return list
      .filter((r) => typeof r === 'string' && r.trim())
      .map((r) => resolveRealPathSafe(r, defaultCwd, home));
  }

  function getConfig() {
    return Object.freeze({
      allowActions,
      skipAllow,
      rawReadOnly,
    });
  }

  function setAllowActions(val) {
    allowActions = Boolean(val);
    return getConfig();
  }

  function checkSensitivePath(resolvedPath, mode) {
    for (const relDir of SENSITIVE_HOME_DIRS) {
      const sensitiveDir = resolveRealPathSafe(path.join(resolvedHome, relDir), resolvedHome, home);
      if (isPathInside(resolvedPath, sensitiveDir)) {
        return `Access blocked to sensitive path: ~/${relDir}`;
      }
    }

    for (const relFile of SENSITIVE_HOME_FILES) {
      const sensitiveFile = resolveRealPathSafe(path.join(resolvedHome, relFile), resolvedHome, home);
      if (resolvedPath === sensitiveFile || isPathInside(resolvedPath, sensitiveFile)) {
        return `Access blocked to sensitive credential file: ~/${relFile}`;
      }
    }

    const base = path.basename(resolvedPath);
    const lowerBase = base.toLowerCase();

    if (lowerBase === '.env' || lowerBase.startsWith('.env.')) {
      if (mode === 'read' && SAFE_ENV_READ_BASENAMES.has(lowerBase)) {
        return null;
      }
      return `Access blocked to environment secret file: ${base}`;
    }

    if (SENSITIVE_BROWSER_BASENAMES.has(lowerBase)) {
      return `Access blocked to browser credential/cookie database: ${base}`;
    }

    return null;
  }

  function checkPath(targetPath, { mode = 'read', cwd } = {}) {
    const normalizedMode = mode === 'read' ? 'read' : 'write';
    const effectiveCwd = cwd || defaultCwd;
    const resolvedPath = resolveRealPathSafe(targetPath, effectiveCwd, home);

    const sensitiveReason = checkSensitivePath(resolvedPath, normalizedMode);
    if (sensitiveReason) {
      return { decision: 'block', reason: sensitiveReason, resolvedPath };
    }

    if (normalizedMode !== 'read') {
      const sbDir = getSecondBrainDir();
      if (sbDir) {
        for (const rawName of ['_raw', 'raw']) {
          const rawDir = resolveRealPathSafe(path.join(sbDir, rawName), sbDir, home);
          if (isPathInside(resolvedPath, rawDir)) {
            return {
              decision: 'block',
              reason: `Second Brain ${rawName}/ is strictly read-only`,
              resolvedPath,
            };
          }
        }
      }
    }

    const roots = getAllowedRoots();
    const inAllowedRoots = roots.some((root) => isPathInside(resolvedPath, root));
    if (!inAllowedRoots) {
      if (!allowActions) {
        return {
          decision: 'block',
          reason: 'Path is outside allowed roots and actions are disabled (allowActions is false)',
          resolvedPath,
        };
      }
      return {
        decision: 'approve',
        reason: 'Path is outside allowed roots and requires explicit approval',
        resolvedPath,
      };
    }

    if (normalizedMode === 'read') {
      return {
        decision: 'allow',
        reason: 'Read allowed inside allowed roots',
        resolvedPath,
      };
    }

    if (!allowActions) {
      return {
        decision: 'block',
        reason: 'Read-only mode (allowActions is false)',
        resolvedPath,
      };
    }

    return {
      decision: skipAllow ? 'allow' : 'approve',
      reason: skipAllow
        ? 'Write allowed (skipAllow is true)'
        : 'Write requires explicit approval',
      resolvedPath,
    };
  }

  function checkCommand(command, { cwd } = {}) {
    void cwd;
    const cmd = String(command ?? '').trim();
    if (!cmd) {
      return { decision: 'block', reason: 'Empty shell command blocked' };
    }

    // 1. Privilege escalation
    if (/(?:^|[;&|(\s`])(?:sudo|doas)(?:\s|$)/i.test(cmd)) {
      return { decision: 'block', reason: 'Privilege escalation command blocked (sudo/doas)' };
    }
    if (/(?:^|[;&|(\s`])su(?:\s+|$)/.test(cmd)) {
      return { decision: 'block', reason: 'Privilege escalation command blocked (su)' };
    }

    // 2. Disk/filesystem destruction
    if (/(?:^|[;&|(\s`])mkfs(?:\.[a-z0-9]+)?(?:\s|$)/i.test(cmd)) {
      return { decision: 'block', reason: 'Destructive filesystem command blocked (mkfs)' };
    }
    if (/(?:^|[;&|(\s`])dd(?:\s|$)/.test(cmd)) {
      return { decision: 'block', reason: 'Destructive block device command blocked (dd)' };
    }

    // 3. Catastrophic rm patterns (combined flags, split flags, ~, /, /*)
    const rmDangerousPatterns = [
      /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+\//i,
      /\brm\s+-[a-z]*f[a-z]*r[a-z]*\s+\//i,
      /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+(?:~|\$HOME|\$\{HOME\})/i,
      /\brm\s+-[a-z]*f[a-z]*r[a-z]*\s+(?:~|\$HOME|\$\{HOME\})/i,
      /\brm\s+(?:[^\n;&|]*\s)?-[a-z]*r[a-z]*\s+-[a-z]*f[a-z]*\s+(?:\/|~|\$HOME|\$\{HOME\})/i,
      /\brm\s+(?:[^\n;&|]*\s)?-[a-z]*f[a-z]*\s+-[a-z]*r[a-z]*\s+(?:\/|~|\$HOME|\$\{HOME\})/i,
      /\brm\s+[^\n;&|]*--recursive[^\n;&|]*--force[^\n;&|]*\s+(?:\/|~|\$HOME|\$\{HOME\})/i,
      /\brm\s+[^\n;&|]*--force[^\n;&|]*--recursive[^\n;&|]*\s+(?:\/|~|\$HOME|\$\{HOME\})/i,
      /\brm\s+[^\n;&|]*--no-preserve-root/i,
    ];
    for (const re of rmDangerousPatterns) {
      if (re.test(cmd)) {
        return { decision: 'block', reason: 'Destructive rm command blocked' };
      }
    }

    // 4. systemctl (allow --user only when not modifying system units)
    if (/(?:^|[;&|(\s`])systemctl(?:\s|$)/i.test(cmd)) {
      const hasUserFlag = /(?:^|\s)--user(?:\s|$)/.test(cmd);
      const touchesSystemUnits =
        /(?:^|\s)--system(?:\s|$)|\/(?:etc|usr\/lib|lib)\/systemd\/system/i.test(cmd);
      if (!hasUserFlag || touchesSystemUnits) {
        return {
          decision: 'block',
          reason: 'System-level systemctl command blocked (only --user is permitted)',
        };
      }
    }

    // 5. Power / shutdown commands
    if (/(?:^|[;&|(\s`])(?:shutdown|reboot|poweroff)(?:\s|$)/i.test(cmd)) {
      return { decision: 'block', reason: 'System power command blocked (shutdown/reboot/poweroff)' };
    }

    // 6. Remote pipe-to-shell
    if (/\b(?:curl|wget)\b[^|\n]*\|\s*(?:env\s+)?(?:sh|bash|zsh|dash|fish)\b/i.test(cmd)) {
      return { decision: 'block', reason: 'Remote pipe-to-shell command blocked' };
    }

    // 7. Fork bombs
    if (
      /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;?\s*:/.test(cmd) ||
      /\b([a-z_][a-z0-9_]*)\(\)\s*\{\s*\1\s*\|\s*\1\s*&\s*\}/i.test(cmd)
    ) {
      return { decision: 'block', reason: 'Fork bomb command blocked' };
    }

    // 8. Commands referencing sensitive paths
    const escapedHome = escapeRegExp(resolvedHome);
    const sensitiveCmdPatterns = [
      /(?:~|\$HOME|\$\{HOME\})\/\.(?:ssh|aws|gnupg|kube)(?:\/|\s|$|['"`])/i,
      /(?:~|\$HOME|\$\{HOME\})\/\.gg\/auth\.json(?:\s|$|['"`])/i,
      new RegExp(`${escapedHome}/\\.(?:ssh|aws|gnupg|kube)(?:/|\\s|$|['"\`])`, 'i'),
      new RegExp(`${escapedHome}/\\.gg/auth\\.json(?:\\s|$|['"\`])`, 'i'),
      /(?:^|[\s'"`])\/[^\s'"`]*\/\.(?:ssh|aws|gnupg|kube)(?:\/|\s|$|['"`])/i,
      /(?:^|[\s'"`])\/[^\s'"`]*\/\.gg\/auth\.json(?:\s|$|['"`])/i,
    ];
    for (const re of sensitiveCmdPatterns) {
      if (re.test(cmd)) {
        return { decision: 'block', reason: 'Command referencing sensitive credentials/keys blocked' };
      }
    }

    // 9. Commands redirecting or writing into _raw/ (or Second Brain raw/)
    const sbDir = getSecondBrainDir();
    const rawTargets = ['_raw'];
    if (sbDir) {
      rawTargets.push(path.join(sbDir, '_raw'), path.join(sbDir, 'raw'));
    }
    for (const target of rawTargets) {
      const esc = escapeRegExp(target);
      const redirectRe = new RegExp(`>{1,2}\\s*['"\`]?[^\\s'"\`;&|]*${esc}(?:/|\\s|$|['"\`])`, 'i');
      const writeCmdRe = new RegExp(
        `\\b(?:tee|cp|mv|rm|touch|mkdir|truncate|install|ln|chmod|chown|sed\\s+-i)\\b[^\\n;&|]*${esc}(?:/|\\s|$|['"\`])`,
        'i',
      );
      if (redirectRe.test(cmd) || writeCmdRe.test(cmd)) {
        return {
          decision: 'block',
          reason: 'Shell command writing/modifying Second Brain _raw/ is blocked',
        };
      }
    }

    if (!allowActions) {
      return {
        decision: 'block',
        reason: 'Shell execution blocked in read-only mode (allowActions is false)',
      };
    }

    return {
      decision: skipAllow ? 'allow' : 'approve',
      reason: skipAllow
        ? 'Shell execution allowed (skipAllow is true)'
        : 'Shell execution requires explicit approval',
    };
  }

  function checkUiTarget(target) {
    const strings = collectStrings(target);
    if (strings.length === 0) {
      return { decision: 'allow', reason: 'No UI target specified' };
    }

    for (const raw of strings) {
      const lower = raw.toLowerCase();
      for (const app of HANDS_OFF_APPS) {
        if (BOUNDARY_ONLY_APPS.has(app)) {
          const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(app)}(?:$|[^a-z0-9])`, 'i');
          if (re.test(lower) || (app === 'foot' && /\bfootclient\b/i.test(lower))) {
            return {
              decision: 'block',
              reason: `UI automation blocked for hands-off app: ${app}`,
            };
          }
        } else if (lower.includes(app)) {
          return {
            decision: 'block',
            reason: `UI automation blocked for hands-off app: ${app}`,
          };
        }
      }
    }

    return { decision: 'allow', reason: 'UI target allowed' };
  }

  function gateAction(reasonPrefix) {
    if (!allowActions) {
      return {
        decision: 'block',
        reason: `${reasonPrefix} blocked in read-only mode (allowActions is false)`,
      };
    }
    return {
      decision: skipAllow ? 'allow' : 'approve',
      reason: skipAllow
        ? `${reasonPrefix} allowed (skipAllow is true)`
        : `${reasonPrefix} requires explicit approval`,
    };
  }

  function evaluateToolCall({ toolName, args = {}, cwd } = {}) {
    const name = String(toolName ?? '').trim();
    const safeArgs = args && typeof args === 'object' ? args : {};
    const effectiveCwd = cwd || defaultCwd;

    // 1. Built-in Pi read tools
    if (name === 'read' || name === 'ls' || name === 'find' || name === 'grep') {
      const pathArg =
        pickArgString(safeArgs, ['path', 'file_path', 'filePath', 'dir', 'directory']) ||
        effectiveCwd;
      return checkPath(pathArg, { mode: 'read', cwd: effectiveCwd });
    }

    // 2. Built-in Pi write tools
    if (name === 'write' || name === 'edit') {
      const pathArg = pickArgString(safeArgs, ['path', 'file_path', 'filePath']);
      if (!pathArg) {
        return { decision: 'block', reason: `Missing path argument for ${name}` };
      }
      return checkPath(pathArg, { mode: 'write', cwd: effectiveCwd });
    }

    // 3. Second Brain tools
    if (name === 'brain_read') {
      const sbDir = getSecondBrainDir() || effectiveCwd;
      const pathArg = pickArgString(safeArgs, ['path', 'file', 'note']);
      if (!pathArg) {
        return { decision: 'block', reason: 'Missing path argument for brain_read' };
      }
      return checkPath(pathArg, { mode: 'read', cwd: sbDir });
    }

    if (name === 'brain_search') {
      const sbDir = getSecondBrainDir();
      if (sbDir) {
        return checkPath(sbDir, { mode: 'read', cwd: sbDir });
      }
      return { decision: 'allow', reason: 'Read-only Second Brain search allowed' };
    }

    if (name === 'brain_write') {
      const sbDir = getSecondBrainDir() || effectiveCwd;
      const pathArg = pickArgString(safeArgs, ['path', 'file', 'note']);
      if (!pathArg) {
        return { decision: 'block', reason: 'Missing path argument for brain_write' };
      }
      return checkPath(pathArg, { mode: 'write', cwd: sbDir });
    }

    // 4. Shell tools
    if (name === 'bash' || name === 'run_shell' || name === 'powershell') {
      const cmdArg = pickArgString(safeArgs, ['command', 'cmd', 'script']);
      return checkCommand(cmdArg, { cwd: effectiveCwd });
    }

    // 5. Save skill (writes SKILL.md)
    if (name === 'save_skill') {
      return gateAction('Saving skill');
    }

    // 6. Clipboard
    if (name === 'clipboard') {
      const action = String(safeArgs.action ?? '').toLowerCase();
      if (action === 'paste') {
        return { decision: 'allow', reason: 'Clipboard read allowed' };
      }
      return gateAction('Clipboard write');
    }

    // 7. Read-only Marchmellow tools
    if (
      name === 'search_memories' ||
      name === 'list_commitments' ||
      name === 'use_skill' ||
      name === 'list_windows' ||
      name === 'see_screen' ||
      name === 'draw_diagram'
    ) {
      return { decision: 'allow', reason: 'Read-only tool allowed' };
    }

    // 8. Assistant memory/commitment/notification helpers
    if (
      name === 'remember' ||
      name === 'forget_memory' ||
      name === 'add_commitment' ||
      name === 'complete_commitment' ||
      name === 'notify'
    ) {
      return { decision: 'allow', reason: 'Assistant helper tool allowed' };
    }

    // 9. Native Wayland keyboard input tools (type_text, press_key)
    if (name === 'type_text' || name === 'press_key') {
      const target = [safeArgs.window, safeArgs.app, safeArgs.target].filter(Boolean);
      const uiCheck = checkUiTarget(target);
      if (uiCheck.decision === 'block') {
        return uiCheck;
      }
      return gateAction('Keyboard input');
    }

    // 10. UI / Window / Hyprland / hypruse_* tools
    if (
      name === 'focus_window' ||
      name === 'close_window' ||
      name === 'fullscreen_window' ||
      name === 'switch_workspace' ||
      name === 'open_app_or_url' ||
      name.startsWith('hypruse_')
    ) {
      const uiCheck = checkUiTarget(safeArgs);
      if (uiCheck.decision === 'block') {
        return uiCheck;
      }

      if (name.startsWith('hypruse_') && isReadOnlyMcpToolName(name)) {
        return { decision: 'allow', reason: 'Read-only desktop inspection allowed' };
      }

      return gateAction('Desktop/UI control');
    }

    // 10. Browser & generic MCP tools
    if (name.startsWith('browser_') || name.startsWith('mcp__')) {
      const uiCheck = checkUiTarget(safeArgs);
      if (uiCheck.decision === 'block') {
        return uiCheck;
      }

      if (isReadOnlyMcpToolName(name)) {
        return { decision: 'allow', reason: 'Read-only browser/MCP inspection allowed' };
      }

      return gateAction('Browser/MCP interaction');
    }

    // 11. Default fallback for any unrecognized tool
    return gateAction(`Tool "${name}"`);
  }

  function createPiSafetyExtension(brain) {
    return (pi) => {
      pi.on('tool_call', async (event, ctx) => {
        const args = event?.input ?? event?.args ?? {};
        const result = evaluateToolCall({
          toolName: event?.toolName,
          args,
          cwd: ctx?.cwd,
        });

        if (result.decision === 'block') {
          return { block: true, reason: result.reason };
        }

        if (result.decision === 'approve') {
          if (!brain || typeof brain.requestApproval !== 'function') {
            return { block: true, reason: `Denied by safety policy: ${result.reason}` };
          }
          const approved = await brain.requestApproval({
            toolName: event?.toolName,
            args,
            reason: result.reason,
            cwd: ctx?.cwd,
          });
          if (!approved) {
            return { block: true, reason: `Denied by user: ${result.reason}` };
          }
        }

        return undefined;
      });
    };
  }

  return {
    getConfig,
    setAllowActions,
    checkPath,
    checkCommand,
    checkUiTarget,
    evaluateToolCall,
    createPiSafetyExtension,
  };
}
