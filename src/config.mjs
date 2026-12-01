import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_LIVE_MODEL = 'gemini-2.5-flash-native-audio-preview-09-2025';
export const DEFAULT_EXTRACTOR_MODEL = 'gemini-2.5-flash';
export const DEFAULT_VOICE = 'Aoede';
export const DEFAULT_VOICE_MODE = 'pi';
export const DEFAULT_TTS_BIN = 'piper';
export const DEFAULT_TTS_RATE = 22050;
export const DEFAULT_PORT = 4789;
export const DEFAULT_BROWSEROS_URL = 'http://127.0.0.1:9010/mcp';
export const DEFAULT_BRAIN_PROVIDER = 'google';
export const DEFAULT_BRAIN_MODEL = 'gemini-2.5-flash';
export const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434/v1';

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
    defaultSecondBrainDir: path.join(home, 'marchmellow', 'SecondBrain'),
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
  const pick = (envKey, cfgKey, fallback = '') => {
    for (const candidate of [env[envKey], dot[envKey], cfgKey ? saved[cfgKey] : undefined, fallback]) {
      if (candidate === undefined || candidate === null) continue;
      const trimmed = String(candidate).trim();
      if (trimmed !== '') return trimmed;
    }
    return '';
  };

  const pickBool = (envKey, cfgKey, fallback = false) => {
    for (const candidate of [env[envKey], dot[envKey], cfgKey ? saved[cfgKey] : undefined]) {
      if (candidate === undefined || candidate === null) continue;
      if (typeof candidate === 'boolean') return candidate;
      const trimmed = String(candidate).trim().toLowerCase();
      if (trimmed === '') continue;
      if (['1', 'true', 'yes', 'on'].includes(trimmed)) return true;
      if (['0', 'false', 'no', 'off'].includes(trimmed)) return false;
    }
    return fallback;
  };

  const rawBrain = pick('SECOND_BRAIN_DIR', 'secondBrainDir', p.defaultSecondBrainDir);
  const geminiApiKey = pick('GEMINI_API_KEY', 'geminiApiKey', '');
  const brainProvider = pick('BRAIN_PROVIDER', 'brainProvider', DEFAULT_BRAIN_PROVIDER);
  const brainModel = pick('BRAIN_MODEL', 'brainModel', DEFAULT_BRAIN_MODEL);
  const brainBaseUrl = pick(
    'BRAIN_BASE_URL',
    'brainBaseUrl',
    brainProvider === 'ollama' ? DEFAULT_OLLAMA_BASE_URL : '',
  );
  const providerApiKeyFallback =
    brainProvider === 'google'
      ? geminiApiKey
      : brainProvider === 'openai'
        ? pick('OPENAI_API_KEY', null, '')
        : brainProvider === 'anthropic'
          ? pick('ANTHROPIC_API_KEY', null, '')
          : '';
  const brainApiKey = pick('BRAIN_API_KEY', 'brainApiKey', providerApiKeyFallback);
  const brainThinkingLevel = pick('BRAIN_THINKING_LEVEL', 'brainThinkingLevel', 'medium');

  return {
    geminiApiKey,
    liveModel: pick('LIVE_MODEL', 'liveModel', DEFAULT_LIVE_MODEL),
    extractorModel: pick('EXTRACTOR_MODEL', 'extractorModel', DEFAULT_EXTRACTOR_MODEL),
    voiceName: pick('VOICE_NAME', 'voiceName', DEFAULT_VOICE),
    voiceMode: pick('VOICE_MODE', 'voiceMode', DEFAULT_VOICE_MODE),
    ttsBin: pick('TTS_BIN', 'ttsBin', DEFAULT_TTS_BIN),
    ttsModel: pick('TTS_MODEL', 'ttsModel', ''),
    ttsRate: Number(pick('TTS_RATE', 'ttsRate', String(DEFAULT_TTS_RATE))) || DEFAULT_TTS_RATE,
    speechLang: pick('SPEECH_LANG', 'speechLang', 'auto'),
    browserosMcpUrl: pick('BROWSEROS_MCP_URL', 'browserosMcpUrl', DEFAULT_BROWSEROS_URL),
    browserosMcpBin: pick('BROWSEROS_MCP_BIN', 'browserosMcpBin', ''),
    hypruseBin: pick('HYPRUSE_BIN', 'hypruseBin', 'hypruse'),
    hypruseBackground: pickBool('HYPRUSE_BACKGROUND', 'hypruseBackground', false),
    secondBrainDir: expandHome(rawBrain, home),
    autoExtractFacts: saved.autoExtractFacts ?? true,
    port: Number(pick('PORT', 'port', String(DEFAULT_PORT))) || DEFAULT_PORT,
    allowShell: saved.allowShell ?? true,
    allowActions: pickBool('ALLOW_ACTIONS', 'allowActions', false),
    skipAllow: pickBool('SKIP_ALLOW', 'skipAllow', false),
    rawReadOnly: true,
    brainProvider,
    brainModel,
    brainBaseUrl,
    brainApiKey,
    brainThinkingLevel,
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
    'voiceMode',
    'ttsBin',
    'ttsModel',
    'ttsRate',
    'speechLang',
    'browserosMcpUrl',
    'browserosMcpBin',
    'hypruseBin',
    'hypruseBackground',
    'secondBrainDir',
    'autoExtractFacts',
    'allowShell',
    'allowActions',
    'brainProvider',
    'brainModel',
    'brainBaseUrl',
    'brainApiKey',
    'brainThinkingLevel',
  ];
  for (const k of allowed) {
    if (k in patch && patch[k] !== undefined) cur[k] = patch[k];
  }
  writeFileSync(p.configFile, JSON.stringify(cur, null, 2) + '\n', { mode: 0o600 });
  return cur;
}
