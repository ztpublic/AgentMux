#!/usr/bin/env node
// A real stdio peer. Fail the turn if the controller sends an incompatible
// message, including a malformed reply to a server-initiated tool request.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

assert.deepEqual(process.argv.slice(2), ['--enable', 'respect_system_proxy', 'app-server', '--stdio']);
const trace = entry => fs.appendFileSync(process.env.MOCK_TRACE, JSON.stringify(entry) + '\n');
trace({ pid: process.pid });
const send = message => process.stdout.write(JSON.stringify(message) + '\n');
const threads = new Map();
const pending = new Map();
let nextThread = 1;
let nextTurn = 1;
let nextCall = 1;
let initialized = false;

function request(id, method, params) {
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ id, method, params });
  });
}

async function perform(threadId, turnId, text, requestId) {
  const ids = { threadId, turnId };
  const notify = (method, params) => send({ method, params: { ...ids, ...params } });
  const finish = (status, error = null) => send({
    method: 'turn/completed', params: { threadId, turn: { id: turnId, status, error, items: [] } },
  });
  async function dynamic(tool, args, id = 'call-' + nextCall++) {
    const reply = await request(id, 'item/tool/call', {
      ...ids, callId: String(id), namespace: null, tool, arguments: args,
    });
    if (tool === 'board_read' && !threads.get(threadId).member) {
      assert.equal(reply.success, false);
      assert.match(reply.contentItems[0].text, /active Swarm role/);
      trace({ ...ids, denied: tool });
      return null;
    }
    assert.equal(reply.success, true, JSON.stringify(reply));
    assert.equal(reply.contentItems.length, 1);
    assert.equal(reply.contentItems[0].type, 'inputText');
    const result = JSON.parse(reply.contentItems[0].text);
    trace({ tool, ...ids, result });
    return result;
  }
  try {
    if (process.env.MOCK_CODEX_HOST === '1') {
      // The Codex plugin supplies its own board schema and resumes on a new connection.
      const read = dynamic('board_read', { sinceSeq: 0 }, requestId);
      send({ id: requestId, result: { turn: { id: turnId, status: 'inProgress', items: [] } } });
      assert.ok(Array.isArray((await read).messages));
      const thread = threads.get(threadId);
      const noFast = process.env.MOCK_NO_FAST_62 && thread.model === 'gpt-6.2-astra';
      assert.equal(thread.serviceTier, noFast ? undefined : 'priority');
      const summary = 'finished ' + text;
      assert.ok((await dynamic('worker_report', { summary })).recorded);
      notify('item/completed', { item: { type: 'agentMessage', text: summary } });
      return finish('completed');
    }
    // Exercise distinct client/server request ID spaces before turn/start resolves.
    const read = dynamic('board_read', { since_seq: 0 }, requestId);
    if (requestId) send({ id: requestId, result: { turn: { id: turnId, status: 'inProgress', items: [] } } });
    const board = await read;
    if (board) assert.ok(Array.isArray(board.messages));
    if (text === 'async-active' || text === 'async-ended') {
      notify('item/completed', { item: { type: 'agentMessage', id: 'call_color', delivery: 'async',
        text: 'Which color?', questions: [{ title: 'Which color?', options: ['Blue', 'Red'] }] } });
      if (text === 'async-ended') finish('completed');
      return;
    }
    if (text.startsWith('<send_user_message_question_reply>')) {
      const id = JSON.stringify(['request_user_input_async', 'call_color', 0]);
      assert.deepEqual(JSON.parse(text.split('\n')[1]), [{ questionItemId: id, question: 'Which color?', answer: 'Blue' }]);
      notify('item/completed', { item: { type: 'userMessage', content: [{ type: 'text', text }] } });
      text = 'structured reply';
    }
    if (text === 'test-question') {
      const response = await request('input-one', 'item/tool/requestUserInput', {
        ...ids, itemId: 'input', isBlocking: true,
        questions: [{ id: 'choice', question: 'Which fixture?', options: [{ label: 'Blue' }] }],
      });
      assert.deepEqual(response, { answers: { choice: { answers: ['Blue'] } } });
      trace({ answered: true, ...ids });
    }
    if (board) assert.ok((await dynamic('worker_status', {})).workers.length);
    const writing = text === 'write';
    if (writing) fs.writeFileSync(path.join(threads.get(threadId).runtimeCwd, 'mock.txt'), 'mock change\n');
    const summary = 'finished ' + text.replaceAll('@', '');
    if (board) {
      const post = await dynamic('board_post', { text: '@coordinator ' + summary });
      assert.ok(post.seq > board.headSeq);
      const report = await dynamic('worker_report', {
        status: 'done', summary, verification: 'mock verified', files_changed: writing ? ['mock.txt'] : [], blockers: [],
      });
      assert.equal(report.reported, true);
      assert.ok(report.seq > post.seq);
    }
    notify('item/agentMessage/delta', { delta: summary });
    notify('item/completed', { item: { type: 'agentMessage', text: summary } });
    notify('thread/tokenUsage/updated', { tokenUsage: { total: { totalTokens: 42 } } });
    finish('completed');
  } catch (error) {
    finish('failed', { message: error.message });
  }
}

function handle({ id, method, params: p, error, result }) {
  if (!method) {
    const call = pending.get(id);
    assert.ok(call, 'unexpected server reply');
    pending.delete(id);
    if (error) call.reject(new Error(error.message));
    else call.resolve(result);
    return;
  }
  trace({ method, params: p });
  const reply = result => send({ id, result });
  if (method === 'initialize') {
    assert.equal(p.capabilities.experimentalApi, true);
    if (process.env.MOCK_HOLD_INITIALIZE) {
      process.on('SIGTERM', () => {});
      setTimeout(() => process.exit(1), 6000);
      trace({ holding: true });
      return;
    }
    return reply({ userAgent: process.env.MOCK_APP_VERSION || 'mock-codex', codexHome: process.env.CODEX_HOME });
  }
  if (method === 'initialized') {
    initialized = true;
    return;
  }
  assert.ok(initialized);
  if (method === 'config/read') return reply({ config: {
    model: 'gpt-6.3-astra', model_reasoning_effort: 'xhigh', service_tier: 'priority',
  } });
  if (method === 'model/list') return reply({ data: ['6.3', '6.2'].map(version => ({
    model: 'gpt-' + version + '-astra', displayName: 'GPT-' + version + '-Astra', isDefault: version === '6.3',
    defaultReasoningEffort: 'xhigh',
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', ...(version === '6.3' ? ['ultra'] : [])]
      .map(reasoningEffort => ({ reasoningEffort })),
    serviceTiers: process.env.MOCK_NO_FAST || (version === '6.2' && process.env.MOCK_NO_FAST_62)
      ? [] : [{ id: 'priority', name: 'Fast' }],
  })) });
  if (method === 'experimentalFeature/list') {
    return reply(p.cursor ? { data: [{ name: 'respect_system_proxy', enabled: true }] }
      : { data: [], nextCursor: 'page-2' });
  }
  if (method === 'project/list') {
    if (!process.env.MOCK_PROJECTS) return send({ id, error: { code: -32601, message: 'No project API' } });
    return reply(JSON.parse(process.env.MOCK_PROJECTS)[p.cursor || 'first']);
  }
  if (method === 'thread/list' || method === 'thread/read') {
    if (!process.env.MOCK_THREADS) return send({ id, error: { code: -32601, message: 'Metadata RPC unavailable' } });
    const { threads } = JSON.parse(fs.readFileSync(process.env.MOCK_THREADS, 'utf8'));
    if (method === 'thread/read') {
      assert.equal(p.includeTurns, false);
      return reply({ thread: threads.find(t => t.id === p.threadId) });
    }
    assert.equal(p.archived, false);
    assert.equal(p.currentAccountOnly, true);
    if (p.searchTerm === 'error') return send({ id, error: { code: -32602, message: 'Search rejected' } });
    const start = Number(p.cursor || 0);
    const data = threads.filter(t => [p.cwd].flat().includes(t.cwd) && (!p.searchTerm || t.name?.includes(p.searchTerm)));
    return reply({ data: data.slice(start, start + p.limit),
      nextCursor: start + p.limit < data.length ? String(start + p.limit) : null });
  }
  if (method === 'thread/items/list') return reply({ data: [
      { type: 'userMessage', content: [{ type: 'text', text: 'previous user input' }] },
      { type: 'agentMessage', text: 'previous assistant output <img>' },
      { type: 'userMessage', content: [{ type: 'text', text: '<send_user_message_question_reply>private answer' }] },
      { type: 'reasoning', text: 'not for chat' }, { type: 'commandExecution', command: 'hidden' },
    ].reverse().map(item => ({ turnId: 'old-turn', item })), nextCursor: null });
  if (method === 'thread/queue/list') return reply({ data: [], nextCursor: null });
  if (method === 'thread/queue/add') return reply({ queuedSubmission: { ...p, id: 'mock-queue-id' } });
  if (['thread/start', 'thread/fork', 'thread/resume'].includes(method)) {
    if (method === 'thread/start') {
      if (p.developerInstructions && p.dynamicTools?.length) {
        assert.deepEqual(p.dynamicTools.map(t => t.name).sort(), ['board_post', 'board_read', 'worker_report', 'worker_status']);
      }
      for (const t of p.dynamicTools ?? []) {
        assert.equal(t.type, 'function');
        assert.equal(t.inputSchema.type, 'object');
      }
      assert.equal(p.ephemeral, false);
    }
    if (method === 'thread/fork') assert.ok(threads.has(p.threadId));
    assert.ok(['gpt-6.3-astra', 'gpt-6.2-astra'].includes(p.model));
    assert.ok(['read-only', 'workspace-write', 'danger-full-access'].includes(p.sandbox));
    assert.equal(p.approvalPolicy, 'never');
    assert.ok(p.config.model_reasoning_effort);
    const threadId = method === 'thread/resume' ? p.threadId : 'thread-' + process.pid + '-' + nextThread++;
    threads.set(threadId, { ...p, member: process.env.MOCK_CODEX_HOST === '1' || !!p.developerInstructions?.startsWith('You are worker @') });
    return reply({ thread: { id: threadId, projectId: p.projectId }, model: p.model,
      serviceTier: p.serviceTier === null ? 'default' : 'priority', reasoningEffort: p.config.model_reasoning_effort });
  }
  const { threadId } = p;
  const thread = threads.get(threadId);
  assert.ok(thread);
  if (method === 'thread/metadata/update') {
    thread.projectId = p.projectId;
    return reply({ thread: { id: threadId, projectId: p.projectId } });
  }
  if (method === 'thread/inject_items') {
    assert.equal(p.items[0].role, 'developer');
    thread.member = p.items[0].content[0].text.startsWith('You are worker @');
    return reply({});
  }
  if (method === 'thread/archive') {
    threads.delete(threadId);
    return reply({});
  }
  if (method === 'turn/interrupt') {
    assert.equal(p.turnId, thread.active);
    reply({});
    return send({ method: 'turn/completed', params: { threadId, turn: { id: p.turnId, status: 'interrupted' } } });
  }
  if (method === 'turn/steer') {
    assert.equal(p.expectedTurnId, thread.active);
    reply({ turnId: thread.active });
    if (p.input[0].text === 'hold') return;
    if (p.input[0].text === 'finish without reading') {
      return send({ method: 'turn/completed', params: { threadId, turn: { id: thread.active, status: 'completed' } } });
    }
    return void perform(threadId, thread.active, p.input[0].text);
  }
  const turnId = 'turn-' + process.pid + '-' + nextTurn++;
  thread.active = turnId;
  const turn = { id: turnId, status: 'inProgress', items: [] };
  // Early notifications must be buffered until the turn ID is known.
  send({ method: 'turn/started', params: { threadId, turn } });
  if (method === 'review/start') {
    assert.equal(p.delivery, 'inline');
    assert.ok(['baseBranch', 'uncommittedChanges', 'commit'].includes(p.target.type));
    const review = 'Review found an issue.\nFull review comments:\n- [P1] Missing check — seed.txt:1\n  Restore the check.';
    send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'exitedReviewMode', review } } });
    send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } });
    return reply({ turn, reviewThreadId: threadId });
  }
  assert.equal(method, 'turn/start');
  assert.equal(p.cwd, thread.cwd);
  thread.runtimeCwd = p.environments?.[0].cwd ?? p.cwd;
  assert.equal(p.effort, thread.config.model_reasoning_effort);
  assert.equal(p.model, thread.model);
  assert.equal(p.input[0].type, 'text');
  assert.deepEqual(p.input[0].text_elements, []);
  assert.equal(p.sandboxPolicy.type, { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite',
    'danger-full-access': 'dangerFullAccess' }[thread.sandbox]);
  if (p.outputSchema) {
    if (p.outputSchema.required?.includes('findings')) {
      assert.deepEqual(p.outputSchema.required, ['summary', 'findings']);
      return reply({ turn: { ...turn, status: 'completed', items: [
        { type: 'agentMessage', text: JSON.stringify({ summary: 'Custom review', findings: [] }) },
      ] } });
    }
    assert.deepEqual(p.outputSchema.required, ['summary', 'approach', 'verification', 'filesChanged', 'caveats']);
    const text = p.input[0].text;
    if (text.includes('combine-hold')) return reply({ turn });
    if (text.includes('combine-fail')) {
      return reply({ turn: { ...turn, status: 'failed', error: { message: 'mock combine failure in ' + thread.runtimeCwd } } });
    }
    const filesChanged = [];
    if (text.includes('combine-write')) {
      fs.writeFileSync(path.join(thread.runtimeCwd, 'codex-solution.txt'), 'solution-from-codex\n');
      fs.writeFileSync(path.join(thread.runtimeCwd, 'seed.txt'), 'seed-modified-by-codex\n');
      filesChanged.push('codex-solution.txt', 'seed.txt');
    }
    const payload = {
      summary: 'Implemented combine task (' + text.slice(0, 40) + ')',
      approach: 'Direct modular implementation in ' + thread.runtimeCwd,
      verification: 'Ran checks in ' + thread.runtimeCwd + ' (thread ' + threadId + ')',
      filesChanged,
      caveats: 'None',
    };
    if (text.includes('combine-long')) payload.summary = 'a'.repeat(19784) + ' final citation';
    return reply({ turn: { ...turn, status: 'completed', items: [
      { type: 'agentMessage', text: JSON.stringify(payload) },
    ] } });
  }
  const text = p.input[0].text;
  if (text === 'hold') return reply({ turn });
  if (text === 'fail') return reply({ turn: { ...turn, status: 'failed', error: { message: 'mock failure' } } });
  void perform(threadId, turnId, text, id);
}

createInterface({ input: process.stdin }).on('line', line => handle(JSON.parse(line)));
