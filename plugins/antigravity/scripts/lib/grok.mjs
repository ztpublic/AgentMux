import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { withAcp } from './acp-client.mjs';

function binary() {
  if (process.env.AGENT_MUX_GROK_BIN) return process.env.AGENT_MUX_GROK_BIN;
  for (const dir of [...(process.env.PATH ?? '').split(path.delimiter), path.join(homedir(), '.local/bin'), path.join(homedir(), '.grok/bin')]) {
    if (!path.isAbsolute(dir)) continue;
    const bin = path.join(dir, 'grok');
    try { accessSync(bin, constants.X_OK); return bin; } catch {}
  }
  throw new Error('Install Grok CLI and run grok login, or set AGENT_MUX_GROK_BIN.');
}

function launch(cwd, mode) {
  const profile = mode === 'readonly' ? 'read-only' : 'workspace';
  return spawn(binary(), ['--no-auto-update', '--sandbox', profile, '--no-memory', '--no-subagents',
    '--disable-web-search', '--deny', 'Bash', 'agent', '--no-leader', 'stdio'], { cwd, stdio: 'pipe' });
}

const tools = new Set(['workspace_search', 'board_post', 'board_read', 'worker_report', 'worker_status', 'worker_question']);

function approvals(cwd, mode) {
  return ({ sessionId, toolCall: tool, options }, expected, board, emit) => {
    const meta = tool?._meta?.['x.ai/tool'];
    const mcp = tool?.rawInput?.variant === 'MCPTool';
    const name = mcp ? tool.rawInput.tool_name : meta?.name ?? tool?.name ?? '';
    const match = /^(?:mcp__)?agent_mux_board__(\w+)$/.exec(name);
    const scoped = board && mcp && match && tools.has(match[1]);
    // Grok's workspace profile enforces the filesystem boundary. Only approve
    // native editing of identified in-tree files, never a terminal or a grant.
    const paths = [tool?.rawInput?.file_path, meta?.input?.path, ...(tool?.locations || []).map(l => l.path)]
      .filter(p => p != null);
    const edit = mode !== 'readonly' && tool?.kind === 'edit' && meta?.namespace === 'grok_build' &&
      paths.length && paths.every(p => typeof p === 'string' && path.resolve(cwd, p).startsWith(cwd + path.sep));
    const allow = expected && sessionId === expected && (scoped || edit);
    const option = options?.find(o => o.kind === (allow ? 'allow_once' : 'reject_once'));
    emit({ type: 'permission', name, status: allow && option ? 'allowed' : 'denied' });
    return { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } };
  };
}

async function authenticate(call, init) {
  if (!init.authMethods?.some(m => m.id === 'cached_token')) throw new Error('Sign in with grok login first.');
  await call('authenticate', { methodId: 'cached_token', _meta: { headless: true } });
}

export async function inspectCatalog({ workspace = tmpdir(), signal } = {}) {
  const mode = 'readonly';
  return withAcp({ workspace, signal, mode, launch, permission: approvals(workspace, mode), label: 'grok' }, async ({ cwd, call }, init) => {
    await authenticate(call, init);
    const opened = await call('session/new', { cwd, mcpServers: [] });
    if (!signal?.aborted && init.agentCapabilities?.sessionCapabilities?.close) {
      try { await call('session/close', { sessionId: opened.sessionId }); } catch { signal?.throwIfAborted(); }
    }
    signal?.throwIfAborted();
    return opened;
  });
}

export async function runAgent(options) {
  const { workspace, threadId, forkFrom, message, mode = 'readonly', onThreadId, onEvent = () => {},
    mcpServers = [], model = process.env.AGENT_MUX_GROK_MODEL, effort = process.env.AGENT_MUX_GROK_EFFORT } = options;
  if (forkFrom) throw new Error('Grok sessions cannot be forked. Start a new worker.');
  if (!message?.trim() || !['readonly', 'worktree', 'shared'].includes(mode)) throw new Error('Invalid Grok assignment.');
  return withAcp({ ...options, launch, permission: approvals(workspace, mode), label: 'grok' }, async (client, init) => {
    const { call, cwd } = client;
    await authenticate(call, init);
    if (threadId && !init.agentCapabilities?.sessionCapabilities?.resume) throw new Error('Grok CLI cannot resume sessions.');
    const opened = await call(threadId ? 'session/resume' : 'session/new', { sessionId: threadId, cwd, mcpServers });
    const sessionId = opened.sessionId ?? threadId;
    if (!sessionId || (threadId && sessionId !== threadId)) throw new Error('Grok returned an unexpected session ID.');
    client.sessionId = sessionId;
    await onThreadId?.(sessionId);
    let config = opened.configOptions || [];
    for (const [configId, value] of [['model', model], ['reasoning_effort', effort]]) {
      if (!value) continue;
      const field = config.find(o => o.id === configId);
      if (!field?.options?.some(o => o.value === value)) throw new Error('Unsupported Grok ' + configId + ': ' + value);
      if (field.currentValue !== value) {
        const change = await call('session/set_config_option', { sessionId, configId, value });
        config = change.configOptions;
        if (config.find(o => o.id === configId)?.currentValue !== value) throw new Error('Grok rejected ' + configId);
      }
    }
    await call('session/set_mode', { sessionId, modeId: mode === 'readonly' ? 'ask' : 'default' });
    client.boardEnabled = mcpServers.some(server => server.name === 'agent_mux_board');
    let text = '', lastId, afterTool = false;
    client.onUpdate = update => {
      const { sessionUpdate, messageId, content, status, name, title } = update;
      if (sessionUpdate === 'agent_message_chunk' && content?.type === 'text') {
        if (afterTool || (messageId && messageId !== lastId)) text = '';
        afterTool = false;
        lastId = messageId;
        text += content.text;
        onEvent({ type: 'text', text: content.text });
      } else if (sessionUpdate === 'tool_call' || sessionUpdate === 'tool_call_update') {
        afterTool = true;
        onEvent({ type: 'tool', name: name || title || update.kind, status });
      }
    };
    const result = await call('session/prompt', { sessionId, prompt: [{ type: 'text', text: message }] });
    if (result.stopReason !== 'end_turn') throw new Error('Grok stopped: ' + result.stopReason);
    if (!text.trim() && !options.hasReport?.()) throw new Error(client.denied ? 'Grok permission denied for ' + client.denied : 'Grok returned no reply.');
    return { threadId: sessionId, text, model: config.find(o => o.id === 'model')?.currentValue || opened.models?.currentModelId,
      effort: config.find(o => o.id === 'reasoning_effort')?.currentValue, usage: result.usage };
  });
}
