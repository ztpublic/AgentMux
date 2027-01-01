import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseArenaReport } from '../scripts/lib/arena.mjs';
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
  const env = { ...temp.env, AGENT_MUX_BIN: mockPath, MOCK_TRACE: traceFile };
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
  const long = 'a'.repeat(90000) + 'last source';
  assert.equal(parseArenaReport(JSON.stringify({ summary: long })).summary, long);
});

test('worktree arena snapshots a temporary checkout, protects secrets, lands a named base and cleans up', t =>
  withMock(t, async ({ root, workspace, dataDir, env, git, tool, raw }) => {
    fs.writeFileSync(path.join(workspace, 'removable.txt'), 'remove me\n');
    git('add', 'removable.txt');
    git('commit', '-qm', 'add removable');

    const started = await tool('arena_start', {
      workspace,
      task: 'arena-write implement feature X',
      title: 'Feature X',
      effort: 'max',
      hostConversationId: conversation,
    });
    assert.ok(started.arenaId);
    assert.ok(started.nativeToken);
    assert.equal(started.mode, 'worktree');
    assert.equal(started.baseCommit, git('rev-parse', 'HEAD'));
    assert.match(started.workerPrompt, /SUBMITTED/);
    assert.match(started.workerPrompt, /arena-write implement feature X/);
    const waiting = tool('arena_wait', { arenaId: started.arenaId });
    const tooEarly = await raw('arena_land', { arenaId: started.arenaId, provider: 'codex' });
    assert.equal(tooEarly.isError, true);
    assert.match(tooEarly.content[0].text, /arena_wait/);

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

    // The native submission survives removal of its temporary host checkout.
    git('worktree', 'remove', '--force', extWt);
    git('branch', '-D', 'agy-share-temp');

    const ready = await waiting;
    assert.equal(ready.status, 'ready');
    assert.equal(ready.results.codex.model, 'gpt-6.3-astra');
    assert.equal(ready.results.codex.effort, 'max');
    const { codex, antigravity } = ready.results;
    assert.equal(codex.status, 'completed');
    assert.equal(antigravity.status, 'completed');
    assert.match(codex.worktreePath, /review\/codex$/);
    assert.match(antigravity.worktreePath, /review\/antigravity$/);
    const branches = git('branch', '--format=%(refname:short)').split('\n').sort();
    assert.deepEqual(branches, [codex.branchName, antigravity.branchName, 'main'].sort());
    assert.doesNotMatch(git('worktree', 'list', '--porcelain'), /work-codex|work-antigravity/);
    const serialized = JSON.stringify(ready);
    assert.doesNotMatch(serialized, /agy-share-checkout|thread-|blinded|winnerProvider/);
    assert.equal(serialized.includes(started.nativeToken), false);
    assert.match(antigravity.report.approach, /<worktree>/);
    assert.match(codex.report.approach, /<worktree>/);
    assert.ok(codex.diff.diffText.includes('codex-solution.txt'));
    assert.equal(fs.existsSync(path.join(antigravity.worktreePath, 'removable.txt')), false);
    assert.equal(fs.lstatSync(path.join(antigravity.worktreePath, 'alias.txt')).isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(path.join(antigravity.worktreePath, 'alias.txt')), 'native-solution.txt');
    assert.equal(fs.statSync(path.join(antigravity.worktreePath, 'run.sh')).mode & 0o111, 0o111);

    const landed = await tool('arena_land', { arenaId: started.arenaId, provider: 'antigravity', strategy: 'squash' });
    assert.equal(landed.merged, true);
    assert.equal(landed.provider, 'antigravity');
    assert.equal(fs.readFileSync(path.join(workspace, 'native-solution.txt'), 'utf8'), 'solution-from-native\n');
    assert.equal(fs.existsSync(path.join(workspace, 'removable.txt')), false);

    assert.equal((await tool('arena_wait', { arenaId: started.arenaId })).status, 'landed');
    assert.equal((await raw('arena_land', { arenaId: started.arenaId, provider: 'codex' })).isError, true);
    const cleaned = await tool('arena_cleanup', { arenaId: started.arenaId });
    assert.equal(cleaned.cleaned, true);
    assert.equal(cleaned.removedBranches.length, 2);
    assert.deepEqual(git('branch', '--format=%(refname:short)').split('\n'), ['main']);
    assert.equal(fs.existsSync(path.join(dataDir, 'arenas', started.arenaId, 'review')), false);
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
    const { results } = await tool('arena_wait', { arenaId: started.arenaId });
    assert.ok(results.codex.worktreePath.endsWith(path.join('packages', 'sub')));
    assert.ok(results.antigravity.worktreePath.endsWith(path.join('packages', 'sub')));
    const combinedDiff = results.codex.diff.diffText + results.antigravity.diff.diffText;
    assert.match(combinedDiff, /updated-by-claimed/);
    assert.match(combinedDiff, /solution-from-codex/);

    await tool('arena_cleanup', { arenaId: started.arenaId });
  }));

test('readonly arena works in non-Git workspaces without over-scrubbing workspace path', t =>
  withMock(t, async ({ workspace, tool, raw }) => {
    // Worktree mode must reject non-Git workspaces with clear guidance.
    const badMode = await raw('arena_start', { workspace, task: 'plan architecture', mode: 'worktree', hostConversationId: conversation });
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
    const ready = await tool('arena_wait', { arenaId: started.arenaId });
    assert.equal(ready.results.codex.worktreePath, undefined);
    assert.equal(ready.results.antigravity.worktreePath, undefined);
    assert.ok(ready.results.antigravity.report.summary.includes(workspace));
    const badLand = await raw('arena_land', { arenaId: started.arenaId, provider: 'codex' });
    assert.equal(badLand.isError, true);
    assert.match(badLand.content[0].text, /Read-only/);
    await tool('arena_cleanup', { arenaId: started.arenaId });
  }, { initGit: false }));

test('failure, cancellation and missing native submissions all release waiting callers', t =>
  withMock(t, async ({ workspace, git, tool, raw }) => {
    const failing = await tool('arena_start', {
      workspace, task: 'arena-fail test failure handling', mode: 'readonly', hostConversationId: conversation,
    });
    let resolved = false;
    const waitFail = tool('arena_wait', { arenaId: failing.arenaId }).then(r => { resolved = true; return r; });
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(resolved, false);
    await tool('arena_submit', {
      arenaId: failing.arenaId, token: failing.nativeToken, summary: 'Completed despite peer failure',
    });
    const response = await waitFail;
    assert.equal(response.results.antigravity.status, 'completed');
    assert.equal(response.results.codex.status, 'failed');
    assert.match(response.results.codex.error, /mock arena failure/);
    await tool('arena_cleanup', { arenaId: failing.arenaId });

    const held = await tool('arena_start', {
      workspace, task: 'arena-hold stay busy', mode: 'worktree', hostConversationId: conversation,
    });
    const pending = tool('arena_wait', { arenaId: held.arenaId });
    for (const field of [{ timeoutSeconds: 0 }, { waitFor: 'any' }, { allowPartial: true }]) {
      assert.equal((await raw('arena_wait', { arenaId: held.arenaId, ...field })).isError, true);
    }

    const refuseClean = await raw('arena_cleanup', { arenaId: held.arenaId });
    assert.equal(refuseClean.isError, true);
    assert.match(refuseClean.content[0].text, /still running.*cancel: true/i);

    const cancelled = await tool('arena_cleanup', { arenaId: held.arenaId, cancel: true });
    assert.equal(cancelled.cleaned, true);
    assert.equal(cancelled.status, 'cancelled');
    assert.deepEqual(git('branch', '--format=%(refname:short)').split('\n'), ['main']);

    assert.equal((await pending).status, 'cancelled');
    const oneSided = await tool('arena_start', {
      workspace, task: 'arena-write recovery check', mode: 'worktree', hostConversationId: conversation,
    });
    const waiting = tool('arena_wait', { arenaId: oneSided.arenaId, maxDiffBytes: 20 });
    await tool('arena_submit', { arenaId: oneSided.arenaId, token: oneSided.nativeToken, status: 'failed', error: 'Did not submit' });
    const { results } = await waiting;
    assert.equal(results.antigravity.status, 'failed');
    const completedCand = results.codex;
    assert.equal(completedCand.diff.truncated, true);
    assert.deepEqual(completedCand.report.filesChanged.sort(), ['codex-solution.txt', 'seed.txt']);
    const lateSubmit = await raw('arena_submit', { arenaId: oneSided.arenaId, token: oneSided.nativeToken, summary: 'too late' });
    assert.equal(lateSubmit.isError, true);
    await tool('arena_cleanup', { arenaId: oneSided.arenaId });
  }));

test('coordinator hooks allow the native launch, keep workers and other conversations free, then release for review', t =>
  withMock(t, async ({ dataDir, workspace, env, tool }) => {
    const store = new StateStore(dataDir);
    store.createSwarm({ swarmId: 'fg-1', title: 'Foreground', workspace, hostConversationId: conversation });
    store.setConversationActive(conversation, { swarmId: 'fg-1', title: 'Foreground', activeWorkers: [] });
    const hook = (name, args, conversationId = conversation, rootConversationId = conversation) => {
      const result = spawnSync(process.execPath, [script('hook-pre-tool.mjs')], {
        cwd: workspace, env: { ...env, AGENT_MUX_DATA_DIR: dataDir },
        input: JSON.stringify({ rootConversationId, conversationId, toolCall: { name, args } }),
        encoding: 'utf8', timeout: 5000,
      });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim() ? JSON.parse(result.stdout).decision : null;
    };
    const launch = { TypeName: 'self', Role: 'Arena worker' };
    assert.equal(hook('invoke_subagent', launch), 'deny');
    const { arenaId, nativeToken: token, workerPrompt } = await tool('arena_start', {
      workspace, task: 'arena-long', mode: 'readonly', hostConversationId: conversation,
    });
    assert.equal(hook('invoke_subagent', { ...launch, Prompt: workerPrompt }), null);
    assert.equal(hook('run_command'), 'deny');
    assert.equal(hook('search_web'), 'deny');
    assert.equal(hook('run_command', {}, 'child'), null);
    assert.equal(hook('run_command', {}, 'other', 'other'), null);
    const hub = { ServerName: 'agent-mux_hub', ToolName: 'arena_wait', Arguments: { arenaId } };
    assert.equal(hook('call_mcp_tool', hub), null);
    assert.equal(hook('call_mcp_tool', { ...hub, ToolName: 'worker_spawn' }), 'deny');
    assert.equal(hook('call_mcp_tool', { ...hub, ToolName: 'arena_cleanup' }), null);
    const summary = 'B'.repeat(19784) + ' final reference';
    await tool('arena_submit', { arenaId, token, summary });
    const content = {};
    let page = 1;
    do {
      const result = await tool('arena_wait', { arenaId, page });
      for (const { field, text } of result.sections) content[field] = (content[field] ?? '') + text;
      page = result.nextPage;
    } while (page);
    assert.equal(content['antigravity.report.summary'], summary);
    assert.equal(content['codex.report.summary'], 'a'.repeat(19784) + ' final citation');
    assert.equal(hook('run_command'), null);
    assert.equal(hook('invoke_subagent', launch), 'deny');
    await tool('arena_cleanup', { arenaId });
  }));

test('cancelling a foreground wait releases that request and lets the same run resume', t =>
  withMock(t, async ({ workspace, tool, raw }) => {
    const { arenaId, nativeToken: token } = await tool('arena_start', {
      workspace, task: 'research', mode: 'readonly', hostConversationId: conversation,
    });
    const first = raw('arena_wait', { arenaId });
    await new Promise(resolve => setTimeout(resolve, 100));
    first.cancel();
    assert.equal((await first).isError, true);
    const second = tool('arena_wait', { arenaId });
    await tool('arena_submit', { arenaId, token, summary: 'native answer' });
    const { results } = await second;
    assert.equal(results.antigravity.report.summary, 'native answer');
    assert.equal(results.codex.status, 'completed');
    await tool('arena_cleanup', { arenaId });
  }, { initGit: false }));

test('large Arena reports bypass generic MCP compaction and remain fully readable', t =>
  withMock(t, async ({ workspace, tool }) => {
    const { arenaId, nativeToken: token } = await tool('arena_start', {
      workspace, task: 'research', mode: 'readonly', hostConversationId: conversation,
    });
    const summary = 'evidence🗂'.repeat(44000) + ' final reference';
    await tool('arena_submit', { arenaId, token, summary });
    let page = 1;
    let restored = '';
    do {
      const result = await tool('arena_wait', { arenaId, page });
      assert.equal(result.truncated, undefined);
      assert.equal(result.page, page);
      for (const part of result.sections) if (part.field === 'antigravity.report.summary') restored += part.text;
      page = result.nextPage;
    } while (page);
    assert.equal(restored, summary);
    await tool('arena_cleanup', { arenaId });
  }, { initGit: false }));
