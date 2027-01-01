import { readFileSync } from 'node:fs';
import { resolveDataDir } from './lib/config.mjs';
import { StateStore } from './lib/state-store.mjs';
import { waitingArena } from './lib/arena-guard.mjs';

function preTool({ rootConversationId, conversationId, toolCall }) {
  const conversation = rootConversationId || conversationId;
  if (!conversation || !toolCall?.name) return;
  const { name, args } = toolCall;
  const dataDir = resolveDataDir([]);
  const arenaId = waitingArena(dataDir, conversation);
  const requests = Array.isArray(args?.Subagents) ? args.Subagents : [args];
  if (arenaId) {
    if (conversationId && conversationId !== conversation) return;
    if (name === 'invoke_subagent' && requests.length === 1 && requests[0]?.TypeName === 'self' &&
        requests[0].Prompt?.includes(arenaId)) return;
    if (name === 'call_mcp_tool' && args?.ServerName === 'agent-mux_hub') {
      const input = typeof args.Arguments === 'string' ? JSON.parse(args.Arguments) : args.Arguments;
      if (input?.arenaId === arenaId && (['arena_wait', 'arena_cleanup'].includes(args.ToolName) ||
          args.ToolName === 'arena_submit' && input.status === 'failed')) return;
    }
    return { decision: 'deny', reason: 'Arena ' + arenaId + ' is running. Wait for the native worker and use arena_wait in the foreground. Use arena_cleanup with cancel=true to cancel.' };
  }

  if (name !== 'invoke_subagent') return;
  const active = new StateStore(dataDir).foregroundActive(conversation);
  if (!active || requests.length && requests.every(req => ['browser', 'image-generator'].includes(req?.TypeName))) return;
  return {
    decision: 'deny',
    reason: `An active AgentMux swarm (${active.title}) is running in this conversation. Use call_mcp_tool(ServerName="agent-mux_hub", ToolName="worker_spawn") instead of invoke_subagent for analysis/execution workers (browser and image-generator remain allowed).`,
  };
}

try {
  const response = preTool(JSON.parse(readFileSync(0, 'utf8')));
  if (response) process.stdout.write(JSON.stringify(response));
} catch {
  // A malformed hook payload or unavailable state must never block the host.
}
