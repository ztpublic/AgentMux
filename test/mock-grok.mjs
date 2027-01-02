#!/usr/bin/env node
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

assert.deepEqual(process.argv.slice(-3), ['agent', '--no-leader', 'stdio']);
assert.ok(process.argv.includes('--no-subagents'));
assert.ok(!process.argv.includes('--always-approve'));
const readonly = process.argv[process.argv.indexOf('--sandbox') + 1] === 'read-only';
const frames = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const send = msg => console.log(JSON.stringify({ jsonrpc: '2.0', ...msg }));
const next = async () => JSON.parse((await frames.next()).value);
let sessionId, resumed, board;
const update = (sessionUpdate, fields) => send({ method: 'session/update', params: { sessionId, update: { sessionUpdate, ...fields } } });
const chunk = text => update('agent_message_chunk', { content: { type: 'text', text } });
const configOptions = [
  { id: 'model', currentValue: 'grok-test', options: [{ value: 'grok-test' }] },
  { id: 'reasoning_effort', currentValue: 'low', options: [{ value: 'low' }, { value: 'xhigh' }] },
];
if (process.env.MOCK_EFFORTLESS) configOptions[0].options.push({ value: 'default' });
async function permission(toolCall, allowed) {
  send({ method: 'session/request_permission', id: 1, params: { sessionId, toolCall,
    options: ['allow_always', 'allow_once', 'reject_once'].map(kind => ({ kind, optionId: kind })) } });
  const { result } = await next();
  assert.equal(result.outcome.optionId, allowed ? 'allow_once' : 'reject_once');
}
for await (const line of frames) {
  const { id, method, params } = JSON.parse(line);
  const reply = result => send({ id, result });
  switch (method) {
    case 'initialize':
      send({ method: '_x.ai/settings/update', params: {} });
      reply({ protocolVersion: 1, authMethods: [{ id: 'cached_token' }], agentCapabilities: {
        sessionCapabilities: { resume: {}, ...(process.env.MOCK_HOLD_CLOSE && { close: {} }) },
      } });
      break;
    case 'session/close':
      assert.equal(params.sessionId, sessionId);
      writeFileSync(process.env.MOCK_TRACE, 'closing');
      break;
    case 'authenticate':
      assert.equal(params.methodId, 'cached_token');
      reply({});
      break;
    case 'session/new':
    case 'session/resume':
      assert.equal(params.cwd, process.cwd());
      resumed = method === 'session/resume';
      sessionId = resumed ? params.sessionId : randomUUID();
      assert.ok(sessionId);
      board = params.mcpServers.find(server => server.name === 'agent_mux_board');
      if (board) assert.ok(board.env.find(e => e.name === 'AGENT_MUX_WORKER_TOKEN').value);
      reply(resumed ? { configOptions } : { sessionId, configOptions });
      break;
    case 'session/set_config_option':
      assert.equal(typeof params.value, 'string');
      configOptions.find(o => o.id === params.configId).currentValue = params.value;
      if (params.configId === 'model' && params.value === 'default') configOptions.pop();
      reply({ configOptions });
      break;
    case 'session/set_mode':
      assert.equal(params.modeId, readonly ? 'ask' : 'default');
      reply({});
      break;
    case 'session/prompt': {
      const task = params.prompt[0].text;
      if (task.includes('groktest-hold')) break;
      if (task.includes('groktest-fail')) {
        send({ id, error: { code: -32000, message: 'Grok offline' } });
        break;
      }
      assert.equal(params.sessionId, sessionId);
      chunk('progress only');
      const mcp = tool_name => ({ title: tool_name, rawInput: { variant: 'MCPTool', tool_name }, _meta: { 'x.ai/tool': { name: 'use_tool' } } });
      const edit = file_path => ({ kind: 'edit', rawInput: { file_path }, _meta: { 'x.ai/tool': { namespace: 'grok_build' } } });
      await permission(mcp('agent_mux_board__board_post'), !!board);
      await permission(mcp('other__board_post'), false);
      await permission(mcp('agent_mux_board__session_create'), false);
      await permission(edit('change.txt'), !readonly);
      await permission(edit('../outside.txt'), false);
      await permission({ kind: 'execute', title: 'agent_mux_board__board_post' }, false);
      update('tool_call_update', { status: 'completed' });
      if (!readonly) writeFileSync('change.txt', 'grok\n');
      chunk(JSON.stringify({ summary: resumed ? 'resumed' : 'grok answer', findings: [] }));
      reply({ stopReason: 'end_turn' });
      break;
    }
    case 'session/cancel': process.exit(0);
    default: throw new Error('Unexpected ' + method);
  }
}
