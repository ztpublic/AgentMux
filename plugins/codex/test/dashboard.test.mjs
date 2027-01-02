import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { SwarmController } from '../scripts/lib/controller.mjs';

const html = readFileSync(new URL('../ui/board.html', import.meta.url), 'utf8');
const script = new vm.Script(html.match(/<script>([\s\S]+?)<\/script>/)[1]);

// Evaluate the script shipped with the plugin, with a minimal DOM and controllable I/O.
function dashboard(overrides = {}) {
  const node = () => ({ value: '', append() {}, replaceChildren() {}, setAttribute() {}, showModal() {} });
  const elements = new Map([...html.matchAll(/ id="([^"]+)"/g)].map(([, id]) => [id, node()]));
  const page = {
    document: { getElementById: id => elements.get(id), querySelectorAll: () => [], createElement: node, documentElement: { style: {} } },
    URLSearchParams, Option: class {},
    window: {}, setInterval() {}, AbortSignal, fetch: () => new Promise(() => {}),
    ...overrides,
  };
  script.runInNewContext(page);
  return page;
}

function embedded() {
  const messages = [];
  const timers = new Set();
  const host = { postMessage: (message, target) => messages.push({ ...structuredClone(message), target }) };
  let listener, poll, fetches = 0;
  const page = dashboard({
    window: {
      parent: host, scrollTo() {},
      addEventListener: (_, fn) => { listener = fn; },
      removeEventListener: () => { listener = null; },
    },
    fetch: () => { fetches++; throw new Error('Frame attempted a network request'); },
    setTimeout(fn) { timers.add(fn); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    setInterval(fn) { poll = fn; return fn; },
    clearInterval() { poll = null; },
  });
  async function receive(message, source = host, origin = 'https://host.invalid') {
    listener?.({ data: { jsonrpc: '2.0', ...message }, source, origin });
    await new Promise(resolve => setImmediate(resolve));
  }
  return { page, messages, receive, timers, get poll() { return poll; }, get fetches() { return fetches; } };
}

test('embedded board initializes, routes by swarm and confines reads and writes to MCP tools', async () => {
  const frame = embedded();
  const { page, receive, messages } = frame;
  const init = messages.shift();
  assert.equal(init.method, 'ui/initialize');
  assert.deepEqual(init.params.appInfo, { name: 'agent-mux', version: '0.2.0' });
  assert.equal(init.params.protocolVersion, '2026-01-26');
  assert.deepEqual(init.params.appCapabilities.availableDisplayModes, ['fullscreen']);
  await receive({ id: init.id, result: {} }, {});
  assert.equal(messages.length, 0);
  await receive({ id: init.id, result: { hostContext: { theme: 'dark' } } });
  assert.equal(page.document.documentElement.style.colorScheme, 'dark');
  assert.equal(messages.shift().method, 'ui/notifications/initialized');
  const token = 'a'.repeat(48);
  const link = url => ({ method: 'ui/notifications/tool-result', params: { structuredContent: { url } } });
  await receive(link('https://other.invalid/' + token + '/'));
  await receive(link('http://127.0.0.1:1234/' + token + '/'), undefined, 'https://other.invalid');
  assert.equal(messages.length, 0);
  await receive(link('http://127.0.0.1:1234/' + token + '/#swarm=selected'));
  const snapshot = messages.shift();
  assert.equal(snapshot.target, 'https://host.invalid');
  assert.equal(snapshot.method, 'tools/call');
  assert.deepEqual(snapshot.params, { name: 'ui_board', arguments: { token, action: 'snapshot' } });
  const swarms = ['first', 'selected'].map(swarmId => ({ swarmId, workers: [], status: 'active' }));
  await receive({ id: snapshot.id, result: { structuredContent: { sessions: [], swarms } } });
  const board = messages.shift();
  assert.deepEqual(board.params.arguments, { token, action: 'board_read', args: { swarmId: 'selected', limit: 100, sinceSeq: 0 } });
  await receive({ id: board.id, result: { content: [{ type: 'text', text: '{"messages":[]}' }] } });
  const args = { swarmId: 'selected', text: '@dev test' };
  const posting = page.request('tool', { name: 'board_post', arguments: args });
  const post = messages.shift();
  assert.deepEqual(post.params, { name: 'ui_post', arguments: { token, action: 'board_post', args } });
  await receive({ id: post.id, result: { structuredContent: { delivered: ['dev'] } } });
  assert.deepEqual((await posting).delivered, ['dev']);
  frame.poll();
  assert.equal(messages.shift().params.arguments.action, 'snapshot');
  await receive({ id: 55, method: 'ui/resource-teardown' });
  assert.deepEqual(messages.shift().result, {});
  assert.equal(frame.poll, null);
  assert.equal(frame.timers.size, 0);
  assert.equal(frame.fetches, 0);
});

test('an embedded initialization timeout allows retry and ignores late replies', async () => {
  const frame = embedded();
  const { page, timers, receive, messages } = frame;
  const first = messages.shift();
  const timeout = [...timers][0];
  timers.delete(timeout);
  timeout();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(page.document.getElementById('failure').textContent, /timed out/);
  page.document.getElementById('refresh').onclick();
  const retry = messages.shift();
  assert.notEqual(retry.id, first.id);
  await receive({ id: first.id, result: {} });
  assert.equal(messages.length, 0);
  await receive({ id: retry.id, result: {} });
  assert.equal(messages.shift().method, 'ui/notifications/initialized');
  await receive({ id: 56, method: 'ui/resource-teardown' });
  assert.equal(timers.size, 0);
  assert.equal(frame.fetches, 0);
});

test('a single-session frame uses session_result for a worker when the board is outside its scope', async () => {
  const frame = embedded();
  const { page, receive, messages } = frame;
  await receive({ id: messages.shift().id, result: {} });
  assert.equal(messages.shift().method, 'ui/notifications/initialized');
  const token = 'b'.repeat(48);
  const text = JSON.stringify({ url: 'http://127.0.0.1:1234/' + token + '/' });
  await receive({ method: 'ui/notifications/tool-result', params: { content: [{ type: 'text', text }] } });
  const session = { threadId: 'thread', name: 'agent', swarmId: 'separate' };
  await receive({ id: messages.shift().id, result: { structuredContent: { sessions: [session], swarms: [] } } });
  page.inspect(session);
  const result = messages.shift();
  assert.deepEqual(result.params.arguments, { token, action: 'session_result', args: { threadId: 'thread' } });
  await receive({ id: result.id, result: { structuredContent: { result: 'Done' } } });
  await receive({ id: 57, method: 'ui/resource-teardown' });
  assert.equal(frame.fetches, 0);
});

test('groups isolated checkouts by their original project and preserves independent threads', () => {
  const { groupSessions } = dashboard();
  const sessions = [
    { workspace: '/code', threadId: 'first', title: 'Map dependencies' },
    { workspace: '/tmp/worktree', projectWorkspace: '/code', threadId: 'second', status: 'working' },
    { workspace: '/other', threadId: 'third' },
  ];
  const groups = groupSessions(sessions, '');
  assert.deepEqual([...groups.keys()], ['/code', '/other']);
  assert.deepEqual([...groups.get('/code')], sessions.slice(0, 2));
  assert.equal(groupSessions(sessions, 'WORKING').get('/code')[0].threadId, 'second');
  assert.equal(groupSessions(sessions, 'First').size, 1);
  assert.equal(groupSessions(sessions, 'absent').size, 0);
});

test('mention view counts each recipient once per post and points to the latest reference', () => {
  const { mentionEdges } = dashboard();
  const edges = mentionEdges([
    { seq: 1, from: 'writer', mentions: ['all', 'verifier'] },
    { seq: 2, from: '@writer', mentions: ['@verifier'] },
    { seq: 3, from: 'verifier', mentions: ['coordinator'] },
    { seq: 4, from: 'writer', text: 'Code example containing @verifier' },
  ], [{ name: 'writer' }, { name: 'verifier' }]);
  assert.deepEqual(structuredClone(edges), [
    { key: '@writer → @verifier', count: 2, seq: 2 },
    { key: '@verifier → @coordinator', count: 1, seq: 3 },
  ]);
});

test('a failed worker still exposes its captured logs for inspection', async () => {
  const page = dashboard();
  page.fetch = async () => Response.json({ threadId: 'failed', error: 'Exit 1', logTail: 'Build failed' });
  const result = await page.request('tool', { name: 'worker_result', arguments: { swarmId: 'team', name: 'build' } });
  assert.equal(result.logTail, 'Build failed');
  assert.equal(result.error, 'Exit 1');
});

test('API requests stay under the private link and never follow redirects', async () => {
  const page = dashboard();
  const calls = [];
  page.fetch = async (url, options) => {
    calls.push({ url, options });
    return Response.json({ error: 'Closed board' }, { status: 400 });
  };
  const body = { name: 'board_post', arguments: { swarmId: 'team', text: '<img src=x>' } };
  await assert.rejects(page.request('tool', body), /Closed board/);
  assert.equal(calls.length, 1);
  const [{ url, options }] = calls;
  assert.equal(url, 'api/tool');
  assert.equal(options.mode, 'same-origin');
  assert.equal(options.redirect, 'error');
  assert.equal(options.referrerPolicy, 'origin');
  assert.deepEqual(JSON.parse(options.body), body);
});

test('a dashboard link only permits same-origin posts to visible boards', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agentmux-dashboard-'));
  const controller = new SwarmController({ dataDir: dir });
  t.after(async () => {
    await controller.close();
    rmSync(dir, { recursive: true });
  });
  const team = hostConversationId => controller.swarmCreate({
    hostConversationId, workspace: dir, title: 'Team', goal: 'Test the board',
  }).swarmId;
  const visible = team('one');
  const hidden = team('two');
  const { url } = await controller.openBoard({ swarmId: visible });
  const { origin, hash } = new URL(url);
  assert.equal(hash, '#swarm=' + visible);
  assert.equal(await (await fetch(url)).text(), html);
  const snapshot = await (await fetch(new URL('api/snapshot', url))).json();
  assert.deepEqual(snapshot.swarms.map(s => s.swarmId), [visible]);
  const post = (swarmId, source) => fetch(new URL('api/tool', url), {
    method: 'POST', headers: { 'content-type': 'application/json', origin: source },
    body: JSON.stringify({ name: 'board_post', arguments: { swarmId, text: 'Update' } }),
  });
  assert.equal((await post(visible, 'https://other.invalid')).status, 403);
  assert.equal((await post(hidden, origin)).ok, false);
  assert.equal((await post(visible, origin)).ok, true);
  assert.equal(controller.boardRead({ swarmId: hidden }).headSeq, 0);
  assert.equal(controller.boardRead({ swarmId: visible }).headSeq, 1);
});
