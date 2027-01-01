import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { waitingArena } from '../scripts/lib/arena-guard.mjs';
import { callTool } from '../scripts/lib/mcp-tools.mjs';
import { Arena, parseArenaReport } from '../scripts/lib/arena.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function fixture(t, runAgent, { repo = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mux-arena-'));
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
  return { workspace, dataDir, arena: new Arena({ dataDir, runAgent }) };
}

test('parses fenced JSON and plain reports, removes repeated paths', () => {
  assert.equal(parseArenaReport('plain text').summary, 'plain text');
  const parsed = parseArenaReport('```json\n{"summary":"ok","filesChanged":["a","a"," "]}\n```');
  assert.deepEqual(parsed, { summary: 'ok', approach: '', verification: '', filesChanged: ['a'], caveats: '' });
});

test('both worktrees start pinned, are sealed before review and allow landing one named base', async t => {
  const task = 'Change the seed in the subdirectory.';
  let external;
  const { workspace: root, dataDir, arena } = fixture(t, async request => {
    external = request;
    fs.writeFileSync(path.join(request.workspace, 'seed'), 'one\n');
    return { threadId: 'thread-secret', model: 'test-model-high', text: JSON.stringify({ summary: `Done in ${request.workspace}, thread-secret` }) };
  }, { repo: true });
  const workspace = path.join(root, 'sub');
  fs.writeFileSync(path.join(root, 'local'), 'uncommitted');
  const start = await arena.arenaStart({ workspace, task, model: 'test-model', effort: 'high' });
  const { arenaId, nativeToken: token } = start;
  assert.match(start.dirtySourceWarning, /uncommitted/);
  assert.match(start.workerPrompt, /arena_claim_worktree/);
  assert.match(start.workerPrompt, /SUBMITTED/);
  assert.doesNotMatch(JSON.stringify(start), /thread-secret|slot-[12]|mapping|candidate-[ab]/);
  const wait = arena.arenaWait({ arenaId });
  assert.ok(external.message.startsWith(task) && start.workerPrompt.startsWith(task));
  assert.equal(external.model, 'test-model');
  assert.equal(external.effort, 'high');
  assert.equal(external.mode, 'worktree');
  assert.equal(git(external.workspace, 'rev-parse', 'HEAD'), start.baseCommit);
  await assert.rejects(arena.arenaLand({ arenaId, provider: 'codex' }), /arena_wait/);
  await assert.rejects(arena.arenaCleanup({ arenaId }), /still running/);
  await assert.rejects(arena.arenaClaimWorktree({ arenaId, token: 'incorrect' }), /Invalid arena token/);
  const [claim, retry] = await Promise.all([0, 1].map(() => arena.arenaClaimWorktree({ arenaId, token })));
  assert.deepEqual(claim, retry);
  assert.notEqual(claim.worktreePath, external.workspace);
  assert.equal(claim.relativeSubdir, 'sub');
  assert.equal(git(claim.worktreePath, 'rev-parse', 'HEAD'), start.baseCommit);
  assert.equal(fs.existsSync(path.join(claim.worktreeRoot, 'local')), false);
  await assert.rejects(arena.arenaSubmit({ arenaId, token, workspacePath: root, summary: 'wrong' }), /isolated checkout/);
  fs.rmSync(path.join(claim.worktreePath, 'seed'));
  fs.writeFileSync(path.join(claim.worktreePath, 'run'), '#!/bin/sh\necho two\n', { mode: 0o755 });
  fs.symlinkSync('run', path.join(claim.worktreePath, 'alias'));
  assert.equal(arena.waiters.size, 1);
  await arena.arenaSubmit({ arenaId, token, workspacePath: claim.worktreePath, summary: `Done in ${claim.worktreePath} ${token}` });
  const response = await wait;
  assert.equal(response.status, 'ready');
  await assert.rejects(arena.arenaSubmit({ arenaId, token, status: 'failed' }), /closed/);
  assert.doesNotMatch(JSON.stringify(response), /thread-secret|mapping|reveal|winner|blinded/);
  assert.ok(!JSON.stringify(response).includes(token));
  const { codex: candidate, antigravity } = response.results;
  assert.equal(antigravity.model, 'test-model-high');
  for (const c of [candidate, antigravity]) {
    assert.match(c.report.summary, /<worktree>/);
    assert.match(c.worktreePath, /review\/(codex|antigravity)\/sub$/);
    assert.equal(c.status, 'completed');
  }
  assert.doesNotMatch(git(root, 'branch'), /work-(codex|antigravity)/);
  assert.match(candidate.diff.diffText, /echo two/);
  const provider = 'codex';
  assert.equal(fs.readlinkSync(path.join(candidate.worktreePath, 'alias')), 'run');
  assert.equal(fs.statSync(path.join(candidate.worktreePath, 'run')).mode & 0o111, 0o111);
  await assert.rejects(arena.arenaLand({ arenaId, provider }), /dirty/);
  fs.rmSync(path.join(root, 'local'));
  const generated = path.join(candidate.worktreePath, 'test-artifact');
  fs.writeFileSync(generated, 'unexpected');
  await assert.rejects(arena.arenaLand({ arenaId, provider }), /changed since sealing/);
  fs.rmSync(generated);
  const landed = await arena.arenaLand({ arenaId, provider });
  assert.equal(landed.provider, 'codex');
  assert.equal(landed.merged, true);
  assert.equal(landed.reveal, undefined);
  assert.equal(fs.existsSync(path.join(workspace, 'seed')), false);
  assert.match(git(root, 'diff', '--cached'), /echo two/);
  const restarted = new Arena({ dataDir, runAgent: () => assert.fail('no replay') });
  assert.equal((await restarted.arenaWait({ arenaId })).status, 'landed');
  await assert.rejects(restarted.arenaLand({ arenaId, provider: 'antigravity' }), /already been landed/);
  const cleaned = await restarted.arenaCleanup({ arenaId });
  assert.equal(cleaned.removedBranches.length, 2);
  assert.equal(git(root, 'branch', '--format=%(refname:short)'), 'main');
});

test('read-only work outside Git returns both the surviving report and the failed worker error', async t => {
  const { workspace, arena } = fixture(t, async request => {
    assert.equal(request.mode, 'readonly');
    assert.equal(request.workspace, workspace);
    throw new Error('provider-specific failure');
  });
  await assert.rejects(arena.arenaStart({ workspace, task: 'write' }), /Git repository/);
  await assert.rejects(arena.arenaWait({ arenaId: '../' }), /Invalid arena ID/);
  const { arenaId, nativeToken: token } = await arena.arenaStart({ workspace, task: 'Analyze', mode: 'readonly' });
  await assert.rejects(arena.arenaClaimWorktree({ arenaId, token }), /Read-only/);
  await arena.arenaSubmit({ arenaId, token, summary: 'Read-only report' });
  const { results } = await arena.arenaWait({ arenaId });
  assert.equal(results.antigravity.status, 'failed');
  assert.match(results.antigravity.error, /provider-specific failure/);
  assert.equal(results.codex.worktreePath, undefined);
  assert.equal(results.codex.report.summary, 'Read-only report');
  await assert.rejects(arena.arenaLand({ arenaId, provider: 'codex' }), /Read-only/);
  await arena.arenaCleanup({ arenaId });
});

test('cancellation aborts the pending Antigravity turn before removing its checkout', async t => {
  let stopped = false;
  const { workspace, arena } = fixture(t, ({ signal, workspace }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => {
      stopped = fs.existsSync(workspace);
      reject(signal.reason);
    });
  }), { repo: true });
  const { arenaId } = await arena.arenaStart({ workspace, task: 'hold' });
  assert.equal(arena.activeCount(), 1);
  await assert.rejects(arena.arenaCleanup({ arenaId }), /cancel: true/);
  const wait = arena.arenaWait({ arenaId });
  const cancelled = await arena.arenaCleanup({ arenaId, cancel: true });
  assert.equal(stopped, true);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal((await wait).status, 'cancelled');
  assert.equal(git(workspace, 'branch', '--format=%(refname:short)'), 'main');
});

test('explicit native failure releases the wait and leaves a reviewable diff', async t => {
  const { workspace, arena } = fixture(t, async ({ workspace }) => {
    fs.writeFileSync(path.join(workspace, 'feature'), 'feature');
    return { text: 'Implemented.' };
  }, { repo: true });
  const { arenaId, nativeToken: token } = await arena.arenaStart({ workspace, task: 'feature' });
  await arena.arenaSubmit({ arenaId, token, status: 'failed', error: 'Native agent stopped' });
  const { results } = await arena.arenaWait({ arenaId, maxDiffBytes: 10 });
  assert.equal(results.codex.status, 'failed');
  const completed = results.antigravity;
  assert.equal(completed.diff.truncated, true);
  assert.deepEqual(completed.report.filesChanged, ['feature']);
  await assert.rejects(arena.arenaSubmit({ arenaId, token, summary: 'Late' }), /closed/);
  await arena.arenaCleanup({ arenaId });
});

test('no timer or early return when native finishes first, disconnect only releases its own listener', async t => {
  let finish;
  const { workspace, arena, dataDir } = fixture(t, () => new Promise(resolve => { finish = resolve; }));
  const hostConversationId = randomUUID();
  const { arenaId, nativeToken: token } = await arena.arenaStart({ workspace, task: 'long task', mode: 'readonly', hostConversationId });
  await arena.arenaSubmit({ arenaId, token, summary: 'native' });
  const connection = new AbortController();
  const first = arena.arenaWait({ arenaId }, connection.signal);
  const second = arena.arenaWait({ arenaId });
  assert.equal(arena.waiters.size, 2);
  connection.abort();
  await assert.rejects(first, /interrupted/);
  assert.equal(arena.waiters.size, 1);
  assert.equal(waitingArena(dataDir, hostConversationId), arenaId);
  finish({ text: 'external' });
  const response = await second;
  assert.equal(response.results.antigravity.report.summary, 'external');
  assert.equal(response.results.codex.report.summary, 'native');
  assert.equal(arena.waiters.size, 0);
  assert.equal(waitingArena(dataDir, hostConversationId), undefined);
  await arena.arenaCleanup({ arenaId });
});

test('the guard survives an external worker finishing first and a native rejoin after restart', async t => {
  const { workspace, arena, dataDir } = fixture(t, async () => ({ text: 'external' }));
  const hostConversationId = randomUUID();
  const { arenaId, nativeToken: token } = await arena.arenaStart({ workspace, task: 'hold', mode: 'readonly', hostConversationId });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(arena.runs.size, 0);
  assert.equal(arena.activeCount(), 1);
  await arena.close();
  const marker = path.join(dataDir, 'arenas', 'waiting', hostConversationId, arenaId);
  fs.rmSync(marker);
  const restarted = new Arena({ dataDir, runAgent: () => assert.fail('no replay') });
  const wait = restarted.arenaWait({ arenaId });
  assert.equal(waitingArena(dataDir, hostConversationId), arenaId);
  await restarted.arenaSubmit({ arenaId, token, summary: 'native' });
  assert.equal((await wait).results.antigravity.report.summary, 'external');
  assert.equal(waitingArena(dataDir, hostConversationId), undefined);
  assert.equal(restarted.activeCount(), 0);
  await restarted.arenaCleanup({ arenaId });
});

test('old named mappings keep both saved worktrees available for review and cleanup on either host', async t => {
  for (const host of ['codex', 'antigravity']) {
    const { workspace, dataDir, arena } = fixture(t, async ({ workspace }) => {
      fs.writeFileSync(path.join(workspace, 'extra'), 'saved');
      return { text: 'external' };
    }, { repo: true });
    const { arenaId, nativeToken: token } = await arena.arenaStart({ workspace, task: 'saved edits' });
    await arena.arenaClaimWorktree({ arenaId, token });
    await arena.arenaSubmit({ arenaId, token, summary: 'native' });
    await arena.arenaWait({ arenaId });
    const file = path.join(dataDir, 'arenas', arenaId, 'arena.json');
    const { host: _, snapshots, ...old } = JSON.parse(fs.readFileSync(file, 'utf8'));
    old.status = 'judging';
    old.candidates = { A: snapshots.antigravity, B: snapshots.codex };
    if (host === 'codex') {
      old.mapping = { A: 'antigravity', B: 'codex' };
    } else {
      old.secret = { nativeToken: token, scrubPaths: old.paths, mapping: { A: 'native', B: 'codex' } };
      old.native = { ...old.antigravity, claimedWorktree: null };
      delete old.antigravity;
      delete old.nativeToken;
      delete old.paths;
      for (const snapshot of Object.values(old.candidates)) {
        snapshot.hasChanges = Boolean(snapshot.commit);
        delete snapshot.commit;
      }
    }
    fs.writeFileSync(file, JSON.stringify(old));
    const upgraded = new Arena({ host, dataDir, runAgent: () => assert.fail('no replay') });
    const { results } = await upgraded.arenaWait({ arenaId });
    assert.equal(results.antigravity.report.summary, 'external');
    assert.match(results.antigravity.diff.diffText, /saved/);
    assert.equal(results.codex.report.summary, 'native');
    if (host === 'antigravity') {
      await assert.rejects(upgraded.arenaLand({ arenaId, provider: 'antigravity' }), /no recorded commit/);
    }
    assert.equal((await upgraded.arenaCleanup({ arenaId })).removedBranches.length, 2);
    assert.equal(git(workspace, 'branch', '--format=%(refname:short)'), 'main');
  }
});

test('both paths preserve long reports and every trailing citation through restart and MCP pagination', async t => {
  const suffix = 'https://example.test/last-source';
  const summary = 'x'.repeat(19784 - suffix.length) + suffix;
  const huge = 'x'.repeat(3799) + '🦉'.repeat(98000) + suffix;
  const fields = { summary, approach: huge, verification: 'y'.repeat(30000), caveats: 'z'.repeat(8900),
    filesChanged: Array.from({ length: 520 }, (_, i) => 'item' + i) };
  assert.equal(parseArenaReport(huge).summary, huge);
  const { workspace, arena, dataDir } = fixture(t, async () => ({ text: JSON.stringify(fields) }));
  const { arenaId, nativeToken: token } = await arena.arenaStart({ workspace, task: 'research', mode: 'readonly' });
  await arena.arenaSubmit({ arenaId, token, ...fields });
  const response = await arena.arenaWait({ arenaId });
  for (const r of Object.values(response.results)) assert.deepEqual(r.report, fields);
  const restarted = new Arena({ dataDir, runAgent: () => assert.fail('no replay') });
  const daemon = { call: (method, args) => restarted[method](args) };
  const content = {};
  let page = 1;
  while (page) {
    const result = await callTool(daemon, 'arena_wait', { arenaId, page });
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
  await restarted.arenaCleanup({ arenaId });
});

test('coordinator hook gates work only in the running conversation and allows waiting, failure and cancel', async t => {
  const { workspace, arena, dataDir } = fixture(t, async () => ({ text: 'done' }));
  const session_id = randomUUID();
  const { arenaId, workerPrompt } = await arena.arenaStart({ hostConversationId: session_id, workspace, task: 'inspect', mode: 'readonly' });
  const hook = (tool_name, tool_input = {}, extra = {}) => {
    const input = JSON.stringify({ session_id, hook_event_name: 'PreToolUse', tool_name, tool_input, ...extra });
    const out = execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/hook-arena.mjs', import.meta.url))], {
      input, encoding: 'utf8', env: { ...process.env, AGENT_MUX_DATA_DIR: dataDir },
    });
    return out ? JSON.parse(out) : null;
  };
  for (const name of ['Bash', 'apply_patch', 'mcp__other__research', 'mcp__hub__arena_submit']) {
    assert.equal(hook(name)?.hookSpecificOutput.permissionDecision, 'deny');
  }
  assert.equal(hook('Bash', {}, { agent_id: 'worker' }), null);
  assert.equal(hook('Bash', {}, { session_id: randomUUID() }), null);
  assert.equal(hook('spawn_agent', { message: workerPrompt, fork_turns: 'none' }), null);
  assert.equal(hook('wait_agent'), null);
  assert.equal(hook('mcp__hub__arena_wait', { arenaId }), null);
  assert.equal(hook('mcp__hub__arena_submit', { arenaId, status: 'failed' }), null);
  assert.equal(hook('mcp__hub__arena_cleanup', { arenaId, cancel: true }), null);
  assert.equal(hook(null, {}, { hook_event_name: 'Stop' }).decision, 'block');
  await arena.arenaCleanup({ arenaId, cancel: true });
  assert.equal(hook('Bash'), null);
});
