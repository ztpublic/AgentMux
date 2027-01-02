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
import { SessionUsage } from '../scripts/lib/session-usage.mjs';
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
  env.AGENT_MUX_AGY_BIN = script('../../codex/test/mock-agy.mjs');
  env.AGENT_MUX_GROK_BIN = script('../../../test/mock-grok.mjs');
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
  env.AGENT_MUX_BIN = '/intentionally/no/codex';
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
  env.AGENT_MUX_BIN = '/intentionally/no/codex';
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
  Object.assign(env, { AGENT_MUX_BIN: script('../test/mock-codex.mjs'), MOCK_TRACE: trace });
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
  env.AGENT_MUX_BIN = script('../test/mock-codex.mjs');
  env.MOCK_TRACE = path.join(root, 'trace');
  const mcp = start();
  const args = { hostConversationId: ids.hostConversationId, workspace, title: 'test', goal: 'g', background: true };
  assert.ok((await mcp.raw('swarm_create', args)).isError);
  await bridge.tick();
  const { swarmId } = await mcp.tool('swarm_create', args);
  const worker = await mcp.tool('worker_spawn', { swarmId, name: 'hello', brief: 'test', mode: 'shared' });
  await waitForWorker(mcp.tool, worker);
  const record = store.getWorker(swarmId, 'hello');
  assert.equal(record.sandbox, 'danger-full-access');
  const sent = [];
  await bridge.tick(e => sent.push(e));
  bridge.workerEnded(store.getSwarm(swarmId), record);
  await bridge.tick(e => sent.push(e));
  assert.deepEqual(sent.map(e => [e.hostConversationId, e.name, e.status]), [[args.hostConversationId, 'hello', 'waiting']]);
  const stop = () => execFileSync(process.execPath, [script('hook-stop.mjs')], {
    env: { ...env, AGENT_MUX_DATA_DIR: dataDir }, encoding: 'utf8', input: JSON.stringify({ conversationId: ids.hostConversationId }),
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
  assert.match(notice, /session_create.*no swarmId.*Do not start new work/);
  await sendNotice({ ...event, questionId: randomUUID() });
  const question = JSON.parse(fs.readFileSync(cli + '.args'))[2];
  assert.match(question, /session_answer/);
  assert.doesNotMatch(question, /session_create/);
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
  env.AGENT_MUX_BIN = script('../test/mock-codex.mjs');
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
  Object.assign(env, { AGENT_MUX_BIN: script('../test/mock-codex.mjs'), MOCK_TRACE: path.join(root, 'trace'),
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
  env.AGENT_MUX_BIN = '/intentionally/missing';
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
  Object.assign(env, { AGENT_MUX_BIN: script('../test/mock-codex.mjs'), MOCK_TRACE: path.join(root, 'trace'),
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
  env.AGENT_MUX_BIN = script('../test/mock-codex.mjs');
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
    env.AGENT_MUX_BIN = script('../test/mock-codex.mjs');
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
  f.env.AGENT_MUX_BIN = script('../test/mock-codex.mjs');
  f.env.MOCK_TRACE = path.join(f.root, 'trace');
  await f.bridge.tick();
  const { tool, raw } = f.start();
  const host = { hostConversationId: f.ids.hostConversationId };
  const create = (title, extra = {}) => tool('swarm_create', { ...host, title, goal: title, workspace: f.workspace, ...extra });
  const spawn = (swarmId, name, brief = 'hold') => tool('worker_spawn', { swarmId, name, brief });
  const hook = name => execFileSync(process.execPath, [script('hook-' + name + '.mjs')], {
    env: { ...f.env, AGENT_MUX_DATA_DIR: f.dataDir }, encoding: 'utf8',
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

async function settled(tool, session) {
  for (let i = 0; i < 100; i++) {
    const row = await tool('session_read', session);
    if (!['working', 'starting'].includes(row.status)) return row;
    await sleep(30);
  }
  assert.fail('Session did not settle');
}

test('standalone sessions have no hidden swarm, use distinct identities and keep the Stop fallback', async t => {
  const { tool, host, workspace, store, hook, dataDir, bridge } = await compatibilityFixture(t);
  const args = { ...host, workspace, name: 'same', message: 'hold' };
  const sessions = await Promise.all([tool('session_create', args), tool('session_create', args)]);
  assert.notEqual(sessions[0].threadId, sessions[1].threadId);
  assert.equal(store.listSessions({ swarmId: null }).length, 2);
  assert.deepEqual(store.listSwarms(), []);
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'swarms')), []);
  assert.equal(store.getConversationActive(host.hostConversationId), null);
  assert.equal(hook('pre-tool'), '');
  assert.equal(hook('stop'), '');
  fs.unlinkSync(path.join(dataDir, 'sidecar.heartbeat'));
  assert.match(JSON.parse(hook('stop')).reason, /session_status/);
  await bridge.tick();
  for (const s of sessions) {
    assert.equal(s.board, 'none');
    assert.ok(s.supportsBoardTools && !s.swarmId);
    await tool('session_interrupt', { ...host, threadId: s.threadId, expectedTurnId: s.turnId });
    assert.equal((await settled(tool, { ...host, threadId: s.threadId })).status, 'cancelled');
  }
  assert.equal(bridge.read().pending.length, 2);
  const unbound = await tool('swarm_create', { workspace, title: 'unbound', goal: 'test' });
  assert.equal((await tool('open_board', { swarmId: unbound.swarmId })).managedSessions.length, 0);
});

test('native role changes keep one thread and one delivery, gate tools and reject stale controls', async t => {
  const { tool, raw, host, workspace, store, bridge, create, env } = await compatibilityFixture(t);
  const first = await tool('session_create', { ...host, workspace, name: 'initial', title: 'test', message: 'start', mustNotTouch: ['secret.txt'] });
  const session = { ...host, threadId: first.threadId };
  assert.equal((await settled(tool, session)).status, 'waiting');
  const [original] = store.listSessions();
  const before = (await tool('ui_snapshot', host)).managedSessions[0];
  const { swarmId } = await create('group', { background: true });
  const role = { ...session, swarmId };
  const args = { ...role, name: 'reviewer', expectedTurnId: first.turnId };
  const joined = await tool('swarm_add_session', args);
  assert.equal(joined.board, 'native');
  assert.equal(joined.turnId, first.turnId);
  assert.equal((await tool('swarm_add_session', args)).name, 'reviewer');
  assert.equal(store.getWorker(swarmId, 'reviewer').sessionId, original.sessionId);
  assert.equal(store.getSwarm(swarmId).workerCount, 1);
  assert.equal((await tool('session_list', host)).sessions.length, 1);
  assert.ok((await raw('ui_session', { ...session, token: before.control.token, action: 'history' })).isError);
  assert.ok((await raw('swarm_remove_session', { ...role, expectedTurnId: 'stale' })).isError);
  const requestId = randomUUID();
  const next = await tool('session_send', { ...session, requestId, message: 'hold' });
  assert.equal(next.threadId, first.threadId);
  assert.ok((await tool('session_queue', { ...session, requestId, message: 'hold' })).duplicate);
  assert.ok((await raw('swarm_remove_session', role)).isError);
  await tool('worker_steer', { swarmId, name: 'reviewer', message: 'test joined' });
  const done = await waitForWorker(tool, next);
  assert.equal(done.worker.handoff.summary, 'finished test joined');
  const leaving = await tool('swarm_remove_session', role);
  assert.equal(leaving.board, 'none');
  assert.equal(leaving.name, 'initial');
  assert.equal(leaving.turnId, next.turnId);
  assert.equal(store.getSwarm(swarmId).workerCount, 0);
  assert.ok((await raw('worker_steer', { swarmId, name: 'reviewer', message: 'stale' })).isError);
  const head = (await tool('board_read', { swarmId })).headSeq;
  await tool('session_send', { ...session, message: 'back' });
  assert.equal((await settled(tool, session)).status, 'waiting');
  assert.equal((await tool('board_read', { swarmId })).headSeq, head);
  assert.equal(store.listSessions().length, 1);
  assert.equal(bridge.read().pending.length, 3);
  const rpc = fs.readFileSync(env.MOCK_TRACE, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rpc.filter(e => e.method === 'thread/start').length, 1);
  const prompt = rpc.find(e => e.method === 'thread/start').params.developerInstructions;
  assert.match(prompt, /secret.txt/);
  assert.doesNotMatch(prompt, /worker_report|board_read/);
  assert.match(rpc.filter(e => e.method === 'thread/inject_items').at(-1).params.items[0].content[0].text, /secret.txt/);
  assert.equal(rpc.filter(e => e.method === 'turn/start').length, 3);
  assert.equal(rpc.filter(e => e.denied === 'board_read').length, 2);
  assert.ok(!rpc.some(e => ['thread/fork', 'thread/resume', 'thread/archive'].includes(e.method)));
});

test('Desktop roles need coordinator relay and never queue or implicitly grant access', async t => {
  const { tool, raw, ids, host, create, bridge, env, append } = await compatibilityFixture(t);
  append('task_started', randomUUID());
  await tool('session_attach', ids);
  const { swarmId } = await create('relay');
  const args = { ...ids, swarmId };
  const linked = await tool('swarm_add_session', { ...args, name: 'desk' });
  assert.equal(linked.board, 'relay');
  assert.equal(linked.threadId, ids.threadId);
  assert.equal(linked.allowQueue, false);
  assert.equal(linked.control.canSend, false);
  assert.equal(linked.supportsBoardTools, false);
  assert.equal(linked.control.canOpen, true);
  assert.equal((await tool('session_list', host)).sessions[0].swarmId, swarmId);
  const other = await create('other');
  assert.ok((await raw('swarm_add_session', { ...args, swarmId: other.swarmId })).isError);
  assert.ok((await raw('swarm_add_session', { ...args, hostConversationId: randomUUID() })).isError);
  assert.ok((await raw('worker_spawn', { swarmId, name: 'desk', brief: 'collision' })).isError);
  for (const target of ['desk', 'all']) {
    const post = await tool('board_post', { swarmId, text: '@' + target + ' note', steer: true });
    assert.deepEqual(post.relayTo, ['desk']);
    assert.deepEqual(post.message.meta.relayTo, ['desk']);
  }
  const board = await tool('board_read', { swarmId });
  assert.equal(board.relays[0].threadId, ids.threadId);
  assert.deepEqual(board.workers, []);
  assert.deepEqual((await tool('worker_wait', { swarmId })).workers, []);
  const snap = await tool('ui_snapshot', { ...host, swarmId });
  assert.equal(snap.desktop.sessions[0].board, 'relay');
  assert.equal(snap.graph.edges[0].to, 'desk');
  assert.deepEqual(snap.managedSessions, []);
  assert.ok((await raw('session_send', { ...ids, message: 'denied' })).isError);
  assert.equal((await tool('swarm_remove_session', args)).board, 'none');
  assert.ok(bridge.read().watches[ids.threadId]);
  await tool('swarm_add_session', args);
  await tool('session_detach', ids);
  assert.deepEqual((await tool('swarm_status', { swarmId })).relays, []);
  const rpc = fs.readFileSync(env.MOCK_TRACE, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(!rpc.some(e => /^thread\/(?:start|resume|fork|queue|archive)|^turn\//.test(e.method)));
});

test('joining is scoped, rejects collisions and pending answers and close returns borrowed sessions', async t => {
  const { tool, raw, create, workspace, host, spawn, store } = await compatibilityFixture(t);
  const { swarmId } = await create('owner', { background: true });
  const other = await create('elsewhere', { hostConversationId: randomUUID(), background: true });
  const old = await spawn(swarmId, 'classic', 'existing');
  await waitForWorker(tool, old);
  const s = await tool('session_create', { ...host, workspace, name: 'bot', message: 'async-ended' });
  const session = { ...host, threadId: s.threadId };
  const role = { ...session, swarmId };
  const { question } = await settled(tool, session);
  assert.ok((await raw('swarm_add_session', role)).isError);
  await tool('session_answer', { ...session, turnId: s.turnId, questionId: question.questionId, answers: ['Blue'] });
  await settled(tool, session);
  assert.ok((await raw('swarm_add_session', { ...role, swarmId: other.swarmId })).isError);
  assert.ok((await raw('swarm_add_session', { ...role, name: 'classic' })).isError);
  await tool('swarm_add_session', { ...role, name: 'helper' });
  const direct = await tool('session_create', { ...host, workspace, swarmId, name: 'direct', message: 'joined', owns: ['file'] });
  assert.equal(direct.board, 'native');
  await settled(tool, { ...host, threadId: direct.threadId });
  assert.deepEqual(store.getWorker(swarmId, 'direct').owns, ['file']);
  await tool('swarm_status', { swarmId, close: true });
  const rows = (await tool('session_status', host)).sessions;
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => row.board === 'none' && row.control.canSend));
  assert.equal((await tool('worker_result', { swarmId, name: 'classic' })).threadId, old.threadId);
  assert.ok((await raw('swarm_add_session', role)).isError);
});

test('worktree ownership follows a session across joins, forks and removal', async t => {
  const { tool, create, initRepo, workspace, host, store } = await compatibilityFixture(t);
  initRepo();
  const first = await tool('session_create', { ...host, workspace, mode: 'worktree', message: 'write' });
  const session = { ...host, threadId: first.threadId };
  assert.equal((await settled(tool, session)).status, 'waiting');
  const { swarmId } = await create('review');
  await tool('swarm_add_session', { ...session, swarmId, name: 'writer' });
  assert.match((await tool('worker_worktree', { swarmId, name: 'writer', action: 'diff' })).diffText, /mock change/);
  const fork = await tool('session_fork', { ...session, message: 'review' });
  assert.equal(fork.board, 'none');
  assert.equal(fork.projectWorkspace, workspace);
  await settled(tool, { ...host, threadId: fork.threadId });
  const returned = await tool('swarm_remove_session', { ...session, swarmId });
  assert.equal(returned.projectWorkspace, workspace);
  assert.equal((await tool('session_worktree', { ...session, action: 'diff' })).filesChanged, 1);
  await tool('session_worktree', { ...session, action: 'cleanup' });
  assert.ok(store.listSessions().every(s => s.worktreeRemoved));
  assert.ok(!fs.existsSync(first.workspace));
});

test('native sessions survive daemon restart and Board mentions follow the current role only', async t => {
  const temp = fixture();
  temp.env.AGENT_MUX_BIN = script('../test/mock-codex.mjs');
  temp.env.MOCK_TRACE = path.join(temp.root, 'trace');
  const store = new StateStore(temp.dataDir);
  const bridge = new SessionBridge(store);
  const host = { hostConversationId: randomUUID() };
  await bridge.tick();
  let mcp = startMcp(temp);
  t.after(async () => { try { await mcp?.close(); } finally { temp.remove(); } });
  const first = await mcp.tool('session_create', { ...host, workspace: temp.workspace, name: 'alone', message: 'first' });
  const session = { ...host, threadId: first.threadId };
  await settled(mcp.tool, session);
  const groups = [];
  for (const title of ['A', 'B']) {
    groups.push(await mcp.tool('swarm_create', { ...host, title, workspace: temp.workspace, goal: title }));
  }
  const role = { ...session, swarmId: groups[0].swarmId };
  await mcp.tool('swarm_add_session', { ...role, name: 'bound' });
  await mcp.close();
  mcp = startMcp(temp);
  const { tool } = mcp;
  assert.equal((await tool('session_read', session)).board, 'native');
  await tool('board_post', { swarmId: role.swarmId, text: '@bound first group' });
  assert.equal((await settled(tool, session)).status, 'waiting');
  assert.match((await tool('session_result', session)).handoff.summary, /first group/);
  await tool('swarm_remove_session', role);
  const second = { ...session, swarmId: groups[1].swarmId };
  await tool('swarm_add_session', { ...second, name: 'bound' });
  await tool('board_post', { swarmId: role.swarmId, text: '@bound stale' });
  await tool('board_post', { swarmId: second.swarmId, text: '@bound second group' });
  assert.equal((await settled(tool, session)).status, 'waiting');
  const reply = await tool('session_result', session);
  assert.match(reply.handoff.summary, /second group/);
  assert.equal(reply.threadId, first.threadId);
  assert.equal(bridge.read().pending.filter(e => e.threadId === first.threadId && e.swarmId).length, 2);
  const trace = fs.readFileSync(temp.env.MOCK_TRACE, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(trace.filter(e => e.method === 'thread/resume').length, 1);
  assert.equal(trace.filter(e => e.method === 'thread/start').length, 1);
  assert.equal(trace.filter(e => e.method === 'thread/inject_items').length, 2);
  assert.equal(trace.filter(e => e.method === 'turn/start').length, 3);
  assert.doesNotMatch(JSON.stringify(trace.filter(e => e.tool === 'board_read').at(-1)), /first group|stale/);
});

test('legacy independent sessions join as relays and classic workers retain logs on conversion', async t => {
  const { tool, store, create, workspace, host } = await compatibilityFixture(t);
  const group = store.createSwarm({ ...host, swarmId: randomUUID(), workspace, background: true, sessionGroup: true });
  const { swarmId } = await create('new');
  const legacy = { threadId: randomUUID(), cwd: workspace, status: 'waiting', name: 'old',
    turnId: randomUUID(), swarmId: group.swarmId, standalone: true, sessionTitle: 'Old session' };
  store.saveWorker(group.swarmId, legacy);
  const role = { ...host, swarmId, threadId: legacy.threadId };
  assert.equal((await tool('swarm_add_session', role)).board, 'relay');
  assert.equal((await tool('swarm_remove_session', role)).title, legacy.sessionTitle);
  const worker = { ...legacy, threadId: randomUUID(), swarmId, standalone: false };
  store.saveWorker(swarmId, worker);
  store.appendWorkerLog(swarmId, worker.name, 'before upgrade');
  const ids = { ...host, threadId: worker.threadId };
  assert.equal((await tool('swarm_remove_session', { ...ids, swarmId })).board, 'none');
  assert.equal(store.getWorker(swarmId, worker.name), null);
  assert.equal((await tool('swarm_add_session', { ...ids, name: 'after', swarmId })).board, 'native');
  const after = await tool('worker_result', { swarmId, name: 'after' });
  assert.equal(after.logTail, 'before upgrade');
  assert.equal(after.threadId, ids.threadId);
  assert.equal((await tool('session_list', host)).sessions.length, 2);
});

test('parallel Bot worktrees stay in one project without a swarm and resolve an unambiguous native project across pages', async t => {
  const f = setup(t);
  const { env, workspace, ids, bridge, store } = f;
  const host = { hostConversationId: ids.hostConversationId };
  f.initRepo();
  const projectId = randomUUID();
  env.AGENT_MUX_BIN = script('../test/mock-codex.mjs');
  env.MOCK_TRACE = path.join(f.root, 'trace');
  env.MOCK_PROJECTS = JSON.stringify({
    first: { data: [{ id: randomUUID(), roots: [{ path: env.HOME }, { path: workspace }] }], nextCursor: 'more' },
    more: { data: [{ id: projectId, roots: [{ path: workspace }] }] },
  });
  await bridge.tick();
  const { tool } = f.start();
  const jobs = await Promise.all(['one', 'two'].map(title =>
    tool('session_create', { ...host, workspace, mode: 'worktree', title, message: 'hold' })));
  assert.deepEqual(store.listSwarms(), []);
  assert.notEqual(jobs[0].workspace, jobs[1].workspace);
  for (const job of jobs) {
    assert.equal(job.projectWorkspace, workspace);
    assert.equal(job.projectId, projectId);
    assert.equal(job.board, 'none');
    assert.ok(job.control.canSteer);
    const rows = await tool('session_list', { ...host, workspace: job.workspace });
    assert.deepEqual(rows.sessions.map(s => s.threadId), [job.threadId]);
  }
  const query = { ...host, workspace, limit: 1 };
  const page = await tool('session_list', query);
  const next = await tool('session_list', { ...query, cursor: page.nextCursor });
  assert.match(page.dispatchPolicy, /session_create.*no swarmId/);
  assert.equal((await tool('session_status', host)).dispatchPolicy, page.dispatchPolicy);
  assert.deepEqual(new Set([page.sessions[0].threadId, next.sessions[0].threadId]), new Set(jobs.map(j => j.threadId)));
  assert.equal((await tool('session_list', { ...host, workspace: env.HOME })).sessions.length, 0);
  assert.equal((await tool('session_list', { hostConversationId: randomUUID(), workspace })).sessions.length, 0);
  const group = await tool('swarm_create', { ...host, background: true, title: 'peer', goal: 'peer', workspace: env.HOME });
  assert.equal(group.dispatchPolicy, page.dispatchPolicy);
  const peer = await tool('worker_spawn', { swarmId: group.swarmId, workspace, name: 'peer', brief: 'hold' });
  const role = await tool('session_read', { ...host, threadId: peer.threadId });
  assert.equal(role.projectId, projectId);
  assert.equal(role.projectWorkspace, workspace);
  assert.equal(role.board, 'native');
  assert.ok(jobs.every(j => store.listSessions().find(s => s.threadId === j.threadId).swarmId === null));
});

test('ambiguous native projects keep the logical workspace and never start a second thread', async t => {
  const { workspace, env, root, ids, start, bridge } = setup(t);
  const host = { hostConversationId: ids.hostConversationId };
  env.AGENT_MUX_BIN = script('../test/mock-codex.mjs');
  env.MOCK_TRACE = path.join(root, 'trace');
  env.MOCK_PROJECTS = JSON.stringify({
    first: { data: [1, 2].map(() => ({ id: randomUUID(), roots: [{ path: workspace }] })) },
  });
  await bridge.tick();
  const { tool } = start();
  const job = await tool('session_create', { ...host, workspace, message: 'hold' });
  assert.equal(job.projectWorkspace, workspace);
  assert.equal(job.projectId, undefined);
  assert.equal(fs.readFileSync(env.MOCK_TRACE, 'utf8').match(/"thread\/start"/g)?.length, 1);
});

test('legacy background workers share a project overview and both native and rollout discovery include exact worktrees', async t => {
  const { env, workspace, root, ids, store, file, bridge, start } = setup(t);
  const host = { hostConversationId: ids.hostConversationId };
  const repoRoot = path.dirname(workspace);
  const records = [];
  const threads = [];
  const other = randomUUID();
  for (const hostConversationId of [host.hostConversationId, host.hostConversationId, other]) {
    const swarmId = randomUUID(), threadId = randomUUID();
    const worktreeRoot = path.join(root, 'checkouts', swarmId);
    const cwd = path.join(worktreeRoot, path.basename(workspace));
    store.createSwarm({ swarmId, workspace, hostConversationId, background: true, title: 'legacy' });
    const worker = { swarmId, threadId, name: 'legacy', cwd, status: 'waiting',
      mode: 'worktree', worktree: { repoRoot, worktreeRoot, workerCwd: cwd } };
    store.saveWorker(swarmId, worker);
    records.push(worker);
    threads.push({ id: threadId, name: 'review', cwd, originator: 'Codex Desktop', createdAt: 1700000000, updatedAt: 1700000010 });
    fs.writeFileSync(file.replace(ids.threadId, threadId), JSON.stringify({ type: 'session_meta',
      payload: { id: threadId, cwd, originator: 'Codex Desktop' } }) + '\n');
  }
  const swarms = store.listSwarms().map(({ background, ...row }) => row);
  fs.writeFileSync(store.index, JSON.stringify({ swarms }));
  const original = fs.readFileSync(store.index, 'utf8');
  Object.assign(env, { AGENT_MUX_BIN: script('../test/mock-codex.mjs'), MOCK_TRACE: path.join(root, 'trace'),
    MOCK_THREADS: path.join(root, 'threads.json') });
  fs.writeFileSync(env.MOCK_THREADS, JSON.stringify({ threads: [...threads, { ...threads[0], id: randomUUID(), cwd: root }] }));
  await bridge.tick();
  const { tool } = start();
  const expected = new Set(records.slice(0, 2).map(r => r.threadId));
  for (const args of [host, { ...host, swarmId: records[0].swarmId }]) {
    const snap = await tool('ui_snapshot', args);
    assert.deepEqual(new Set(snap.managedSessions.map(s => s.threadId)), expected);
    assert.ok(snap.managedSessions.every(s => s.projectWorkspace === workspace));
    assert.equal(snap.workers.length, args.swarmId ? 1 : 0);
    assert.ok(snap.projectOverview);
  }
  assert.equal((await tool('ui_snapshot', {})).managedSessions.length, 3);
  const managed = await tool('session_list', { ...host, workspace });
  assert.deepEqual(new Set(managed.sessions.map(s => s.threadId)), expected);
  const query = { ...host, source: 'app-server', workspace, limit: 1, searchTerm: 'review' };
  const a = await tool('session_list', query);
  const b = await tool('session_list', { ...query, cursor: a.nextCursor });
  assert.equal(b.nextCursor, null);
  assert.deepEqual(new Set([...a.sessions, ...b.sessions].map(s => s.threadId)), expected);
  assert.equal((await tool('session_read', { threadId: records[0].threadId })).projectWorkspace, workspace);
  const local = await tool('session_list', { ...host, workspace, source: 'local' });
  assert.equal(local.sessions.length, 3);
  assert.ok(local.sessions.every(s => s.projectWorkspace === workspace));
  assert.equal(fs.readFileSync(store.index, 'utf8'), original);
});

test('writable Bot sessions default to full access, keep access across Board roles and switch on the same idle thread', async t => {
  const { tool, raw, initRepo, workspace, host, env, create, store } = await compatibilityFixture(t);
  initRepo();
  const first = await tool('session_create', { ...host, workspace, message: 'first' });
  assert.equal(first.sandbox, 'danger-full-access');
  assert.equal(first.mode, 'worktree');
  const session = { ...host, threadId: first.threadId };
  const target = { ...session, expectedTurnId: first.turnId };
  await settled(tool, session);
  const { swarmId } = await create('peers', { background: true });
  const joined = await tool('swarm_add_session', { ...target, swarmId, name: 'member' });
  assert.equal(joined.sandbox, first.sandbox);
  const change = { ...target, sandbox: 'workspace-write' };
  for (const args of [{ ...change, expectedTurnId: 'stale' }, { ...change, hostConversationId: randomUUID() },
    { ...change, sandbox: 'other' }, { ...session, sandbox: 'workspace-write' }]) {
    assert.ok((await raw('session_set_access', args)).isError);
  }
  const reduced = await tool('session_set_access', change);
  assert.equal(reduced.sandbox, change.sandbox);
  assert.equal(reduced.turnId, first.turnId);
  assert.equal(reduced.appliesTo, 'nextTurn');
  assert.equal(reduced.workspace, first.workspace);
  const released = await tool('swarm_remove_session', { ...target, swarmId });
  assert.equal(released.sandbox, change.sandbox);
  const second = await tool('session_send', { ...target, message: 'second' });
  assert.equal(second.threadId, first.threadId);
  await settled(tool, session);
  const restored = await tool('session_set_access', { ...session, expectedTurnId: second.turnId, sandbox: first.sandbox });
  assert.equal(restored.sandbox, first.sandbox);
  assert.equal((await tool('ui_snapshot', host)).managedSessions[0].sandbox, first.sandbox);
  const third = await tool('session_send', { ...session, expectedTurnId: second.turnId, message: 'hold' });
  assert.equal(third.threadId, first.threadId);
  assert.ok((await raw('session_set_access', { ...change, expectedTurnId: third.turnId })).isError);
  assert.equal(store.listSessions().length, 1);
  const trace = fs.readFileSync(env.MOCK_TRACE, 'utf8').trim().split('\n').map(row => JSON.parse(row));
  assert.equal(trace.filter(r => r.method === 'thread/start').length, 1);
  assert.deepEqual(trace.filter(r => r.method === 'thread/resume').map(r => r.params.sandbox),
    ['workspace-write', 'danger-full-access']);
  assert.deepEqual(trace.filter(r => r.method === 'turn/start').map(r => r.params.sandboxPolicy.type),
    ['dangerFullAccess', 'workspaceWrite', 'dangerFullAccess']);
});

test('access changes reject read-only sessions, Desktop attachments, pending questions and restricted installations', async t => {
  const f = setup(t);
  const { ids, workspace, env, root, bridge } = f;
  const host = { hostConversationId: ids.hostConversationId };
  Object.assign(env, { AGENT_MUX_BIN: script('../test/mock-codex.mjs'), MOCK_TRACE: path.join(root, 'trace'),
    AGENT_MUX_WRITE_SANDBOX: 'workspace-write' });
  await bridge.tick();
  bridge.attach(ids);
  const { tool, raw } = f.start();
  const rejected = async (row, error) => {
    const response = await raw('session_set_access', { ...host, threadId: row.threadId,
      expectedTurnId: row.turnId || 'unknown', sandbox: 'danger-full-access' });
    assert.ok(response.isError);
    assert.match(response.structuredContent.error, error);
  };
  await rejected(ids, /Desktop/);
  for (const [mode, message, sandbox, failure] of [
    ['readonly', 'read', 'read-only', /write-capable/],
    ['shared', 'write', 'workspace-write', /disabled/],
    ['shared', 'async-ended', 'workspace-write', /pending questions/],
  ]) {
    const row = await tool('session_create', { ...host, workspace, message, mode });
    const session = { ...host, threadId: row.threadId };
    assert.equal((await settled(tool, session)).sandbox, sandbox);
    await rejected(row, failure);
    assert.equal((await tool('session_read', session)).sandbox, sandbox);
  }
});

test('legacy background worktrees can resume with full access in place without migration or changing siblings', async t => {
  const { tool, create, store, host, workspace, env } = await compatibilityFixture(t);
  const { swarmId } = await create('legacy', { background: true });
  const [one, two] = ['one', 'two'].map(name => {
    const worker = { name, swarmId, threadId: randomUUID(), turnId: randomUUID(), mode: 'worktree',
      model: 'gpt-6.3-astra', effort: 'xhigh', status: 'waiting', cwd: workspace, sandbox: 'workspace-write',
      approvalPolicy: 'never', worktree: { repoRoot: workspace, worktreeRoot: workspace, workerCwd: workspace },
      queuedMentions: [], lastActivity: new Date().toISOString() };
    return store.saveWorker(swarmId, worker);
  });
  const args = { ...host, threadId: one.threadId, expectedTurnId: one.turnId };
  const row = await tool('session_set_access', { ...args, sandbox: 'danger-full-access' });
  assert.equal(row.board, 'native');
  assert.equal(row.swarmId, swarmId);
  assert.equal(row.turnId, one.turnId);
  assert.equal(store.getWorker(swarmId, one.name).sandbox, 'danger-full-access');
  assert.deepEqual(store.getWorker(swarmId, two.name), two);
  assert.equal(store.listSessions().length, 0);
  const next = await tool('session_send', { ...args, message: 'hold' });
  assert.equal(next.threadId, one.threadId);
  const trace = fs.readFileSync(env.MOCK_TRACE, 'utf8').trim().split('\n').map(row => JSON.parse(row));
  assert.equal(trace.find(r => r.method === 'thread/resume').params.sandbox, 'danger-full-access');
  assert.equal(trace.find(r => r.method === 'turn/start').params.sandboxPolicy.type, 'dangerFullAccess');
  assert.ok(!trace.some(r => r.method === 'thread/start' || r.method === 'thread/fork'));
});

function usageFixture(t) {
  const f = setup(t);
  const start = Date.now() - 90000;
  const turnId = randomUUID();
  const threadId = f.ids.threadId;
  const row = (ms, type, payload) => JSON.stringify({ type, timestamp: new Date(start + ms).toISOString(),
    payload: { turn_id: turnId, ...payload } }) + '\n';
  const usage = (ms, input, output, extra = {}) => row(ms, 'token_usage_record', { thread_id: threadId,
    turn_token_usage: { input_tokens: input, output_tokens: output, reasoning_output_tokens: 3 }, ...extra });
  const scanner = new SessionUsage(path.join(f.env.CODEX_HOME, 'sessions'));
  const session = { threadId, turnId, status: 'working' };
  const at = (ms, overrides = {}) => {
    const card = { ...session, ...overrides };
    scanner.decorate({ managedSessions: [card] }, start + ms);
    return card.usage;
  };
  fs.appendFileSync(f.file, row(0, 'event_msg', { type: 'task_started' }));
  return { ...f, at, usage, row, session, scanner };
}

test('TPS uses per-turn output deltas, expires samples, and freezes the completed average', t => {
  const { at, file, usage, row } = usageFixture(t);
  assert.equal(at(500), undefined);
  const sample = usage(2000, 4000, 60);
  fs.appendFileSync(file, sample + sample + usage(3000, 5000, 400, { thread_id: randomUUID() }) +
    usage(3100, 6000, 1600, { turn_id: randomUUID() }) + usage(3400, 5500, 5) +
    row(3700, 'event_msg', { type: 'token_count', info: { output_tokens: 12457 } }));
  assert.deepEqual(at(4000), { inputTokens: 4000, outputTokens: 60, averageTps: 15, recentTps: 15 });
  fs.appendFileSync(file, usage(30000, 8000, 210, {
    thread_token_usage: { input_tokens: 123456789, output_tokens: 8131 },
  }));
  assert.equal(at(31000).recentTps, 7);
  assert.equal(at(32000).recentTps, 5);
  assert.equal(at(60000).recentTps, 0);
  fs.appendFileSync(file, row(61000, 'event_msg', { type: 'task_complete', duration_ms: 60000 }));
  const result = { inputTokens: 8000, outputTokens: 210, averageTps: 3.5, sessionInputTokens: 123456789, sessionOutputTokens: 8131 };
  assert.deepEqual(at(62000, { status: 'waiting' }), result);
  assert.deepEqual(at(150000, { status: 'ended' }), result);
});

test('usage respects partial records, turn boundaries, paginated files and aborts', t => {
  const { at, file, usage, row, session } = usageFixture(t);
  const nextPage = file.replace('.jsonl', '_' + randomUUID() + '.jsonl');
  fs.copyFileSync(file, nextPage);
  const first = usage(1000, 20, 10);
  fs.appendFileSync(file, first.slice(0, -1));
  assert.equal(at(1000), undefined);
  fs.appendFileSync(file, '\n');
  assert.equal(at(2000).recentTps, 5);
  const turnId = randomUUID();
  fs.appendFileSync(nextPage, row(3000, 'event_msg', { type: 'task_started', turn_id: turnId }) +
    usage(4000, 30, 7, { turn_id: turnId }) +
    row(5000, 'event_msg', { type: 'turn_aborted', turn_id: turnId }));
  assert.deepEqual(at(10000, { ...session, turnId, status: 'cancelled' }),
    { inputTokens: 30, outputTokens: 7, averageTps: 3.5 });
  assert.equal(at(11000, { turnId: randomUUID() }), undefined);
});

test('missing, replaced and corrupt usage files cannot break a different session or leak rollout data', t => {
  const { file, scanner, session, usage } = usageFixture(t);
  fs.appendFileSync(file, usage(1000, 800, 50));
  const other = { ...session, threadId: randomUUID() };
  const badFile = file.replace(session.threadId, other.threadId);
  const write = text => fs.writeFileSync(badFile, text.replaceAll(session.threadId, other.threadId));
  write(fs.readFileSync(file, 'utf8') + '{"type":"token_usage_record","turn_id":"' + session.turnId + '"\n');
  const data = { desktop: { sessions: [session, other] } };
  scanner.decorate(data);
  assert.equal(session.usage.outputTokens, 50);
  assert.equal(other.usage, undefined);
  assert.doesNotMatch(JSON.stringify(data), /base_instructions|private instructions|rollout-|offset|ino"/);
  fs.renameSync(file, file + '.old');
  fs.writeFileSync(file, fs.readFileSync(file + '.old'));
  scanner.decorate(data);
  assert.equal(session.usage, undefined);
  fs.unlinkSync(file);
  scanner.decorate(data, Date.now() + 11000);
  assert.equal(session.usage, undefined);
});

test('turn usage survives cache eviction during a refresh and clears when the turn is absent', t => {
  const { file, scanner, session, usage } = usageFixture(t);
  fs.appendFileSync(file, usage(1000, 800, 50));
  const card = () => ({ ...session, threadId: randomUUID() });
  scanner.decorate({ managedSessions: [session, ...Array.from({ length: 255 }, card)] });
  scanner.decorate({ managedSessions: [card(), session] });
  assert.equal(session.usage.outputTokens, 50);
  delete session.turnId;
  scanner.decorate({ managedSessions: [session] });
  assert.equal(session.usage, undefined);
});

test('MCP enriches Desktop and worker cards only for the current board scope', async t => {
  const { file, usage, row, session, ids, bridge, start, env, store, workspace } = usageFixture(t);
  fs.appendFileSync(file, usage(1000, 90, 35) + row(5000, 'event_msg', { type: 'task_complete', duration_ms: 5000 }));
  const host = { hostConversationId: ids.hostConversationId };
  const threadId = randomUUID();
  fs.writeFileSync(file.replace(session.threadId, threadId), fs.readFileSync(file, 'utf8').replaceAll(session.threadId, threadId));
  const swarm = store.createSwarm({ ...host, workspace, swarmId: randomUUID(), title: 'metrics' });
  store.saveWorker(swarm.swarmId, { ...session, threadId, name: 'sample', status: 'waiting', cwd: workspace });
  env.AGENT_MUX_BIN = '/intentionally/no/codex';
  await bridge.tick();
  bridge.attach(ids);
  const { tool } = start();
  for (const method of ['open_board', 'ui_snapshot']) {
    const snap = await tool(method, host);
    assert.deepEqual(snap.desktop.sessions[0].usage, { inputTokens: 90, outputTokens: 35, averageTps: 7 });
    assert.deepEqual(snap.managedSessions[0].usage, snap.desktop.sessions[0].usage);
    assert.doesNotMatch(JSON.stringify(snap), /private instructions|rollout-/);
  }
  assert.ok((await tool('session_list', host)).sessions.every(s => !s.usage));
  assert.ok(!(await tool('ui_snapshot', { hostConversationId: randomUUID() })).desktop);
});

test('panel speed preferences only affect new sessions and subsequent turns, including after restart', async t => {
  const f = setup(t);
  const { env, bridge, ids, workspace, root, start } = f;
  env.AGENT_MUX_BIN = script('../test/mock-codex.mjs');
  env.MOCK_TRACE = path.join(root, 'trace');
  const trace = () => fs.readFileSync(env.MOCK_TRACE, 'utf8').trim().split('\n').map(row => JSON.parse(row));
  const host = { hostConversationId: ids.hostConversationId };
  await bridge.tick();
  const first = start();
  const { tool, raw } = first;
  const original = await tool('session_create', { ...host, workspace, message: 'hold' });
  const session = { ...host, threadId: original.threadId };
  const snapshot = () => tool('ui_snapshot', host);
  const initial = await snapshot();
  const card = initial.managedSessions[0];
  assert.equal(initial.newSessionSpeed.fast, true);
  assert.equal(card.control.nextFast, true);
  assert.equal((await tool('open_board', host)).newSessionSpeed, undefined);
  assert.equal((await tool('session_read', session)).control.nextFast, undefined);
  assert.ok((await raw('session_create', { ...host, workspace, message: 'hold', fast: true })).isError);
  const setting = { action: 'defaultSpeed', token: initial.newSessionSpeed.token, fast: false };
  const change = { ...session, action: 'speed', expectedTurnId: card.turnId, token: card.control.token, fast: false };
  for (const args of [{ ...setting, token: card.control.token }, { ...change, token: setting.token },
    { ...change, hostConversationId: randomUUID() }, { ...change, expectedTurnId: 'old' },
    { ...change, fast: 'false' }, { ...change, fast: undefined }]) {
    assert.ok((await raw('ui_session', args)).isError);
  }
  assert.equal((await tool('ui_session', setting)).appliesTo, 'newSessions');
  assert.equal((await snapshot()).managedSessions[0].control.nextFast, true);
  const before = trace().length;
  assert.equal((await tool('ui_session', change)).appliesTo, 'nextTurn');
  const row = (await snapshot()).managedSessions[0];
  assert.equal(row.turnId, original.turnId);
  assert.equal(row.control.speedPending, true);
  assert.equal(row.control.nextFast, false);
  assert.equal(trace().length, before);
  // Keep the mock turn open until interrupted, even when the test process is busy.
  await tool('session_steer', { ...session, expectedTurnId: card.turnId, message: 'hold' });
  await tool('session_interrupt', { ...session, expectedTurnId: card.turnId });
  await settled(tool, session);
  const second = await tool('session_send', { ...session, message: 'done' });
  assert.equal(second.threadId, original.threadId);
  await settled(tool, session);
  assert.ok((await raw('ui_session', change)).isError);
  await tool('ui_session', { ...change, expectedTurnId: second.turnId, fast: true });
  await tool('session_fork', { ...session, message: 'new fork' });
  await first.close();
  const restarted = start();
  const board = await restarted.tool('ui_snapshot', host);
  assert.equal(board.newSessionSpeed.fast, false);
  assert.equal(board.managedSessions.find(s => s.threadId === session.threadId).control.nextFast, true);
  assert.ok((await restarted.raw('ui_session', setting)).isError);
  await restarted.tool('session_send', { ...session, message: 'hold' });
  const events = trace();
  assert.ok(!events.some(e => e.method?.includes('settings/update')));
  assert.equal(events.find(e => e.method === 'turn/steer').params.serviceTier, undefined);
  assert.equal(events.find(e => e.method === 'thread/start').params.serviceTier, undefined);
  assert.equal(events.find(e => e.method === 'thread/fork').params.serviceTier, null);
  assert.equal(events.find(e => e.method === 'thread/resume').params.serviceTier, 'priority');
  assert.deepEqual(events.filter(e => e.method === 'turn/start').map(e => e.params.serviceTier),
    [undefined, null, null, 'priority']);
});

test('standalone and Swarm speed settings are isolated and Desktop attachments stay read-only for speed', async t => {
  const { tool, raw, host, bridge, ids, env, create, spawn } = await compatibilityFixture(t);
  bridge.attach(ids);
  const { swarmId } = await create('speed');
  const { newSessionSpeed } = await tool('ui_snapshot');
  await tool('ui_session', { action: 'defaultSpeed', token: newSessionSpeed.token, fast: false });
  const worker = await spawn(swarmId, 'speed');
  const data = await tool('ui_snapshot', { swarmId, ...host });
  const desktop = data.desktop.sessions[0];
  assert.equal(desktop.control.nextFast, undefined);
  assert.ok((await raw('ui_session', { ...ids, action: 'speed', token: desktop.control.token, fast: true })).isError);
  const card = data.managedSessions.find(s => s.threadId === worker.threadId);
  assert.equal(card.control.nextFast, false);
  await tool('ui_session', { ...host, action: 'speed', token: card.control.token,
    threadId: card.threadId, expectedTurnId: card.turnId, fast: true });
  await tool('worker_steer', { swarmId, name: 'speed', message: 'hold', interruptFirst: true });
  const trace = fs.readFileSync(env.MOCK_TRACE, 'utf8').trim().split('\n').map(row => JSON.parse(row));
  assert.equal(trace.find(e => e.method === 'thread/start').params.serviceTier, null);
  assert.deepEqual(trace.filter(e => e.method === 'turn/start').map(e => e.params.serviceTier), [null, 'priority']);
  assert.equal((await tool('ui_snapshot')).newSessionSpeed.fast, false);
});

test('unsupported models do not expose Fast switches', async t => {
  const { env, start, root, bridge, workspace, ids } = setup(t);
  env.AGENT_MUX_BIN = script('../test/mock-codex.mjs');
  env.MOCK_TRACE = path.join(root, 'trace');
  env.MOCK_NO_FAST = '1';
  await bridge.tick();
  const { tool, raw } = start();
  await tool('session_create', { hostConversationId: ids.hostConversationId, workspace, message: 'hold' });
  const board = await tool('ui_snapshot');
  assert.equal(board.newSessionSpeed, undefined);
  const card = board.managedSessions[0];
  assert.equal(card.control.nextFast, undefined);
  assert.ok((await raw('ui_session', { action: 'speed', threadId: card.threadId, expectedTurnId: card.turnId,
    token: card.control.token, fast: true })).isError);
  const settings = await tool('ui_settings', { action: 'read' });
  assert.equal(settings.effective['codex.fastMode'].supported, false);
  assert.ok((await raw('ui_settings', {
    action: 'update', token: settings.token, expectedRevision: settings.revision, patch: { codex: { fastMode: true } },
  })).isError);
});

test('ui_settings persists every model and effort and applies Codex defaults before discovery on restart', async t => {
  const { env, start, root, workspace, bridge, ids } = setup(t);
  env.AGENT_MUX_BIN = script('../test/mock-codex.mjs');
  env.MOCK_TRACE = path.join(root, 'trace');
  env.MOCK_NO_FAST_62 = '1';
  await bridge.tick();
  const first = start();
  const initial = await first.tool('ui_settings', { action: 'read', refresh: true });
  const { token, revision: expectedRevision } = initial;
  const patch = {
    codex: { model: 'gpt-6.2-astra', effort: 'low' },
    antigravity: { model: 'gemini-4-neon', effort: 'xhigh' },
    grok: { model: 'grok-test', effort: 'xhigh' },
  };
  assert.equal(initial.effective['codex.fastMode'].supported, true);
  assert.ok((await first.raw('ui_settings', { action: 'update', token, expectedRevision,
    patch: { codex: { ...patch.codex, fastMode: true } } })).isError);
  const saved = await first.tool('ui_settings', { action: 'update', token, expectedRevision, patch });
  assert.equal(saved.effective['codex.fastMode'].supported, false);
  assert.equal((await first.tool('ui_snapshot')).newSessionSpeed, undefined);
  await first.close();
  const restarted = start();
  await restarted.tool('session_create', { hostConversationId: ids.hostConversationId, workspace, mode: 'readonly', message: 'done' });
  const trace = fs.readFileSync(env.MOCK_TRACE, 'utf8').trim().split('\n').map(row => JSON.parse(row));
  const { params } = trace.find(row => row.method === 'thread/start');
  assert.equal(params.model, patch.codex.model);
  assert.equal(params.config.model_reasoning_effort, patch.codex.effort);
  const current = await restarted.tool('ui_settings', { action: 'read' });
  assert.deepEqual(current.values, saved.values);
  for (const [provider, { model, effort }] of Object.entries(patch)) {
    assert.equal(current.effective[provider + '.model'].value, model);
    assert.equal(current.effective[provider + '.effort'].value, effort);
  }
});

test('plugin settings persist codex.fastMode in settings.json, sync with defaultSpeed, and apply across restarts', async t => {
  const f = setup(t);
  const { env, bridge, ids, workspace, root, dataDir, start } = f;
  env.AGENT_MUX_BIN = script('../test/mock-codex.mjs');
  env.MOCK_TRACE = path.join(root, 'trace');
  const trace = () => fs.readFileSync(env.MOCK_TRACE, 'utf8').trim().split('\n').map(row => JSON.parse(row));
  const host = { hostConversationId: ids.hostConversationId };
  await bridge.tick();

  const first = start();
  const read1 = await first.tool('ui_settings', { action: 'read' });
  assert.equal(read1.filePath, path.join(dataDir, 'settings.json'));
  assert.equal(read1.values.codex.fastMode, null);
  assert.equal(read1.effective['codex.fastMode'].source, 'codex');
  assert.equal(read1.effective['codex.fastMode'].inherited, true);
  assert.equal((await first.tool('open_board', host)).settings, undefined);

  // Set Fast mode explicitly to Standard (false) via ui_settings.
  const standard = await first.tool('ui_settings', {
    action: 'update', token: read1.token, expectedRevision: read1.revision, patch: { codex: { fastMode: false } },
  });
  assert.equal(standard.values.codex.fastMode, false);
  assert.equal(standard.effective['codex.fastMode'].source, 'plugin');
  assert.equal((await first.tool('ui_snapshot', host)).newSessionSpeed.fast, false);
  const disk = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
  assert.equal(disk.schemaVersion, 1);
  assert.equal(disk.settings.codex.fastMode, false);

  await first.tool('session_create', { ...host, workspace, message: 'done' });
  assert.equal(trace().find(e => e.method === 'thread/start').params.serviceTier, null);

  // Switch to Fast (true) via ui_settings and verify persistence across restart.
  const fast = await first.tool('ui_settings', {
    action: 'update', token: standard.token, expectedRevision: standard.revision, patch: { codex: { fastMode: true } },
  });
  assert.equal(fast.values.codex.fastMode, true);
  assert.equal((await first.tool('ui_snapshot', host)).newSessionSpeed.fast, true);
  await first.close();

  const restarted = start();
  // Stale token from previous daemon is rejected.
  assert.ok((await restarted.raw('ui_settings', {
    action: 'update', token: fast.token, expectedRevision: fast.revision, patch: { codex: { fastMode: false } },
  })).isError);

  // Even before calling ui_snapshot or ui_settings, new sessions honor persisted settings.json.
  await restarted.tool('session_create', { ...host, workspace, message: 'done' });
  const startsAfterRestart = trace().filter(e => e.method === 'thread/start');
  assert.equal(startsAfterRestart.at(-1).params.serviceTier, 'priority');

  // Resetting codex.fastMode returns control to Codex's own config (serviceTier: undefined).
  const current = await restarted.tool('ui_settings', { action: 'read' });
  assert.equal(current.values.codex.fastMode, true);
  const reset = await restarted.tool('ui_settings', {
    action: 'reset', token: current.token, expectedRevision: current.revision, key: 'codex.fastMode',
  });
  assert.equal(reset.values.codex.fastMode, null);
  assert.equal(reset.effective['codex.fastMode'].source, 'codex');
  await restarted.tool('session_create', { ...host, workspace, message: 'done' });
  assert.equal(trace().filter(e => e.method === 'thread/start').at(-1).params.serviceTier, undefined);
});

const archiveItem = ({ threadId, turnId, control }) => ({ threadId, turnId, token: control.token });

test('dashboard archive is scoped, atomic and reversible, without detaching sessions or changing worktrees', async t => {
  const { tool, raw, host, workspace, initRepo, bridge, ids, append } = await compatibilityFixture(t);
  initRepo();
  const start = message => tool('session_create', { ...host, workspace, mode: 'worktree', message });
  const [one, two] = await Promise.all([start('write'), start('hold')]);
  await settled(tool, { ...host, threadId: one.threadId });
  const snapshot = (archived = false) => tool('ui_snapshot', { ...host, archived });
  const busy = (await snapshot()).managedSessions.find(s => s.threadId === two.threadId);
  assert.ok(!busy.control.canArchive);
  await tool('session_interrupt', { ...host, threadId: two.threadId, expectedTurnId: two.turnId });
  await settled(tool, { ...host, threadId: two.threadId });
  const rows = (await snapshot()).managedSessions;
  assert.ok(rows.every(r => r.control.canArchive));
  const items = rows.map(archiveItem);
  const args = { ...host, items, archive: true };
  for (const wrong of [{ hostConversationId: randomUUID() }, { items: [items[0], { ...items[1], token: 'stale' }] },
    { items: [items[0], items[0]] }, { items: [items[0], { ...items[1], turnId: 'stale' }] }]) {
    assert.ok((await raw('ui_archive', { ...args, ...wrong })).isError);
    assert.equal((await snapshot()).archiveCount, 0);
  }
  assert.equal((await tool('ui_archive', args)).count, 2);
  assert.equal((await snapshot()).managedSessions.length, 0);
  assert.equal((await tool('ui_snapshot', {})).archiveCount, 2);
  assert.equal((await tool('session_list', host)).sessions.length, 2);
  assert.ok(fs.existsSync(path.join(one.workspace, 'mock.txt')));
  const hidden = (await snapshot(true)).managedSessions;
  assert.equal(hidden.length, 2);
  assert.ok(hidden.every(r => r.control.archived));
  await tool('ui_archive', { ...host, items: hidden.map(archiveItem), archive: false });
  assert.equal((await snapshot()).sessionCount, 2);
  await tool('ui_archive', args);
  await tool('session_send', { ...host, threadId: one.threadId, message: 'hold' });
  assert.deepEqual((await snapshot()).managedSessions.map(r => r.threadId), [one.threadId]);
  assert.ok((await raw('ui_archive', { ...args, items: items.filter(i => i.threadId === one.threadId) })).isError);

  const id = randomUUID();
  append('task_started', id);
  append('task_complete', id, 'done');
  await bridge.attach(ids);
  const desktop = (await snapshot()).desktop.sessions[0];
  await tool('ui_archive', { ...host, archive: true, items: [archiveItem(desktop)] });
  assert.equal((await snapshot()).desktop.sessions.length, 0);
  assert.equal((await snapshot(true)).desktop.sessions.length, 1);
  append('task_started', randomUUID());
  await bridge.tick(async () => {});
  assert.equal((await snapshot()).desktop.sessions[0].status, 'working');
});

test('archiving a native worker preserves the roster and board, and a corrupt preference cannot hide a card', async t => {
  const { create, spawn, tool, host, dataDir, raw } = await compatibilityFixture(t);
  const { swarmId } = await create('archive');
  const { threadId } = await spawn(swarmId, 'task', 'ready');
  await settled(tool, { ...host, threadId });
  const view = () => tool('ui_snapshot', { swarmId, scopeFromSwarm: true });
  const items = (await view()).managedSessions.map(archiveItem);
  const args = { swarmId, scopeFromSwarm: true, items, archive: true };
  await tool('ui_archive', args);
  const snap = await view();
  assert.equal(snap.workers[0].threadId, threadId);
  assert.ok(snap.managedSessions[0].control.archived);
  assert.ok((await tool('ui_session', { ...host, threadId, token: items[0].token, action: 'history' })).messages.length);
  const file = path.join(dataDir, 'dashboard-archive.json');
  fs.writeFileSync(file, 'damaged');
  const recovered = await view();
  assert.ok(recovered.archiveWarning && !recovered.managedSessions[0].control.archived);
  assert.ok((await raw('ui_archive', args)).isError);
  assert.equal(fs.readFileSync(file, 'utf8'), 'damaged');
});

test('Codex Desktop uses the project cwd for the thread and the isolated checkout for execution and forks', async t => {
  const f = setup(t);
  f.initRepo();
  const { env, workspace, ids, bridge } = f;
  const host = { hostConversationId: ids.hostConversationId };
  const projectId = randomUUID();
  env.AGENT_MUX_BIN = script('../test/mock-codex.mjs');
  env.MOCK_APP_VERSION = 'Codex Desktop/0.180.0 (Mac OS)';
  env.MOCK_TRACE = path.join(f.root, 'trace');
  env.MOCK_PROJECTS = JSON.stringify({ first: { data: [{ id: projectId, roots: [{ path: workspace }] }] } });
  await bridge.tick();
  const { tool } = f.start();
  const job = await tool('session_create', { ...host, workspace, mode: 'worktree', message: 'write' });
  const session = { ...host, threadId: job.threadId };
  await settled(tool, session);
  assert.ok(fs.existsSync(path.join(job.workspace, 'mock.txt')));
  assert.ok(!fs.existsSync(path.join(workspace, 'mock.txt')));
  await tool('session_send', { ...session, message: 'continue' });
  await settled(tool, session);
  const fork = await tool('session_fork', { ...session, message: 'review' });
  await settled(tool, { ...host, threadId: fork.threadId });
  assert.equal(fork.projectId, projectId);
  const requests = fs.readFileSync(env.MOCK_TRACE, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const starts = requests.filter(r => ['thread/start', 'turn/start', 'thread/fork'].includes(r.method));
  assert.equal(starts.length, 5);
  assert.ok(starts[0].params.developerInstructions.includes(job.workspace));
  for (const { method, params } of starts) {
    assert.equal(params.cwd, workspace);
    assert.deepEqual(params.runtimeWorkspaceRoots, [job.workspace]);
    if (method !== 'thread/fork') assert.deepEqual(params.environments, [
      { environmentId: 'local', cwd: job.workspace, runtimeWorkspaceRoots: [job.workspace] },
    ]);
  }
});

test('old daemon bridge keeps queued tasks, questions and pending mentions visible and rejects stale batches', async t => {
  const { archivePage, changeArchive } = await import('../scripts/lib/dashboard-archive.mjs');
  const { dataDir } = setup(t);
  const row = { threadId: randomUUID(), turnId: randomUUID(), status: 'waiting', control: { token: randomUUID() } };
  const snapshot = () => ({ managedSessions: [structuredClone(row)] });
  const client = { dataDir, call: snapshot };
  const archive = () => changeArchive(client, { items: [archiveItem(row)], archive: true });
  const concurrent = await Promise.allSettled([archive(), archive()]);
  assert.equal(concurrent.filter(r => r.status === 'fulfilled').length, 1);
  const normal = snapshot();
  archivePage(dataDir, normal, false);
  assert.equal(normal.managedSessions.length, 0);
  const view = snapshot();
  archivePage(dataDir, view, true);
  assert.ok(view.managedSessions[0].control.archived);
  for (const update of [{ status: 'starting' }, { question: { kind: 'pending' } }, { dispatch: { phase: 'queued' } },
    { control: { hasQueuedMentions: true } }, { control: { canInterrupt: true } }, { source: 'desktop', issue: 'unknown' }]) {
    const next = snapshot();
    Object.assign(next.managedSessions[0], update);
    archivePage(dataDir, next, false);
    assert.equal(next.archiveCount, 0);
    assert.ok(!next.managedSessions[0].control.canArchive);
  }
});

test('archive filters before pagination and a new turn returns to the active list', async t => {
  const { dataDir, store, bridge } = setup(t);
  const manager = new SessionManager({ store, bridge });
  const rows = Array.from({ length: 42 }, () => ({ source: 'worker', board: 'none', status: 'waiting',
    threadId: randomUUID(), turnId: randomUUID(), control: {} }));
  fs.writeFileSync(path.join(dataDir, 'dashboard-archive.json'), JSON.stringify(
    Object.fromEntries(rows.slice(0, 2).map(r => [r.threadId, r.turnId]))));
  manager.collect = () => structuredClone(rows);
  const page = (archived = false) => manager.dashboard(undefined, null, [], null, true, 1, true, archived);
  assert.equal(page().sessionPages, 1);
  assert.equal(page().managedSessions.length, 40);
  assert.equal(page(true).managedSessions.length, 2);
  rows[1].turnId = randomUUID();
  assert.equal(page().sessionPages, 2);
  assert.equal(page().managedSessions.length, 1);
  assert.equal(page(true).managedSessions.length, 1);
});

test('servers without known local environment support always keep the worktree cwd', async () => {
  const { sessionDirectories } = await import('../scripts/lib/session-project.mjs');
  const worker = { cwd: '/tmp/checkout', projectWorkspace: '/tmp/project' };
  for (const version of [null, 'other', 'codex-cli/0.179.0']) {
    assert.deepEqual(sessionDirectories(worker, version), { cwd: worker.cwd });
  }
});

test('Projects includes all live swarms with no roster duplication and Swarms scopes both cards and archives', async t => {
  const { tool, raw, host, workspace, create, spawn, bridge, ids } = await compatibilityFixture(t);
  const projects = { ...host, dashboardView: 'projects' };
  const { swarmId } = await create('visible');
  const second = await create('also visible');
  const third = await create('background', { background: true });
  const other = await create('other bot', { hostConversationId: randomUUID() });
  const jobs = [];
  for (const id of [swarmId, second.swarmId, third.swarmId, other.swarmId]) {
    jobs.push(await spawn(id, 'member', 'work'));
  }
  await settled(tool, { ...host, threadId: jobs[0].threadId });
  const independent = await tool('session_create', { ...host, workspace, message: 'work' });
  await settled(tool, { ...host, threadId: independent.threadId });
  bridge.attach(ids);
  await tool('swarm_add_session', { ...ids, swarmId, name: 'relay' });
  const view = { ...host, swarmId, dashboardView: 'swarms' };
  const snapshot = await tool('ui_snapshot', projects);
  assert.equal(snapshot.dashboardView, 'projects');
  assert.equal(snapshot.sessionCount, 5);
  assert.equal(snapshot.swarms.length, 3);
  assert.ok(!snapshot.swarm && !snapshot.workers && !snapshot.board && !snapshot.graph);
  assert.equal(snapshot.desktop.sessions[0].swarmId, swarmId);
  assert.deepEqual(new Set(snapshot.managedSessions.map(s => s.threadId)),
    new Set([independent.threadId, ...jobs.slice(0, 3).map(s => s.threadId)]));
  assert.equal((await tool('ui_snapshot', { dashboardView: 'projects' })).sessionCount, 6);
  const team = await tool('ui_snapshot', view);
  assert.equal(team.dashboardView, 'swarms');
  assert.equal(team.swarm.swarmId, swarmId);
  assert.equal(team.workers.length, 1);
  assert.deepEqual(team.managedSessions.map(s => s.threadId), [jobs[0].threadId]);
  assert.deepEqual(team.desktop.sessions.map(s => s.threadId), [ids.threadId]);
  const member = snapshot.managedSessions.find(s => s.threadId === jobs[0].threadId);
  assert.ok(member.control.canArchive);
  assert.equal(member.control.token, team.managedSessions[0].control.token);
  const outsider = snapshot.managedSessions.find(s => s.threadId === independent.threadId);
  assert.ok((await raw('ui_archive', { ...view, items: [archiveItem(outsider)], archive: true })).isError);
  await tool('ui_archive', { ...projects, items: [archiveItem(member), archiveItem(outsider)], archive: true });
  const archivedTeam = await tool('ui_snapshot', { ...view, archived: true });
  assert.equal(archivedTeam.archiveCount, 1);
  assert.ok(archivedTeam.managedSessions[0].control.archived);
  assert.equal((await tool('ui_snapshot', { ...view, swarmId: second.swarmId })).archiveCount, 0);
  assert.equal((await tool('ui_snapshot', projects)).archiveCount, 2);
  await tool('ui_archive', { ...view, items: [archiveItem(archivedTeam.managedSessions[0])], archive: false });
  assert.equal((await tool('ui_snapshot', projects)).archiveCount, 1);
  assert.ok((await raw('ui_snapshot', { ...view, swarmId: other.swarmId })).isError);
  assert.ok((await raw('ui_snapshot', { dashboardView: 'unknown' })).isError);
});

test('explicit dashboard views retain bot and unbound scopes when switching away from a named swarm', async t => {
  const { create, tool, host, workspace, spawn } = await compatibilityFixture(t);
  await tool('session_create', { ...host, workspace, message: 'hold' });
  const empty = await tool('ui_snapshot', { ...host, dashboardView: 'swarms' });
  assert.ok(!empty.swarm && !empty.managedSessions.length);
  const background = await create('background only', { background: true });
  const member = await spawn(background.swarmId, 'bot');
  const team = await tool('ui_snapshot', { ...host, dashboardView: 'swarms' });
  assert.equal(team.swarm.swarmId, background.swarmId);
  assert.deepEqual(team.managedSessions.map(s => s.threadId), [member.threadId]);
  const unbound = await tool('swarm_create', { workspace, title: 'unbound', goal: 'test' });
  const privateMember = await spawn(unbound.swarmId, 'only');
  for (const dashboardView of ['projects', 'swarms']) {
    const snap = await tool('ui_snapshot', { dashboardView, swarmId: unbound.swarmId, scopeFromSwarm: true });
    assert.equal(snap.scopeFromSwarm, true);
    assert.deepEqual(snap.swarms.map(s => s.swarmId), [unbound.swarmId]);
    assert.deepEqual(snap.managedSessions.map(s => s.threadId), [privateMember.threadId]);
    const scoped = await tool('ui_snapshot', { dashboardView, swarmId: background.swarmId, scopeFromSwarm: true });
    assert.equal(scoped.hostConversationId, host.hostConversationId);
    assert.equal(scoped.managedSessions.length, dashboardView === 'projects' ? 2 : 1);
    assert.ok(!JSON.stringify(scoped).includes(privateMember.threadId));
  }
});

test('Projects paginates the full foreground roster, independently of the selected Board', async t => {
  const { create, host, workspace, store, tool } = await compatibilityFixture(t);
  const { swarmId } = await create('large group');
  const workers = {};
  for (let i = 0; i < 43; i++) {
    const name = 'worker-' + i;
    workers[name] = { name, swarmId, cwd: workspace, threadId: randomUUID(), turnId: randomUUID(), status: 'waiting' };
  }
  fs.writeFileSync(store.swarmPath(swarmId, 'workers.json'), JSON.stringify(workers));
  const args = { ...host, dashboardView: 'projects' };
  const first = await tool('ui_snapshot', args);
  const second = await tool('ui_snapshot', { ...args, swarmId, sessionPage: 1 });
  assert.equal(first.sessionPages, 2);
  assert.equal(first.managedSessions.length, 40);
  assert.equal(second.managedSessions.length, 3);
  assert.equal(new Set([...first.managedSessions, ...second.managedSessions].map(r => r.threadId)).size, 43);
  await tool('ui_archive', { ...args, sessionPage: 1, items: second.managedSessions.map(archiveItem), archive: true });
  assert.equal((await tool('ui_snapshot', args)).sessionPages, 1);
  const team = await tool('ui_snapshot', { ...host, swarmId, dashboardView: 'swarms' });
  assert.equal(team.workers.length, 43);
  assert.equal(team.archiveCount, 3);
});
