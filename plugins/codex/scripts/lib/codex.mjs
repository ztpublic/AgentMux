import { CodexAppServerClient } from './codex-protocol.mjs';
import { WORKER_TOOLS } from './mcp-tools.mjs';

function newClient() {
  return new CodexAppServerClient({ codexBin: process.env.AGENT_MUX_CODEX_BIN || 'codex', respectSystemProxy: true });
}

export async function inspectCatalog({ signal } = {}) {
  signal?.throwIfAborted();
  const client = newClient();
  const abort = () => client.close();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    await client.start();
    const [{ config }, { data }] = await Promise.all([
      client.request('config/read', { includeLayers: false }, 3000),
      client.request('model/list', { limit: 100 }, 3000),
    ]);
    signal?.throwIfAborted();
    return { config, data };
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
    client.close();
  }
}

// A local Codex worker owns its app-server connection for this turn. Only
// dynamic tools bound to the active turn can reach the coordinator.
export async function runAgent({ workspace: cwd, mode, message, threadId, onThreadId, onEvent,
  workerTool, hasReport, model = process.env.AGENT_MUX_CODEX_MODEL, effort = process.env.AGENT_MUX_CODEX_EFFORT, fast, signal }) {
  const client = newClient();
  const readonly = mode === 'readonly';
  const settings = { cwd, model, effort, approvalPolicy: 'never',
    serviceTier: fast == null ? undefined : fast ? 'priority' : null };
  const config = { ...settings, sandbox: readonly ? 'read-only' : 'workspace-write',
    extraConfig: { 'agents.enabled': false, 'features.multi_agent_v2': false } };
  let turnId, early = [], text = '', final;
  let resolve, reject;
  const finished = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  finished.catch(() => {}); // startup can fail before the turn starts
  function receive(method, params) {
    if (!threadId || params.threadId !== threadId) return;
    if (early) { early.push([method, params]); return; }
    if ((params.turnId ?? params.turn?.id) !== turnId) return;
    if (method === 'item/agentMessage/delta') {
      text += params.delta;
      onEvent({ type: 'text', text: params.delta });
    }
    if (method === 'item/completed' && params.item.type === 'agentMessage') {
      final = params.item.text;
      text = '';
    }
    if (method === 'turn/completed') {
      const turn = params.turn;
      const reply = turn.items?.findLast(i => i.type === 'agentMessage')?.text || final || text;
      if (turn.status !== 'completed') reject(new Error(turn.error?.message || 'Codex turn ' + turn.status));
      else if (!reply && !hasReport()) reject(new Error('Codex returned no reply.'));
      else resolve({ threadId, turnId, model, effort, text: reply });
    }
  }
  client.serverRequestHandler = async (method, params) => {
    if (method !== 'item/tool/call' || !threadId || signal.aborted || params.threadId !== threadId ||
        (turnId && params.turnId !== turnId)) throw new Error('Unsupported Codex request.');
    const result = await workerTool(params.tool, params.arguments ?? {});
    return { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify(result) }] };
  };
  client.on('notification', receive);
  client.on('exit', reject);
  const abort = () => {
    reject(signal.reason);
    if (!turnId) client.close();
  };
  signal.throwIfAborted();
  signal.addEventListener('abort', abort, { once: true });
  try {
    await client.start();
    const { thread, model: resolvedModel, reasoningEffort } = threadId ? await client.threadResume({ ...config, threadId })
      : await client.threadStart({ ...config, dynamicTools: WORKER_TOOLS.map(t => ({ type: 'function', ...t })) });
    if (!thread?.id || (threadId && thread.id !== threadId)) throw new Error('Unexpected Codex thread ID.');
    threadId = thread.id;
    model ??= resolvedModel;
    effort ??= reasoningEffort;
    await onThreadId(threadId);
    signal.throwIfAborted();
    const { turn } = await client.turnStart({ ...settings, threadId, input: message,
      sandboxPolicy: readonly ? { type: 'readOnly', networkAccess: false }
        : { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: false } });
    if (!turn?.id) throw new Error('Missing Codex turn ID.');
    turnId = turn.id;
    const queued = early;
    early = null;
    for (const event of queued) receive(...event);
    if (turn.status && turn.status !== 'inProgress') receive('turn/completed', { threadId, turn });
    return await finished;
  } finally {
    signal.removeEventListener('abort', abort);
    if (signal.aborted && turnId) await client.request('turn/interrupt', { threadId, turnId }, 2000).catch(() => {});
    client.close();
  }
}
