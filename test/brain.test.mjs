import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_BRAIN_MODEL,
  DEFAULT_BRAIN_PROVIDER,
  DEFAULT_OLLAMA_BASE_URL,
  loadConfig,
  saveConfigPatch,
} from '../src/config.mjs';
import { createBrain, MarchmellowBrain } from '../src/brain.mjs';

test('loadConfig reads BRAIN_* keys, Ollama default baseUrl, avoids empty-string shadowing, and has no personal paths', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-cfg-home-'));
  const tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-cfg-proj-'));

  // Default config with clean home/env
  const defaults = loadConfig({ projectDir: tmpProject, home: tmpHome, env: {} });
  assert.equal(defaults.brainProvider, DEFAULT_BRAIN_PROVIDER);
  assert.equal(defaults.brainModel, DEFAULT_BRAIN_MODEL);
  assert.equal(defaults.brainBaseUrl, '');
  assert.equal(defaults.brainApiKey, '');
  assert.equal(defaults.brainThinkingLevel, 'medium');
  assert.equal(defaults.secondBrainDir, path.join(tmpHome, 'marchmellow', 'SecondBrain'));
  assert.doesNotMatch(defaults.secondBrainDir, /tal7a/i);
  assert.doesNotMatch(defaults.paths.defaultSecondBrainDir, /tal7a/i);

  // Verify src/config.mjs itself contains no hardcoded personal paths
  const configSrc = fs.readFileSync(new URL('../src/config.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(configSrc, /tal7a/i);
  assert.doesNotMatch(configSrc, /\/home\/tal7a/i);

  // Save brain settings in config.json and ensure empty strings in env/.env do NOT shadow them
  saveConfigPatch(
    {
      geminiApiKey: 'saved-gemini-key',
      brainProvider: 'google',
      brainModel: 'gemini-2.5-pro',
      brainThinkingLevel: 'high',
    },
    { home: tmpHome },
  );
  fs.writeFileSync(
    path.join(tmpProject, '.env'),
    'GEMINI_API_KEY=\nBRAIN_MODEL=\nBRAIN_THINKING_LEVEL=   \n',
  );

  const merged = loadConfig({
    projectDir: tmpProject,
    home: tmpHome,
    env: { GEMINI_API_KEY: '', BRAIN_MODEL: '  ', BRAIN_API_KEY: '' },
  });
  assert.equal(merged.geminiApiKey, 'saved-gemini-key');
  assert.equal(merged.brainApiKey, 'saved-gemini-key');
  assert.equal(merged.brainModel, 'gemini-2.5-pro');
  assert.equal(merged.brainThinkingLevel, 'high');

  // Ollama provider defaults brainBaseUrl to DEFAULT_OLLAMA_BASE_URL
  const ollamaCfg = loadConfig({
    projectDir: tmpProject,
    home: tmpHome,
    env: {
      BRAIN_PROVIDER: 'ollama',
      BRAIN_MODEL: 'qwen2.5:7b',
    },
  });
  assert.equal(ollamaCfg.brainProvider, 'ollama');
  assert.equal(ollamaCfg.brainModel, 'qwen2.5:7b');
  assert.equal(ollamaCfg.brainBaseUrl, DEFAULT_OLLAMA_BASE_URL);

  // Provider-specific API key fallbacks (openai / anthropic)
  const openaiCfg = loadConfig({
    projectDir: tmpProject,
    home: tmpHome,
    env: { BRAIN_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-openai-test' },
  });
  assert.equal(openaiCfg.brainApiKey, 'sk-openai-test');

  const anthropicCfg = loadConfig({
    projectDir: tmpProject,
    home: tmpHome,
    env: { BRAIN_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'sk-ant-test' },
  });
  assert.equal(anthropicCfg.brainApiKey, 'sk-ant-test');
});

test('createBrain initializes Pi SDK in-process with Google API key provider and disposes cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-brain-google-'));
  const brain = createBrain({
    brainProvider: 'google',
    brainModel: 'gemini-2.5-flash',
    brainApiKey: 'test-google-api-key',
    cwd: tmpDir,
    agentDir: path.join(tmpDir, 'pi-agent'),
    inMemory: true,
    noTools: 'all',
  });

  assert.ok(brain instanceof MarchmellowBrain);
  assert.equal(brain.getState().initialized, false);

  await brain.init();

  assert.ok(brain.session);
  assert.equal(brain.resolvedModel?.provider, 'google');
  assert.equal(brain.resolvedModel?.id, 'gemini-2.5-flash');
  assert.equal(brain.session.model?.id, 'gemini-2.5-flash');

  const state = brain.getState();
  assert.equal(state.initialized, true);
  assert.equal(state.provider, 'google');
  assert.equal(state.model, 'gemini-2.5-flash');

  brain.dispose();
  assert.equal(brain.session, null);
  assert.equal(brain.getState().initialized, false);
});

test('createBrain registers custom Ollama OpenAI-compatible provider and resolves model', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-brain-ollama-'));
  const brain = createBrain({
    brainProvider: 'ollama',
    brainModel: 'qwen2.5:7b',
    cwd: tmpDir,
    agentDir: path.join(tmpDir, 'pi-agent'),
    inMemory: true,
    noTools: 'all',
  });

  await brain.init();

  assert.ok(brain.session);
  assert.equal(brain.resolvedModel?.provider, 'ollama');
  assert.equal(brain.resolvedModel?.id, 'qwen2.5:7b');
  assert.equal(brain.resolvedModel?.api, 'openai-completions');
  assert.equal(brain.resolvedModel?.baseUrl, DEFAULT_OLLAMA_BASE_URL);
  assert.equal(brain.getState().initialized, true);

  brain.dispose();
  assert.equal(brain.getState().initialized, false);
});

test('MarchmellowBrain translates session events into thinking, text_delta, sentence, tool_call, done, and error', () => {
  const brain = createBrain({ inMemory: true });

  const thinking = [];
  const deltas = [];
  const sentences = [];
  const toolCalls = [];
  const dones = [];
  const errors = [];

  brain.on('thinking', (e) => thinking.push(e));
  brain.on('text_delta', (e) => deltas.push(e));
  brain.on('sentence', (e) => sentences.push(e.text));
  brain.on('tool_call', (e) => toolCalls.push(e));
  brain.on('done', (e) => dones.push(e));
  brain.on('error', (e) => errors.push(e));

  brain._handleSessionEvent({ type: 'agent_start' });
  brain._handleSessionEvent({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: 'Hello world. How are ' },
  });
  brain._handleSessionEvent({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: 'you?\nFinal line' },
  });
  brain._handleSessionEvent({
    type: 'tool_execution_start',
    toolCallId: 'tc-1',
    toolName: 'bash',
    args: { command: 'ls' },
  });
  brain._handleSessionEvent({
    type: 'tool_execution_update',
    toolCallId: 'tc-1',
    toolName: 'bash',
    args: { command: 'ls' },
    partialResult: { stdout: 'a.txt' },
  });
  brain._handleSessionEvent({
    type: 'tool_execution_end',
    toolCallId: 'tc-1',
    toolName: 'bash',
    result: { stdout: 'a.txt\n' },
    isError: false,
    durationMs: 12,
  });
  brain._handleSessionEvent({
    type: 'message_end',
    message: { role: 'assistant', stopReason: 'stop' },
  });
  brain._handleSessionEvent({
    type: 'agent_end',
    messages: [{ role: 'assistant' }],
  });

  assert.deepEqual(thinking, [{ active: true }, { active: false }]);
  assert.equal(deltas.length, 2);
  assert.equal(deltas[1].text, 'Hello world. How are you?\nFinal line');
  assert.deepEqual(sentences, ['Hello world.', 'How are you?', 'Final line']);

  assert.equal(toolCalls.length, 3);
  assert.deepEqual(toolCalls[0], {
    phase: 'start',
    toolCallId: 'tc-1',
    toolName: 'bash',
    args: { command: 'ls' },
  });
  assert.equal(toolCalls[1].phase, 'update');
  assert.deepEqual(toolCalls[1].partialResult, { stdout: 'a.txt' });
  assert.deepEqual(toolCalls[2], {
    phase: 'end',
    toolCallId: 'tc-1',
    toolName: 'bash',
    result: { stdout: 'a.txt\n' },
    isError: false,
    durationMs: 12,
  });

  assert.equal(dones.length, 1);
  assert.equal(dones[0].text, 'Hello world. How are you?\nFinal line');
  assert.equal(dones[0].messages.length, 1);
  assert.equal(errors.length, 0);

  // Error event translation
  brain._handleSessionEvent({
    type: 'message_update',
    assistantMessageEvent: {
      type: 'error',
      reason: 'error',
      error: { errorMessage: 'Rate limit exceeded' },
    },
  });
  assert.equal(errors.length, 1);
  assert.equal(errors[0].message, 'Rate limit exceeded');
});

test('requestApproval / resolveApproval flow and safe cleanup on abort/dispose', async () => {
  const brain = createBrain({ cwd: '/tmp/workspace', inMemory: true });
  const requests = [];
  brain.on('approval_required', (req) => requests.push(req));

  // Approve flow
  const p1 = brain.requestApproval({
    toolName: 'bash',
    args: { command: 'rm -rf build' },
    reason: 'Destructive command',
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].toolName, 'bash');
  assert.equal(requests[0].cwd, '/tmp/workspace');
  assert.equal(brain.getState().pendingApprovals, 1);

  assert.equal(brain.resolveApproval(requests[0].id, true), true);
  assert.equal(await p1, true);
  assert.equal(brain.getState().pendingApprovals, 0);
  assert.equal(brain.resolveApproval('non-existent-id', true), false);

  // Deny flow
  const p2 = brain.requestApproval({
    toolName: 'write',
    args: { path: '/etc/hosts' },
    reason: 'Protected path',
  });
  assert.equal(brain.resolveApproval(requests[1].id, false), true);
  assert.equal(await p2, false);

  // Pending approvals safely resolve to false on abort()
  const p3 = brain.requestApproval({
    toolName: 'bash',
    args: { command: 'sudo reboot' },
    reason: 'Privilege escalation',
  });
  await brain.abort();
  assert.equal(await p3, false);
  assert.equal(brain.getState().pendingApprovals, 0);

  // Pending approvals safely resolve to false on dispose()
  const p4 = brain.requestApproval({
    toolName: 'bash',
    args: { command: 'dd if=/dev/zero' },
    reason: 'Disk overwrite',
  });
  brain.dispose();
  assert.equal(await p4, false);
  assert.equal(brain.getState().pendingApprovals, 0);
});
