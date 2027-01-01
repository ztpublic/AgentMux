import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { waitingCombineId } from '../scripts/lib/combine-guard.mjs';
import { callTool } from '../scripts/lib/mcp-tools.mjs';
import { Combine, parseCombineReport } from '../scripts/lib/combine.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function fixture(t, runAgent, { repo = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mux-combine-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'src');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(workspace);
  if (repo) {
    git(workspace, 'init', '-qb', 'main');
    git(workspace, 'config', 'user.name', 'Test');
    git(workspace, 'config', 'user.email', 'test@local');
    git(workspace, 'config', 'commit.gpgsign', 'false');
    fs.mkdirSync(path.join(workspace, 'sub'));
    fs.writeFileSync(path.join(workspace, 'sub', 'seed'), 'original\n');
    git(workspace, 'add', '.');
    git(workspace, 'commit', '-qm', 'initial');
  }
  return { workspace, dataDir, combine: new Combine({ dataDir, runAgent }) };
}

test('parses fenced JSON and plain reports, removes repeated paths', () => {
  assert.equal(parseCombineReport('plain text').summary, 'plain text');
  const parsed = parseCombineReport('```json\n{"summary":"ok","filesChanged":["a","a"," "]}\n```');
  assert.deepEqual(parsed, { summary: 'ok', approach: '', verification: '', filesChanged: ['a'], caveats: '' });
});

test('both worktrees start pinned, are sealed before review and allow landing one named base', async t => {
  const task = 'Change the seed in the subdirectory.';
  let external;
  const { workspace: root, dataDir, combine } = fixture(t, async request => {
    external = request;
    fs.writeFileSync(path.join(request.workspace, 'seed'), 'one\n');
    return { threadId: 'thread-secret', model: 'test-model-high', text: JSON.stringify({ summary: `Done in ${request.workspace}, thread-secret` }) };
  }, { repo: true });
  const workspace = path.join(root, 'sub');
  fs.writeFileSync(path.join(root, 'local'), 'uncommitted');
  const start = await combine.combineStart({ workspace, task, model: 'test-model', effort: 'high' });
  const { combineId, nativeToken: token } = start;
  assert.match(start.dirtySourceWarning, /uncommitted/);
  assert.match(start.workerPrompt, /combine_claim_worktree/);
  assert.match(start.workerPrompt, /combine_submit/);
  assert.ok(start.workerPrompt.includes(JSON.stringify({ combineId, token })));
  const stateFile = path.join(dataDir, 'combine', combineId, 'run.json');
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).combineId, combineId);
  assert.match(start.workerPrompt, /SUBMITTED/);
  assert.doesNotMatch(JSON.stringify(start), /thread-secret|slot-[12]|mapping|candidate-[ab]/);
  const wait = combine.combineWait({ combineId });
  assert.ok(external.message.startsWith(task) && start.workerPrompt.startsWith(task));
  assert.equal(external.model, 'test-model');
  assert.equal(external.effort, 'high');
  assert.equal(external.mode, 'worktree');
  assert.equal(git(external.workspace, 'rev-parse', 'HEAD'), start.baseCommit);
  await assert.rejects(combine.combineLand({ combineId, provider: 'codex' }), /combine_wait/);
  await assert.rejects(combine.combineCleanup({ combineId }), /still running/);
  await assert.rejects(combine.combineClaimWorktree({ combineId, token: 'incorrect' }), /Invalid Combine token/);
  const [claim, retry] = await Promise.all([0, 1].map(() => combine.combineClaimWorktree({ combineId, token })));
  assert.deepEqual(claim, retry);
  assert.notEqual(claim.worktreePath, external.workspace);
  assert.equal(claim.relativeSubdir, 'sub');
  assert.equal(git(claim.worktreePath, 'rev-parse', 'HEAD'), start.baseCommit);
  assert.equal(fs.existsSync(path.join(claim.worktreeRoot, 'local')), false);
  await assert.rejects(combine.combineSubmit({ combineId, token, workspacePath: root, summary: 'wrong' }), /isolated checkout/);
  fs.rmSync(path.join(claim.worktreePath, 'seed'));
  fs.writeFileSync(path.join(claim.worktreePath, 'run'), '#!/bin/sh\necho two\n', { mode: 0o755 });
  fs.symlinkSync('run', path.join(claim.worktreePath, 'alias'));
  assert.equal(combine.waiters.size, 1);
  await combine.combineSubmit({ combineId, token, workspacePath: claim.worktreePath, summary: `Done in ${claim.worktreePath} ${token}` });
  const response = await wait;
  assert.equal(response.status, 'ready');
  await assert.rejects(combine.combineSubmit({ combineId, token, status: 'failed' }), /closed/);
  assert.doesNotMatch(JSON.stringify(response), /thread-secret|mapping|reveal|winner|blinded/);
  assert.ok(!JSON.stringify(response).includes(token));
  const { codex, antigravity } = response.results;
  assert.equal(antigravity.model, 'test-model-high');
  for (const c of [codex, antigravity]) {
    assert.match(c.report.summary, /<worktree>/);
    assert.ok(c.branchName.startsWith('combine/' + combineId.slice(0, 8) + '/'));
    assert.match(c.worktreePath, /review\/(codex|antigravity)\/sub$/);
    assert.equal(c.status, 'completed');
  }
  assert.doesNotMatch(git(root, 'branch'), /work-(codex|antigravity)/);
  assert.match(codex.diff.diffText, /echo two/);
  const provider = 'codex';
  assert.equal(fs.readlinkSync(path.join(codex.worktreePath, 'alias')), 'run');
  assert.equal(fs.statSync(path.join(codex.worktreePath, 'run')).mode & 0o111, 0o111);
  await assert.rejects(combine.combineLand({ combineId, provider }), /dirty/);
  fs.rmSync(path.join(root, 'local'));
  const generated = path.join(codex.worktreePath, 'test-artifact');
  fs.writeFileSync(generated, 'unexpected');
  await assert.rejects(combine.combineLand({ combineId, provider }), /changed since sealing/);
  fs.rmSync(generated);
  const landed = await combine.combineLand({ combineId, provider });
  assert.equal(landed.provider, 'codex');
  assert.equal(landed.merged, true);
  assert.equal(landed.reveal, undefined);
  assert.equal(fs.existsSync(path.join(workspace, 'seed')), false);
  assert.match(git(root, 'diff', '--cached'), /echo two/);
  const restarted = new Combine({ dataDir, runAgent: () => assert.fail('no replay') });
  assert.equal((await restarted.combineWait({ combineId })).status, 'landed');
  await assert.rejects(restarted.combineLand({ combineId, provider: 'antigravity' }), /already been landed/);
  const cleaned = await restarted.combineCleanup({ combineId });
  assert.equal(cleaned.removedBranches.length, 2);
  assert.equal(git(root, 'branch', '--format=%(refname:short)'), 'main');
});

test('read-only work outside Git returns both the surviving report and the failed worker error', async t => {
  const { workspace, combine } = fixture(t, async request => {
    assert.equal(request.mode, 'readonly');
    assert.equal(request.workspace, workspace);
    throw new Error('provider-specific failure');
  });
  await assert.rejects(combine.combineStart({ workspace, task: 'write' }), /Git repository/);
  await assert.rejects(combine.combineWait({ combineId: '../' }), /Invalid Combine ID/);
  const { combineId, nativeToken: token } = await combine.combineStart({ workspace, task: 'Analyze', mode: 'readonly' });
  await assert.rejects(combine.combineClaimWorktree({ combineId, token }), /Read-only/);
  await combine.combineSubmit({ combineId, token, summary: 'Read-only report' });
  const { results } = await combine.combineWait({ combineId });
  assert.equal(results.antigravity.status, 'failed');
  assert.match(results.antigravity.error, /provider-specific failure/);
  assert.equal(results.codex.worktreePath, undefined);
  assert.equal(results.codex.report.summary, 'Read-only report');
  await assert.rejects(combine.combineLand({ combineId, provider: 'codex' }), /Read-only/);
  await combine.combineCleanup({ combineId });
});

test('cancellation aborts the pending Antigravity turn before removing its checkout', async t => {
  let stopped = false;
  const { workspace, combine } = fixture(t, ({ signal, workspace }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => {
      stopped = fs.existsSync(workspace);
      reject(signal.reason);
    });
  }), { repo: true });
  const { combineId } = await combine.combineStart({ workspace, task: 'hold' });
  assert.equal(combine.activeCount(), 1);
  await assert.rejects(combine.combineCleanup({ combineId }), /cancel: true/);
  const wait = combine.combineWait({ combineId });
  const cancelled = await combine.combineCleanup({ combineId, cancel: true });
  assert.equal(stopped, true);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal((await wait).status, 'cancelled');
  assert.equal(git(workspace, 'branch', '--format=%(refname:short)'), 'main');
});

test('explicit native failure releases the wait and leaves a reviewable diff', async t => {
  const { workspace, combine } = fixture(t, async ({ workspace }) => {
    fs.writeFileSync(path.join(workspace, 'feature'), 'feature');
    return { text: 'Implemented.' };
  }, { repo: true });
  const { combineId, nativeToken: token } = await combine.combineStart({ workspace, task: 'feature' });
  await combine.combineSubmit({ combineId, token, status: 'failed', error: 'Native agent stopped' });
  const { results } = await combine.combineWait({ combineId, maxDiffBytes: 10 });
  assert.equal(results.codex.status, 'failed');
  const completed = results.antigravity;
  assert.equal(completed.diff.truncated, true);
  assert.deepEqual(completed.report.filesChanged, ['feature']);
  await assert.rejects(combine.combineSubmit({ combineId, token, summary: 'Late' }), /closed/);
  await combine.combineCleanup({ combineId });
});

test('no timer or early return when native finishes first, disconnect only releases its own listener', async t => {
  let finish;
  const { workspace, combine, dataDir } = fixture(t, () => new Promise(resolve => { finish = resolve; }));
  const hostConversationId = randomUUID();
  const { combineId, nativeToken: token } = await combine.combineStart({ workspace, task: 'long task', mode: 'readonly', hostConversationId });
  await combine.combineSubmit({ combineId, token, summary: 'native' });
  const connection = new AbortController();
  const first = combine.combineWait({ combineId }, connection.signal);
  const second = combine.combineWait({ combineId });
  assert.equal(combine.waiters.size, 2);
  connection.abort();
  await assert.rejects(first, /interrupted/);
  assert.equal(combine.waiters.size, 1);
  assert.equal(waitingCombineId(dataDir, hostConversationId), combineId);
  finish({ text: 'external' });
  const response = await second;
  assert.equal(response.results.antigravity.report.summary, 'external');
  assert.equal(response.results.codex.report.summary, 'native');
  assert.equal(combine.waiters.size, 0);
  assert.equal(waitingCombineId(dataDir, hostConversationId), undefined);
  await combine.combineCleanup({ combineId });
});

test('the guard survives an external worker finishing first and a native rejoin after restart', async t => {
  const { workspace, combine, dataDir } = fixture(t, async () => ({ text: 'external' }));
  const hostConversationId = randomUUID();
  const { combineId, nativeToken: token } = await combine.combineStart({ workspace, task: 'hold', mode: 'readonly', hostConversationId });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(combine.workers.size, 0);
  assert.equal(combine.activeCount(), 1);
  await combine.close();
  const marker = path.join(dataDir, 'combine', 'waiting', hostConversationId, combineId);
  fs.rmSync(marker);
  const restarted = new Combine({ dataDir, runAgent: () => assert.fail('no replay') });
  const wait = restarted.combineWait({ combineId });
  assert.equal(waitingCombineId(dataDir, hostConversationId), combineId);
  await restarted.combineSubmit({ combineId, token, summary: 'native' });
  assert.equal((await wait).results.antigravity.report.summary, 'external');
  assert.equal(waitingCombineId(dataDir, hostConversationId), undefined);
  assert.equal(restarted.activeCount(), 0);
  await restarted.combineCleanup({ combineId });
});

test('both paths preserve long reports and every trailing citation through restart and MCP pagination', async t => {
  const suffix = 'https://example.test/last-source';
  const summary = 'x'.repeat(19784 - suffix.length) + suffix;
  const huge = 'x'.repeat(3799) + '🦉'.repeat(98000) + suffix;
  const fields = { summary, approach: huge, verification: 'y'.repeat(30000), caveats: 'z'.repeat(8900),
    filesChanged: Array.from({ length: 520 }, (_, i) => 'item' + i) };
  assert.equal(parseCombineReport(huge).summary, huge);
  const { workspace, combine, dataDir } = fixture(t, async () => ({ text: JSON.stringify(fields) }));
  const { combineId, nativeToken: token } = await combine.combineStart({ workspace, task: 'research', mode: 'readonly' });
  await combine.combineSubmit({ combineId, token, ...fields });
  const response = await combine.combineWait({ combineId });
  for (const r of Object.values(response.results)) assert.deepEqual(r.report, fields);
  const restarted = new Combine({ dataDir, runAgent: () => assert.fail('no replay') });
  const daemon = { call: (method, args) => restarted[method](args) };
  const content = {};
  let page = 1;
  while (page) {
    const result = await callTool(daemon, 'combine_wait', { combineId, page });
    assert.equal(result.isError, undefined);
    assert.ok(Buffer.byteLength(result.content[0].text) <= 24000);
    const reply = JSON.parse(result.content[0].text);
    assert.equal(reply.page, page);
    for (const { field, text, offset } of reply.sections) {
      assert.equal(offset, content[field]?.length ?? 0);
      assert.ok(!/[\uD800-\uDBFF]$/.test(text));
      content[field] = (content[field] || '') + text;
    }
    page = reply.nextPage;
  }
  for (const provider of ['codex', 'antigravity']) {
    for (const [field, value] of Object.entries(fields)) {
      assert.equal(content[provider + '.report.' + field], Array.isArray(value) ? JSON.stringify(value) : value);
    }
  }
  await restarted.combineCleanup({ combineId });
});

test('coordinator hook gates work only in the running conversation and allows waiting, failure and cancel', async t => {
  const { workspace, combine, dataDir } = fixture(t, async () => ({ text: 'done' }));
  const session_id = randomUUID();
  const { combineId, workerPrompt } = await combine.combineStart({ hostConversationId: session_id, workspace, task: 'inspect', mode: 'readonly' });
  const hook = (tool_name, tool_input = {}, extra = {}) => {
    const input = JSON.stringify({ session_id, hook_event_name: 'PreToolUse', tool_name, tool_input, ...extra });
    const out = execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/hook-combine.mjs', import.meta.url))], {
      input, encoding: 'utf8', env: { ...process.env, AGENT_MUX_DATA_DIR: dataDir },
    });
    return out ? JSON.parse(out) : null;
  };
  for (const name of ['Bash', 'apply_patch', 'mcp__other__research', 'mcp__hub__combine_submit']) {
    assert.equal(hook(name)?.hookSpecificOutput.permissionDecision, 'deny');
  }
  assert.equal(hook('Bash', {}, { agent_id: 'worker' }), null);
  assert.equal(hook('Bash', {}, { session_id: randomUUID() }), null);
  assert.equal(hook('spawn_agent', { message: workerPrompt, fork_turns: 'none' }), null);
  assert.equal(hook('wait_agent'), null);
  assert.equal(hook('mcp__hub__combine_wait', { combineId }), null);
  assert.equal(hook('mcp__hub__combine_submit', { combineId, status: 'failed' }), null);
  assert.equal(hook('mcp__hub__combine_cleanup', { combineId, cancel: true }), null);
  assert.equal(hook(null, {}, { hook_event_name: 'Stop' }).decision, 'block');
  await combine.combineCleanup({ combineId, cancel: true });
  assert.equal(hook('Bash'), null);
});
