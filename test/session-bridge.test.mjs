import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { DesktopRunner } from '../scripts/lib/desktop-runner.mjs';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { SessionBridge, sendNotice } from '../scripts/lib/session-bridge.mjs';
import { SessionManager } from '../scripts/lib/session-manager.mjs';
import { StateStore } from '../scripts/lib/state-store.mjs';
import { fixture, script, startMcp, waitForWorker } from './support.mjs';

function setup(t) {
  const temp = fixture();
  let mcp;
  const start = () => (mcp = startMcp(temp));
  t.after(async () => {
    try { await mcp?.close(); }
    finally { temp.remove(); }
  });
  const { workspace, env, dataDir } = temp;
  const threadId = randomUUID();
  const hostConversationId = randomUUID();
  const root = path.join(env.CODEX_HOME, 'sessions');
  const dir = path.join(root, '2026', '10', '01');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'rollout-2026-10-01T10-00-00-' + threadId + '.jsonl');
  fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: {
    id: threadId, cwd: workspace, originator: 'Codex Desktop', base_instructions: 'private instructions',
  } }) + '\n');
  const make = (type, turnId, text) => JSON.stringify({ type: 'event_msg', timestamp: new Date().toISOString(),
    payload: { type, turn_id: turnId, last_agent_message: text } }) + '\n';
  const append = (...args) => fs.appendFileSync(file, make(...args));
  const store = new StateStore(dataDir);
  const bridge = new SessionBridge(store, root);
  const ids = { threadId, hostConversationId };
  return { ...temp, ids, store, bridge, file, append, make, start };
}

test('MCP observes an active Desktop turn, scopes its dashboard, and never resumes the thread', async t => {
  const { env, workspace, start, store, bridge, file, append, make, ids } = setup(t);
  const old = randomUUID(), current = randomUUID();
  append('task_started', old);
  append('task_complete', old, 'old reply');
  append('task_started', current);
  env.CODEX_SWARM_BIN = '/intentionally/no/codex';
  const mcp = start();
  const { tool, raw } = mcp;
  const host = { hostConversationId: ids.hostConversationId };
  const other = { ...ids, hostConversationId: randomUUID() };
  const corruptId = randomUUID();
  fs.writeFileSync(path.join(path.dirname(file), 'rollout-2026-10-01T11-00-00-' + corruptId + '.jsonl'), 'bad header\n');
  assert.deepEqual((await tool('session_list', { workspace })).sessions.map(s => s.threadId), [ids.threadId]);
  assert.deepEqual((await tool('session_list', { workspace: env.HOME })).sessions, []);
  assert.match((await raw('session_attach', ids)).structuredContent.error, /sidecar/i);
  await bridge.tick();
  assert.ok((await raw('session_attach', { ...host, threadId: corruptId })).isError);
  assert.equal((await tool('session_attach', ids)).status, 'working');
  assert.match((await raw('open_board', host)).content[0].text, /Codex Desktop \(1 attached\)/);
  assert.equal((await tool('ui_snapshot', host)).desktop.sessions[0].turnId, current);
  assert.ok(!(await tool('ui_snapshot', { hostConversationId: other.hostConversationId })).desktop);
  assert.equal((await tool('ui_snapshot')).desktop.sessions[0].turnId, current);
  assert.match((await raw('session_attach', other)).structuredContent.error, /elsewhere/);
  assert.match((await raw('session_queue', { ...ids, message: 'go' })).structuredContent.error, /Read-only/);
  assert.ok((await raw('session_result', other)).isError);
  assert.ok((await raw('session_detach', other)).isError);
  assert.ok((await raw('session_attach', { ...ids, threadId: '../escape' })).isError);
  const sent = [];
  const send = async e => sent.push(e);
  const bytes = Buffer.from(make('task_complete', current, 'secret reply 中文'));
  const cut = bytes.indexOf('中') + 1;
  fs.appendFileSync(file, bytes.subarray(0, cut));
  await bridge.tick(send);
  assert.equal(sent.length, 0);
  fs.appendFileSync(file, bytes.subarray(cut));
  append('task_complete', current, 'duplicate');
  const restarted = new SessionBridge(store);
  await restarted.tick(send);
  await restarted.tick(send);
  assert.deepEqual(sent.map(e => [e.hostConversationId, e.turnId, e.status]), [[ids.hostConversationId, current, 'ended']]);
  assert.equal((await tool('session_status', host)).deliveries.length, 1);
  assert.equal((await tool('session_result', ids)).finalMessage, 'secret reply 中文');
  assert.equal((await tool('session_result', { ...ids, turnId: old })).finalMessage, 'old reply');
  assert.ok((await raw('session_result', { ...ids, turnId: randomUUID() })).isError);
  assert.doesNotMatch(fs.readFileSync(bridge.file, 'utf8'), /private instructions|secret reply|old reply/);
  assert.equal((await tool('session_detach', ids)).status, 'detached');
  assert.deepEqual((await tool('session_status', host)).sessions, []);
  assert.ok(fs.existsSync(file));
});

test('global board follows every attachment while bot snapshots stay scoped across swarm selection', async t => {
  const { start, bridge, ids, workspace, file, env } = setup(t);
  env.CODEX_SWARM_BIN = '/intentionally/no/codex';
  const { tool, raw } = start();
  const host = { hostConversationId: ids.hostConversationId };
  const second = { threadId: randomUUID(), hostConversationId: randomUUID() };
  const otherWorkspace = path.join(workspace, 'another', path.basename(workspace));
  fs.writeFileSync(file.replace(ids.threadId, second.threadId), JSON.stringify({ type: 'session_meta',
    payload: { id: second.threadId, cwd: otherWorkspace, originator: 'Codex Desktop' } }) + '\n');
  await bridge.tick();
  const { swarmId } = await tool('swarm_create', { ...host, workspace, title: 'First', goal: 'Check board scope' });
  assert.ok(!(await tool('ui_snapshot')).desktop);
  await tool('session_attach', ids);
  await tool('session_attach', second);
  for (const snapshot of [await tool('ui_snapshot'), await tool('ui_snapshot', { swarmId }), await tool('open_board')]) {
    assert.deepEqual(snapshot.desktop.sessions.map(s => s.workspace).sort(), [workspace, otherWorkspace].sort());
    assert.ok(snapshot.desktop.sessions.every(s => !s.hostConversationId && !s.file));
  }
  for (const snapshot of [await tool('open_board', { swarmId }), await tool('open_board', host),
    await tool('ui_snapshot', { ...host, swarmId })]) {
    assert.equal(snapshot.hostConversationId, ids.hostConversationId);
    assert.deepEqual(snapshot.desktop.sessions.map(s => s.threadId), [ids.threadId]);
  }
  assert.ok((await raw('ui_snapshot', { hostConversationId: second.hostConversationId, swarmId })).isError);
  assert.ok((await raw('ui_snapshot', { hostConversationId: '' })).isError);
  await tool('session_detach', ids);
  assert.ok(!(await tool('ui_snapshot', host)).desktop);
  assert.deepEqual((await tool('ui_snapshot')).desktop.sessions.map(s => s.threadId), [second.threadId]);
});

test('card navigation only opens a matching attachment, without sending or changing its state', async t => {
  const { bridge, ids, start } = setup(t);
  const { raw } = start();
  await bridge.tick();
  bridge.attach(ids);
  const before = bridge.read();
  const url = 'codex://threads/' + ids.threadId;
  const calls = [];
  const launch = async (bin, args) => calls.push([bin, args]);
  for (const input of [ids, { threadId: ids.threadId }]) {
    assert.deepEqual(await bridge.openSession(input, launch, 'darwin'), { threadId: ids.threadId });
    assert.deepEqual(calls.at(-1), ['/usr/bin/open', ['-b', 'com.openai.codex', url]]);
  }
  assert.deepEqual(await bridge.openSession(ids, launch, 'linux'), { openInHost: url });
  await assert.rejects(bridge.openSession(ids, async () => { throw new Error('missing app'); }, 'darwin'), /Could not open/);
  const wrong = { ...ids, hostConversationId: randomUUID() };
  await assert.rejects(bridge.openSession(wrong, launch, 'darwin'), /no longer attached/);
  assert.match((await raw('ui_open_session', wrong)).structuredContent.error, /no longer attached/);
  assert.match((await raw('ui_open_session', { ...ids, url: 'file:///tmp' })).structuredContent.error, /Unexpected argument/);
  assert.match((await raw('ui_open_session', { threadId: ids.threadId + '?prompt=hello' })).structuredContent.error, /Invalid thread/);
  assert.deepEqual(bridge.read(), before);
  bridge.detach(ids);
  await assert.rejects(bridge.openSession(ids, launch, 'darwin'), /no longer attached/);
  assert.equal(calls.length, 2);
});

test('failed deliveries survive restart, back off, and detach cancels outstanding notices', async t => {
  const { bridge, append, ids, store } = setup(t);
  await bridge.tick();
  bridge.attach(ids);
  const turnId = randomUUID();
  append('task_started', turnId);
  append('turn_aborted', turnId);
  const fail = async () => { throw new Error('offline'); };
  await assert.rejects(bridge.tick(fail), /offline/);
  const retry = new SessionBridge(store);
  assert.equal(retry.status(ids).pending[0].attempts, 1);
  await retry.tick(fail);
  retry.change(state => { state.pending[0].next = 0; });
  const sent = [];
  await Promise.all([retry.tick(async e => sent.push(e)), bridge.tick(async e => sent.push(e))]);
  assert.deepEqual(sent.map(e => e.status), ['aborted']);
  assert.equal(bridge.status(ids).pending.length, 0);
  const other = randomUUID();
  append('task_started', other);
  append('task_complete', other);
  await assert.rejects(bridge.tick(fail), /offline/);
  bridge.detach(ids);
  assert.equal(retry.status(ids).pending.length, 0);
});

test('corrupt or replaced rollouts never become completion notifications', async t => {
  const { bridge, append, ids, file } = setup(t);
  const turnId = randomUUID();
  append('task_started', turnId);
  await bridge.tick();
  bridge.attach(ids);
  fs.appendFileSync(file, 'bad JSON\n');
  append('task_complete', turnId);
  const sent = [];
  await bridge.tick(e => sent.push(e));
  await bridge.tick(e => sent.push(e));
  assert.equal(bridge.status(ids).sessions[0].status, 'unknown');
  fs.renameSync(file, file + '.old');
  fs.symlinkSync(file + '.old', file);
  await bridge.tick(e => sent.push(e));
  assert.match(bridge.status(ids).sessions[0].issue, /Cannot follow/);
  assert.equal(sent.length, 0);
});

test('queue preserves literal text via RPC, supports queue-only mode, and loses access on workspace changes', async t => {
  const { root, env, start, ids, bridge, file } = setup(t);
  const trace = path.join(root, 'argv');
  Object.assign(env, { CODEX_SWARM_BIN: script('../test/mock-codex.mjs'), MOCK_TRACE: trace });
  const mcp = start();
  await bridge.tick();
  await mcp.tool('session_attach', { ...ids, allowQueue: true });
  const args = { ...ids, autoResume: false, message: '--resume $(echo no)\ntext' };
  assert.equal((await mcp.tool('session_queue', args)).status, 'queued');
  const card = (await mcp.tool('ui_snapshot')).desktop.sessions[0];
  assert.equal(card.taskSummary, '--resume $(echo no) text');
  assert.equal(card.dispatch.phase, 'queued');
  assert.ok(!card.runStartedAt && card.lastActivity);
  assert.doesNotMatch(JSON.stringify(await mcp.raw('open_board')), /echo no/);
  assert.doesNotMatch(fs.readFileSync(bridge.file, 'utf8'), /echo no/);
  const calls = fs.readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse);
  const add = calls.find(c => c.method === 'thread/queue/add');
  assert.equal(add.params.input[0].text, args.message);
  assert.equal(add.params.threadId, ids.threadId);
  assert.ok(!calls.some(c => ['thread/resume', 'turn/start'].includes(c.method)));
  fs.appendFileSync(file, JSON.stringify({ type: 'turn_context', payload: { cwd: root } }) + '\n');
  assert.ok((await mcp.raw('session_queue', args)).isError);
  assert.equal(bridge.status(ids).sessions[0].workspace, root);
  assert.equal(bridge.status(ids).sessions[0].allowQueue, false);
  await mcp.tool('session_attach', { ...ids, allowQueue: true });
  await mcp.tool('session_attach', ids);
  assert.ok((await mcp.raw('session_queue', args)).isError);
});

test('background workers notify once, foreground workers keep Stop and missing sidecar blocks opt-in', async t => {
  const { env, workspace, root, dataDir, ids, bridge, store, start } = setup(t);
  env.CODEX_SWARM_BIN = script('../test/mock-codex.mjs');
  env.MOCK_TRACE = path.join(root, 'trace');
  const mcp = start();
  const args = { hostConversationId: ids.hostConversationId, workspace, title: 'test', goal: 'g', background: true };
  assert.ok((await mcp.raw('swarm_create', args)).isError);
  await bridge.tick();
  const { swarmId } = await mcp.tool('swarm_create', args);
  const worker = await mcp.tool('worker_spawn', { swarmId, name: 'hello', brief: 'test', mode: 'shared' });
  await waitForWorker(mcp.tool, worker);
  const record = store.getWorker(swarmId, 'hello');
  assert.equal(record.sandbox, 'workspace-write');
  const sent = [];
  await bridge.tick(e => sent.push(e));
  bridge.workerEnded(store.getSwarm(swarmId), record);
  await bridge.tick(e => sent.push(e));
  assert.deepEqual(sent.map(e => [e.hostConversationId, e.name, e.status]), [[args.hostConversationId, 'hello', 'waiting']]);
  const stop = () => execFileSync(process.execPath, [script('hook-stop.mjs')], {
    env: { ...env, CODEX_SWARM_DATA_DIR: dataDir }, encoding: 'utf8', input: JSON.stringify({ conversationId: ids.hostConversationId }),
  });
  store.saveWorker(swarmId, { ...record, status: 'working' });
  assert.equal(stop(), '');
  fs.unlinkSync(path.join(dataDir, 'sidecar.heartbeat'));
  assert.equal(JSON.parse(stop()).decision, 'continue');
  await bridge.tick();
  store.updateSwarm(swarmId, { background: false });
  assert.equal(JSON.parse(stop()).decision, 'continue');
});

test('agentapi must acknowledge the requested conversation and the wake contains no transcript', async t => {
  const { root, ids } = setup(t);
  const cli = path.join(root, 'agentapi');
  const previous = process.env.PATH;
  process.env.PATH = root + path.delimiter + previous;
  t.after(() => { process.env.PATH = previous; });
  const event = { ...ids, turnId: randomUUID(), status: 'ended', finalMessage: 'private content' };
  const install = id => fs.writeFileSync(cli, '#!/usr/bin/env node\n' +
    'require("fs").writeFileSync(__filename+".args",JSON.stringify(process.argv.slice(2)))\n' +
    'console.log(JSON.stringify({response:{sendMessage:{recipientId:"' + id + '"}}}))', { mode: 0o700 });
  install(randomUUID());
  await assert.rejects(sendNotice(event), /receipt/);
  install(ids.hostConversationId);
  await sendNotice(event);
  const [command, recipient, notice] = JSON.parse(fs.readFileSync(cli + '.args'));
  assert.equal(command, 'send-message');
  assert.equal(recipient, ids.hostConversationId);
  assert.ok(notice.includes(event.turnId));
  assert.doesNotMatch(notice, /private content/);
});

async function idleFixture(t, options = {}) {
  const fixture = setup(t);
  const { append, bridge, ids } = fixture;
  const previous = randomUUID();
  append('task_started', previous);
  append('task_complete', previous);
  await bridge.tick();
  bridge.attach({ ...ids, allowQueue: true });
  const calls = [], pending = [];
  const client = Object.assign(new EventEmitter(), {
    start: async () => {},
    close() {},
    async request(method, params) {
      calls.push({ method, params });
      await options.before?.(method, params, fixture, pending);
      if (method === 'thread/queue/list') return { data: [...pending] };
      if (method === 'thread/queue/add') {
        const queuedSubmission = { id: randomUUID(), ...params };
        pending.push(queuedSubmission);
        return { queuedSubmission };
      }
      if (method === 'thread/resume') return { thread: { id: ids.threadId, status: options.resumeStatus } };
      if (method === 'thread/queue/start') {
        assert.equal(params.queuedSubmissionId, pending.shift().id);
        return { turn: { id: randomUUID() } };
      }
      throw new Error('Unexpected RPC: ' + method);
    },
  });
  bridge.runner = new DesktopRunner(bridge, { client: () => client, graceMs: 1, owner: options.owner ?? (async () => 'free') });
  t.after(() => bridge.close());
  const args = { ...ids, expectedTurnId: previous, requestId: randomUUID(), message: 'new input' };
  return { ...fixture, args, calls, client, previous, pending };
}

test('task card recovers only the matching dispatch and freezes the actual run time, even for legacy watches', async t => {
  const { bridge, file, ids, args, store, pending } = await idleFixture(t, { owner: async () => 'open' });
  const turnId = randomUUID();
  const start = Date.now() + 1000;
  const at = sec => new Date(start + sec * 1000).toISOString();
  const write = (type, sec, item) => fs.appendFileSync(file, JSON.stringify({ type: 'event_msg', timestamp: at(sec),
    payload: { type, turn_id: turnId, item } }) + '\n');
  const item = (id, text) => ({ type: 'UserMessage', client_id: id, content: [{ type: 'text', text }] });
  const message = 'Review the   latest changes.\n\nPrivate details';
  const card = b => b.dashboard(ids.hostConversationId).sessions[0];
  await bridge.queue({ ...args, message });
  assert.equal(card(bridge).taskSummary, 'Review the latest changes.');
  pending.shift();
  write('task_started', 0);
  write('item_completed', 1, item(randomUUID(), 'unrelated prompt'));
  write('item_completed', 2, item(args.requestId, message));
  await bridge.tick();
  const restored = new SessionBridge(store);
  const active = card(restored);
  assert.equal(active.taskSummary, 'Review the latest changes.');
  assert.equal(active.runStartedAt, at(0));
  assert.equal(active.lastActivity, at(2));
  assert.ok(!active.runEndedAt);
  write('task_complete', 75);
  await bridge.tick(async () => {});
  const finished = card(restored);
  assert.equal(finished.runEndedAt, at(75));
  assert.equal(finished.lastActivity, at(75));
  assert.doesNotMatch(fs.readFileSync(bridge.file, 'utf8'), /Review the|unrelated prompt|Private details/);
  bridge.change(state => {
    delete state.watches[ids.threadId].turnStartedAt;
    delete state.watches[ids.threadId].lastTask;
  });
  const upgraded = new SessionBridge(store);
  await upgraded.tick(() => assert.fail('Replayed a historic notice'));
  assert.deepEqual(card(upgraded), finished);
  await bridge.queue({ ...ids, message: '中'.repeat(200) });
  assert.equal(card(bridge).taskSummary, '中'.repeat(119) + '…');
  assert.ok(!card(bridge).runStartedAt);
});

test('resume starts only an idle, still-matching queue entry, including after interruption', async t => {
  for (const kind of ['idle', 'active', 'changed', 'consumed']) {
    const { bridge, calls, args } = await idleFixture(t, {
      resumeStatus: { type: kind === 'active' ? 'active' : 'idle' },
      before(method, params, f, pending) {
        if (method !== 'thread/resume') return;
        if (kind === 'changed') pending[0].id = randomUUID();
        if (kind === 'consumed') pending.shift();
      },
    });
    await bridge.queue(args);
    assert.equal(calls.filter(c => c.method === 'thread/queue/start').length, kind === 'idle' ? 1 : 0);
    assert.equal(calls.filter(c => c.method === 'thread/queue/add').length, 1);
  }
});

test('an unavailable queue, interrupted read, or a concurrent new turn never releases a reservation', async t => {
  for (const scenario of ['error', 'incomplete', 'new-turn']) {
    const { bridge, client, ids, append, args } = await idleFixture(t, { owner: async () => 'open' });
    await bridge.queue(args);
    bridge.change(s => { s.watches[ids.threadId].dispatch.createdAt -= 60000; });
    client.request = async () => {
      if (scenario === 'error') throw new Error('server unavailable');
      if (scenario === 'new-turn') append('task_started', randomUUID());
      return { data: [], nextCursor: scenario === 'incomplete' ? 'more' : null };
    };
    await bridge.runner.reconcile(ids.hostConversationId);
    assert.equal(bridge.status(ids).sessions[0].dispatch.phase, 'queued');
  }
});

test('upgrading an active watch with a queued answer keeps the previous task and the running turn', async t => {
  const { bridge, args, file, ids, append, store } = await idleFixture(t, { owner: async () => 'open' });
  await bridge.queue(args);
  const turnId = randomUUID();
  append('task_started', turnId);
  fs.appendFileSync(file, JSON.stringify({ type: 'event_msg', timestamp: new Date().toISOString(),
    payload: { type: 'item_completed', turn_id: turnId, item: { type: 'UserMessage',
      client_id: args.requestId, content: [{ type: 'text', text: args.message }] } } }) + '\n');
  await bridge.tick();
  const answerId = randomUUID();
  bridge.change(state => {
    const w = state.watches[ids.threadId];
    delete w.turnStartedAt;
    delete w.lastTask;
    w.requestIds.push(answerId);
    w.dispatch = { requestId: answerId, phase: 'queued', previousTurnId: turnId };
  });
  const upgraded = new SessionBridge(store);
  await upgraded.tick(() => assert.fail('Unexpected notification'));
  const current = upgraded.dashboard().sessions[0];
  assert.equal(current.taskSummary, args.message);
  assert.ok(current.runStartedAt && !current.runEndedAt);
  assert.equal(current.dispatch.requestId, answerId);
  const next = randomUUID();
  append('task_complete', turnId);
  append('task_started', next);
  fs.appendFileSync(file, JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', turn_id: next,
    item: { type: 'UserMessage', client_id: answerId,
      content: [{ type: 'text', text: 'User response to your previous questions, in order:\n["private answer"]' }] } } }) + '\n');
  await upgraded.tick(async () => {});
  assert.equal(new SessionBridge(store).dashboard().sessions[0].taskSummary, args.message);
});

test('two controllers and retries reserve one queue entry, one resume and one result on the original thread', async t => {
  const { args, bridge, store, calls, ids, file, append, client } = await idleFixture(t);
  const other = new SessionBridge(store);
  const sending = bridge.queue(args);
  assert.equal((await other.queue(args)).duplicate, true);
  await assert.rejects(other.queue({ ...args, requestId: randomUUID() }), /outstanding/);
  assert.throws(() => bridge.detach(ids), /active/);
  const receipt = await sending;
  assert.equal(receipt.phase, 'resumed');
  assert.equal(receipt.managed, true);
  assert.deepEqual(calls.map(c => c.method), ['thread/queue/list', 'thread/queue/add', 'thread/queue/list', 'thread/resume']);
  assert.equal(calls.at(-1).params.threadId, args.threadId);
  const turn = randomUUID();
  client.emit('notification', 'turn/started', { threadId: args.threadId, turn: { id: turn } });
  append('task_started', turn);
  fs.appendFileSync(file, JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed',
    turn_id: turn, item: { type: 'UserMessage', client_id: args.requestId } } }) + '\n');
  append('task_complete', turn, 'private result');
  client.emit('notification', 'turn/completed', { threadId: args.threadId, turn: { id: turn } });
  const sent = [];
  await other.tick(e => sent.push(e));
  assert.deepEqual(sent.map(e => e.turnId), [turn]);
  assert.equal(other.status(ids).sessions[0].dispatch.phase, 'ended');
  assert.equal((await other.queue(args)).duplicate, true);
  assert.equal(other.result({ ...ids, turnId: turn }).finalMessage, 'private result');
  assert.doesNotMatch(fs.readFileSync(bridge.file, 'utf8'), /new input|private result/);
});

test('never races a desktop writer, a changed turn, a consumed queue entry or unknown ownership', async t => {
  for (const scenario of ['opened', 'unknown', 'changed', 'consumed', 'other-work', 'revoked']) {
    let n = 0;
    const { args, calls, bridge } = await idleFixture(t, {
      owner: async () => {
        if (scenario === 'unknown') return 'unknown';
        if (scenario === 'opened' && n++ > 0) return 'open';
        return 'free';
      },
      before(method, params, f, pending) {
        if (method !== 'thread/queue/list' || !pending.length) return;
        if (scenario === 'changed') f.append('task_started', randomUUID());
        if (scenario === 'consumed') pending.shift();
        if (scenario === 'other-work') pending.push({ id: 'foreign' });
        if (scenario === 'revoked') f.bridge.attach(f.ids);
      },
    });
    const submitted = await bridge.queue(args);
    assert.equal(submitted.phase, 'queued', scenario);
    assert.ok(!calls.some(c => c.method === 'thread/resume'), scenario);
  }
});

test('stale requests and ambiguous queue writes fail closed, even after a restart', async t => {
  const { bridge, store, args, calls } = await idleFixture(t, { before(method) {
    if (method === 'thread/queue/add') throw new Error('lost ack');
  } });
  await assert.rejects(bridge.queue({ ...args, expectedTurnId: randomUUID() }), /changed/);
  await assert.rejects(bridge.queue(args), /unconfirmed/);
  const other = new SessionBridge(store);
  assert.equal((await other.queue(args)).phase, 'uncertain');
  await assert.rejects(other.queue({ ...args, requestId: randomUUID() }), /outstanding/);
  assert.equal(calls.filter(c => c.method === 'thread/queue/add').length, 1);
});

test('Desktop async question survives turn end and never becomes a follow-up', async t => {
  const { bridge, ids, file, append, calls } = await idleFixture(t, { owner: async () => 'open' });
  const turnId = randomUUID();
  append('task_started', turnId);
  fs.appendFileSync(file, JSON.stringify({ type: 'event_msg', payload: { turn_id: turnId, type: 'item_completed',
    item: { type: 'AgentMessage', delivery: 'async', questions: [{ title: 'Test color?', options: ['Teal', 'Orange'] }] } } }) + '\n');
  append('task_complete', turnId, 'waiting');
  const sent = [];
  await bridge.tick(e => sent.push(e));
  await bridge.tick(e => sent.push(e));
  assert.deepEqual(sent.map(e => e.kind || e.status), ['async', 'ended']);
  const args = { ...ids, turnId, questionId: sent[0].questionId };
  assert.equal(bridge.questions.get(args).questions[0].title, 'Test color?');
  assert.throws(() => bridge.questions.get({ ...args, hostConversationId: randomUUID() }));
  assert.throws(() => bridge.questions.answer({ ...args, answers: [] }));
  const response = { ...args, answers: ['Teal'] };
  assert.equal(bridge.questions.get(args).answerIn, 'desktop');
  assert.throws(() => bridge.questions.answer(response), /Desktop/);
  await assert.rejects(bridge.queue({ ...ids, message: 'Teal' }), /question/);
  assert.equal(calls.length, 0);
  assert.doesNotMatch(fs.readFileSync(bridge.file, 'utf8'), /Test color|Teal/);
  append('task_started', randomUUID());
  assert.throws(() => bridge.questions.get(args), /No matching/);
});

test('background worker pauses for real RPC reply, checks target, and cannot be answered twice', async t => {
  const { env, root, workspace, ids, bridge, start } = setup(t);
  env.CODEX_SWARM_BIN = script('../test/mock-codex.mjs');
  env.MOCK_TRACE = path.join(root, 'trace');
  const { tool, raw } = start();
  const host = { hostConversationId: ids.hostConversationId };
  await bridge.tick();
  const { swarmId } = await tool('swarm_create', { ...host, workspace, title: 'test', goal: 'g', background: true });
  const worker = await tool('worker_spawn', { swarmId, name: 'ask', brief: 'test-question' });
  const sent = [];
  for (let i = 0; i < 60 && !sent.length; i++) {
    await bridge.tick(e => sent.push(e));
    if (!sent.length) await sleep(40);
  }
  assert.equal(sent[0]?.kind, 'live');
  const { threadId, turnId, questionId } = sent[0];
  const args = { ...host, threadId, turnId, questionId };
  assert.equal((await tool('session_question', args)).questions[0].title, 'Which fixture?');
  const answer = { ...args, answers: ['Blue'] };
  assert.ok((await raw('session_answer', { ...answer, hostConversationId: randomUUID() })).isError);
  assert.equal((await tool('session_answer', answer)).status, 'answered');
  assert.ok((await raw('session_answer', answer)).isError);
  await waitForWorker(tool, worker);
  assert.match(fs.readFileSync(env.MOCK_TRACE, 'utf8'), /"answered":true/);
  assert.equal((await tool('session_status', host)).questions.length, 0);
});

test('an externally owned blocking question can be read but cannot be answered by queueing a new message', async t => {
  const { bridge, args, file, append, ids, calls } = await idleFixture(t);
  const turnId = randomUUID();
  append('task_started', turnId);
  const callId = randomUUID();
  const row = payload => fs.appendFileSync(file, JSON.stringify({ type: 'response_item', payload }) + '\n');
  row({ type: 'function_call', name: 'request_user_input', call_id: callId,
    arguments: JSON.stringify({ questions: [{ question: 'Which rule?', options: [{ label: 'A' }] }] }) });
  const notices = [];
  await bridge.tick(e => notices.push(e));
  const question = { ...ids, turnId, questionId: notices[0].questionId };
  assert.equal(bridge.questions.get(question).kind, 'desktop');
  assert.throws(() => bridge.questions.answer({ ...question, answers: ['A'] }), /Desktop/);
  await assert.rejects(bridge.queue({ ...args, expectedTurnId: turnId }), /outstanding question/);
  assert.equal(calls.length, 0);
  row({ type: 'function_call_output', call_id: callId, output: 'done' });
  assert.throws(() => bridge.questions.get(question), /No matching/);
});

test('live requests reject secrets and expire when the owner resolves them, without persisting content', async t => {
  const { bridge, ids, client } = await idleFixture(t);
  const params = { ...ids, turnId: randomUUID(), questions: [{ id: 'label', question: 'not stored' }] };
  const live = bridge.questions.ask(client, 41, ids.hostConversationId, params);
  const [question] = bridge.status(ids).questions;
  bridge.questions.cancel(client, 42);
  assert.equal(bridge.status(ids).questions.length, 1);
  bridge.questions.cancel(client, 41);
  await assert.rejects(live, /closed/);
  assert.throws(() => bridge.questions.answer({ ...ids, ...question, answers: ['wrong'] }));
  assert.equal(bridge.status(ids).pending.length, 0);
  params.questions[0].isSecret = true;
  assert.throws(() => bridge.questions.ask(client, 43, ids.hostConversationId, params), /Secret/);
  assert.doesNotMatch(fs.readFileSync(bridge.file, 'utf8'), /not stored/);
  assert.equal(bridge.status(ids).questions.length, 0);
});

test('resume routes a blocking RPC to the owner and declines approval instead of fabricating user input', async t => {
  const { bridge, args, client, ids } = await idleFixture(t);
  await bridge.queue(args);
  const turnId = randomUUID();
  const params = { threadId: ids.threadId, turnId, questions: [{ id: 'color', question: 'Color?' }] };
  const pending = client.serverRequestHandler('item/tool/requestUserInput', params, 9);
  const [q] = bridge.status(ids).questions;
  assert.equal(bridge.questions.answer({ ...ids, ...q, answers: ['Pink'] }).status, 'answered');
  assert.deepEqual(await pending, { answers: { color: { answers: ['Pink'] } } });
  assert.deepEqual(client.serverRequestHandler('item/commandExecution/requestApproval', params, 10), { decision: 'decline' });
  assert.deepEqual(client.serverRequestHandler('item/permissions/requestApproval', params, 11), { permissions: {}, scope: 'turn' });
  client.emit('exit');
  assert.equal(bridge.runner.runs.size, 0);
  assert.equal(bridge.status(ids).sessions[0].dispatch.phase, 'uncertain');
});

test('Desktop-owned async question never queues an answer or replaces the running task', async t => {
  const { args, bridge, file, append, ids, calls, pending } = await idleFixture(t, { owner: async () => 'open' });
  await bridge.queue(args);
  pending.shift();
  const turnId = randomUUID();
  append('task_started', turnId);
  for (const item of [{ type: 'UserMessage', client_id: args.requestId },
    { type: 'AgentMessage', delivery: 'async', id: 'call_plan', questions: [{ title: 'Plan?' }] }]) {
    fs.appendFileSync(file, JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', turn_id: turnId, item } }) + '\n');
  }
  const notices = [];
  await bridge.tick(e => notices.push(e));
  const answer = { ...ids, turnId, questionId: notices[0].questionId, answers: ['B'] };
  await assert.rejects(bridge.queue({ ...ids, message: 'competing task' }), /outstanding/);
  assert.equal(bridge.questions.get(answer).answerIn, 'desktop');
  assert.throws(() => bridge.questions.answer(answer), /Desktop/);
  assert.equal(bridge.status(ids).sessions[0].dispatch.requestId, args.requestId);
  assert.equal(bridge.dashboard().sessions[0].taskSummary, args.message);
  assert.ok(!JSON.stringify(bridge.dashboard()).includes('User response to'));
  assert.equal(calls.filter(c => c.method === 'thread/queue/add').length, 1);
  assert.ok(!calls.some(c => c.method === 'thread/resume'));
  assert.equal(pending.length, 0);
});

test('a pre-existing Codex backlog blocks sending and a stale Sidecar blocks automatic resume', async t => {
  const { args, bridge, ids, calls, pending, store } = await idleFixture(t);
  pending.push({ id: 'other' });
  await assert.rejects(bridge.queue(args), /already has queued work/);
  assert.equal(bridge.status(ids).sessions[0].dispatch, undefined);
  assert.deepEqual(calls.map(c => c.method), ['thread/queue/list']);
  pending.pop();
  bridge.runner.owner = async () => {
    const expired = new Date(Date.now() - 60000);
    fs.utimesSync(path.join(store.dataDir, 'sidecar.heartbeat'), expired, expired);
    return 'free';
  };
  const result = await bridge.queue(args);
  assert.equal(result.resume, 'state-changed');
  assert.ok(!calls.some(c => c.method === 'thread/resume'));
});

test('native Desktop discovery and read return current titles, cursors and no prompts or foreign metadata', async t => {
  const { start, env, ids, root, workspace, file } = setup(t);
  const thread = { id: ids.threadId, name: '审批功能 <Review>', cwd: workspace, originator: 'Codex Desktop',
    createdAt: 1700000000, updatedAt: 1700000010, status: { type: 'notLoaded' }, path: file,
    preview: 'sensitive first message', turns: [{ text: 'private history' }] };
  const threads = [
    thread, { ...thread, id: randomUUID(), path: null, name: 'Historical' },
    { ...thread, id: randomUUID(), originator: 'codex_cli_rs', name: 'foreign' },
    ...Array.from({ length: 20 }, (_, i) => ({ ...thread, id: randomUUID(), path: null, name: 'Test ' + i })),
  ];
  Object.assign(env, { CODEX_SWARM_BIN: script('../test/mock-codex.mjs'), MOCK_TRACE: path.join(root, 'trace'),
    MOCK_THREADS: path.join(root, 'threads.json') });
  fs.writeFileSync(env.MOCK_THREADS, JSON.stringify({ threads }));
  const { tool, raw } = start();
  const first = await tool('session_list', { workspace, limit: 1 });
  assert.equal(first.source, 'app-server');
  assert.equal(first.sessions[0].title, thread.name);
  assert.equal(first.sessions[0].hasLocalRollout, true);
  const second = await tool('session_list', { workspace, cursor: first.nextCursor, limit: 1 });
  assert.equal(second.sessions[0].title, 'Historical');
  assert.equal(second.sessions[0].hasLocalRollout, false);
  const result = await raw('session_list', { workspace, limit: 50 });
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  assert.equal(result.structuredContent.sessions.length, threads.length - 1);
  assert.doesNotMatch(JSON.stringify(result), /sensitive|private history|foreign|notLoaded/);
  assert.deepEqual((await tool('session_list', { workspace, searchTerm: '审批' })).sessions, first.sessions);
  assert.ok((await raw('session_list', { workspace, searchTerm: 'error' })).isError);
  assert.deepEqual(await tool('session_read', { threadId: ids.threadId }), first.sessions[0]);
  assert.ok((await raw('session_read', { threadId: threads[2].id })).isError);
  assert.doesNotMatch(fs.readFileSync(env.MOCK_TRACE, 'utf8'), /thread\/resume|turn\/start/);
});

test('local names use the latest index record and propagate to attachments, status and board without copying prompts', async t => {
  const { start, env, ids, workspace, file, bridge } = setup(t);
  const index = path.join(env.CODEX_HOME, 'session_index.jsonl');
  const rename = title => fs.appendFileSync(index, JSON.stringify({ id: ids.threadId, thread_name: title }) + '\n');
  const child = randomUUID();
  const childFile = file.replace(ids.threadId, child);
  fs.writeFileSync(childFile, JSON.stringify({ type: 'session_meta', payload: {
    id: child, cwd: workspace, originator: 'Codex Desktop',
    source: { subagent: { thread_spawn: { parent_thread_id: ids.threadId, agent_path: '/root/checks' } } },
  } }) + '\n');
  env.CODEX_SWARM_BIN = '/intentionally/missing';
  const { tool } = start();
  const query = { workspace, source: 'local' };
  const host = { hostConversationId: ids.hostConversationId };
  assert.ok((await tool('session_list', query)).sessions.every(s => s.title && s.titleSource === 'fallback'));
  rename('old title');
  fs.appendFileSync(index, 'bad JSON\n');
  rename('项目复查');
  const list = await tool('session_list', query);
  const sub = list.sessions.find(s => s.threadId === child);
  assert.equal(sub.title, '项目复查 › checks');
  assert.equal(sub.parentThreadId, ids.threadId);
  assert.equal(sub.titleSource, 'parent');
  await bridge.tick();
  assert.equal((await tool('session_attach', ids)).title, '项目复查');
  rename('updated title');
  fs.appendFileSync(index, '{"id":');
  assert.equal((await tool('session_status', host)).sessions[0].title, 'updated title');
  assert.equal((await tool('open_board', host)).desktop.sessions[0].title, 'updated title');
  assert.doesNotMatch(fs.readFileSync(bridge.file, 'utf8'), /updated title|项目复查|private instructions/);
});

test('thread/read selects the current paginated file, rejects mismatched headers and never exposes paths', async t => {
  const { file, root, env, append, workspace, ids, start, bridge } = setup(t);
  const old = randomUUID(), current = randomUUID();
  const paginated = file.replace('.jsonl', '_' + randomUUID() + '.jsonl');
  fs.copyFileSync(file, paginated);
  append('task_started', old);
  fs.appendFileSync(paginated, JSON.stringify({ type: 'event_msg', timestamp: new Date().toISOString(),
    payload: { type: 'task_started', turn_id: current } }) + '\n');
  Object.assign(env, { CODEX_SWARM_BIN: script('../test/mock-codex.mjs'), MOCK_TRACE: path.join(root, 'trace'),
    MOCK_THREADS: path.join(root, 'threads.json') });
  const thread = { name: 'Current title', originator: 'Codex Desktop', id: ids.threadId, cwd: workspace,
    createdAt: 1700000000, updatedAt: 1700000010, path: paginated };
  const save = () => fs.writeFileSync(env.MOCK_THREADS, JSON.stringify({ threads: [thread] }));
  save();
  await bridge.tick();
  const { tool, raw } = start();
  assert.equal((await tool('session_list', { workspace, source: 'local' })).sessions.length, 1);
  assert.equal((await tool('session_read', { threadId: ids.threadId })).hasLocalRollout, true);
  const watch = await tool('session_attach', ids);
  assert.equal(watch.turnId, current);
  assert.equal(watch.title, thread.name);
  assert.ok(!JSON.stringify(watch).includes(paginated));
  thread.path = file;
  save();
  assert.match((await raw('session_attach', ids)).structuredContent.error, /Rollout changed/);
  await tool('session_detach', ids);
  fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: {
    id: randomUUID(), cwd: workspace, originator: 'Codex Desktop' } }) + '\n');
  assert.match((await raw('session_attach', ids)).structuredContent.error, /matching local/);
  thread.path = path.join(root, path.basename(file));
  fs.copyFileSync(paginated, thread.path);
  save();
  assert.equal((await tool('session_read', { threadId: ids.threadId })).hasLocalRollout, false);
  assert.ok((await raw('session_attach', ids)).isError);
});

test('session API creates, steers, interrupts, resumes, reads and forks by thread in the correct bot', async t => {
  const { env, workspace, root, bridge, ids, start } = setup(t);
  env.CODEX_SWARM_BIN = script('../test/mock-codex.mjs');
  env.MOCK_TRACE = path.join(root, 'trace');
  await bridge.tick();
  const { tool, raw } = start();
  const host = { hostConversationId: ids.hostConversationId };
  const other = { hostConversationId: randomUUID() };
  const first = await tool('session_create', { ...host, workspace, title: 'Test manager', message: 'hold' });
  assert.ok(first.control.canSteer && first.control.canInterrupt && !first.control.canSend);
  const session = { ...host, threadId: first.threadId };
  const turn = { ...session, expectedTurnId: first.turnId };
  assert.equal((await tool('session_list', host)).sessions[0].title, 'Test manager');
  assert.deepEqual((await tool('session_status', other)).sessions, []);
  assert.equal((await tool('session_read', session)).control.owner, 'plugin');
  assert.equal((await tool('session_history', session)).messages.length, 2);
  assert.equal((await tool('swarm_status', host)).swarms.length, 0);
  assert.ok((await raw('session_queue', { ...turn, message: 'no implicit steering' })).isError);
  assert.ok((await raw('session_steer', { ...turn, ...other, message: 'wrong bot' })).isError);
  assert.ok((await raw('session_interrupt', { ...turn, expectedTurnId: 'old' })).isError);
  const snap = await tool('ui_snapshot', host);
  const card = snap.managedSessions[0];
  assert.equal(card.threadId, first.threadId);
  const ui = { ...turn, token: card.control.token };
  assert.ok((await raw('ui_session', { ...ui, token: 'invalid', action: 'interrupt' })).isError);
  const chat = await tool('ui_session', { ...ui, action: 'history' });
  assert.deepEqual(chat.messages.map(m => m.role), ['user', 'assistant']);
  assert.doesNotMatch(JSON.stringify(chat), /private answer|not for chat|hidden/);
  const stopped = await tool('session_interrupt', turn);
  assert.equal(stopped.turnId, first.turnId);
  await sleep(80);
  const idle = await tool('session_read', session);
  assert.ok(idle.control.canSend && !idle.control.canInterrupt);
  assert.equal((await tool('session_result', session)).status, 'cancelled');
  assert.ok((await raw('session_steer', { ...turn, message: 'late' })).isError);
  const resume = { ...ui, action: 'send', message: 'hold', requestId: randomUUID() };
  const next = await tool('ui_session', resume);
  assert.equal(next.threadId, first.threadId);
  assert.notEqual(next.turnId, first.turnId);
  assert.ok((await raw('ui_session', { ...ui, action: 'interrupt' })).isError);
  const steer = await tool('session_steer', { ...session, expectedTurnId: next.turnId, message: 'finish without reading' });
  assert.equal(steer.turnId, next.turnId);
  const fork = await tool('session_fork', { ...session, message: 'hold' });
  assert.notEqual(fork.threadId, first.threadId);
  const global = await tool('ui_snapshot');
  assert.equal(global.managedSessions.length, 2);
  const token = global.managedSessions.find(w => w.threadId === fork.threadId).control.token;
  await tool('ui_session', { threadId: fork.threadId, expectedTurnId: fork.turnId, action: 'interrupt', token });
  const trace = fs.readFileSync(env.MOCK_TRACE, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(trace.filter(c => c.method === 'turn/steer').length, 1);
  assert.equal(trace.filter(c => c.method === 'turn/interrupt').length, 2);
  assert.ok(!trace.some(c => c.method === 'thread/archive'));
});

test('only a live resume connection controls the exact Desktop turn and no control falls back to queue', async t => {
  const { args, ids, bridge, store, file, append, client, calls } = await idleFixture(t);
  const mgr = new SessionManager({ bridge, store });
  await bridge.queue(args);
  const turnId = randomUUID();
  const action = { ...ids, expectedTurnId: turnId, message: 'new guidance' };
  append('task_started', turnId);
  fs.appendFileSync(file, JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed',
    turn_id: turnId, item: { type: 'UserMessage', client_id: args.requestId } } }) + '\n');
  await bridge.tick();
  await assert.rejects(mgr.control('steer', action), /No live plugin/);
  const rpc = [];
  client.turnSteer = async params => { rpc.push(params); return { turnId }; };
  client.turnInterrupt = async params => { rpc.push(params); };
  client.emit('notification', 'turn/started', { threadId: ids.threadId, turn: { id: turnId } });
  assert.ok(mgr.status(ids).sessions[0].control.canSteer);
  await assert.rejects(mgr.control('interrupt', { ...action, expectedTurnId: randomUUID() }), /changed/);
  await assert.rejects(mgr.control('steer', { ...action, hostConversationId: randomUUID() }), /No matching/);
  const steering = mgr.control('steer', action);
  await assert.rejects(mgr.control('interrupt', action), /in progress/);
  await steering;
  await mgr.control('interrupt', action);
  assert.deepEqual(rpc, [{ threadId: ids.threadId, expectedTurnId: turnId, input: action.message }, { threadId: ids.threadId, turnId }]);
  client.emit('notification', 'turn/completed', { threadId: ids.threadId, turn: { id: turnId } });
  await assert.rejects(mgr.control('interrupt', action), /No live plugin/);
  append('turn_aborted', turnId);
  const received = [];
  await bridge.tick(e => received.push(e));
  assert.equal(received[0].status, 'aborted');
  assert.equal(calls.filter(c => c.method === 'thread/queue/add').length, 1);
});

test('native async reply with a different client ID clears the old question and a verified empty queue releases the reservation', async t => {
  const { ids, bridge, file, append, args, calls, pending } = await idleFixture(t, { owner: async () => 'open' });
  const turnId = randomUUID();
  append('task_started', turnId);
  const row = item => fs.appendFileSync(file, JSON.stringify({ type: 'event_msg', timestamp: new Date().toISOString(),
    payload: { type: 'item_completed', turn_id: turnId, item } }) + '\n');
  row({ type: 'AgentMessage', id: 'original', delivery: 'async', questions: [{ title: 'Choose' }] });
  await bridge.tick(async () => {});
  // Simulate a receipt left behind by an older plugin, before structured answers.
  const queued = { requestId: randomUUID(), queueId: randomUUID(), createdAt: Date.now(), phase: 'queued',
    previousTurnId: turnId, answer: true };
  pending.push({ id: queued.queueId, clientUserMessageId: queued.requestId });
  bridge.change(state => { state.watches[ids.threadId].dispatch = queued; });
  const response = id => row({ type: 'UserMessage', client_id: randomUUID(), content: [{ type: 'text',
    text: '<send_user_message_question_reply>\n' + JSON.stringify([{ questionItemId: JSON.stringify(['request_user_input_async', id, 0]),
      question: 'Choose', answer: 'private-reply-581' }]) + '\n</send_user_message_question_reply>' }] });
  response('another');
  await bridge.tick(async () => {});
  assert.ok(bridge.status(ids).sessions[0].question);
  bridge.change(state => { delete state.watches[ids.threadId].question.callId; });
  response('original');
  append('task_complete', turnId);
  await bridge.tick(async () => {});
  assert.ok(!bridge.status(ids).sessions[0].question);
  bridge.change(state => { state.watches[ids.threadId].dispatch.createdAt -= 60000; });
  await bridge.runner.reconcile(ids.hostConversationId);
  assert.equal(bridge.status(ids).sessions[0].dispatch.phase, 'queued');
  pending.shift();
  await bridge.runner.reconcile(ids.hostConversationId);
  assert.equal(bridge.status(ids).sessions[0].dispatch, undefined);
  assert.equal(bridge.read().watches[ids.threadId].retiredDispatch.requestId, queued.requestId);
  assert.equal((await bridge.queue({ ...args, requestId: queued.requestId })).duplicate, true);
  assert.equal(calls.filter(c => c.method === 'thread/queue/add').length, 0);
  assert.equal((await bridge.queue({ ...args, expectedTurnId: turnId })).status, 'queued');
  assert.doesNotMatch(fs.readFileSync(bridge.file, 'utf8'), /private-reply-581/);
});

test('managed async replies bind every answer to its question, preserve the task and use the live turn once', async t => {
  const { args, ids, bridge, store, file, append, client, calls } = await idleFixture(t);
  const manager = new SessionManager({ bridge, store });
  await bridge.queue(args);
  const turnId = randomUUID();
  const route = { ...ids, turnId };
  const row = item => fs.appendFileSync(file, JSON.stringify({ type: 'event_msg',
    payload: { type: 'item_completed', turn_id: turnId, item } }) + '\n');
  const user = (text, client_id = randomUUID()) => row({ type: 'UserMessage', client_id, content: [{ type: 'text', text }] });
  append('task_started', turnId);
  user(args.message, args.requestId);
  row({ type: 'AgentMessage', id: 'call_plan', delivery: 'async', questions: [
    { title: '颜色？', options: ['蓝', '红'] }, { title: 'Why?' },
  ] });
  client.emit('notification', 'turn/started', { threadId: ids.threadId, turn: { id: turnId } });
  const notices = [];
  await bridge.tick(e => notices.push(e));
  const answer = { ...route, questionId: notices[0].questionId, answers: ['蓝', 'A "quoted"\nline'] };
  const card = () => manager.status(ids).sessions[0];
  assert.equal(card().question.answerIn, 'antigravity');
  assert.ok(!card().control.canSend && !card().control.canSteer);
  assert.throws(() => bridge.questions.answer({ ...answer, answers: ['Blue'] }), /one explicit/);
  assert.throws(() => bridge.questions.answer({ ...answer, turnId: randomUUID() }), /matching/);
  await assert.rejects(manager.control('steer', { ...ids, expectedTurnId: turnId, message: 'Blue' }), /question/);
  const steers = [];
  client.turnSteer = async p => { steers.push(p); return { turnId }; };
  const sending = bridge.questions.answer(answer);
  assert.throws(() => bridge.questions.answer(answer), /already submitted/);
  assert.equal((await sending).status, 'submitted');
  assert.equal(steers.length, 1);
  assert.equal(steers[0].expectedTurnId, turnId);
  const reply = steers[0].input;
  const [open, json, close] = reply.split('\n');
  assert.equal(open, '<send_user_message_question_reply>');
  assert.equal(close, '</send_user_message_question_reply>');
  const fields = JSON.parse(json);
  assert.deepEqual(fields, ['颜色？', 'Why?'].map((question, i) => ({
    questionItemId: JSON.stringify(['request_user_input_async', 'call_plan', i]), question, answer: answer.answers[i],
  })));
  user('User response to your previous questions, in order:\n["Blue"]');
  user(reply.replace(json, JSON.stringify([fields[0], fields[0]])));
  user(reply.replace(json, '{}'));
  await bridge.tick();
  assert.equal(card().question.answerIn, 'pending');
  user(reply);
  await bridge.tick();
  assert.ok(!card().question && card().control.canSteer);
  assert.equal(card().dispatch.requestId, args.requestId);
  assert.equal(bridge.dashboard().sessions[0].taskSummary, args.message);
  assert.equal(calls.filter(c => c.method === 'thread/queue/add').length, 1);
  assert.doesNotMatch(fs.readFileSync(bridge.file, 'utf8'), /quoted|颜色/);
});

test('the Desktop-only answer route rejects stale UI and bot replies without calling Codex', async t => {
  const { args, ids, bridge, store, file, append, client, calls } = await idleFixture(t);
  const manager = new SessionManager({ bridge, store });
  const turnId = randomUUID();
  append('task_started', turnId);
  fs.appendFileSync(file, JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', turn_id: turnId,
    item: { type: 'AgentMessage', id: 'call_external', delivery: 'async', questions: [{ title: 'Pick one' }] } } }) + '\n');
  await bridge.tick(async () => {});
  const card = manager.collect(ids.hostConversationId, bridge.dashboard().sessions, true)[0];
  const answer = { ...ids, ...card.question, answers: ['Option A'] };
  assert.equal(card.question.answerIn, 'desktop');
  assert.ok(card.control.canOpen && !card.control.canSend);
  await assert.rejects(manager.ui({ ...answer, action: 'answer', token: card.control.token }), /Desktop/);
  assert.throws(() => bridge.questions.answer(answer), /Desktop/);
  await assert.rejects(bridge.queue({ ...args, expectedTurnId: turnId }), /question/);
  assert.equal(calls.length, 0);
  bridge.runner.active.set(ids.threadId, { client, turnId, hostConversationId: ids.hostConversationId });
  assert.equal(bridge.questions.get(answer).answerIn, 'desktop');
  assert.ok(bridge.status(ids).sessions[0].question);
});

for (const when of ['active', 'ended']) {
  test('worker question uses the native answer format through MCP and UI when ' + when, async t => {
    const { env, root, workspace, start, ids, bridge } = setup(t);
    env.CODEX_SWARM_BIN = script('../test/mock-codex.mjs');
    env.MOCK_TRACE = path.join(root, 'trace');
    await bridge.tick();
    const { tool, raw } = start();
    const host = { hostConversationId: ids.hostConversationId };
    const s = await tool('session_create', { ...host, workspace, message: 'async-' + when });
    const session = { ...host, threadId: s.threadId };
    const sent = [];
    for (let i = 0; i < 60 && !sent.length; i++) {
      await bridge.tick(e => sent.push(e));
      if (!sent.length) await sleep(35);
    }
    assert.equal(sent[0].kind, 'async');
    const { questionId, turnId } = sent[0];
    const card = (await tool('ui_snapshot', host)).managedSessions[0];
    assert.equal(card.question.answerIn, 'antigravity');
    assert.equal(card.question.questionId, questionId);
    assert.ok(!card.control.canSend && !card.control.canSteer);
    const args = { ...session, turnId, questionId };
    const answer = { ...args, answers: ['Blue'] };
    const ui = { ...args, token: card.control.token };
    assert.equal((await tool('ui_session', { ...ui, action: 'question' })).questions[0].title, 'Which color?');
    assert.equal((await tool('session_question', args)).answerIn, 'antigravity');
    assert.ok((await raw('session_answer', { ...answer, hostConversationId: randomUUID() })).isError);
    assert.ok((await raw('session_queue', { ...session, message: 'Blue' })).isError);
    const result = when === 'active' ? await tool('session_answer', answer)
      : await tool('ui_session', { ...ui, action: 'answer', answers: ['Blue'] });
    assert.equal(result.status, 'submitted');
    assert.equal(result.turnId === turnId, when === 'active');
    assert.ok((await raw('session_answer', answer)).isError);
    for (let i = 0; i < 60 && (await tool('session_read', session)).status !== 'waiting'; i++) await sleep(35);
    const done = (await tool('ui_snapshot', host)).managedSessions[0];
    assert.equal(done.taskSummary, 'async-' + when);
    assert.ok(!done.question && done.control.canSend);
    assert.equal((await tool('session_result', session)).finalMessage, 'finished structured reply');
    const trace = fs.readFileSync(env.MOCK_TRACE, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(trace.filter(x => x.method === 'turn/steer').length, when === 'active' ? 1 : 0);
    assert.equal(trace.filter(x => x.method === 'turn/start').length, when === 'active' ? 1 : 2);
    assert.ok(!trace.some(x => x.method === 'thread/queue/add'));
    assert.doesNotMatch(fs.readFileSync(bridge.file, 'utf8'), /Which color|Blue/);
  });
}

test('an auto-resumed attachment retains only its own completed turn for a late structured reply', async t => {
  const { args, ids, bridge, store, file, append, client, calls } = await idleFixture(t);
  const manager = new SessionManager({ bridge, store });
  await bridge.queue(args);
  const turnId = randomUUID(), next = randomUUID();
  const notify = (method, id) => client.emit('notification', 'turn/' + method,
    { threadId: ids.threadId, turn: { id, status: method === 'completed' ? 'completed' : 'inProgress' } });
  notify('started', turnId);
  append('task_started', turnId);
  for (const item of [{ type: 'UserMessage', client_id: args.requestId },
    { type: 'AgentMessage', id: 'call_late', delivery: 'async', questions: [{ title: 'Continue?' }] }]) {
    fs.appendFileSync(file, JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', turn_id: turnId, item } }) + '\n');
  }
  await bridge.tick(async () => {});
  const card = () => manager.status(ids).sessions[0];
  const answer = { ...ids, ...card().question, answers: ['yes'] };
  client.turnSteer = async () => { throw Object.assign(new Error('Turn ended'), { code: -32600 }); };
  await assert.rejects(bridge.questions.answer(answer), /rejected/);
  append('task_complete', turnId, 'waiting');
  notify('completed', turnId);
  await sleep(550);
  assert.equal(card().question.answerIn, 'antigravity');
  assert.ok(!card().control.canSteer);
  let count = 0;
  client.turnStart = async ({ threadId, input }) => {
    count++;
    assert.equal(threadId, ids.threadId);
    assert.equal(JSON.parse(input.split('\n')[1])[0].questionItemId, JSON.stringify(['request_user_input_async', 'call_late', 0]));
    append('task_started', next);
    notify('started', next);
    return { turn: { id: next } };
  };
  assert.equal((await bridge.questions.answer(answer)).turnId, next);
  assert.throws(() => bridge.questions.answer(answer), /No matching/);
  assert.equal(count, 1);
  assert.equal(calls.filter(c => c.method === 'thread/queue/add').length, 1);
  assert.equal(card().dispatch.turnId, next);
  assert.equal(card().dispatch.requestId, args.requestId);
  assert.ok(card().control.canSteer && !card().question);
  assert.ok(!bridge.runner.awaiting.has(ids.threadId));
  append('task_complete', next);
  notify('completed', next);
  await bridge.tick(async () => {});
  assert.equal(card().dispatch.phase, 'ended');
  assert.equal(bridge.dashboard().sessions[0].taskSummary, args.message);
});

async function compatibilityFixture(t) {
  const f = setup(t);
  f.env.CODEX_SWARM_BIN = script('../test/mock-codex.mjs');
  f.env.MOCK_TRACE = path.join(f.root, 'trace');
  await f.bridge.tick();
  const { tool, raw } = f.start();
  const host = { hostConversationId: f.ids.hostConversationId };
  const create = (title, extra = {}) => tool('swarm_create', { ...host, title, goal: title, workspace: f.workspace, ...extra });
  const spawn = (swarmId, name, brief = 'hold') => tool('worker_spawn', { swarmId, name, brief });
  const hook = name => execFileSync(process.execPath, [script('hook-' + name + '.mjs')], {
    env: { ...f.env, CODEX_SWARM_DATA_DIR: f.dataDir }, encoding: 'utf8',
    input: JSON.stringify({ rootConversationId: host.hostConversationId, toolCall: { name: 'invoke_subagent', args: { TypeName: 'research' } } }),
  });
  return { ...f, tool, raw, host, create, spawn, hook };
}

test('foreground selection and hooks survive explicit background swarms, including old background pointers', async t => {
  const { tool, host, create, spawn, hook, store, workspace, dataDir } = await compatibilityFixture(t);
  const fg = await create('primary');
  await spawn(fg.swarmId, 'one');
  const bg = await create('background', { background: true });
  await spawn(bg.swarmId, 'two');
  assert.equal(store.getConversationActive(host.hostConversationId).swarmId, fg.swarmId);
  for (const legacy of [false, true]) {
    if (legacy) store.setConversationActive(host.hostConversationId, bg);
    assert.equal(JSON.parse(hook('pre-tool')).decision, 'deny');
    assert.match(hook('stop'), /@?one/);
    assert.doesNotMatch(hook('stop'), /@two/);
    assert.equal((await tool('open_board', host)).swarm.swarmId, fg.swarmId);
    const implicit = await tool('worker_spawn', { ...host, workspace, name: 'implicit-' + Number(legacy), brief: 'hold' });
    assert.equal(implicit.swarmId, fg.swarmId);
  }
  fs.unlinkSync(path.join(dataDir, 'sidecar.heartbeat'));
  assert.match(hook('stop'), /two/);
});

test('a background-only conversation cannot implicitly capture a foreground worker', async t => {
  const { tool, host, create, spawn, hook, workspace, dataDir } = await compatibilityFixture(t);
  const bg = await create('background', { background: true });
  await spawn(bg.swarmId, 'background');
  assert.equal(hook('pre-tool'), '');
  assert.equal(hook('stop'), '');
  fs.unlinkSync(path.join(dataDir, 'sidecar.heartbeat'));
  assert.match(hook('stop'), /background/);
  const fg = await tool('worker_spawn', { ...host, workspace, name: 'regular', brief: 'hold' });
  assert.notEqual(fg.swarmId, bg.swarmId);
  assert.equal(JSON.parse(hook('pre-tool')).decision, 'deny');
});

for (const brief of ['async-ended', 'async-active', 'test-question']) {
  test('board mentions wait for the original question and reach the worker once · ' + brief, async t => {
    const { tool, host, create, spawn, store, env } = await compatibilityFixture(t);
    const { swarmId } = await create('ask', { background: true });
    const w = await spawn(swarmId, 'ask', brief);
    const session = { ...host, threadId: w.threadId };
    const state = () => tool('session_read', session);
    let question;
    for (let i = 0; i < 80 && !question; i++) {
      await sleep(20);
      question = (await state()).question;
    }
    assert.ok(question);
    const args = { ...session, turnId: w.turnId, questionId: question.questionId };
    const { seq } = await tool('board_post', { swarmId, text: '@ask after the question', steer: true });
    await sleep(80);
    assert.equal((await state()).turnId, w.turnId);
    assert.equal((await tool('session_question', args)).answerIn, 'antigravity');
    assert.deepEqual(store.getWorker(swarmId, w.name).queuedMentions, [seq]);
    await tool('session_answer', { ...args, answers: ['Blue'] });
    for (let i = 0; i < 80; i++) {
      const current = store.getWorker(swarmId, w.name);
      if (current.status === 'waiting' && current.lastReadSeq >= seq && !current.asyncQuestion &&
          (brief !== 'test-question' || current.turnId !== w.turnId)) break;
      await sleep(25);
    }
    const final = store.getWorker(swarmId, w.name);
    assert.ok(final.lastReadSeq >= seq);
    assert.deepEqual(final.queuedMentions, []);
    assert.ok(!final.asyncQuestion);
    const trace = fs.readFileSync(env.MOCK_TRACE, 'utf8').trim().split('\n').map(JSON.parse);
    assert.ok(!trace.some(x => x.method === 'turn/steer' && x.params.input[0].text.includes('after the question')));
    if (brief === 'test-question') {
      assert.equal(trace.filter(x => x.method === 'turn/start' && x.params.input[0].text.includes('after the question')).length, 1);
    } else {
      assert.equal(trace.filter(x => x.tool === 'board_read' && x.result.messages.some(m => m.seq === seq)).length, 1);
    }
  });
}

test('swarm-only initial polling is scoped even before a result, global selection stays global', async t => {
  const { host, tool, raw, create, bridge, ids, store, workspace } = await compatibilityFixture(t);
  const { swarmId } = await create('selected');
  const otherHost = randomUUID();
  const other = await create('other', { hostConversationId: otherHost });
  bridge.attach(ids);
  for (const hostConversationId of [host.hostConversationId, otherHost]) {
    const group = store.createSwarm({ swarmId: randomUUID(), workspace, hostConversationId, background: true, sessionGroup: true });
    store.saveWorker(group.swarmId, { name: 'standalone', cwd: workspace, threadId: randomUUID(), status: 'waiting' });
  }
  const first = await tool('ui_snapshot', { swarmId, scopeFromSwarm: true });
  assert.equal(first.hostConversationId, host.hostConversationId);
  assert.equal(first.managedSessions.length, 1);
  assert.ok(!JSON.stringify(first).includes(other.swarmId));
  const second = await tool('ui_snapshot', { swarmId: other.swarmId, scopeFromSwarm: true });
  assert.ok(!second.desktop);
  assert.equal(second.managedSessions.length, 1);
  const global = await tool('ui_snapshot', { swarmId });
  assert.equal(global.managedSessions.length, 2);
  assert.equal(global.swarms.length, 2);
  const unbound = await tool('swarm_create', { workspace, title: 'no owner', goal: 'test' });
  for (const snap of [await tool('open_board', { swarmId: unbound.swarmId }),
    await tool('ui_snapshot', { swarmId: unbound.swarmId, scopeFromSwarm: true })]) {
    assert.equal(snap.scopeFromSwarm, true);
    assert.deepEqual(snap.swarms.map(s => s.swarmId), [unbound.swarmId]);
    assert.ok(!snap.desktop && !snap.managedSessions.length);
  }
  assert.ok((await raw('ui_snapshot', { scopeFromSwarm: true })).isError);
});

test('global dashboard only expands the selected roster and pages independent sessions', async t => {
  const { tool, host, create, spawn, store, workspace } = await compatibilityFixture(t);
  const { swarmId } = await create('selected');
  const current = await spawn(swarmId, 'selected');
  const names = new Set();
  for (let n = 0; n < 41; n++) {
    const standalone = n >= 39;
    const group = store.createSwarm({ ...host, workspace, title: 'group ' + n, swarmId: randomUUID(),
      background: standalone, sessionGroup: standalone });
    const workers = {};
    for (let i = 0; i < 24; i++) {
      const name = 'worker-' + i;
      workers[name] = { name, swarmId: group.swarmId, cwd: workspace, threadId: randomUUID(), turnId: randomUUID(),
        status: 'waiting', lastBrief: 'Previous task '.repeat(9), lastActivity: new Date().toISOString() };
      if (standalone) names.add(workers[name].threadId);
    }
    fs.writeFileSync(store.swarmPath(group.swarmId, 'workers.json'), JSON.stringify(workers));
  }
  for (const route of [{}, host]) {
    const found = [];
    for (let page = 0; page < 2; page++) {
      const snap = await tool('ui_snapshot', { ...route, swarmId, sessionPage: page });
      assert.equal(snap.sessionPages, 2);
      assert.equal(snap.workers.length, 1);
      assert.equal(snap.managedSessions.filter(w => w.threadId === current.threadId).length, 1);
      assert.ok(!snap.truncated);
      assert.ok(Buffer.byteLength(JSON.stringify(snap)) < 100000);
      found.push(...snap.managedSessions.filter(w => w.threadId !== current.threadId).map(w => w.threadId));
    }
    assert.equal(found.length, names.size);
    assert.deepEqual(new Set(found), names);
  }
});

test('unreadable bridge data degrades the session panel only, preserves state and recovers on the next poll', async t => {
  const { host, tool, create, spawn, bridge, ids } = await compatibilityFixture(t);
  const { swarmId } = await create('original');
  await spawn(swarmId, 'visible');
  await tool('board_post', { swarmId, text: 'Still visible' });
  bridge.attach(ids);
  const original = fs.readFileSync(bridge.file);
  for (const corrupt of ['{invalid', '{}', '{"watches":{},"pending":null,"deliveries":[]}']) {
    fs.writeFileSync(bridge.file, corrupt);
    for (const op of ['open_board', 'ui_snapshot']) {
      const s = await tool(op, { ...host, swarmId });
      assert.ok(s.sessionWarning);
      assert.equal(s.workers[0].name, 'visible');
      assert.equal(s.board.messages.at(-1).text, 'Still visible');
      assert.ok(!s.desktop);
    }
    assert.equal(fs.readFileSync(bridge.file, 'utf8'), corrupt);
  }
  fs.writeFileSync(bridge.file, original);
  const recovered = await tool('ui_snapshot', { ...host, swarmId });
  assert.ok(!recovered.sessionWarning);
  assert.equal(recovered.desktop.sessions[0].threadId, ids.threadId);
});

test('a large selected roster keeps its chat controls without duplicating full session data', async t => {
  const { store, create, tool, workspace } = await compatibilityFixture(t);
  const { swarmId } = await create('Large roster');
  const now = new Date().toISOString();
  const roster = {};
  for (let i = 0; i < 800; i++) {
    const name = 'worker-' + i;
    roster[name] = { swarmId, name, role: 'worker', threadId: randomUUID(), turnId: randomUUID(),
      status: 'waiting', mode: 'readonly', cwd: workspace, lastActivity: now, startedAt: now, completedAt: now,
      lastBrief: 'Verify that the project still works with a large number of workers.' };
  }
  fs.writeFileSync(store.swarmPath(swarmId, 'workers.json'), JSON.stringify(roster));
  const snap = await tool('ui_snapshot', { swarmId });
  assert.equal(snap.workers.length, 800);
  assert.ok(snap.workers.every(w => w.session?.control?.token));
  assert.equal(snap.managedSessions.length, 0);
  assert.ok(Buffer.byteLength(JSON.stringify(snap)) < 460000);
  const selected = snap.workers.at(-1);
  const chat = await tool('ui_session', { threadId: selected.threadId, token: selected.session.control.token, action: 'history' });
  assert.ok(chat.messages.length);
});
