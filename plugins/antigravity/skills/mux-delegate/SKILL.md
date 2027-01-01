---
name: mux-delegate
description: Delegate one or more focused investigation, evidence-gathering, debugging, or coding tasks to external agent workers via AgentMux (currently OpenAI Codex gpt-6.3-astra at xhigh/max/ultra via app-server), then synthesize the results in Gemini.
disable-model-invocation: true
metadata:
  icon: bolt
---

# AgentMux Delegation (`/mux-delegate`)

Use this streamlined workflow to offload concrete research, debugging, evidence collection, or coding tasks to local external agent workers (currently **OpenAI Codex** `gpt-6.3-astra` via `agent-mux_hub`) while keeping Gemini focused on planning, judgment, and final synthesis.

## Workflow

1. **Create or reuse a lightweight delegation session** (via `call_mcp_tool` on `ServerName: "agent-mux_hub"`):
   - Call `swarm_create` with a concise `title`, `goal`, `workspace`, and your `hostConversationId` (or pass `workspace` directly to `worker_spawn` to auto-initialize).
   - Optionally call `open_board` with `{ hostConversationId }` if spawning multiple parallel workers so the user can monitor this conversation's progress.
2. **Spawn 1–N focused Codex workers (`worker_spawn`)**:
   - **Read-only research / audit / bug investigation:** `mode: "readonly"`, `effort: "xhigh"` (or `"max"` for deep root-cause debugging). Ask explicitly for raw facts, exact `file:line` citations, and reproducible command outputs.
   - **Code implementation / refactor:** `mode: "worktree"` inside a Git repo (isolates edits cleanly so you can inspect the diff before merging), or `mode: "shared"` if single-writer in-place edits are explicitly requested.
   - **Effort policy:** Only `"xhigh"`, `"max"`, or `"ultra"` are allowed (enforced by the controller).
3. **Wait & inspect results**:
   - Call `worker_wait({ swarmId, waitFor: "all", timeoutSeconds: 180 })` (or `"any"` if streaming partial results).
   - Call `worker_result({ swarmId, name, includeDiff: true })` to inspect structured handoffs and diffs.
   - If follow-up clarification or refinement is needed, call `worker_steer({ swarmId, name, message })` to continue the exact same persistent Codex thread (no cold restart).
4. **Land & close**:
   - For worktree edits, verify tests/diffs, merge via `worker_worktree({ swarmId, name, action: "merge" })`, and clean up via `worker_worktree({ swarmId, name, action: "cleanup" })`.
   - Call `swarm_status({ swarmId, close: true })` when done.
5. **Synthesize in Gemini**:
   - Do not paste raw, hedged Codex prose verbatim. Review the collected evidence/diffs, apply independent judgment, and deliver a crisp, decisive answer to the user.
