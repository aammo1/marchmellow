import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { formatDoctorReport, runDoctor } from '../src/doctor.mjs';
import { initSecondBrain } from '../src/secondbrain.mjs';

function makeTempWorkspace(t) {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'marchmellow-doctor-'));
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));
  const home = path.join(tmpRoot, 'home');
  const projectDir = path.join(tmpRoot, 'project');
  const brainDir = path.join(home, 'marchmellow', 'SecondBrain');
  mkdirSync(home, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  initSecondBrain(brainDir, home);
  return { tmpRoot, home, projectDir, brainDir };
}

function findCheck(report, id) {
  return report.checks.find((c) => c.id === id);
}

test('runDoctor returns ok=true with all 7 checks ok in an all-green environment', async (t) => {
  const { home, projectDir, brainDir } = makeTempWorkspace(t);

  const report = await runDoctor({
    projectDir,
    home,
    nodeVersion: '22.12.0',
    env: {
      GEMINI_API_KEY: 'test-key-123',
      SECOND_BRAIN_DIR: brainDir,
      HYPRUSE_BACKGROUND: '1',
    },
    whichImpl: (bin) => `/usr/bin/${bin}`,
    fetchImpl: async () => ({ ok: true, status: 200 }),
  });

  assert.equal(report.ok, true);
  assert.equal(report.checks.length, 7);
  for (const check of report.checks) {
    assert.equal(check.status, 'ok', `expected ${check.id} to be ok, got ${check.status}: ${check.detail}`);
  }
  assert.match(findCheck(report, 'hypruse').detail, /HYPRUSE_BACKGROUND=1/);
});

test('runDoctor fails on Node 20, missing pw-record, and missing API key', async (t) => {
  const { home, projectDir, brainDir } = makeTempWorkspace(t);

  // Node 20 failure
  const nodeFail = await runDoctor({
    projectDir,
    home,
    nodeVersion: '20.11.0',
    env: {
      GEMINI_API_KEY: 'test-key-123',
      SECOND_BRAIN_DIR: brainDir,
    },
    whichImpl: (bin) => `/usr/bin/${bin}`,
    fetchImpl: async () => ({ ok: true, status: 200 }),
  });
  assert.equal(nodeFail.ok, false);
  assert.equal(findCheck(nodeFail, 'node').status, 'fail');

  // Missing pw-record failure
  const pwFail = await runDoctor({
    projectDir,
    home,
    nodeVersion: '22.5.0',
    env: {
      GEMINI_API_KEY: 'test-key-123',
      SECOND_BRAIN_DIR: brainDir,
    },
    whichImpl: (bin) => (bin === 'pw-record' ? null : `/usr/bin/${bin}`),
    fetchImpl: async () => ({ ok: true, status: 200 }),
  });
  assert.equal(pwFail.ok, false);
  assert.equal(findCheck(pwFail, 'pipewire').status, 'fail');
  assert.match(findCheck(pwFail, 'pipewire').detail, /pw-record/);

  // Missing API key failure
  const keyFail = await runDoctor({
    projectDir,
    home,
    nodeVersion: '22.5.0',
    env: {
      SECOND_BRAIN_DIR: brainDir,
    },
    whichImpl: (bin) => `/usr/bin/${bin}`,
    fetchImpl: async () => ({ ok: true, status: 200 }),
  });
  assert.equal(keyFail.ok, false);
  assert.equal(findCheck(keyFail, 'llm').status, 'fail');
});

test('runDoctor checks Ollama reachability and warns gracefully on missing optional tools', async (t) => {
  const { home, projectDir, brainDir } = makeTempWorkspace(t);

  // Ollama reachable + optional hypruse and browseros missing/offline -> ok=true with warnings
  const ollamaOk = await runDoctor({
    projectDir,
    home,
    nodeVersion: '22.10.0',
    env: {
      BRAIN_PROVIDER: 'ollama',
      BRAIN_MODEL: 'llama3.2',
      SECOND_BRAIN_DIR: brainDir,
    },
    whichImpl: (bin) => (bin === 'hypruse' ? null : `/usr/bin/${bin}`),
    fetchImpl: async (url) => {
      if (String(url).includes('11434')) return { ok: true, status: 200 };
      throw new Error('ECONNREFUSED');
    },
  });
  assert.equal(ollamaOk.ok, true);
  assert.equal(findCheck(ollamaOk, 'llm').status, 'ok');
  assert.equal(findCheck(ollamaOk, 'hypruse').status, 'warn');
  assert.match(findCheck(ollamaOk, 'hypruse').detail, /yay -S hypruse/);
  assert.equal(findCheck(ollamaOk, 'browseros').status, 'warn');

  // Ollama unreachable -> llm fails -> ok=false
  const ollamaFail = await runDoctor({
    projectDir,
    home,
    nodeVersion: '22.10.0',
    env: {
      BRAIN_PROVIDER: 'ollama',
      BRAIN_MODEL: 'llama3.2',
      SECOND_BRAIN_DIR: brainDir,
    },
    whichImpl: (bin) => `/usr/bin/${bin}`,
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  assert.equal(ollamaFail.ok, false);
  assert.equal(findCheck(ollamaFail, 'llm').status, 'fail');
});

test('formatDoctorReport renders [OK], [WARN], and [FAIL] markers', () => {
  const rendered = formatDoctorReport({
    ok: false,
    checks: [
      { id: 'node', label: 'Node.js', status: 'ok', detail: 'v22.12.0 (>= 22.0.0)' },
      { id: 'hypruse', label: 'HyprUse agent', status: 'warn', detail: 'hypruse not found (yay -S hypruse)' },
      { id: 'llm', label: 'LLM provider', status: 'fail', detail: 'missing API key' },
    ],
  });

  assert.match(rendered, /\[OK\]/);
  assert.match(rendered, /\[WARN\]/);
  assert.match(rendered, /\[FAIL\]/);
  assert.match(rendered, /Node\.js/);
  assert.match(rendered, /HyprUse agent/);
  assert.match(rendered, /LLM provider/);
});
