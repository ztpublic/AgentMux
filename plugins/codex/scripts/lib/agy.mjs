import { spawn } from 'node:child_process';
import { accessSync, constants, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';

function executable() {
  if (process.env.AGENT_MUX_BIN) return process.env.AGENT_MUX_BIN;
  // Codex Desktop may start without the user's interactive shell PATH.
  for (const dir of [...(process.env.PATH ?? '').split(path.delimiter), path.join(homedir(), '.local/bin')]) {
    if (!path.isAbsolute(dir)) continue;
    const bin = path.join(dir, 'agy');
    try { accessSync(bin, constants.X_OK); return bin; } catch {}
  }
  throw new Error('Install the Antigravity CLI (agy) or set AGENT_MUX_BIN to its absolute path.');
}

function launch(cwd, mode) {
  let bin = executable();
  const args = ['acp', '--stdio', '--sandbox', '--include-default-customizations=false'];
  // agy --sandbox limits terminals. Block direct filesystem writes too on macOS,
  // including actions pre-authorized in the user's own Antigravity settings.
  if (mode === 'readonly' && process.platform === 'darwin') {
    args.unshift('-D', 'ROOT=' + cwd, '-p', '(version 1)(allow default)(deny file-write* (subpath (param "ROOT")))', bin);
    bin = '/usr/bin/sandbox-exec';
  }
  return spawn(bin, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
}

const boardTools = new Set(['workspace_search', 'board_post', 'board_read', 'worker_report', 'worker_status', 'worker_question']);

function permission(params, sessionId, boardEnabled, emit) {
  const { toolCall, options } = params;
  const { ServerName, ToolName } = toolCall?.rawInput ?? {};
  const board = boardEnabled && params.sessionId === sessionId && toolCall?.name === 'call_mcp_tool'
    && ServerName === 'agent_mux_board' && boardTools.has(ToolName);
  const option = options?.find(o => o.kind === (board ? 'allow_once' : 'reject_once'));
  emit({ type: 'permission', name: board ? ToolName : toolCall?.name, status: board && option ? 'allowed' : 'denied' });
  return { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } };
}

// Each process serves exactly one transaction. No worker can inherit another
// worker's MCP bindings, permission mode, cwd, unconsumed output or cancellation.
async function withAgy({ workspace, signal, mode = 'readonly', onEvent = () => {} }, operation) {
  signal?.throwIfAborted();
  if (!path.isAbsolute(workspace)) throw new Error('Expected an absolute Antigravity workspace.');
  const cwd = realpathSync(workspace);
  const child = launch(cwd, mode);
  const exited = new Promise(resolve => child.once('close', resolve));
  const client = { cwd, call, onUpdate() {} };
  let seq = 0, pending, failure, diagnostics = '';

  function send(frame) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  }

  // ACP client requests are sequential. Agent requests (including approvals)
  // use an independent ID space and must still be answered while prompting.
  function call(method, params) {
    signal?.throwIfAborted();
    if (failure) throw failure;
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = method === 'session/prompt' ? null :
        setTimeout(() => fail(new Error('agy timed out on ' + method)), 45_000);
      pending = { id, resolve, reject, timer, method };
      send({ method, params, id });
    });
  }

  function fail(error) {
    failure ??= error;
    clearTimeout(pending?.timer);
    pending?.reject(failure);
    pending = null;
  }

  function abort() {
    if (pending?.method === 'session/prompt' && child.stdin.writable) {
      send({ method: 'session/cancel', params: { sessionId: client.sessionId } });
    }
    fail(signal.reason);
  }

  child.stderr.setEncoding('utf8').on('data', text => { diagnostics = (diagnostics + text).slice(-1000); });
  for (const stream of [child, child.stdin, child.stdout, child.stderr]) stream.on('error', fail);
  child.once('close', (code, reason) => fail(new Error(`agy acp exited (${reason ?? code}). ${diagnostics.trim()}`)));
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on('error', fail).on('line', line => {
    if (!line.trim() || failure) return;
    try {
      const { id, method, params, error, result } = JSON.parse(line);
      if (method && id != null) {
        if (method === 'session/request_permission') {
          send({ id, result: permission(params, client.sessionId, client.boardEnabled, event => {
            if (event.status === 'denied') client.denied = event.name;
            onEvent(event);
          }) });
        } else send({ id, error: { code: -32601, message: 'Unsupported ACP client request' } });
      } else if (method === 'session/update' && client.sessionId && params.sessionId === client.sessionId) {
        client.onUpdate(params.update);
      } else if (pending && pending.id === id && !method) {
        clearTimeout(pending.timer);
        if (error) pending.reject(new Error(`agy ${pending.method}: ${error.message}`));
        else pending.resolve(result);
        pending = null;
      }
    } catch (error) { fail(error); }
  });

  signal?.addEventListener('abort', abort, { once: true });
  try {
    const init = await call('initialize', {
      protocolVersion: 1, clientInfo: { name: 'agent-mux', version: '0.1.0' }, clientCapabilities: {},
    });
    if (init?.protocolVersion !== 1) throw new Error('Expected agy ACP protocol version 1.');
    return await operation(client);
  } finally {
    signal?.removeEventListener('abort', abort);
    child.stdin.end();
    const term = setTimeout(() => child.kill('SIGTERM'), 1000);
    const kill = setTimeout(() => child.kill('SIGKILL'), 3000);
    await exited;
    clearTimeout(term);
    clearTimeout(kill);
  }
}

function chooseModel({ models, configOptions }, requested, effort) {
  const current = models?.currentModelId;
  if (!requested && !effort) return current;
  const available = models?.availableModels?.map(m => m.modelId) ?? [];
  const selected = requested || current;
  const family = selected?.replace(/-(none|low|medium|high|xhigh|max)$/, '');
  if (requested && !available.includes(requested) && !available.some(id => id.startsWith(requested + '-'))) {
    throw new Error(`Unknown agy model "${requested}". Check agy models.`);
  }
  const level = effort || configOptions?.find(o => o.category === 'thought_level')?.currentValue;
  const target = !effort && available.includes(selected) ? selected : family + '-' + level;
  if (!available.includes(target)) throw new Error(`Unsupported agy model/effort "${target}". Check agy models.`);
  return target;
}

function usage({ inputTokens, outputTokens, totalTokens }) {
  return { inputTokens, outputTokens, totalTokens };
}

export async function runAgent(options) {
  const {
    message, mode = 'readonly', threadId, forkFrom, onThreadId, onEvent = () => {}, mcpServers = [],
    model = process.env.AGENT_MUX_MODEL, effort = process.env.AGENT_MUX_DEFAULT_EFFORT,
  } = options;
  if (!['readonly', 'workspace', 'shared', 'worktree'].includes(mode)) throw new Error('Unknown agy mode.');
  if (!message?.trim()) throw new Error('A non-empty Antigravity prompt is required.');
  if (threadId && forkFrom) throw new Error('Cannot resume and fork at once.');
  return withAgy(options, async client => {
    const { cwd, call } = client;
    const method = forkFrom ? 'session/fork' : threadId ? 'session/resume' : 'session/new';
    const session = await call(method, { cwd, mcpServers, sessionId: forkFrom || threadId });
    const sessionId = session?.sessionId || threadId;
    if (!sessionId || (threadId && sessionId !== threadId) || sessionId === forkFrom) {
      throw new Error('agy returned an unexpected session ID.');
    }
    client.sessionId = sessionId;
    await onThreadId?.(sessionId);
    const selected = chooseModel(session, model, effort);
    if (selected && selected !== session.models?.currentModelId) {
      await call('session/set_model', { sessionId, modelId: selected });
    }
    // "accept-edits" is scoped by agy to workspace files. Never approve
    // command execution, off-workspace edits or persistent permissions.
    await call('session/set_mode', { sessionId, modeId: mode === 'readonly' ? 'default' : 'accept-edits' });
    client.boardEnabled = mcpServers.some(s => s.name === 'agent_mux_board');
    let text = '', lastMessageId, failedTool, reported = false;
    client.onUpdate = update => {
      const { sessionUpdate, name, status, messageId, content } = update;
      if (sessionUpdate === 'agent_message_chunk' && content?.type === 'text') {
        if (messageId && messageId !== lastMessageId) text = '';
        lastMessageId = messageId;
        text += content.text;
        onEvent({ type: 'text', text: content.text });
      } else if (sessionUpdate === 'tool_call' || sessionUpdate === 'tool_call_update') {
        if (client.boardEnabled && name === 'call_mcp_tool' && update.rawInput?.ServerName === 'agent_mux_board' &&
          ['worker_report', 'worker_question'].includes(update.rawInput.ToolName) && status === 'completed') reported = true;
        if (status === 'failed') failedTool = name;
        onEvent({ type: 'tool', name, status });
      } else if (sessionUpdate === 'usage_update' && update._meta?.antigravity?.turnUsage) {
        onEvent({ type: 'usage', ...usage(update._meta.antigravity.turnUsage) });
      }
    };
    const result = await call('session/prompt', { sessionId, prompt: [{ type: 'text', text: message }] });
    if (result?.stopReason !== 'end_turn') throw new Error(`agy stopped: ${result?.stopReason ?? 'unknown'}`);
    if (client.denied && !text.trim() && !reported) throw new Error('Antigravity permission denied for ' + client.denied + '. Inspect progress before sending a follow-up.');
    if (!text.trim() && !reported) throw new Error('agy returned no reply.' + (failedTool ? ' Failed tool: ' + failedTool : ''));
    return { threadId: sessionId, text, model: selected, usage: result.usage && usage(result.usage) };
  });
}

export async function listConversations({ workspace, cursor, signal }) {
  return withAgy({ workspace, signal }, async ({ cwd, call }) => {
    const page = await call('session/list', { cwd, cursor });
    const sessions = page.sessions.filter(item => item.cwd === cwd).map(item => ({
      workspace: item.cwd, threadId: item.sessionId, title: item.title, updatedAt: item.updatedAt,
    }));
    return { sessions, nextCursor: page.nextCursor };
  });
}

export async function readConversation({ workspace, threadId, signal }) {
  if (!threadId) throw new Error('Missing Antigravity thread ID.');
  return withAgy({ workspace, signal }, async client => {
    const messages = [];
    let lastId;
    client.sessionId = threadId;
    client.onUpdate = ({ sessionUpdate, content, messageId }) => {
      const role = sessionUpdate === 'user_message_chunk' ? 'user' : sessionUpdate === 'agent_message_chunk' ? 'assistant' : null;
      if (!role || content?.type !== 'text') return;
      if (messageId && messageId === lastId && messages.at(-1)?.role === role) messages.at(-1).text += content.text;
      else messages.push({ role, text: content.text });
      lastId = messageId;
    };
    await client.call('session/load', { sessionId: threadId, cwd: client.cwd, mcpServers: [] });
    return { threadId, workspace: client.cwd, messages };
  });
}
