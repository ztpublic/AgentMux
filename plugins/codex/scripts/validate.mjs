import assert from 'node:assert/strict';
import { inCodex } from '../test/codex-host.mjs';
import { TOOLS } from './lib/mcp-tools.mjs';

await inCodex(async ({ skills, server, call, home, hostConversationId }) => {
  const expected = ['mux-arena', 'mux-bot', 'mux-delegate', 'mux-review', 'mux-swarm'];
  assert.deepEqual(skills.map(s => s.name).sort(), expected.map(name => 'agent-mux:' + name));
  assert.deepEqual(Object.keys(server.tools).sort(), TOOLS.map(t => t.name).sort());
  const session = await call('session_create', { workspace: home, hostConversationId, mode: 'readonly', message: 'Validate AgentMux' });
  const { threadId } = session;
  const done = await call('session_wait', { threadId, timeoutSeconds: 10 });
  assert.equal(done.status, 'completed', done.error);
  assert.match((await call('session_result', { threadId })).result, /Mock response: [\s\S]*Validate AgentMux/);
  console.log('Codex discovered ' + skills.length + ' skills and ' + TOOLS.length + ' tools. Mock ACP round trip passed.');
});
