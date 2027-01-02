import assert from 'node:assert/strict';
import { inCodex } from '../test/codex-host.mjs';
import { BOARD_MIME, BOARD_URI, TOOLS } from './lib/mcp-tools.mjs';

await inCodex(async ({ skills, server, call, readResource, home, hostConversationId }) => {
  const expected = ['mux:bot', 'mux:combine', 'mux:delegate', 'mux:review', 'mux:swarm'];
  assert.deepEqual(skills.map(s => s.name).sort(), expected);
  assert.deepEqual(Object.keys(server.tools).sort(), TOOLS.map(t => t.name).sort());
  assert.equal(server.tools.open_board._meta.ui.resourceUri, BOARD_URI);
  assert.ok(server.resources.some(r => r.uri === BOARD_URI && r.mimeType === BOARD_MIME));
  const { contents: [app] } = await readResource(BOARD_URI);
  assert.equal(app._meta['openai/ui'].preferredDisplayMode, 'fullscreen');
  assert.match(app.text, /ui\/initialize/);
  const session = await call('session_create', { workspace: home, hostConversationId, mode: 'readonly', message: 'Validate AgentMux' });
  const { threadId } = session;
  const { url } = await call('open_board', { hostConversationId });
  const token = new URL(url).pathname.split('/')[1];
  const { sessions } = await call('ui_board', { token, action: 'snapshot' });
  assert.deepEqual(sessions.map(s => s.threadId), [threadId]);
  assert.equal(await (await fetch(url)).text(), app.text);
  const done = await call('session_wait', { threadId, timeoutSeconds: 10 });
  assert.equal(done.status, 'completed', done.error);
  assert.match((await call('session_result', { threadId })).result, /Mock response: [\s\S]*Validate AgentMux/);
  const { combineId, nativeToken: combineToken } = await call('combine_start', {
    workspace: home, hostConversationId, task: 'Validate both Combine reports.', mode: 'readonly',
  });
  const summary = 'a'.repeat(19784) + ' final reference';
  await call('combine_submit', { combineId, token: combineToken, summary });
  const { results } = await call('combine_wait', { combineId });
  assert.equal(results.codex.report.summary, summary);
  assert.match(results.antigravity.report.summary, /Validate both Combine reports/);
  assert.equal((await call('combine_cleanup', { combineId })).cleaned, true);
  console.log('Codex discovered ' + expected.map(name => '$' + name).join(', ') + ' and ' + TOOLS.length + ' tools. Board app, browser view and mock ACP and Combine round trips passed.');
});
