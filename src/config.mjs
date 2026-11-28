import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_LIVE_MODEL = 'gemini-2.5-flash-native-audio-preview-09-2025';
export const DEFAULT_EXTRACTOR_MODEL = 'gemini-2.5-flash';
export const DEFAULT_VOICE = 'Aoede';
export const DEFAULT_PORT = 4789;
export const DEFAULT_BROWSEROS_URL = 'http://127.0.0.1:9100/mcp';

export function expandHome(p, home = os.homedir()) {
  const s = String(p ?? '').trim();
  if (!s) return '';
  if (s === '~') return home;
  if (s.startsWith('~/')) return path.join(home, s.slice(2));
  return s;
}

export function pathsFor(home = os.homedir()) {
  const rootDir = process.env.MARCHMELLOW_ROOT_DIR || path.join(home, 'marchmellow');
  const dataDir = process.env.MARCHMELLOW_DATA_DIR || path.join(rootDir, 'Data');
  const skillsDir = process.env.MARCHMELLOW_SKILLS_DIR || path.join(rootDir, 'Skills');
  const configDir = process.env.MARCHMELLOW_CONFIG_DIR || path.join(home, '.config', 'marchmellow');
  return {
    rootDir,
    dataDir,
    skillsDir,
    configDir,
    configFile: path.join(configDir, 'config.json'),
    memoryFile: path.join(dataDir, 'memory.json'),
    sessionsDir: path.join(dataDir, 'sessions'),
    defaultSecondBrainDir: path.join(home, 'tal7a marchmelowOS'),
  };
}

export function loadDotEnv(filePath) {
  if (!existsSync(filePath)) return {};
  const out = {};
  for (const rawLine of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  return out;
}

export function loadConfig({ projectDir = process.cwd(), home = os.homedir(), env = process.env } = {}) {
  const p = pathsFor(home);
  const dot = loadDotEnv(path.join(projectDir, '.env'));
  let saved = {};
  if (existsSync(p.configFile)) {
    try {
      saved = JSON.parse(readFileSync(p.configFile, 'utf8'));
    } catch {
      saved = {};
    }
  }
  const pick = (envKey, cfgKey, fallback = '') =>
    String(env[envKey] ?? dot[envKey] ?? saved[cfgKey] ?? fallback).trim();

  const rawBrain = pick('SECOND_BRAIN_DIR', 'secondBrainDir', p.defaultSecondBrainDir);

  return {
    geminiApiKey: pick('GEMINI_API_KEY', 'geminiApiKey', ''),
    liveModel: pick('LIVE_MODEL', 'liveModel', DEFAULT_LIVE_MODEL),
    extractorModel: pick('EXTRACTOR_MODEL', 'extractorModel', DEFAULT_EXTRACTOR_MODEL),
    voiceName: pick('VOICE_NAME', 'voiceName', DEFAULT_VOICE),
    speechLang: pick('SPEECH_LANG', 'speechLang', 'auto'),
    browserosMcpUrl: pick('BROWSEROS_MCP_URL', 'browserosMcpUrl', DEFAULT_BROWSEROS_URL),
    hypruseBin: pick('HYPRUSE_BIN', 'hypruseBin', 'hypruse'),
    secondBrainDir: expandHome(rawBrain, home),
    autoExtractFacts: saved.autoExtractFacts ?? true,
    port: Number(pick('PORT', 'port', String(DEFAULT_PORT))) || DEFAULT_PORT,
    allowShell: saved.allowShell ?? true,
    paths: p,
  };
}

export function saveConfigPatch(patch, { home = os.homedir() } = {}) {
  const p = pathsFor(home);
  mkdirSync(p.configDir, { recursive: true });
  let cur = {};
  if (existsSync(p.configFile)) {
    try {
      cur = JSON.parse(readFileSync(p.configFile, 'utf8'));
    } catch {
      cur = {};
    }
  }
  const allowed = [
    'geminiApiKey',
    'liveModel',
    'extractorModel',
    'voiceName',
    'speechLang',
    'browserosMcpUrl',
    'hypruseBin',
    'secondBrainDir',
    'autoExtractFacts',
    'allowShell',
  ];
  for (const k of allowed) {
    if (k in patch && patch[k] !== undefined) cur[k] = patch[k];
  }
  writeFileSync(p.configFile, JSON.stringify(cur, null, 2) + '\n', { mode: 0o600 });
  return cur;
}
