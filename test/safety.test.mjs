import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createSafetyPolicy,
  DEFAULT_SAFETY_CONFIG,
  HANDS_OFF_APPS,
} from '../src/safety.mjs';
import { createBrain } from '../src/brain.mjs';

function makeTempFixture(t, prefix = 'mm-safety-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  const secondBrain = path.join(home, 'marchmellow', 'SecondBrain');
  const rawDir = path.join(secondBrain, '_raw');
  const contextDir = path.join(secondBrain, '_context');

  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(rawDir, { recursive: true });
  fs.mkdirSync(contextDir, { recursive: true });

  return { root, home, workspace, secondBrain, rawDir, contextDir };
}

test('DEFAULT_SAFETY_CONFIG defaults and immutable rawReadOnly', (t) => {
  const { home, workspace, secondBrain } = makeTempFixture(t);

  assert.equal(DEFAULT_SAFETY_CONFIG.allowActions, false);
  assert.equal(DEFAULT_SAFETY_CONFIG.skipAllow, false);
  assert.equal(DEFAULT_SAFETY_CONFIG.rawReadOnly, true);

  const defaultPolicy = createSafetyPolicy({ home, cwd: workspace, secondBrainDir: secondBrain });
  assert.deepEqual(defaultPolicy.getConfig(), {
    allowActions: false,
    skipAllow: false,
    rawReadOnly: true,
  });

  const attemptedOverride = createSafetyPolicy({
    home,
    cwd: workspace,
    secondBrainDir: secondBrain,
    rawReadOnly: false,
    allowActions: true,
    skipAllow: true,
  });
  assert.equal(attemptedOverride.getConfig().rawReadOnly, true);
  assert.equal(attemptedOverride.getConfig().allowActions, true);
  assert.equal(attemptedOverride.getConfig().skipAllow, true);

  const updated = defaultPolicy.setAllowActions(true);
  assert.equal(updated.allowActions, true);
  assert.equal(updated.rawReadOnly, true);
});

test('sensitive paths are hard-blocked on both read and write while .env.example read is allowed', (t) => {
  const { home, workspace, secondBrain } = makeTempFixture(t);

  // Create fixture files so realpath resolution exercises real paths
  const sensitiveFixtures = [
    path.join(home, '.ssh', 'id_ed25519'),
    path.join(home, '.aws', 'credentials'),
    path.join(home, '.gnupg', 'secring.gpg'),
    path.join(home, '.kube', 'config'),
    path.join(home, '.gg', 'auth.json'),
    path.join(workspace, '.env'),
    path.join(home, '.config', 'google-chrome', 'Default', 'Login Data'),
    path.join(home, '.config', 'chromium', 'Default', 'Cookies'),
    path.join(workspace, 'Login Data'),
    path.join(workspace, 'Cookies'),
  ];

  for (const filePath of sensitiveFixtures) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, 'secret');
  }

  const envExample = path.join(workspace, '.env.example');
  fs.writeFileSync(envExample, 'EXAMPLE_KEY=value\n');

  // Even with allowActions: true and skipAllow: true, sensitive paths remain hard-blocked
  const policy = createSafetyPolicy({
    home,
    cwd: workspace,
    secondBrainDir: secondBrain,
    allowedRoots: [workspace, secondBrain, home],
    allowActions: true,
    skipAllow: true,
  });

  const tildePaths = [
    '~/.ssh/id_ed25519',
    '~/.aws/credentials',
    '~/.gnupg/secring.gpg',
    '~/.kube/config',
    '~/.gg/auth.json',
    '~/.config/google-chrome/Default/Login Data',
    '~/.config/chromium/Default/Cookies',
  ];

  for (const target of [...tildePaths, ...sensitiveFixtures]) {
    const readRes = policy.checkPath(target, { mode: 'read', cwd: workspace });
    assert.equal(readRes.decision, 'block', `Expected read block for ${target}`);

    const writeRes = policy.checkPath(target, { mode: 'write', cwd: workspace });
    assert.equal(writeRes.decision, 'block', `Expected write block for ${target}`);
  }

  // .env.example read is allowed inside allowed roots
  const envExampleRead = policy.checkPath(envExample, { mode: 'read', cwd: workspace });
  assert.equal(envExampleRead.decision, 'allow');
  const envExampleToolRead = policy.evaluateToolCall({
    toolName: 'read',
    args: { path: '.env.example' },
    cwd: workspace,
  });
  assert.equal(envExampleToolRead.decision, 'allow');
});

test('symlink bypass protection blocks escapes into ~/.ssh and _raw/', (t) => {
  const { home, workspace, secondBrain, rawDir, contextDir } = makeTempFixture(t);

  // 1. Symlink inside allowed workspace pointing to ~/.ssh/id_ed25519
  const sshKey = path.join(home, '.ssh', 'id_ed25519');
  fs.mkdirSync(path.dirname(sshKey), { recursive: true });
  fs.writeFileSync(sshKey, 'PRIVATE KEY');

  const workspaceSshLink = path.join(workspace, 'innocent.txt');
  fs.symlinkSync(sshKey, workspaceSshLink);

  const policy = createSafetyPolicy({
    home,
    cwd: workspace,
    secondBrainDir: secondBrain,
    allowActions: true,
    skipAllow: true,
  });

  assert.equal(policy.checkPath(workspaceSshLink, { mode: 'read', cwd: workspace }).decision, 'block');
  assert.equal(policy.checkPath(workspaceSshLink, { mode: 'write', cwd: workspace }).decision, 'block');
  assert.equal(
    policy.evaluateToolCall({ toolName: 'read', args: { path: 'innocent.txt' }, cwd: workspace }).decision,
    'block',
  );
  assert.equal(
    policy.evaluateToolCall({ toolName: 'write', args: { path: 'innocent.txt' }, cwd: workspace }).decision,
    'block',
  );

  // 2. Symlink inside _context/ pointing to _raw/ (existing and non-existent targets)
  const existingRawNote = path.join(rawDir, 'capture.md');
  fs.writeFileSync(existingRawNote, '# Raw capture\n');

  const contextToRawDir = path.join(contextDir, 'raw-link');
  fs.symlinkSync(rawDir, contextToRawDir);

  const danglingToRaw = path.join(contextDir, 'dangling-raw.md');
  fs.symlinkSync(path.join(rawDir, 'brand-new-file.md'), danglingToRaw);

  // Reading through _raw/ is allowed
  assert.equal(policy.checkPath(existingRawNote, { mode: 'read', cwd: secondBrain }).decision, 'allow');

  // Writing to existing file via symlinked dir -> blocked even when allowActions: true
  const writeExistingViaLink = policy.checkPath(path.join(contextToRawDir, 'capture.md'), {
    mode: 'write',
    cwd: secondBrain,
  });
  assert.equal(writeExistingViaLink.decision, 'block');

  // Writing to non-existent file inside symlinked dir -> blocked even when allowActions: true
  const writeNewViaLink = policy.checkPath(path.join(contextToRawDir, 'new-subdir', 'note.md'), {
    mode: 'write',
    cwd: secondBrain,
  });
  assert.equal(writeNewViaLink.decision, 'block');

  // Writing via dangling symlink pointing into _raw/ -> blocked
  const writeDangling = policy.checkPath(danglingToRaw, {
    mode: 'write',
    cwd: secondBrain,
  });
  assert.equal(writeDangling.decision, 'block');

  // Also verify via brain_write tool evaluation
  const brainWriteViaLink = policy.evaluateToolCall({
    toolName: 'brain_write',
    args: { path: '_context/raw-link/not-yet-created.md' },
    cwd: workspace,
  });
  assert.equal(brainWriteViaLink.decision, 'block');
});

test('allowActions: false (read-only mode) allows safe reads and blocks all mutations', (t) => {
  const { home, workspace, secondBrain, contextDir } = makeTempFixture(t);

  const safeFile = path.join(workspace, 'README.md');
  fs.writeFileSync(safeFile, '# Hello\n');
  const safeNote = path.join(contextDir, 'note.md');
  fs.writeFileSync(safeNote, '# Note\n');

  const policy = createSafetyPolicy({
    home,
    cwd: workspace,
    secondBrainDir: secondBrain,
    allowActions: false,
  });

  // Safe reads inside allowed roots are allowed
  assert.equal(
    policy.evaluateToolCall({ toolName: 'read', args: { path: 'README.md' }, cwd: workspace }).decision,
    'allow',
  );
  assert.equal(
    policy.evaluateToolCall({ toolName: 'ls', args: { path: workspace }, cwd: workspace }).decision,
    'allow',
  );
  assert.equal(
    policy.evaluateToolCall({ toolName: 'brain_read', args: { path: '_context/note.md' }, cwd: workspace }).decision,
    'allow',
  );
  assert.equal(
    policy.evaluateToolCall({ toolName: 'brain_search', args: { query: 'note' }, cwd: workspace }).decision,
    'allow',
  );
  assert.equal(
    policy.evaluateToolCall({ toolName: 'browser_get_tabs', args: {}, cwd: workspace }).decision,
    'allow',
  );
  assert.equal(
    policy.evaluateToolCall({ toolName: 'hypruse_get_desktop', args: {}, cwd: workspace }).decision,
    'allow',
  );

  // Mutations are blocked
  assert.equal(
    policy.evaluateToolCall({ toolName: 'write', args: { path: 'README.md' }, cwd: workspace }).decision,
    'block',
  );
  assert.equal(
    policy.evaluateToolCall({ toolName: 'edit', args: { path: 'README.md' }, cwd: workspace }).decision,
    'block',
  );
  assert.equal(
    policy.evaluateToolCall({ toolName: 'bash', args: { command: 'ls -la' }, cwd: workspace }).decision,
    'block',
  );
  assert.equal(
    policy.evaluateToolCall({ toolName: 'brain_write', args: { path: '_context/note.md' }, cwd: workspace }).decision,
    'block',
  );
  assert.equal(
    policy.evaluateToolCall({ toolName: 'hypruse_click_ui', args: { label: 'Submit' }, cwd: workspace }).decision,
    'block',
  );
  assert.equal(
    policy.evaluateToolCall({ toolName: 'browser_click', args: { selector: '#ok' }, cwd: workspace }).decision,
    'block',
  );
});

test('allowActions: true with skipAllow: false requires approval for risky calls and hard-blocks dangerous ones', (t) => {
  const { home, workspace, secondBrain, rawDir } = makeTempFixture(t);

  const policy = createSafetyPolicy({
    home,
    cwd: workspace,
    secondBrainDir: secondBrain,
    allowActions: true,
    skipAllow: false,
  });

  // Risky calls return 'approve' (never auto-allowed)
  const approveCases = [
    { toolName: 'write', args: { path: path.join(workspace, 'out.txt') } },
    { toolName: 'edit', args: { path: path.join(workspace, 'out.txt') } },
    { toolName: 'bash', args: { command: 'npm test' } },
    { toolName: 'bash', args: { command: 'systemctl --user status marchmellow' } },
    { toolName: 'brain_write', args: { path: '_context/summary.md' } },
    { toolName: 'hypruse_click_ui', args: { app: 'firefox', label: 'Reload' } },
    { toolName: 'browser_click', args: { selector: 'button.save' } },
  ];

  for (const call of approveCases) {
    const res = policy.evaluateToolCall({ ...call, cwd: workspace });
    assert.equal(res.decision, 'approve', `Expected approve for ${call.toolName} ${JSON.stringify(call.args)}`);
  }

  // Hard-blocked calls still return 'block'
  const blockCases = [
    { toolName: 'bash', args: { command: 'sudo apt update' } },
    { toolName: 'bash', args: { command: 'mkfs.ext4 /dev/sdb1' } },
    { toolName: 'bash', args: { command: 'dd if=/dev/zero of=/dev/sda bs=1M' } },
    { toolName: 'bash', args: { command: 'rm -rf /' } },
    { toolName: 'bash', args: { command: 'systemctl restart NetworkManager' } },
    { toolName: 'bash', args: { command: 'systemctl --user --system status foo' } },
    { toolName: 'bash', args: { command: `echo hi > ${path.join(rawDir, 'x.md')}` } },
    { toolName: 'bash', args: { command: 'cat ~/.ssh/id_ed25519' } },
    { toolName: 'write', args: { path: path.join(rawDir, 'forbidden.md') } },
    { toolName: 'brain_write', args: { path: '_raw/forbidden.md' } },
    { toolName: 'read', args: { path: '~/.ssh/id_ed25519' } },
    { toolName: 'focus_window', args: { app: 'ghostty' } },
    { toolName: 'hypruse_click_ui', args: { windowClass: '1Password', label: 'Unlock' } },
    { toolName: 'open_app_or_url', args: { target: 'bitwarden' } },
  ];

  for (const call of blockCases) {
    const res = policy.evaluateToolCall({ ...call, cwd: workspace });
    assert.equal(res.decision, 'block', `Expected block for ${call.toolName} ${JSON.stringify(call.args)}`);
  }

  // Sanity check HANDS_OFF_APPS includes key terminals & password managers
  assert.ok(HANDS_OFF_APPS.includes('ghostty'));
  assert.ok(HANDS_OFF_APPS.includes('1password'));
  assert.ok(HANDS_OFF_APPS.includes('bitwarden'));
});

test('createPiSafetyExtension blocks hard-blocked calls immediately and pauses for approval on risky calls', async (t) => {
  const { home, workspace, secondBrain } = makeTempFixture(t);
  const safeFile = path.join(workspace, 'hello.txt');
  fs.writeFileSync(safeFile, 'hi');

  const safety = createSafetyPolicy({
    home,
    cwd: workspace,
    secondBrainDir: secondBrain,
    allowActions: true,
    skipAllow: false,
  });

  const brain = createBrain({
    cwd: workspace,
    inMemory: true,
    safety,
  });

  const handlers = new Map();
  const fakePi = {
    on(eventName, handler) {
      handlers.set(eventName, handler);
    },
  };

  const ext = safety.createPiSafetyExtension(brain);
  ext(fakePi);
  const toolCallHandler = handlers.get('tool_call');
  assert.equal(typeof toolCallHandler, 'function');

  const approvalRequests = [];
  brain.on('approval_required', (req) => approvalRequests.push(req));

  // 1. Safe read -> returns undefined without emitting approval_required
  const readResult = await toolCallHandler(
    { toolName: 'read', input: { path: 'hello.txt' } },
    { cwd: workspace },
  );
  assert.equal(readResult, undefined);
  assert.equal(approvalRequests.length, 0);

  // 2. Hard-blocked call -> returns { block: true, reason } immediately without emitting approval_required
  const blockedResult = await toolCallHandler(
    { toolName: 'bash', input: { command: 'sudo rm -rf /' } },
    { cwd: workspace },
  );
  assert.equal(blockedResult?.block, true);
  assert.ok(typeof blockedResult?.reason === 'string' && blockedResult.reason.length > 0);
  assert.equal(approvalRequests.length, 0);

  // 3. Risky call approved -> pauses until resolveApproval(id, true), then returns undefined
  let resolvedApprove = false;
  const approvePromise = toolCallHandler(
    { toolName: 'bash', input: { command: 'npm test' } },
    { cwd: workspace },
  ).then((res) => {
    resolvedApprove = true;
    return res;
  });

  // Give microtasks a tick to ensure it is genuinely paused awaiting approval
  await Promise.resolve();
  assert.equal(resolvedApprove, false);
  assert.equal(approvalRequests.length, 1);
  assert.equal(approvalRequests[0].toolName, 'bash');
  assert.equal(brain.getState().pendingApprovals, 1);

  assert.equal(brain.resolveApproval(approvalRequests[0].id, true), true);
  const approvedOutcome = await approvePromise;
  assert.equal(approvedOutcome, undefined);
  assert.equal(brain.getState().pendingApprovals, 0);

  // 4. Risky call denied -> pauses until resolveApproval(id, false), then returns { block: true, reason }
  let resolvedDeny = false;
  const denyPromise = toolCallHandler(
    { toolName: 'write', input: { path: 'hello.txt', content: 'updated' } },
    { cwd: workspace },
  ).then((res) => {
    resolvedDeny = true;
    return res;
  });

  await Promise.resolve();
  assert.equal(resolvedDeny, false);
  assert.equal(approvalRequests.length, 2);
  assert.equal(approvalRequests[1].toolName, 'write');

  assert.equal(brain.resolveApproval(approvalRequests[1].id, false), true);
  const deniedOutcome = await denyPromise;
  assert.equal(deniedOutcome?.block, true);
  assert.match(deniedOutcome?.reason ?? '', /Denied by user/i);
  assert.equal(brain.getState().pendingApprovals, 0);

  brain.dispose();
});

test('createBrain({ safety, inMemory: true }) initializes cleanly with Pi safety extension and does not mutate extensionFactories', async (t) => {
  const { home, workspace, secondBrain } = makeTempFixture(t, 'mm-brain-safety-');

  const safety = createSafetyPolicy({
    home,
    cwd: workspace,
    secondBrainDir: secondBrain,
    allowActions: false,
  });

  const userFactories = [];
  const brain = createBrain({
    brainProvider: 'google',
    brainModel: 'gemini-2.5-flash',
    brainApiKey: 'test-google-api-key',
    cwd: workspace,
    agentDir: path.join(workspace, 'pi-agent'),
    inMemory: true,
    extensionFactories: userFactories,
    safety,
  });

  // getState() exposes allowActions from safety policy
  assert.equal(brain.getState().allowActions, false);
  safety.setAllowActions(true);
  assert.equal(brain.getState().allowActions, true);
  safety.setAllowActions(false);
  assert.equal(brain.getState().allowActions, false);

  await brain.init();
  assert.ok(brain.session);
  assert.equal(brain.getState().initialized, true);
  assert.equal(userFactories.length, 0);
  assert.equal(brain.extensionFactories.length, 0);

  // Dispose and re-init cleanly without duplicating extensionFactories
  brain.dispose();
  assert.equal(brain.getState().initialized, false);

  await brain.init();
  assert.ok(brain.session);
  assert.equal(brain.getState().initialized, true);
  assert.equal(userFactories.length, 0);
  assert.equal(brain.extensionFactories.length, 0);

  brain.dispose();

  // Brain without safety reports allowActions: null
  const noSafetyBrain = createBrain({ cwd: workspace, inMemory: true });
  assert.equal(noSafetyBrain.getState().allowActions, null);
  noSafetyBrain.dispose();
});
