#!/usr/bin/env node
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

assert.deepEqual(process.argv.slice(2), ['acp', '--stdio', '--sandbox', '--include-default-customizations=false']);
let sessionId, mode, model, promptId, board, recordCancel;
const send = frame => console.log(JSON.stringify({ jsonrpc: '2.0', ...frame }));
const answer = (id, result = {}) => send({ id, result });
const update = (sessionUpdate, fields) => send({ method: 'session/update', params: { sessionId, update: { sessionUpdate, ...fields } } });
const chunk = (text, messageId = 'last') => update('agent_message_chunk', { messageId, content: { type: 'text', text } });
const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
let pendingPermission;

function nextPermission() {
  const [name, rawInput, expected] = pendingPermission.shift();
  if (!name) {
    chunk('Permissions OK');
    answer(promptId, { stopReason: 'end_turn' });
    return;
  }
  pendingPermission.expected = expected;
  send({
    method: 'session/request_permission', id: promptId, params: {
      sessionId, toolCall: { name, rawInput },
      options: [
        { kind: 'allow_always', optionId: 'always' }, { kind: 'allow_once', optionId: 'y' },
        { kind: 'reject_once', optionId: 'n' },
      ],
    },
  });
}

for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params, result } = JSON.parse(line);
  if (!method) {
    assert.equal(id, promptId);
    assert.equal(result.outcome.optionId, pendingPermission.expected);
    nextPermission();
    continue;
  }
  switch (method) {
    case 'initialize': answer(id, { protocolVersion: 1,
      ...(process.env.MOCK_HOLD_CLOSE && { agentCapabilities: { sessionCapabilities: { close: {} } } }),
    }); break;
    case 'session/close':
      assert.equal(params.sessionId, sessionId);
      writeFileSync(process.env.MOCK_TRACE, 'closing');
      break;
    case 'session/list':
      answer(id, {
        sessions: [
          { sessionId: 'known', cwd: params.cwd, title: 'Sample project', updatedAt: '2026-06-01T00:00:01Z' },
          { sessionId: 'other', cwd: '/elsewhere', title: 'Another project' },
        ], nextCursor: 'next',
      });
      break;
    case 'session/load':
      sessionId = params.sessionId;
      update('user_message_chunk', { content: { type: 'text', text: 'Q1' } });
      update('agent_thought_chunk', { content: { type: 'text', text: 'skipped' } });
      update('user_message_chunk', { content: { type: 'text', text: 'Q2' } });
      chunk('Ans');
      chunk('wer');
      answer(id, { sessionId });
      break;
    case 'session/new':
    case 'session/resume':
    case 'session/fork':
      assert.equal(params.cwd, process.cwd());
      if (method !== 'session/new') assert.ok(params.sessionId);
      board = params.mcpServers.some(s => s.name === 'agent_mux_board');
      sessionId = method === 'session/resume' ? params.sessionId : randomUUID();
      model = 'gemini-4-neon-high';
      answer(id, {
        sessionId,
        models: {
          currentModelId: model,
          availableModels: ['gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-4-neon-low', 'gemini-4-carbon-high',
            ...(process.env.MOCK_EFFORTLESS ? ['gemini-pro-orchestrator-neon'] : [])].map(modelId => ({ modelId })),
        },
        configOptions: [{ category: 'thought_level', currentValue: 'high' }],
      });
      break;
    case 'session/set_mode': mode = params.modeId; answer(id); break;
    case 'session/set_model': model = params.modelId; answer(id); break;
    case 'session/prompt': {
      promptId = id;
      assert.equal(params.sessionId, sessionId);
      assert.ok(['default', 'accept-edits'].includes(mode));
      const text = params.prompt[0].text;
      if (text.includes('MOCK_WAIT')) {
        recordCancel = text === 'MOCK_WAIT_RECORD_CANCEL' && mode === 'accept-edits';
        update('tool_call', { name: 'wait', status: 'in_progress' });
        break;
      }
      if (text.includes('MOCK_EDIT') && mode === 'accept-edits') writeFileSync('mock-agent.txt', 'mock change\n');
      if (text === 'MOCK_CRASH') process.exit(3);
      if (text === 'MOCK_ERROR') { send({ id, error: { code: -32000, message: 'RPC error' } }); break; }
      if (text === 'MOCK_PERMISSIONS') {
        pendingPermission = [
          ['run_command', {}, 'n'], ['write_file', {}, 'n'],
          ['call_mcp_tool', { ServerName: 'other', ToolName: 'board_post' }, 'n'],
          ['call_mcp_tool', { ServerName: 'agent_mux_board', ToolName: 'not_a_board_tool' }, 'n'],
          ['call_mcp_tool', { ServerName: 'agent_mux_board', ToolName: 'board_post' }, board ? 'y' : 'n'],
          [],
        ];
        nextPermission();
        break;
      }
      if (text === 'MOCK_EMPTY') update('tool_call_update', { name: 'write_file', status: 'failed' });
      else {
        chunk('Progress', 'progress');
        update('agent_thought_chunk', { content: { type: 'text', text: 'skipped' } });
        update('usage_update', { _meta: { antigravity: { turnUsage: usage } } });
        chunk('Mock response: ');
        chunk(text === 'MOCK_MODEL' ? model : text);
      }
      answer(id, { stopReason: text === 'MOCK_MAX' ? 'max_tokens' : 'end_turn', usage });
      break;
    }
    case 'session/cancel':
      assert.equal(params.sessionId, sessionId);
      if (recordCancel) writeFileSync('mock-cancel.txt', sessionId);
      answer(promptId, { stopReason: 'cancelled' });
      break;
    default: assert.fail('Unknown ACP request ' + method);
  }
}
