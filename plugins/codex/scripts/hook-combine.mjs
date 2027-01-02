import { readFileSync } from 'node:fs';
import { resolveDataDir } from './lib/config.mjs';
import { waitingCombineId } from './lib/combine-guard.mjs';

function guard({ session_id, agent_id, hook_event_name, tool_name, tool_input, stop_hook_active }) {
  // Subagents can share their parent's session_id. Never hold the worker itself.
  if (agent_id || stop_hook_active) return;
  const id = waitingCombineId(resolveDataDir(), session_id);
  if (!id) return;
  const reason = 'Combine run ' + id + ' is active. Wait for any requested native worker and call combine_wait in the foreground. Use combine_cleanup with cancel=true to cancel.';
  if (hook_event_name === 'Stop') return { decision: 'block', reason };
  if (hook_event_name !== 'PreToolUse' || !tool_name) return;

  // Code mode checks nested tools individually. Allow the wrapper, foreground
  // waits, native lifecycle calls and the two recovery paths.
  const name = tool_name.split('.').at(-1);
  if (['exec', 'wait', 'wait_agent', 'list_agents', 'interrupt_agent', 'close_agent', 'sleep'].includes(name)) return;
  if (['spawn_agent', 'Agent'].includes(name) && tool_input?.fork_turns === 'none' && tool_input?.message?.includes(id)) return;
  if (tool_input?.combineId === id && (
    /^(?:mcp__hub__)?combine_(?:wait|cleanup)$/.test(name) ||
    /^(?:mcp__hub__)?combine_submit$/.test(name) && tool_input.status === 'failed'
  )) return;
  return { hookSpecificOutput: {
    hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason,
  } };
}

try {
  const response = guard(JSON.parse(readFileSync(0, 'utf8')));
  if (response) console.log(JSON.stringify(response));
} catch { /* Missing state must not lock other conversations. */ }
