import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { SwarmController } from '../scripts/lib/controller.mjs';
import { TOOLS, WORKER_TOOLS, callTool, validateTool } from '../scripts/lib/mcp-tools.mjs';
import { reviewBrief } from '../scripts/lib/review.mjs';

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mux-controller-')));
  const dataDir = path.join(root, 'state');
  const workspace = path.join(root, 'repo');
  fs.mkdirSync(workspace);
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull };
  const git = (...args) => execFileSync('git', args, { cwd: workspace, env, encoding: 'utf8' }).trim();
  function init() {
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@localhost');
    git('config', 'commit.gpgsign', 'false');
    git('config', 'core.hooksPath', os.devNull);
    fs.writeFileSync(path.join(workspace, 'seed.txt'), 'original\n');
    git('add', '.');
    git('commit', '-qm', 'Seed');
  }
  const runs = [];
  const adapter = {
    runAgent(options) {
      const threadId = options.threadId || randomUUID();
      options.onThreadId?.(threadId);
      return new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
        runs.push({ ...options, threadId, token: options.mcpServers[0].env[0].value,
          finish: (text = 'done') => resolve({ text, threadId }) });
      });
    },
  };
  const controller = new SwarmController({ dataDir, adapter });
  t.after(async () => {
    await controller.close();
    fs.rmSync(root, { force: true, recursive: true });
  });
  const team = () => controller.swarmCreate({ workspace, title: 'Swarm', goal: 'Test' }).swarmId;
  return { c: controller, init, team, git, workspace, dataDir, adapter, runs };
}

test('every public MCP tool maps to a handler, and invalid input cannot select daemon methods', t => {
  const { c } = fixture(t);
  assert.equal(new Set(TOOLS.map(t => t.name)).size, TOOLS.length);
  for (const tool of TOOLS) {
    const method = tool.name.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());
    if (method.startsWith('projectMemory')) continue;
    assert.equal(typeof (method.startsWith('arena') ? c.arenas : c)[method], 'function', method);
  }
  assert.throws(() => validateTool('health', {}), /Unknown/);
  assert.throws(() => validateTool('worker_wait', { swarmId: 'x', timeoutSeconds: 301 }), /Invalid/);
  assert.throws(() => validateTool('worker_spawn', { name: 'w', brief: 'b', mode: 'auto' }), /Invalid/);
  assert.throws(() => validateTool('session_send', { threadId: 't', message: 'x', role: 'admin' }), /Unexpected/);
  assert.throws(() => validateTool('arena_start', {}, WORKER_TOOLS), /Unknown/);
});

test('follow-ups preserve the conversation, deduplicate delivery, reject stale actions and survive restart', async t => {
  const { c, workspace, runs, dataDir, adapter } = fixture(t);
  const hostConversationId = randomUUID();
  const first = await c.sessionCreate({ workspace, mode: 'readonly', message: 'initial', hostConversationId });
  const { threadId, turnId } = first;
  assert.throws(() => c.sessionRead({ threadId, hostConversationId: 'other' }), /Unknown session/);
  assert.equal((await c.sessionWait({ threadId, timeoutSeconds: 0 })).timedOut, true);
  const args = { threadId, message: 'follow up', expectedTurnId: turnId, requestId: 'once' };
  assert.throws(() => c.sessionSend(args), /active/);
  assert.equal(c.sessionQueue(args).queued, 1);
  assert.equal(c.sessionQueue(args).duplicate, true);
  runs[0].finish('first answer');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runs.length, 2);
  assert.equal(runs[1].threadId, runs[0].threadId);
  assert.match(runs[1].message, /follow up/);
  assert.equal((await c.sessionResult({ threadId, turnId })).result, 'first answer');
  await assert.rejects(c.sessionInterrupt(args), /Stale/);
  runs[1].finish('second answer');
  assert.equal((await c.sessionWait({ threadId })).status, 'completed');
  await c.close();
  const restored = new SwarmController({ dataDir, adapter });
  t.after(() => restored.close());
  assert.equal((await restored.sessionResult({ threadId })).result, 'second answer');
  assert.equal((await restored.sessionHistory({ threadId })).messages.length, 4);
  assert.equal(restored.sessionSend(args).duplicate, true);
  assert.equal(runs.length, 2);

  const hook = fileURLToPath(new URL('../scripts/hook-notices.mjs', import.meta.url));
  const check = (session_id, prompt) => execFileSync(process.execPath, [hook], {
    env: { ...process.env, AGENT_MUX_DATA_DIR: dataDir }, input: JSON.stringify({ session_id, prompt }), encoding: 'utf8',
  });
  assert.equal(check(randomUUID()), '');
  const firstNotice = check(hostConversationId);
  assert.ok(firstNotice.includes(threadId + ' completed'));
  assert.doesNotMatch(firstNotice, /answer|follow up/);
  assert.equal(check(hostConversationId), '');
  for (const name of ['bot', 'swarm', 'delegate', 'review', 'arena']) {
    const hint = check(hostConversationId, '/mux-' + name + ' do private work');
    assert.ok(hint.includes('$agent-mux:mux-' + name));
    assert.doesNotMatch(hint, /private work/);
  }
  assert.equal(check(hostConversationId, '/mux-delegate-other'), '');
});

test('interrupt-and-resume is explicit and shutdown never replays queued work', async t => {
  const { c, runs, workspace } = fixture(t);
  const { threadId, turnId } = await c.sessionCreate({ workspace, mode: 'readonly', message: 'begin' });
  c.sessionSteer({ threadId, expectedTurnId: turnId, message: 'new direction' });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(runs[0].signal.aborted);
  assert.equal(runs[1].threadId, runs[0].threadId);
  assert.match(runs[1].message, /new direction/);
  c.sessionQueue({ threadId, message: 'must not replay' });
  await c.close();
  assert.equal(c.sessionRead({ threadId }).status, 'interrupted');
  assert.equal(runs.length, 2);
});

test('per-turn worker credentials, board mentions, blocked questions and role changes', async t => {
  const { c, team, runs, workspace } = fixture(t);
  const swarmId = team();
  const first = await c.workerSpawn({ swarmId, name: 'one', mode: 'readonly', brief: 'read' });
  const { threadId } = await c.sessionCreate({ workspace, mode: 'readonly', message: 'separate' });
  runs[1].finish();
  await c.sessionWait({ threadId });
  c.swarmAddSession({ swarmId, name: 'two', threadId });
  assert.throws(() => c.workerTool({ token: runs[1].token, name: 'board_read', args: {} }), /Expired/);
  const tool = (run, name, args) => c.workerTool({ token: runs[run].token, name, args });
  assert.throws(() => tool(0, 'board_post', { text: 'spoof', from: 'other' }), /Unexpected/);
  const waiting = c.workerWait({ swarmId, boardSince: 0, timeoutSeconds: 1 });
  assert.deepEqual(tool(0, 'board_post', { text: '@two please verify' }).delivered, ['two']);
  assert.equal((await waiting).reason, 'board');
  assert.match(runs[2].message, /please verify/);
  assert.equal(tool(2, 'board_read', {}).messages[0].from, 'one');
  tool(2, 'worker_question', { question: 'Which test?', options: ['A', 'B'] });
  runs[2].finish('pending');
  const status = await c.sessionWait({ threadId });
  const ids = { threadId, turnId: status.turnId, questionId: status.questionId };
  assert.equal(c.sessionQuestion(ids).question, 'Which test?');
  assert.deepEqual(c.boardPost({ swarmId, text: '@two answer?' }).relayTo, ['two']);
  assert.throws(() => c.sessionSend({ threadId, message: 'A' }), /question/);
  assert.throws(() => c.swarmStatus({ swarmId, close: true }), /active/);
  c.sessionAnswer({ ...ids, answers: ['A'] });
  assert.throws(() => c.sessionAnswer({ ...ids, answers: ['B'] }), /Stale/);
  assert.match(runs[3].message, /Answer to your question: A/);
  tool(0, 'worker_report', { summary: 'one handoff', verification: 'checked' });
  runs[0].finish();
  runs[3].finish();
  const done = await c.workerWait({ swarmId, waitFor: 'all' });
  assert.equal(done.workers.length, 2);
  assert.equal((await c.workerResult({ swarmId, name: 'one' })).handoff.summary, 'one handoff');
  assert.equal(first.threadId, done.workers[0].threadId);
  c.swarmRemoveSession({ swarmId, threadId });
  c.swarmStatus({ swarmId, close: true });
  assert.throws(() => c.boardPost({ swarmId, text: 'late' }), /closed/);
  assert.equal(c.sessionRead({ threadId }).control.canSend, true);
});

test('isolated writer, native fork verification, guarded merge, cleanup and cancellation', async t => {
  const { c, init, workspace, runs, team, git } = fixture(t);
  init();
  const swarmId = team();
  const worker = { swarmId, name: 'writer' };
  const launch = () => c.workerSpawn({ ...worker, brief: 'write' });
  const write = launch();
  await assert.rejects(launch(), /already taken/);
  const writer = await write;
  assert.notEqual(writer.workspace, workspace);
  fs.writeFileSync(path.join(writer.workspace, 'new.txt'), 'patch\n');
  runs[0].finish();
  await c.workerWait({ swarmId });
  assert.match((await c.workerResult({ ...worker, includeDiff: true })).diff.diffText, /\+patch/);
  const verifier = await c.workerFork({ swarmId, sourceWorker: 'writer', newName: 'verify', brief: 'check' });
  assert.equal(verifier.workspace, writer.workspace);
  assert.equal(runs[1].mode, 'readonly');
  assert.equal(runs[1].forkFrom, runs[0].threadId);
  await assert.rejects(c.workerWorktree({ ...worker, action: 'cleanup' }), /Wait/);
  await c.workerCancel({ swarmId, name: 'verify', kill: true });
  assert.equal(c.sessionRead(verifier).status, 'killed');
  assert.throws(() => c.sessionSetAccess({ ...verifier, expectedTurnId: verifier.turnId, access: 'accept-edits' }), /writable/);
  const change = { threadId: writer.threadId, expectedTurnId: writer.turnId, access: 'readonly' };
  assert.equal(c.sessionSetAccess(change).access, 'readonly');
  const check = c.sessionSend({ threadId: writer.threadId, message: 'check only' });
  assert.equal(runs[2].mode, 'readonly');
  runs[2].finish();
  await c.sessionWait(check);
  assert.throws(() => c.sessionSetAccess(change), /Stale/);
  assert.equal(c.sessionSetAccess({ ...change, expectedTurnId: check.turnId, access: 'accept-edits' }).access, 'accept-edits');
  fs.writeFileSync(path.join(workspace, 'unrelated'), 'preserve');
  await assert.rejects(c.workerWorktree({ ...worker, action: 'merge' }), /dirty/);
  fs.unlinkSync(path.join(workspace, 'unrelated'));
  await c.workerWorktree({ ...worker, action: 'merge' });
  assert.equal(git('diff', '--cached', '--name-only'), 'new.txt');
  await c.workerWorktree({ ...worker, action: 'cleanup' });
  assert.ok(!fs.existsSync(writer.workspace));
  assert.equal(c.sessionRead(writer).control.canSend, false);
});

test('review scopes use the intended Git changes and preserve the index', async t => {
  const { init, c, workspace, git, runs } = fixture(t);
  init();
  const original = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(workspace, 'seed.txt'), 'committed\n');
  git('commit', '-qam', 'next');
  fs.writeFileSync(path.join(workspace, 'seed.txt'), 'staged\n');
  git('add', 'seed.txt');
  fs.writeFileSync(path.join(workspace, 'new file.txt'), 'untracked\n');
  const index = git('status', '--short');
  for (const args of [{ target: 'baseBranch', baseBranch: original }, { target: 'commit', commit: 'HEAD' }]) {
    const brief = await reviewBrief({ workspace, ...args });
    assert.match(brief, /\+committed/);
    assert.doesNotMatch(brief, /\+staged/);
  }
  assert.match(await reviewBrief({ workspace, target: 'custom', customPrompt: 'focus here' }), /focus here/);
  await assert.rejects(reviewBrief({ workspace, target: 'commit', commit: '--help' }), /reference/);
  const review = await c.codeReview({ workspace, timeoutSeconds: 0 });
  assert.ok(review.timedOut);
  assert.equal(runs[0].mode, 'readonly');
  assert.match(runs[0].message, /\+untracked/);
  assert.match(runs[0].message, /\+staged/);
  assert.equal(git('status', '--short'), index);
  runs[0].finish('one finding');
  await c.workerWait(review);
  assert.equal((await c.workerResult(review)).result, 'one finding');
});

test('attachment observes new activity without disclosing prior answers, and requires opt-in to resume', async t => {
  const { c, workspace, adapter, runs } = fixture(t);
  const threadId = randomUUID();
  let updatedAt = '2026-06-01T02:00:00Z';
  adapter.listConversations = async () => ({ sessions: [{ threadId, workspace, title: 'Saved', updatedAt }] });
  adapter.readConversation = async () => ({ messages: [{ role: 'assistant', text: 'old' }, { role: 'user', text: 'new' }] });
  const args = { threadId, workspace };
  const attachment = await c.sessionAttach(args);
  assert.equal(attachment.status, 'watching');
  assert.throws(() => c.sessionSend({ threadId, message: 'resume' }), /unavailable/);
  updatedAt = '2026-06-01T02:01:00Z';
  await c.refreshWatches();
  assert.equal((await c.sessionWait({ threadId, afterTurnId: attachment.turnId })).status, 'activity');
  assert.equal((await c.sessionResult(args)).result, undefined);
  await c.sessionAttach({ ...args, allowQueue: true });
  c.sessionSend({ threadId, message: 'follow up' });
  assert.equal(runs[0].threadId, threadId);
  assert.throws(() => c.sessionDetach(args), /idle/);
  runs[0].finish();
  await c.sessionWait(args);
  assert.ok(c.sessionDetach(args).detached);
});

test('project memory is revision checked and rejects secrets', async t => {
  const { workspace, dataDir } = fixture(t);
  const put = content => callTool({ dataDir }, 'project_memory_write', { workspace, mode: 'append', content, expectedRevision: 'missing' });
  assert.equal((await put('PRIVATE KEY')).isError, true);
  assert.ok((await put('remember this')).structuredContent.ok);
  assert.equal((await put('stale')).structuredContent.code, 'REVISION_CONFLICT');
  assert.equal((await callTool({ dataDir }, 'project_memory_read', { workspace })).structuredContent.content, 'remember this');
});
