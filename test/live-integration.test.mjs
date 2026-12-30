import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SessionBridge } from '../scripts/lib/session-bridge.mjs';
import { StateStore } from '../scripts/lib/state-store.mjs';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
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
    t.diagnostic('MCP discovery, dashboard HTML, policy rejection and swarm creation passed');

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

test('live session keeps its thread and can read the board only while a member', async t => {
  const { setTimeout: sleep } = await import('node:timers/promises');
  const temp = fixture();
  const { env, workspace, dataDir } = temp;
  const host = { hostConversationId: randomUUID() };
  const store = new StateStore(dataDir);
  const bridge = new SessionBridge(store);
  const notices = [];
  const tick = () => bridge.tick(async event => notices.push(event));
  let mcp;
  try {
    const auth = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'auth.json');
    if (fs.existsSync(auth)) fs.symlinkSync(auth, path.join(env.CODEX_HOME, 'auth.json'));
    temp.initRepo();
    // Register a project only inside the disposable Codex home.
    const projectId = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { CodexAppServerClient } from '${new URL('../scripts/lib/codex-protocol.mjs', import.meta.url)}';
      const client = new CodexAppServerClient();
      try {
        await client.start();
        const { project } = await client.request('project/create', {
          name: 'Session fixture', roots: [{ path: process.cwd() }], idempotencyKey: crypto.randomUUID(),
        });
        console.log(project.id);
      } finally { client.close(); }
    `], { cwd: workspace, env, encoding: 'utf8' }).trim();
    await tick();
    mcp = startMcp(temp);
    const { tool } = mcp;
    const first = await tool('session_create', { ...host, workspace, title: 'Board membership test',
      message: 'Reply only READY. Use no tools.' });
    assert.equal(first.mode, 'worktree');
    assert.equal(first.sandbox, 'danger-full-access');
    assert.equal(first.projectId, projectId);
    assert.equal(first.projectWorkspace, workspace);
    assert.notEqual(first.workspace, workspace);
    const session = { ...host, threadId: first.threadId };
    async function result(turnId) {
      const deadline = Date.now() + 180000;
      while (Date.now() < deadline) {
        await tick();
        const current = await tool('session_result', { ...session, turnId });
        if (current.status === 'waiting') return current.finalMessage;
        assert.ok(['starting', 'working'].includes(current.status), JSON.stringify(current));
        await sleep(500);
      }
      assert.fail('Turn timed out');
    }
    assert.match(await result(first.turnId), /READY/);
    assert.deepEqual(store.listSwarms(), []);
    assert.equal((await tool('session_list', { ...host, workspace })).sessions[0].threadId, first.threadId);
    const { swarmId } = await tool('swarm_create', { ...host, workspace, title: 'Membership', goal: 'Read nonce', background: true });
    const nonce = randomUUID();
    await tool('board_post', { swarmId, text: 'Board nonce is ' + nonce });
    const join = await tool('swarm_add_session', { ...session, swarmId, name: 'reader' });
    assert.equal(join.board, 'native');
    assert.equal(join.turnId, first.turnId);
    assert.equal(join.sandbox, first.sandbox);
    assert.equal(join.projectId, projectId);
    assert.equal(join.projectWorkspace, workspace);
    const next = await tool('session_send', { ...session, expectedTurnId: first.turnId,
      message: 'Use board_read to find the nonce. Call worker_report with the nonce as summary and finish. No other tools or commands.' });
    assert.equal(next.threadId, first.threadId);
    await result(next.turnId);
    const detail = await tool('ui_worker_detail', { swarmId, name: 'reader', tailLines: 250 });
    assert.ok(detail.handoff?.summary.includes(nonce));
    assert.ok(detail.events.some(e => e.method === 'item/completed' && e.params.item.tool === 'board_read' && e.params.item.success));
    const removed = await tool('swarm_remove_session', { ...session, swarmId });
    assert.equal(removed.board, 'none');
    assert.equal(removed.sandbox, first.sandbox);
    assert.equal(removed.projectId, projectId);
    assert.equal(removed.projectWorkspace, workspace);
    const head = (await tool('board_read', { swarmId })).headSeq;
    const last = await tool('session_send', { ...session, expectedTurnId: next.turnId,
      message: 'Reply only INDEPENDENT. Use no tools.' });
    assert.equal(last.threadId, first.threadId);
    assert.match(await result(last.turnId), /INDEPENDENT/);
    assert.equal((await tool('board_read', { swarmId })).headSeq, head);
    const [record] = store.listSessions();
    const attempts = store.readWorkerEvents(null, record.sessionId, 250).filter(e =>
      e.params?.turnId === last.turnId && e.params.item?.type === 'dynamicToolCall');
    assert.deepEqual(attempts, []);
    await tick();
    assert.equal(notices.filter(e => e.standalone).length, 2);
    assert.equal(notices.filter(e => e.swarmId === swarmId).length, 1);
    const page = await tool('session_list', { workspace, source: 'app-server' });
    // CLI installations can use a non-Desktop originator. Only the Desktop
    // originator is admitted by the discovery API.
    if (page.sessions.length) {
      const discovered = page.sessions.find(s => s.threadId === first.threadId);
      assert.equal(discovered.projectId, projectId);
      assert.equal(discovered.workspace, first.workspace);
      assert.equal(discovered.projectWorkspace, workspace);
    }
    t.diagnostic('Project-linked worktree, ' + page.sessions.length + ' Desktop records, three turns, Board nonce and three isolated wake receipts');
  } finally {
    try { await mcp?.close(); } finally { temp.remove(); }
  }
});

test('macOS CLI changes access on the original thread, retaining context across daemon restart',
  { skip: process.platform !== 'darwin' }, async t => {
    const temp = fixture();
    const { env, workspace, dataDir } = temp;
    const host = { hostConversationId: randomUUID() };
    const store = new StateStore(dataDir);
    const bridge = new SessionBridge(store);
    const tick = () => bridge.tick(async () => {});
    const nonce = randomUUID();
    const probe = "Run exactly this command once with no other tools, retries or file edits. " +
      "Reply with the token and the exit code only.\n/usr/bin/sandbox-exec -p " +
      "'(version 1)(deny default)(allow file-read*)(allow process-exec)(allow sysctl-read)(allow mach-lookup)' /usr/bin/true";
    let mcp;
    try {
      const auth = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'auth.json');
      if (fs.existsSync(auth)) fs.symlinkSync(auth, path.join(env.CODEX_HOME, 'auth.json'));
      temp.initRepo();
      await tick();
      mcp = startMcp(temp);
      const first = await mcp.tool('session_create', { ...host, workspace,
        message: 'Remember this token for the next two turns and reply only READY. Use no tools. Token ' + nonce });
      const session = { ...host, threadId: first.threadId };
      const result = async turnId => {
        for (let n = 0; n < 300; n++) {
          await tick();
          const row = await mcp.tool('session_result', { ...session, turnId });
          if (row.status === 'waiting') return row.finalMessage;
          assert.ok(['starting', 'working'].includes(row.status), JSON.stringify(row));
          await sleep(500);
        }
        assert.fail('Access test timed out');
      };
      assert.match(await result(first.turnId), /READY/);
      let expectedTurnId = first.turnId;
      const [record] = store.listSessions();
      for (const [sandbox, code] of [['workspace-write', 71], ['danger-full-access', 0]]) {
        const change = await mcp.tool('session_set_access', { ...session, expectedTurnId, sandbox });
        assert.equal(change.turnId, expectedTurnId);
        assert.equal(change.sandbox, sandbox);
        if (code === 0) {
          await mcp.close();
          mcp = startMcp(temp);
        }
        const next = await mcp.tool('session_send', { ...session, expectedTurnId,
          message: 'Recall the token from the first turn. ' + probe });
        assert.equal(next.threadId, first.threadId);
        assert.ok((await result(next.turnId)).includes(nonce));
        const commands = store.readWorkerEvents(null, record.sessionId, 500).filter(e =>
          e.params?.turnId === next.turnId && e.method === 'item/completed' && e.params.item?.type === 'commandExecution');
        assert.deepEqual(commands.map(e => e.params.item.exitCode), [code]);
        expectedTurnId = next.turnId;
      }
      assert.equal(store.listSessions().length, 1);
      t.diagnostic('Same thread and nonce, nested sandbox denied then successful');
    } finally {
      try { await mcp?.close(); } finally { temp.remove(); }
    }
  });
