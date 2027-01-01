import { readFileSync } from 'node:fs';
import { resolveDataDir } from './lib/config.mjs';
import { waitingArena } from './lib/arena-guard.mjs';

function guard({ session_id, agent_id, hook_event_name, tool_name, tool_input, stop_hook_active }) {
  // Subagents can share their parent's session_id. Never hold the worker itself.
  if (agent_id || stop_hook_active) return;
  const id = waitingArena(resolveDataDir(), session_id);
  if (!id) return;
  const reason = 'Arena ' + id + ' is running. Wait for the native worker and call arena_wait in the foreground. Use arena_cleanup with cancel=true to cancel.';
  if (hook_event_name === 'Stop') return { decision: 'block', reason };
  if (hook_event_name !== 'PreToolUse' || !tool_name) return;

  // Code mode checks nested tools individually. Allow the wrapper, foreground
  // waits, native lifecycle calls and the two recovery paths.
  const name = tool_name.split('.').at(-1);
  if (['exec', 'wait', 'wait_agent', 'list_agents', 'interrupt_agent', 'close_agent', 'sleep'].includes(name)) return;
  if (['spawn_agent', 'Agent'].includes(name) && tool_input?.fork_turns === 'none' && tool_input?.message?.includes(id)) return;
  if (tool_input?.arenaId === id && (
    /^(?:mcp__hub__)?arena_(?:wait|cleanup)$/.test(name) ||
    /^(?:mcp__hub__)?arena_submit$/.test(name) && tool_input.status === 'failed'
  )) return;
  return { hookSpecificOutput: {
    hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason,
  } };
}

try {
  const response = guard(JSON.parse(readFileSync(0, 'utf8')));
  if (response) console.log(JSON.stringify(response));
} catch { /* Missing state must not lock other conversations. */ }
