import { readFileSync } from 'node:fs';
import { resolveDataDir } from './lib/config.mjs';
import { StateStore } from './lib/state-store.mjs';

async function preTool(payload) {
  const conversation = payload.rootConversationId || payload.conversationId;
  if (!conversation || payload.toolCall?.name !== 'invoke_subagent') return;
  const store = new StateStore(resolveDataDir([]));
  if (store.hasActiveArena(conversation)) return;
  const active = store.foregroundActive(conversation);
  if (!active) return;

  const args = payload.toolCall.args;
  const requests = Array.isArray(args?.Subagents) ? args.Subagents : [args];
  if (requests.length && requests.every(req => ['browser', 'image-generator'].includes(req?.TypeName))) return;
  process.stdout.write(JSON.stringify({
    decision: 'deny',
    reason: `An active AgentMux swarm (${active.title}) is running in this conversation. Use call_mcp_tool(ServerName="agent-mux_hub", ToolName="worker_spawn") instead of invoke_subagent for analysis/execution workers (browser and image-generator remain allowed).`,
  }));
}

try {
  await preTool(JSON.parse(readFileSync(0, 'utf8')));
} catch {
  // A malformed hook payload or unavailable state must never block the host.
}
