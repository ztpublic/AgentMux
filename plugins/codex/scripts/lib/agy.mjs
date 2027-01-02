import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { withAcp } from './acp-client.mjs';
import { agyEffort, agyFamily, defaultAgyEffort, thoughtLevel } from './provider-catalog.mjs';

function executable() {
  const bin = process.env.AGENT_MUX_AGY_BIN || process.env.AGENT_MUX_BIN;
  if (bin) return bin;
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

function withAgy(options, operation) {
  return withAcp({ ...options, launch, permission, label: 'agy' }, operation);
}

export async function inspectCatalog({ workspace = tmpdir(), signal } = {}) {
  return withAgy({ workspace, signal, mode: 'readonly' }, async ({ cwd, call }, init) => {
    const session = await call('session/new', { cwd, mcpServers: [] });
    if (!signal?.aborted && init?.agentCapabilities?.sessionCapabilities?.close) {
      try { await call('session/close', { sessionId: session.sessionId }); } catch { signal?.throwIfAborted(); }
    }
    signal?.throwIfAborted();
    return session;
  });
}

function chooseModel({ models, configOptions }, requested, effort) {
  const current = models?.currentModelId;
  if (!requested && !effort) return current;
  const available = models?.availableModels?.map(m => m.modelId) ?? [];
  const selected = requested || current;
  const family = agyFamily(selected);
  const levels = available.filter(id => agyFamily(id) === family).map(agyEffort).filter(Boolean);
  if (requested && !available.includes(requested) && (requested !== family || !levels.length)) {
    throw new Error(`Unknown agy model "${requested}". Check agy models.`);
  }
  const level = effort || defaultAgyEffort(levels, thoughtLevel(configOptions) ?? agyEffort(current));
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
    model = process.env.AGENT_MUX_AGY_MODEL || process.env.AGENT_MUX_MODEL, effort = process.env.AGENT_MUX_AGY_EFFORT || process.env.AGENT_MUX_DEFAULT_EFFORT,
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
    // The session's initial thought level belongs to the original model only.
    const hasVariants = session.models?.availableModels?.some(({ modelId }) =>
      agyFamily(modelId) === selected && agyEffort(modelId));
    const level = agyEffort(selected) ?? (selected === session.models?.currentModelId && hasVariants
      ? thoughtLevel(session.configOptions) : undefined);
    return { threadId: sessionId, text, model: selected, effort: level,
      usage: result.usage && usage(result.usage) };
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
