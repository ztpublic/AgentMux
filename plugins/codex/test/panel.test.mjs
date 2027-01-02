import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DaemonClient } from '../scripts/lib/daemon-client.mjs';

const mime = 'text/html;profile=mcp-app';
const apps = { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: [mime] } } };

async function connect(t, capabilities, worker = false) {
  const workspace = mkdtempSync(join(tmpdir(), 'mux-panel-'));
  const dataDir = join(workspace, 'state');
  const server = fileURLToPath(new URL('../scripts/mcp-server.mjs', import.meta.url));
  const child = spawn(process.execPath, [server, ...(worker ? ['--worker'] : [])], {
    cwd: workspace, stdio: ['pipe', 'pipe', 'inherit'],
    env: {
      PATH: process.env.PATH, HOME: workspace, CODEX_HOME: join(workspace, '.codex'),
      AGENT_MUX_BIN: fileURLToPath(new URL('./mock-agy.mjs', import.meta.url)),
      AGENT_MUX_CODEX_BIN: fileURLToPath(new URL('../../antigravity/test/mock-codex.mjs', import.meta.url)),
      AGENT_MUX_GROK_BIN: fileURLToPath(new URL('../../../test/mock-grok.mjs', import.meta.url)),
      MOCK_TRACE: join(workspace, 'trace'),
      AGENT_MUX_DATA_DIR: dataDir, ...(worker && { AGENT_MUX_WORKER_TOKEN: 'test-only' }),
    },
  });
  const closed = once(child, 'close');
  t.after(async () => {
    child.stdin.end();
    await closed;
    const daemon = new DaemonClient({ dataDir });
    try {
      if (existsSync(daemon.socketPath)) assert.ok((await daemon.call('drainIfIdle')).draining);
    } finally {
      daemon.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let seq = 0;
  const write = frame => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  async function rpc(method, params = {}) {
    write({ id: ++seq, method, params });
    const reply = JSON.parse((await replies.next()).value);
    assert.equal(reply.id, seq);
    if (reply.error) throw Object.assign(new Error(reply.error.message), { code: reply.error.code });
    return reply.result;
  }
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities, clientInfo: { name: 'panel-test', version: '1' } });
  write({ method: 'notifications/initialized' });
  async function tool(name, args = {}) {
    const result = await rpc('tools/call', { name, arguments: args });
    if (result.isError) throw new Error(result.structuredContent.error);
    return result.structuredContent;
  }
  return { workspace, init, rpc, tool };
}

test('open_board advertises a fullscreen thread app backed by the shipped HTML resource', async t => {
  const { rpc, init } = await connect(t, apps);
  assert.ok(init.capabilities.resources);
  const { tools } = await rpc('tools/list');
  const board = tools.find(item => item.name === 'open_board');
  const { resources } = await rpc('resources/list');
  const resource = resources.find(item => item.uri === board._meta.ui.resourceUri);
  assert.equal(resource.mimeType, mime);
  assert.deepEqual(board._meta['openai/ui'].entrypoints, [{ type: 'thread' }]);
  for (const name of ['ui_board', 'ui_post', 'ui_settings']) {
    const action = tools.find(item => item.name === name);
    assert.deepEqual(action._meta.ui.visibility, ['app']);
    assert.equal(action.annotations.readOnlyHint, name === 'ui_board');
  }
  const { contents: [html] } = await rpc('resources/read', { uri: resource.uri });
  assert.equal(html.uri, resource.uri);
  assert.equal(html.mimeType, mime);
  assert.equal(html._meta['openai/ui'].preferredDisplayMode, 'fullscreen');
  assert.equal(html.text, readFileSync(new URL('../ui/board.html', import.meta.url), 'utf8'));
  await assert.rejects(rpc('resources/read', { uri: 'ui://agent-mux/missing.html' }), { code: -32002 });
});

test('the worker MCP server does not expose the app or its tools', async t => {
  const { init, rpc, tool } = await connect(t, apps, true);
  assert.equal(init.capabilities.resources, undefined);
  const { tools } = await rpc('tools/list');
  assert.ok(tools.some(item => item.name === 'board_read'));
  for (const name of ['open_board', 'ui_board', 'ui_post', 'ui_settings']) {
    assert.ok(!tools.some(item => item.name === name));
    await assert.rejects(tool(name), /Unknown tool/);
  }
  await assert.rejects(rpc('resources/list'), { code: -32601 });
  await assert.rejects(rpc('resources/read', { uri: 'ui://agent-mux/board.html' }), { code: -32601 });
});

test('open_board falls back to the browser without MCP Apps support', async t => {
  for (const caps of [{}, { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html'] } } }]) {
    const { tool } = await connect(t, caps);
    const link = await tool('open_board');
    assert.equal(link.presentation, 'in-app-browser');
    assert.equal(new URL(link.url).hostname, '127.0.0.1');
  }
});

test('app actions enforce the conversation scope and separate reads from posting', async t => {
  const { workspace, tool } = await connect(t, apps);
  async function team(hostConversationId) {
    const { swarmId } = await tool('swarm_create', { workspace, hostConversationId, title: 'Team', goal: 'Check scope' });
    const { threadId } = await tool('worker_spawn', { swarmId, name: 'reader', mode: 'readonly', brief: 'Test ' + hostConversationId });
    const turn = await tool('session_wait', { threadId, timeoutSeconds: 5 });
    assert.equal(turn.status, 'completed', turn.error);
    return { swarmId, threadId };
  }
  const { swarmId, threadId } = await team('visible');
  const hidden = await team('hidden');
  await assert.rejects(tool('open_board', { hostConversationId: '' }), /empty/);
  await assert.rejects(tool('open_board', { hostConversationId: 'hidden', threadId }), /Unknown session/);
  const single = await tool('open_board', { threadId });
  const singleToken = new URL(single.url).pathname.split('/')[1];
  const one = await tool('ui_board', { token: singleToken, action: 'snapshot' });
  assert.deepEqual(one.sessions.map(session => session.threadId), [threadId]);
  assert.deepEqual(one.swarms, []);
  await assert.rejects(tool('ui_board', { token: singleToken, action: 'board_read', args: { swarmId } }), /Unknown swarm/);
  const link = await tool('open_board', { swarmId });
  assert.equal(link.presentation, 'mcp-app');
  const token = new URL(link.url).pathname.split('/')[1];
  const read = (action, args) => tool('ui_board', { token, action, args });
  const post = swarmId => tool('ui_post', { token, action: 'board_post', args: { swarmId, text: 'Update' } });
  const snapshot = await read('snapshot');
  assert.deepEqual(snapshot.swarms.map(s => s.swarmId), [swarmId]);
  assert.deepEqual(snapshot.sessions.map(s => s.threadId), [threadId]);
  assert.match((await read('session_result', { threadId })).result, /Test visible/);
  assert.equal((await read('session_history', { threadId })).messages[0].text, 'Test visible');
  assert.equal((await read('worker_result', { swarmId, name: 'reader' })).threadId, threadId);
  await assert.rejects(tool('ui_board', { token: '0'.repeat(48), action: 'snapshot' }), /expired board link/);
  await assert.rejects(read('board_post', { swarmId, text: 'Disallowed' }), /Invalid argument: action/);
  await assert.rejects(read('board_read', null), /Invalid argument: args/);
  await assert.rejects(read('board_read', { swarmId, unexpected: true }), /Unexpected argument/);
  await assert.rejects(tool('ui_post', { token, action: 'snapshot' }), /Invalid argument: action/);
  await assert.rejects(read('board_read', { swarmId: hidden.swarmId }), /Unknown swarm/);
  await assert.rejects(read('worker_result', { swarmId: hidden.swarmId, name: 'reader' }), /Unknown swarm/);
  for (const action of ['session_result', 'session_history']) {
    await assert.rejects(read(action, { threadId: hidden.threadId }), /Unknown session/);
  }
  await assert.rejects(post(hidden.swarmId), /Unknown swarm/);
  assert.equal((await tool('board_read', { swarmId: hidden.swarmId })).headSeq, 0);
  await post(swarmId);
  assert.deepEqual((await read('board_read', { swarmId })).messages.map(m => m.text), ['Update']);
});

test('ui_settings persists live model and thinking effort choices across panels', async t => {
  const { tool, workspace } = await connect(t, apps);
  const panel = async () => {
    const { url } = await tool('open_board');
    const token = new URL(url).pathname.split('/')[1];
    return args => tool('ui_settings', { token, args });
  };
  const first = await panel();
  const initial = await first({ action: 'read', refresh: true });
  const patch = {
    codex: { model: 'gpt-6.2-astra', effort: 'low' },
    antigravity: { model: 'gemini-4-neon', effort: 'xhigh' },
    grok: { model: 'grok-test', effort: 'xhigh' },
  };
  const saved = await first({ action: 'update', token: initial.token, expectedRevision: initial.revision, patch });
  assert.deepEqual(JSON.parse(readFileSync(saved.filePath, 'utf8')).settings, patch);
  const second = await panel();
  const reopened = await second({ action: 'read' });
  for (const [id, choice] of Object.entries(patch)) {
    for (const [field, expected] of Object.entries(choice)) {
      const info = reopened.effective[id + '.' + field];
      assert.equal(info.value, expected);
      assert.equal(info.source, 'plugin');
      assert.ok(info.options.some(o => o.value === expected));
    }
  }
  const { threadId } = await tool('session_create', { message: 'Check', workspace, mode: 'readonly', hostConversationId: 'settings' });
  const turn = await tool('session_wait', { threadId, timeoutSeconds: 5 });
  assert.equal(turn.status, 'completed', turn.error);
  const session = await tool('session_result', { threadId });
  assert.equal(session.model, 'gemini-4-neon-xhigh');
  assert.equal(session.effort, 'xhigh');
  const changed = await second({ action: 'update', token: reopened.token, expectedRevision: reopened.revision,
    patch: { antigravity: { model: 'gemini-4-carbon' } } });
  assert.equal(changed.values.antigravity.effort, null);
});

test('settings persist across panels, require current revisions and reject shared browser links', async t => {
  const { tool } = await connect(t, apps);
  const { url } = await tool('open_board', { hostConversationId: 'visible' });
  const token = new URL(url).pathname.split('/')[1];
  const settings = args => tool('ui_settings', { token, args });
  const initial = await settings({ action: 'read' });
  assert.equal(initial.values.providers.swarm, 'antigravity');
  assert.deepEqual(initial.values.providers.combine, ['codex', 'antigravity']);
  const providers = { swarm: 'grok', combine: ['codex', 'antigravity', 'grok'] };
  const patch = { providers, codex: { fastMode: true } };
  const save = { action: 'update', token: initial.token, expectedRevision: initial.revision, patch };
  await assert.rejects(settings({ ...save, token: 'wrong' }), /Refresh settings/);
  const changed = await settings(save);
  assert.deepEqual(changed.values.providers.combine, providers.combine);
  await assert.rejects(settings(save), /REVISION_CONFLICT/);
  const read = link => fetch(new URL('api/tool', link), {
    method: 'POST', headers: { origin: new URL(link).origin, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'settings', arguments: { action: 'read' } }),
  }).then(r => r.json());
  assert.match((await read(url)).error, /global board/);
  const global = await tool('open_board');
  assert.deepEqual((await read(global.url)).values, changed.values);
  const reset = await settings({ action: 'reset', section: 'providers', token: changed.token, expectedRevision: changed.revision });
  assert.deepEqual(reset.values.providers, initial.values.providers);
  assert.equal(reset.values.codex.fastMode, true);
});
