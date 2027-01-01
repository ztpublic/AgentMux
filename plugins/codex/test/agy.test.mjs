import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAgent, listConversations, readConversation } from '../scripts/lib/agy.mjs';

process.env.AGENT_MUX_BIN = fileURLToPath(new URL('./mock-agy.mjs', import.meta.url));
delete process.env.AGENT_MUX_MODEL;
delete process.env.AGENT_MUX_DEFAULT_EFFORT;
const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), 'agent-mux-acp-')));
after(() => rmSync(workspace, { force: true, recursive: true }));

test('streams safe updates, returns final text, resumes a session and forks a distinct ID', async () => {
  const events = [];
  let id;
  const result = await runAgent({
    workspace, message: 'Hi', onThreadId: value => { id = value; }, onEvent: event => events.push(event),
  });
  assert.ok(id);
  assert.equal(result.threadId, id);
  assert.equal(result.text, 'Mock response: Hi');
  assert.deepEqual(result.usage, { inputTokens: 10, outputTokens: 5, totalTokens: 15 });
  assert.deepEqual(events.map(e => e.type), ['text', 'usage', 'text', 'text']);
  const resume = await runAgent({ workspace, threadId: id, message: 'MOCK_EDIT', mode: 'readonly' });
  assert.equal(resume.threadId, id);
  const changed = path.join(workspace, 'mock-agent.txt');
  assert.equal(existsSync(changed), false);
  const fork = await runAgent({ workspace, forkFrom: id, message: 'MOCK_EDIT', mode: 'worktree' });
  assert.notEqual(fork.threadId, id);
  assert.equal(readFileSync(changed, 'utf8'), 'mock change\n');
});

test('selects actual agy model IDs and fails on unsupported combinations', async () => {
  for (const [opts, expected] of [
    [{ effort: 'low' }, 'gemini-4-neon-low'],
    [{ model: 'gemini-4-neon-xhigh' }, 'gemini-4-neon-xhigh'],
    [{ model: 'gemini-4-carbon', effort: 'high' }, 'gemini-4-carbon-high'],
  ]) {
    const result = await runAgent({ workspace, message: 'MOCK_MODEL', ...opts });
    assert.equal(result.text, 'Mock response: ' + expected);
    assert.equal(result.model, expected);
  }
  await assert.rejects(runAgent({ workspace, message: 'test', model: 'typo' }), /Unknown agy model/);
  await assert.rejects(runAgent({ workspace, message: 'test', effort: 'max' }), /Unsupported agy model/);
});

test('denies commands, unscoped MCP calls, and all permission escalation', async () => {
  for (const enabled of [false, true]) {
    const events = [];
    const result = await runAgent({
      workspace, message: 'MOCK_PERMISSIONS', onEvent: event => events.push(event),
      mcpServers: enabled ? [{ name: 'agent_mux_board', command: 'node', args: [], env: [] }] : [],
    });
    assert.equal(result.text, 'Permissions OK');
    assert.deepEqual(events.filter(e => e.type === 'permission').map(e => e.status),
      ['denied', 'denied', 'denied', 'denied', enabled ? 'allowed' : 'denied']);
  }
});

test('aborts an in-flight prompt and refuses a pre-aborted signal', async () => {
  const ac = new AbortController();
  const options = { workspace, threadId: 'example', message: 'MOCK_WAIT_RECORD_CANCEL', mode: 'worktree',
    onEvent: () => ac.abort(), signal: ac.signal };
  await assert.rejects(runAgent(options), { name: 'AbortError' });
  assert.equal(readFileSync(path.join(workspace, 'mock-cancel.txt'), 'utf8'), 'example');
  await assert.rejects(runAgent(options), { name: 'AbortError' });
});

test('does not count a failed, partial or empty prompt as a completed answer', async () => {
  for (const [message, error] of [
    ['MOCK_CRASH', /agy acp exited/], ['MOCK_MAX', /max_tokens/],
    ['MOCK_ERROR', /RPC error/], ['MOCK_EMPTY', /Failed tool: write_file/],
  ]) await assert.rejects(runAgent({ workspace, message }), error);
});

test('discovery is project scoped and history combines chunks without exposing tool data', async () => {
  const { sessions, nextCursor } = await listConversations({ workspace });
  assert.equal(nextCursor, 'next');
  assert.deepEqual(sessions.map(s => s.threadId), ['known']);
  const result = await readConversation({ workspace, threadId: 'known' });
  assert.deepEqual(result.messages, [
    { role: 'user', text: 'Q1' }, { role: 'user', text: 'Q2' }, { role: 'assistant', text: 'Answer' },
  ]);
});
