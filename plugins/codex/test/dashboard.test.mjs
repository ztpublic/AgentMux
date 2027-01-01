import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { SwarmController } from '../scripts/lib/controller.mjs';

const html = readFileSync(new URL('../ui/board.html', import.meta.url), 'utf8');
const script = new vm.Script(html.match(/<script>([\s\S]+?)<\/script>/)[1]);

// Load the shipped script without a browser or service. Leave initial polling pending.
function dashboard() {
  const elements = new Map([...html.matchAll(/ id="([^"]+)"/g)].map(([, id]) => [id, {}]));
  const page = {
    document: { getElementById: id => elements.get(id), querySelectorAll: () => [] },
    window: {}, setInterval() {}, AbortSignal, fetch: () => new Promise(() => {}),
  };
  script.runInNewContext(page);
  return page;
}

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
  t.after(() => {
    controller.close();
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
