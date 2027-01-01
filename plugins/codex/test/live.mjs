import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { inCodex } from './codex-host.mjs';

test('Codex → installed AgentMux → real Antigravity → isolated Git edit, board post and resume', async () => {
  await inCodex(async ({ home, call, hostConversationId }) => {
    const workspace = path.join(home, 'fixture');
    fs.mkdirSync(workspace);
    const git = (...args) => execFileSync('git', args, { cwd: workspace, encoding: 'utf8' });
    git('init', '-q');
    fs.writeFileSync(path.join(workspace, 'marker.txt'), 'amber\n');
    git('add', 'marker.txt');
    git('-c', 'user.name=Mux Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false',
      '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Fixture');
    const { swarmId } = await call('swarm_create', { workspace, title: 'AgentMux smoke test', goal: 'Edit the temporary marker', hostConversationId });
    const worker = { swarmId, name: 'writer' };
    const { threadId } = await call('worker_spawn', { ...worker, mode: 'worktree',
      brief: 'In this temporary test, replace the contents of marker.txt with violet and a newline using a file edit tool. Then use the agent_mux_board board_post tool to post the exact text marker-ready. Give a short final reply. Do not use a terminal.' });
    const result = await call('session_wait', { threadId, timeoutSeconds: 90 });
    console.log('Test conversation ID', result.agyThreadId);
    assert.equal(result.status, 'completed', result.error);
    const { diff, logTail } = await call('worker_result', { ...worker, includeDiff: true, logTailLines: 30 });
    assert.match(diff.diffText, /\+violet/, logTail);
    assert.equal(git('status', '--porcelain'), '');
    const board = await call('board_read', { swarmId });
    assert.ok(board.messages.some(m => m.from === 'writer' && m.text.includes('marker-ready')), logTail);
    await call('session_send', { threadId, expectedTurnId: result.turnId, message: 'Reply with only the new color you wrote earlier. Do not use tools.' });
    const resumed = await call('session_wait', { threadId, timeoutSeconds: 90 });
    assert.equal(resumed.status, 'completed', resumed.error);
    assert.equal(resumed.agyThreadId, result.agyThreadId);
    assert.match((await call('session_result', { threadId })).result, /violet/i);
    await call('worker_worktree', { ...worker, action: 'cleanup' });
    await call('swarm_status', { swarmId, close: true });
  }, { live: true });
});
