import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  checkClosed, checkDashboard, checkDiscovery, conversation, fixture, model, startMcp, waitForWorker,
} from './support.mjs';

test('live CLI via MCP and detached daemon, from discovery to cleanup', async t => {
  const temp = fixture();
  const { workspace, git, env, dataDir } = temp;
  let mcp;
  try {
    temp.initRepo();
    // Use the installed login, but keep CLI sessions, config, caches and plugin
    // pointers under the disposable home. Never copy auth contents into a log.
    const auth = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'auth.json');
    if (fs.existsSync(auth)) fs.symlinkSync(auth, path.join(env.CODEX_HOME, 'auth.json'));
    Object.assign(env, {
      CODEX_SWARM_BIN: 'codex', CODEX_SWARM_MODEL: model, CODEX_SWARM_DEFAULT_EFFORT: 'xhigh',
      CODEX_SWARM_RESPECT_SYSTEM_PROXY: '1', CODEX_SWARM_WRITE_SANDBOX: 'workspace-write',
    });
    t.diagnostic(execFileSync('codex', ['--version'], { cwd: workspace, env, encoding: 'utf8' }).trim());
    mcp = startMcp(temp);
    const { tool, raw } = mcp;
    await checkDiscovery(mcp);
    const denied = await raw('worker_spawn', { name: 'invalid', workspace, brief: 'Invalid', effort: 'low' });
    assert.equal(denied.isError, true);
    assert.match(denied.structuredContent.error, /effort/i);
    assert.ok(!fs.existsSync(path.join(dataDir, 'daemon.pid')), 'rejection must precede daemon launch');
    const { swarmId } = await tool('swarm_create', {
      title: 'Live integration', goal: 'Verify Codex Swarm', workspace, hostConversationId: conversation,
    });
    const active = JSON.parse(fs.readFileSync(path.join(dataDir, 'active-conversations.json'), 'utf8'));
    assert.equal(active[conversation].swarmId, swarmId);
    assert.equal((await tool('open_board', { swarmId })).health.codex, null);
    t.diagnostic('MCP discovery, 18 tools, dashboard HTML, policy rejection and swarm creation passed');

    const reader = await tool('worker_spawn', {
      swarmId, name: 'math', mode: 'readonly', effort: 'xhigh',
      brief: 'Tiny arithmetic integration test. Call board_read once, then call board_post with kind "message" and text "@coordinator 17 * 23 = 391". Call worker_report with status "done" and exactly "17 * 23 = 391" as summary. Then reply with the equation only. Do not use other tools.',
    });
    assert.ok(reader.threadId && reader.turnId);
    assert.equal(reader.worker.model, model);
    assert.equal(reader.worker.effort, 'xhigh');
    const first = await waitForWorker(tool, reader);
    assert.equal(first.worker.handoff?.status, 'done');
    assert.match(first.worker.handoff.summary, /17\s*\*\s*23\s*=\s*391/);
    assert.ok(first.messages.some(m => m.from === 'math' && m.kind === 'message' &&
      m.to.includes('coordinator') && /@coordinator.*391/.test(m.text)), JSON.stringify(first.messages));
    assert.ok(first.messages.some(m => m.from === 'math' && m.kind === 'report' && m.text.includes('391')));
    const detail = await tool('ui_worker_detail', { swarmId, name: reader.name, tailLines: 250 });
    const calls = detail.events.filter(e => e.method === 'item/completed' && e.params.item.type === 'dynamicToolCall');
    for (const name of ['board_read', 'board_post', 'worker_report']) {
      assert.ok(calls.some(e => e.params.item.tool === name && e.params.item.success), name + ' did not succeed');
    }
    t.diagnostic('Readonly worker posted to @coordinator, reported 391 and completed');

    const next = await tool('worker_steer', {
      swarmId, name: reader.name,
      message: 'Add 9 to the result of the multiplication in your previous turn. Call worker_report with status "done" and the new number alone as summary. Reply with that number only. No other tools.',
    });
    assert.equal(next.threadId, reader.threadId);
    assert.ok(next.turnId && next.turnId !== reader.turnId);
    const second = await waitForWorker(tool, next, first.headSeq);
    assert.match(second.worker.handoff?.summary, /\b400\b/);
    assert.ok(second.messages.some(m => m.kind === 'report' && /\b400\b/.test(m.text)));
    t.diagnostic('Same thread, new turn, result 400');

    const writer = await tool('worker_spawn', {
      swarmId, name: 'writer', mode: 'worktree', effort: 'xhigh', owns: ['hello.txt'],
      brief: 'In your current working directory create only hello.txt containing exactly codex-swarm-live-ok followed by a newline. Do not git add or commit. Call worker_report with status done and files_changed ["hello.txt"], then finish.',
    });
    assert.equal(writer.mode, 'worktree');
    const { worktreeRoot, branchName } = writer.worktree;
    assert.ok(worktreeRoot.startsWith(dataDir + path.sep));
    assert.ok(fs.existsSync(worktreeRoot));
    const written = await waitForWorker(tool, writer, second.headSeq);
    const file = path.join(workspace, 'hello.txt');
    assert.ok(!fs.existsSync(file));
    const worktree = action => tool('worker_worktree', {
      swarmId, name: writer.name, action, ...(action === 'merge' && { strategy: 'squash' }),
    });
    const diff = await worktree('diff');
    assert.equal(diff.filesChanged, 1);
    assert.match(diff.diffText, /b\/hello\.txt/);
    assert.match(diff.diffText, /^\+codex-swarm-live-ok$/m);
    assert.equal((await worktree('merge')).merged, true);
    assert.equal(fs.readFileSync(file, 'utf8'), 'codex-swarm-live-ok\n');
    assert.equal(git('diff', '--cached', '--name-only'), 'hello.txt');
    assert.equal((await worktree('cleanup')).branchDeleted, true);
    assert.equal(fs.existsSync(worktreeRoot), false);
    assert.equal(git('branch', '--list', branchName), '');
    assert.ok(!git('worktree', 'list', '--porcelain').includes(worktreeRoot));
    t.diagnostic('Isolated worktree, patch content, squash, staged file and cleanup passed');

    const verifier = await tool('worker_fork', {
      swarmId, sourceWorker: reader.name, newName: 'verifier', role: 'verifier', mode: 'readonly', effort: 'xhigh',
      brief: 'Verify the multiplication and addition in the inherited conversation. Call worker_report with status done and a short summary including both computed answers. Then finish. No other tools.',
    });
    assert.ok(verifier.threadId && verifier.threadId !== reader.threadId);
    const fork = await waitForWorker(tool, verifier, written.headSeq);
    assert.equal(fork.worker.handoff?.status, 'done');
    assert.match(fork.worker.handoff.summary, /\b391\b/);
    assert.match(fork.worker.handoff.summary, /\b400\b/);
    t.diagnostic('Forked thread inherited arithmetic context and reported independently');

    const review = await tool('codex_review', { swarmId, workspace, target: 'uncommitted', effort: 'xhigh' });
    assert.equal(review.timedOut, false);
    assert.equal(review.status, 'waiting');
    assert.ok(review.review.summary, 'native review returned no summary');
    assert.ok(Array.isArray(review.findings));
    const dashboard = await tool('open_board', { swarmId });
    checkDashboard(dashboard, [reader.name, writer.name, verifier.name, review.workerName]);
    assert.equal(dashboard.health.activeWorkers, 0);
    assert.equal(dashboard.health.respectSystemProxyActive, true);
    assert.equal(dashboard.health.codex.codexHome, env.CODEX_HOME);
    await checkClosed(tool, swarmId, dataDir);
    t.diagnostic('Native review, dashboard (' + Buffer.byteLength(JSON.stringify(dashboard)) + ' bytes), close and hook release passed');
  } catch (error) {
    const log = path.join(dataDir, 'daemon.log');
    if (fs.existsSync(log)) t.diagnostic(fs.readFileSync(log, 'utf8').slice(-2000));
    throw error;
  } finally {
    try {
      await mcp?.close();
    } finally {
      temp.remove();
      assert.ok(!fs.existsSync(temp.root));
    }
  }
});
