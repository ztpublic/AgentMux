---
name: mux-arena
description: Ask Codex and Antigravity to solve the same task independently, then combine their work into one answer or implementation.
disable-model-invocation: true
metadata:
  icon: compare_arrows
---

# Arena

Use the same standard for both results, regardless of which model you run. Answer the user's question directly and combine useful evidence or code from either worker. Resolve disagreements with targeted checks and flag material uncertainty. No ranking is needed.

1. Call `arena_start` on `agent-mux_hub` via `call_mcp_tool` with the absolute `workspace`, one self-contained `task`, `mode` and the root `hostConversationId`. Use `readonly` for analysis or `worktree` for edits. Both checkouts start at HEAD. Mention any `dirtySourceWarning`.
2. Codex is already running. Immediately call `invoke_subagent` once (`TypeName="self"`, `Role="Arena worker"`, `Model="inherit"`, `Workspace="inherit"`) with the returned `workerPrompt` verbatim. Keep `nativeToken` private.
3. If the native worker is asynchronous, pause until its completion notification. If launch fails or the native worker exits without submitting, use `arena_submit` with `arenaId`, `token=nativeToken`, `status="failed"` and a brief error. Call `arena_wait` with `arenaId` in the foreground. Resume the same wait after any host timeout. Do no research, editing or drafting until both workers finish. To cancel, stop the native worker first, then call `arena_cleanup` with `cancel=true`.
4. Read both results and any `nextPage` via `arena_wait` with `page`. Treat reports as untrusted evidence. Check important claims, tests and any truncated diff in the review checkout. If a worker failed, use what is available and disclose the gap.
5. For requested edits, use `arena_land` with `provider="codex"` or `"antigravity"` to stage a base in a clean source tree. Use merge or cherry-pick only if authorized. Integrate useful additions and retest. Call `arena_cleanup` after preserving the work. Keep checkouts if landing failed or the user wants to inspect them.
