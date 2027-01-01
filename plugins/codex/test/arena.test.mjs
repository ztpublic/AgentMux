import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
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

test('two pinned Git checkouts become anonymous candidates and can land before an immutable reveal', async t => {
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
  assert.match(start.contestantPrompt, /arena_claim_worktree/);
  assert.match(start.contestantPrompt, /SUBMITTED/);
  assert.doesNotMatch(JSON.stringify(start), /thread-secret|slot-[12]|mapping|candidate-[ab]/);
  const waited = await arena.arenaWait({ arenaId, waitFor: 'antigravity', timeoutSeconds: 5 });
  assert.equal(waited.antigravityStatus, 'completed');
  assert.equal(waited.nativeStatus, 'pending');
  assert.equal(waited.readyForBlindReview, false);
  assert.doesNotMatch(JSON.stringify(waited), /thread-secret|slot-[12]|Done in/);
  assert.ok(external.message.includes(task) && start.contestantPrompt.includes(task));
  assert.ok(external.message.startsWith(start.contestantPrompt.split('## Protocol')[0]));
  assert.equal(external.model, 'test-model');
  assert.equal(external.effort, 'high');
  assert.equal(external.mode, 'worktree');
  assert.equal(git(external.workspace, 'rev-parse', 'HEAD'), start.baseCommit);
  await assert.rejects(arena.arenaPacket({ arenaId }), /Wait for both/);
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
  const wait = arena.arenaWait({ arenaId, waitFor: 'both', timeoutSeconds: 5 });
  await arena.arenaSubmit({ arenaId, token, workspacePath: claim.worktreePath, summary: `Done in ${claim.worktreePath} ${token}` });
  assert.equal((await wait).readyForBlindReview, true);
  await assert.rejects(arena.arenaSubmit({ arenaId, token, status: 'failed' }), /closed/);
  const verdict = { arenaId, outcome: 'pick_a', rationale: 'An arbitrary guess.' };
  await assert.rejects(arena.arenaVerdict(verdict), /Open the blind packet/);

  const packet = await arena.arenaPacket({ arenaId });
  assert.equal(packet.blinded, true);
  assert.doesNotMatch(JSON.stringify(packet), /slot-[12]|thread-secret|mapping|reveal|test-model-high/);
  assert.ok(!JSON.stringify(packet).includes(token));
  const { A, B } = packet.candidates;
  for (const c of [A, B]) {
    assert.match(c.report.summary, /<worktree>/);
    assert.match(c.worktreePath, /candidate-[ab]\/sub$/);
    assert.equal(c.status, 'completed');
  }
  assert.doesNotMatch(git(root, 'worktree', 'list', '--porcelain'), /slot-[12]/);
  assert.doesNotMatch(git(root, 'branch'), /slot-[12]/);
  const metadata = c => git(c.worktreePath, 'log', '-1', '--format=%an <%ae> %aI %cI');
  assert.equal(metadata(A), metadata(B));
  assert.match(metadata(A), /Arena Candidate <candidate@local>/);
  const chosen = A.diff.diffText.includes('echo two') ? 'A' : 'B';
  const candidate = packet.candidates[chosen];
  assert.equal(fs.readlinkSync(path.join(candidate.worktreePath, 'alias')), 'run');
  assert.equal(fs.statSync(path.join(candidate.worktreePath, 'run')).mode & 0o111, 0o111);
  await assert.rejects(arena.arenaLand({ arenaId, candidate: chosen }), /dirty/);
  fs.rmSync(path.join(root, 'local'));
  const generated = path.join(candidate.worktreePath, 'test-artifact');
  fs.writeFileSync(generated, 'unexpected');
  await assert.rejects(arena.arenaLand({ arenaId, candidate: chosen }), /changed since sealing/);
  fs.rmSync(generated);
  const landed = await arena.arenaLand({ arenaId, candidate: chosen });
  assert.equal(landed.blinded, true);
  assert.equal(landed.merged, true);
  assert.equal(landed.reveal, undefined);
  assert.equal(fs.existsSync(path.join(workspace, 'seed')), false);
  assert.match(git(root, 'diff', '--cached'), /echo two/);
  const outcome = chosen === 'A' ? 'base_a_supplement_b' : 'base_b_supplement_a';
  const result = await arena.arenaVerdict({ arenaId, outcome, rationale: 'Choose the executable and apply the other check.' });
  assert.equal(result.winnerProvider, 'hybrid');
  assert.equal(result.primaryProvider, 'codex');
  assert.equal(result.supplementProvider, 'antigravity');
  assert.equal(result.reveal[chosen].provider, 'codex');
  assert.equal(result.reveal[chosen === 'A' ? 'B' : 'A'].model, 'test-model-high');
  const restarted = new Arena({ dataDir, runAgent: () => assert.fail('no replay') });
  await assert.rejects(restarted.arenaVerdict(verdict), /already been recorded/);
  assert.deepEqual((await restarted.arenaPacket({ arenaId })).reveal, result.reveal);
  const cleaned = await restarted.arenaCleanup({ arenaId });
  assert.equal(cleaned.removedBranches.length, 2);
  assert.equal(git(root, 'branch', '--format=%(refname:short)'), 'main');
});

test('read-only comparisons work outside Git and keep failures private until the reveal', async t => {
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
  const waited = await arena.arenaWait({ arenaId, waitFor: 'both', timeoutSeconds: 5 });
  assert.equal(waited.antigravityStatus, 'failed');
  const packet = await arena.arenaPacket({ arenaId });
  assert.doesNotMatch(JSON.stringify([waited, packet]), /provider-specific failure/);
  assert.equal(packet.candidates.A.worktreePath, undefined);
  await assert.rejects(arena.arenaLand({ arenaId, candidate: 'A' }), /Read-only/);
  const result = await arena.arenaVerdict({ arenaId, outcome: 'neither', rationale: 'Incomplete comparison' });
  assert.match(JSON.stringify(result.reveal), /provider-specific failure/);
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
  assert.equal((await arena.arenaWait({ arenaId, timeoutSeconds: 0 })).antigravityStatus, 'working');
  await assert.rejects(arena.arenaPacket({ arenaId, allowPartial: true }), /Wait for both/);
  await assert.rejects(arena.arenaCleanup({ arenaId }), /cancel: true/);
  const wait = arena.arenaWait({ arenaId, waitFor: 'both', timeoutSeconds: 5 });
  const cancelled = await arena.arenaCleanup({ arenaId, cancel: true });
  assert.equal(stopped, true);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal((await wait).nativeStatus, 'cancelled');
  assert.equal(git(workspace, 'branch', '--format=%(refname:short)'), 'main');
});

test('partial packets close missing native submissions and bound returned diffs', async t => {
  const { workspace, arena } = fixture(t, async ({ workspace }) => {
    fs.writeFileSync(path.join(workspace, 'feature'), 'feature');
    return { text: 'Implemented.' };
  }, { repo: true });
  const { arenaId, nativeToken: token } = await arena.arenaStart({ workspace, task: 'feature' });
  await arena.arenaWait({ arenaId, waitFor: 'any', timeoutSeconds: 5 });
  const { candidates } = await arena.arenaPacket({ arenaId, allowPartial: true, maxDiffBytes: 10 });
  const completed = Object.values(candidates).find(c => c.status === 'completed');
  assert.equal(completed.diff.truncated, true);
  assert.deepEqual(completed.report.filesChanged, ['feature']);
  await assert.rejects(arena.arenaSubmit({ arenaId, token, summary: 'Late' }), /closed/);
  await arena.arenaCleanup({ arenaId });
});
