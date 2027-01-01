import assert from 'node:assert/strict';
import { inCodex } from '../test/codex-host.mjs';
import { TOOLS } from './lib/mcp-tools.mjs';

await inCodex(async ({ skills, server, call, home, hostConversationId }) => {
  const expected = ['mux:bot', 'mux:combine', 'mux:delegate', 'mux:review', 'mux:swarm'];
  assert.deepEqual(skills.map(s => s.name).sort(), expected);
  assert.deepEqual(Object.keys(server.tools).sort(), TOOLS.map(t => t.name).sort());
  const session = await call('session_create', { workspace: home, hostConversationId, mode: 'readonly', message: 'Validate AgentMux' });
  const { threadId } = session;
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
  console.log('Codex discovered ' + expected.map(name => '$' + name).join(', ') + ' and ' + TOOLS.length + ' tools. Mock ACP and Combine round trips passed.');
});
