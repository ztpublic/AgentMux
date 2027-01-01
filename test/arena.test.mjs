import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseArenaReport, scrubBlindText } from '../scripts/lib/arena.mjs';
import { StateStore } from '../scripts/lib/state-store.mjs';
import { conversation, fixture, script, startMcp } from './support.mjs';

const mockPath = fileURLToPath(new URL('./mock-codex.mjs', import.meta.url));

function temporary(t) {
  const temp = fixture();
  t.after(temp.remove);
  return temp;
}

async function withMock(t, fn, { initGit = true } = {}) {
  const temp = temporary(t);
  if (initGit) temp.initRepo();
  const traceFile = path.join(temp.root, 'mock-trace.jsonl');
  const env = { ...temp.env, CODEX_SWARM_BIN: mockPath, MOCK_TRACE: traceFile };
  const mcp = startMcp({ workspace: temp.workspace, dataDir: temp.dataDir, env });
  t.after(mcp.close);
  return fn({ ...temp, ...mcp, env });
}

test('parseArenaReport extracts strict JSON, fenced JSON, and plain-text fallbacks cleanly', () => {
  assert.deepEqual(parseArenaReport(JSON.stringify({
    summary: 'Done', approach: 'Clean', verification: 'npm test pass', filesChanged: ['a.js', 'a.js', ' '], caveats: 'None',
  })), {
    summary: 'Done', approach: 'Clean', verification: 'npm test pass', filesChanged: ['a.js'], caveats: 'None',
  });
  assert.equal(parseArenaReport('```json\n{"summary":"Fenced","approach":"B","verification":"ok","filesChanged":[],"caveats":""}\n```').summary, 'Fenced');
  assert.deepEqual(parseArenaReport('Plain summary output'), {
    summary: 'Plain summary output', approach: '', verification: '', filesChanged: [], caveats: '',
  });
  assert.equal(scrubBlindText('ran in /tmp/a/b and /tmp/a', [
    { value: '/tmp/a', replacement: '<short>' },
    { value: '/tmp/a/b', replacement: '<worktree>' },
  ]), 'ran in <worktree> and <short>');
});

test('blind worktree arena snapshots external share checkout, strips raw worktrees/paths, lands blind, reveals on verdict, and cleans up', t =>
  withMock(t, async ({ root, workspace, dataDir, env, git, tool, raw }) => {
    fs.writeFileSync(path.join(workspace, 'removable.txt'), 'remove me\n');
    git('add', 'removable.txt');
    git('commit', '-qm', 'add removable');

    const started = await tool('arena_start', {
      workspace,
      task: 'arena-write implement feature X',
      title: 'Feature X bakeoff',
      effort: 'max',
      hostConversationId: conversation,
    });
    assert.ok(started.arenaId);
    assert.ok(started.nativeToken);
    assert.equal(started.mode, 'worktree');
    assert.equal(started.baseCommit, git('rev-parse', 'HEAD'));
    assert.match(started.contestantPrompt, /SUBMITTED/);
    // arena_start must never leak candidate mapping, thread IDs, or raw worktree paths.
    const startJson = JSON.stringify(started);
    assert.doesNotMatch(startJson, /slot-1|slot-2|mapping|thread-|candidate-a|candidate-b/);

    // Wait for Codex to finish (returns status flags only — no summaries, diffs, or mapping).
    const waited = await tool('arena_wait', { arenaId: started.arenaId, waitFor: 'codex', timeoutSeconds: 10 });
    assert.equal(waited.codexStatus, 'completed');
    assert.equal(waited.nativeStatus, 'pending');
    assert.equal(waited.readyForBlindReview, false);
    assert.equal(waited.timedOut, false);
    assert.equal(waited.candidates, undefined);
    assert.equal(waited.reveal, undefined);

    // Reject opening the blind packet before both contestants finish.
    const premature = await raw('arena_packet', { arenaId: started.arenaId });
    assert.equal(premature.isError, true);
    assert.match(premature.content[0].text, /Wait for both contestants/);

    // Reject bad token and reject submitting the main repository itself.
    const badTok = await raw('arena_submit', { arenaId: started.arenaId, token: 'wrong', summary: 'x' });
    assert.equal(badTok.isError, true);
    assert.match(badTok.content[0].text, /Invalid arena token/);

    const mainRepoSubmit = await raw('arena_submit', {
      arenaId: started.arenaId, token: started.nativeToken, workspacePath: workspace, summary: 'cheated',
    });
    assert.equal(mainRepoSubmit.isError, true);
    assert.match(mainRepoSubmit.content[0].text, /isolated worktree, not the main repository/);

    // Simulate Antigravity Workspace: "share" isolated worktree with committed + untracked + deleted + executable + symlink changes.
    const extWt = path.join(root, 'agy-share-checkout');
    git('worktree', 'add', '-b', 'agy-share-temp', extWt, started.baseCommit);
    const gitExt = (...args) => execFileSync('git', args, { cwd: extWt, env, encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(extWt, 'native-solution.txt'), 'solution-from-native\n');
    fs.writeFileSync(path.join(extWt, 'seed.txt'), 'seed-modified-by-native\n');
    fs.rmSync(path.join(extWt, 'removable.txt'));
    const scriptPath = path.join(extWt, 'run.sh');
    fs.writeFileSync(scriptPath, '#!/bin/sh\necho ok\n');
    fs.chmodSync(scriptPath, 0o755);
    fs.symlinkSync('native-solution.txt', path.join(extWt, 'alias.txt'));
    gitExt('add', 'seed.txt', 'removable.txt');
    gitExt('commit', '-qm', 'native partial commit');
    // Leave native-solution.txt, run.sh, and alias.txt untracked to verify both committed and untracked capture.

    const submitted = await tool('arena_submit', {
      arenaId: started.arenaId,
      token: started.nativeToken,
      workspacePath: extWt,
      summary: 'Implemented native candidate cleanly',
      approach: 'Kept workspace tidy inside ' + extWt,
      verification: 'Verified script in ' + extWt,
      filesChanged: ['native-solution.txt', 'seed.txt', 'removable.txt', 'run.sh', 'alias.txt'],
      caveats: 'None',
    });
    assert.deepEqual(submitted, { arenaId: started.arenaId, submitted: true, status: 'completed' });

    // Remove the external Antigravity checkout BEFORE opening arena_packet to prove the snapshot was durably captured.
    git('worktree', 'remove', '--force', extWt);
    git('branch', '-D', 'agy-share-temp');

    // Immediate status check via timeoutSeconds: 0 confirms readyForBlindReview.
    const ready = await tool('arena_wait', { arenaId: started.arenaId, waitFor: 'both', timeoutSeconds: 0 });
    assert.equal(ready.readyForBlindReview, true);
    assert.equal(ready.codexStatus, 'completed');
    assert.equal(ready.nativeStatus, 'completed');

    // Reject verdict before packet has been opened.
    const earlyVerdict = await raw('arena_verdict', { arenaId: started.arenaId, outcome: 'pick_a', rationale: 'guess' });
    assert.equal(earlyVerdict.isError, true);
    assert.match(earlyVerdict.content[0].text, /Open the blind packet/);

    // Open the blind evaluation packet.
    const packet = await tool('arena_packet', { arenaId: started.arenaId });
    assert.equal(packet.blinded, true);
    assert.equal(packet.reveal, undefined);
    const { A, B } = packet.candidates;
    assert.equal(A.label, 'Candidate A');
    assert.equal(B.label, 'Candidate B');
    assert.equal(A.status, 'completed');
    assert.equal(B.status, 'completed');
    assert.match(A.worktreePath, /candidates\/candidate-a$/);
    assert.match(B.worktreePath, /candidates\/candidate-b$/);
    assert.match(A.branchName, /^arena\/[0-9a-f-]+\/candidate-a$/);
    assert.match(B.branchName, /^arena\/[0-9a-f-]+\/candidate-b$/);

    // Raw slot branches and worktrees must be completely gone before judging begins!
    const branches = git('branch', '--format=%(refname:short)').split('\n').sort();
    assert.deepEqual(branches, [A.branchName, B.branchName, 'main'].sort());
    const wtList = git('worktree', 'list', '--porcelain');
    assert.doesNotMatch(wtList, /slot-1|slot-2|codex-swarm/);

    // Both candidate commits must share identical neutral author and exact same commit timestamp.
    const metaA = execFileSync('git', ['log', '-1', '--format=%an <%ae> %aI %cI'], { cwd: A.worktreePath, env, encoding: 'utf8' }).trim();
    const metaB = execFileSync('git', ['log', '-1', '--format=%an <%ae> %aI %cI'], { cwd: B.worktreePath, env, encoding: 'utf8' }).trim();
    assert.equal(metaA, metaB);
    assert.match(metaA, /^Arena Candidate <candidate@local> /);

    // Internal paths, thread IDs, and submitted external checkout paths must be scrubbed from reports.
    const packetJson = JSON.stringify(packet);
    assert.doesNotMatch(packetJson, /slot-1|slot-2|agy-share-checkout|thread-/);
    assert.match(A.report.approach + B.report.approach, /<worktree>/);

    // Identify which anonymized candidate has the native snapshot vs codex snapshot by file content only (for test assertion).
    const nativeLabel = A.diff.diffText.includes('native-solution.txt') ? 'A' : 'B';
    const codexLabel = nativeLabel === 'A' ? 'B' : 'A';
    const nativeCand = packet.candidates[nativeLabel];
    const codexCand = packet.candidates[codexLabel];
    assert.ok(codexCand.diff.diffText.includes('codex-solution.txt'));
    assert.equal(fs.existsSync(path.join(nativeCand.worktreePath, 'removable.txt')), false);
    assert.equal(fs.lstatSync(path.join(nativeCand.worktreePath, 'alias.txt')).isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(path.join(nativeCand.worktreePath, 'alias.txt')), 'native-solution.txt');
    assert.equal(fs.statSync(path.join(nativeCand.worktreePath, 'run.sh')).mode & 0o111, 0o111);

    // Land the native candidate while STILL BLIND (verifies arena_land does not reveal provider!).
    const landed = await tool('arena_land', { arenaId: started.arenaId, candidate: nativeLabel, strategy: 'squash' });
    assert.equal(landed.merged, true);
    assert.equal(landed.blinded, true);
    assert.equal(landed.reveal, undefined);
    assert.equal(fs.readFileSync(path.join(workspace, 'native-solution.txt'), 'utf8'), 'solution-from-native\n');
    assert.equal(fs.existsSync(path.join(workspace, 'removable.txt')), false);

    // Record blind verdict (base + supplement) and verify reveal matches ground truth.
    const outcome = nativeLabel === 'A' ? 'base_a_supplement_b' : 'base_b_supplement_a';
    const verdict = await tool('arena_verdict', {
      arenaId: started.arenaId,
      outcome,
      rationale: 'Cleanly handled file deletion, symlink, and executable permissions; supplemented with edge check.',
      strengthsA: 'Strong structure',
      strengthsB: 'Concise diff',
      combinationPlan: 'Used primary base and inspected secondary edge cases.',
    });
    assert.equal(verdict.status, 'landed');
    assert.equal(verdict.winnerProvider, 'hybrid');
    assert.equal(verdict.primaryProvider, 'native');
    assert.equal(verdict.supplementProvider, 'codex');
    assert.equal(verdict.reveal[nativeLabel].provider, 'native');
    assert.equal(verdict.reveal[codexLabel].provider, 'codex');

    // Verdict is immutable once revealed.
    const secondVerdict = await raw('arena_verdict', { arenaId: started.arenaId, outcome: 'pick_a', rationale: 'changed mind' });
    assert.equal(secondVerdict.isError, true);
    assert.match(secondVerdict.content[0].text, /already been recorded/);

    // Clean up removes both candidate worktrees and branches cleanly.
    const cleaned = await tool('arena_cleanup', { arenaId: started.arenaId });
    assert.equal(cleaned.cleaned, true);
    assert.equal(cleaned.removedBranches.length, 2);
    assert.deepEqual(git('branch', '--format=%(refname:short)').split('\n'), ['main']);
    assert.equal(fs.existsSync(path.join(dataDir, 'arenas', started.arenaId, 'candidates')), false);
  }));

test('arena_claim_worktree works idempotently in git subdirectories and snapshots claimed worktree', t =>
  withMock(t, async ({ workspace, git, tool }) => {
    const subdir = path.join(workspace, 'packages', 'sub');
    fs.mkdirSync(subdir, { recursive: true });
    fs.writeFileSync(path.join(subdir, 'item.txt'), 'initial\n');
    git('add', 'packages/sub/item.txt');
    git('commit', '-qm', 'add subdir');

    const started = await tool('arena_start', {
      workspace: subdir, task: 'arena-write update subdir item', hostConversationId: conversation,
    });
    const [claim1, claim2] = await Promise.all([
      tool('arena_claim_worktree', { arenaId: started.arenaId, token: started.nativeToken }),
      tool('arena_claim_worktree', { arenaId: started.arenaId, token: started.nativeToken }),
    ]);
    assert.equal(claim1.worktreeRoot, claim2.worktreeRoot);
    assert.equal(claim1.relativeSubdir, path.join('packages', 'sub'));
    assert.ok(claim1.worktreePath.endsWith(path.join('packages', 'sub')));

    fs.writeFileSync(path.join(claim1.worktreePath, 'item.txt'), 'updated-by-claimed\n');
    await tool('arena_submit', {
      arenaId: started.arenaId,
      token: started.nativeToken,
      workspacePath: claim1.worktreePath,
      summary: 'Updated subdir item cleanly',
    });
    await tool('arena_wait', { arenaId: started.arenaId, waitFor: 'both', timeoutSeconds: 10 });
    const packet = await tool('arena_packet', { arenaId: started.arenaId });
    assert.ok(packet.candidates.A.worktreePath.endsWith(path.join('packages', 'sub')));
    assert.ok(packet.candidates.B.worktreePath.endsWith(path.join('packages', 'sub')));
    const combinedDiff = packet.candidates.A.diff.diffText + packet.candidates.B.diff.diffText;
    assert.match(combinedDiff, /updated-by-claimed/);
    assert.match(combinedDiff, /solution-from-codex/);

    await tool('arena_cleanup', { arenaId: started.arenaId });
  }));

test('readonly arena works in non-Git workspaces without over-scrubbing workspace path', t =>
  withMock(t, async ({ workspace, tool, raw }) => {
    // Worktree mode must reject non-Git workspaces with clear guidance.
    const badMode = await raw('arena_start', { workspace, task: 'plan architecture', mode: 'worktree' });
    assert.equal(badMode.isError, true);
    assert.match(badMode.content[0].text, /requires a Git repository.*readonly/i);

    const started = await tool('arena_start', {
      workspace, task: 'Design caching architecture for ' + workspace, mode: 'readonly', hostConversationId: conversation,
    });
    assert.equal(started.mode, 'readonly');
    assert.equal(started.baseCommit, null);

    const badClaim = await raw('arena_claim_worktree', { arenaId: started.arenaId, token: started.nativeToken });
    assert.equal(badClaim.isError, true);
    assert.match(badClaim.content[0].text, /Read-only/);

    await tool('arena_submit', {
      arenaId: started.arenaId,
      token: started.nativeToken,
      summary: 'Two-tier LRU + disk cache in ' + workspace,
      approach: 'In-memory hot tier backed by atomic disk cache',
      verification: 'Static review',
      filesChanged: [],
      caveats: 'Needs eviction metrics',
    });
    await tool('arena_wait', { arenaId: started.arenaId, waitFor: 'both', timeoutSeconds: 10 });
    const packet = await tool('arena_packet', { arenaId: started.arenaId });
    assert.equal(packet.blinded, true);
    assert.equal(packet.candidates.A.worktreePath, undefined);
    assert.equal(packet.candidates.B.worktreePath, undefined);
    // Real workspace path must NOT be scrubbed away in readonly mode.
    const summaries = packet.candidates.A.report.summary + ' ' + packet.candidates.B.report.summary;
    assert.ok(summaries.includes(workspace));

    const badLand = await raw('arena_land', { arenaId: started.arenaId, candidate: 'A' });
    assert.equal(badLand.isError, true);
    assert.match(badLand.content[0].text, /Read-only/);

    const verdict = await tool('arena_verdict', {
      arenaId: started.arenaId, outcome: 'combine', rationale: 'Synthesized best aspects of both designs.',
    });
    assert.equal(verdict.winnerProvider, 'hybrid');
    assert.ok(['codex', 'native'].includes(verdict.reveal.A.provider));
    assert.notEqual(verdict.reveal.A.provider, verdict.reveal.B.provider);

    await tool('arena_cleanup', { arenaId: started.arenaId });
  }, { initGit: false }));

test('arena handles contestant failures and supports cancelling an active Codex run', t =>
  withMock(t, async ({ workspace, git, tool, raw }) => {
    // 1. Failing Codex contestant still allows opening the blind packet once native submits.
    const failing = await tool('arena_start', {
      workspace, task: 'arena-fail test failure handling', mode: 'readonly', hostConversationId: conversation,
    });
    const waitFail = await tool('arena_wait', { arenaId: failing.arenaId, waitFor: 'codex', timeoutSeconds: 10 });
    assert.equal(waitFail.codexStatus, 'failed');
    assert.match(waitFail.errors.codex, /mock arena failure/);

    await tool('arena_submit', {
      arenaId: failing.arenaId, token: failing.nativeToken, summary: 'Completed despite peer failure',
    });
    const packet = await tool('arena_packet', { arenaId: failing.arenaId });
    const statuses = [packet.candidates.A.status, packet.candidates.B.status].sort();
    assert.deepEqual(statuses, ['completed', 'failed']);
    const failedCand = packet.candidates.A.status === 'failed' ? packet.candidates.A : packet.candidates.B;
    assert.ok(failedCand.error);
    await tool('arena_cleanup', { arenaId: failing.arenaId });

    // 2. Cancelling an actively running worktree arena interrupts Codex and deletes all raw branches/worktrees.
    const held = await tool('arena_start', {
      workspace, task: 'arena-hold stay busy', mode: 'worktree', hostConversationId: conversation,
    });
    const partialWhileCodexRuns = await raw('arena_packet', { arenaId: held.arenaId, allowPartial: true });
    assert.equal(partialWhileCodexRuns.isError, true);
    assert.match(partialWhileCodexRuns.content[0].text, /Codex contestant is still running/);

    const refuseClean = await raw('arena_cleanup', { arenaId: held.arenaId });
    assert.equal(refuseClean.isError, true);
    assert.match(refuseClean.content[0].text, /still running.*cancel: true/i);

    const cancelled = await tool('arena_cleanup', { arenaId: held.arenaId, cancel: true });
    assert.equal(cancelled.cleaned, true);
    assert.equal(cancelled.status, 'cancelled');
    assert.deepEqual(git('branch', '--format=%(refname:short)').split('\n'), ['main']);

    // 3. allowPartial seals cleanly after Codex completes even if native never submitted, and closes late submissions.
    const oneSided = await tool('arena_start', {
      workspace, task: 'arena-write partial check', mode: 'worktree', hostConversationId: conversation,
    });
    await tool('arena_wait', { arenaId: oneSided.arenaId, waitFor: 'codex', timeoutSeconds: 10 });
    const partialPacket = await tool('arena_packet', { arenaId: oneSided.arenaId, allowPartial: true, maxDiffBytes: 20 });
    const statusesPartial = [partialPacket.candidates.A.status, partialPacket.candidates.B.status].sort();
    assert.deepEqual(statusesPartial, ['cancelled', 'completed']);
    const completedCand = partialPacket.candidates.A.status === 'completed' ? partialPacket.candidates.A : partialPacket.candidates.B;
    assert.equal(completedCand.diff.truncated, true);
    assert.deepEqual(completedCand.report.filesChanged.sort(), ['codex-solution.txt', 'seed.txt']);
    const lateSubmit = await raw('arena_submit', { arenaId: oneSided.arenaId, token: oneSided.nativeToken, summary: 'too late' });
    assert.equal(lateSubmit.isError, true);
    await tool('arena_cleanup', { arenaId: oneSided.arenaId });
  }));

test('pre-tool hook permits invoke_subagent while an arena is active, even alongside an active foreground swarm', t => {
  const { dataDir, workspace, env } = temporary(t);
  const store = new StateStore(dataDir);
  store.createSwarm({ swarmId: 'fg-1', title: 'Foreground', workspace, hostConversationId: conversation });
  store.setConversationActive(conversation, { swarmId: 'fg-1', title: 'Foreground', activeWorkers: [] });

  const runHook = () => spawnSync(process.execPath, [script('hook-pre-tool.mjs')], {
    cwd: workspace,
    env: { ...env, CODEX_SWARM_DATA_DIR: dataDir },
    input: JSON.stringify({
      rootConversationId: conversation,
      toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Arena Contestant' } },
    }),
    encoding: 'utf8',
    timeout: 5000,
  });

  // Without an active arena, the foreground swarm denies invoke_subagent(self).
  const denied = runHook();
  assert.equal(denied.status, 0, denied.stderr);
  assert.equal(JSON.parse(denied.stdout).decision, 'deny');

  // With an active arena in this conversation, invoke_subagent(self) is permitted.
  store.setArenaActive(conversation, 'arena-1', 'Blind Bakeoff');
  const allowed = runHook();
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(allowed.stdout.trim(), '');

  // Once the arena finishes and clears active-arenas.json, the foreground swarm hook resumes enforcing.
  store.clearArenaActive(conversation, 'arena-1');
  const deniedAgain = runHook();
  assert.equal(deniedAgain.status, 0, deniedAgain.stderr);
  assert.equal(JSON.parse(deniedAgain.stdout).decision, 'deny');
});
