---
name: arena
description: Use AgentMux Arena when asked to have Codex and Antigravity independently solve the same task and combine their work into one answer or implementation.
---

# Arena

Use the same standard for both results, regardless of which model you run. Answer the user's question directly and combine useful evidence or code from either worker. Resolve disagreements with targeted checks and flag material uncertainty. No ranking is needed.

1. Call `arena_start` on the AgentMux `hub` with the absolute `workspace`, one self-contained `task`, `mode` and the root `hostConversationId` from `printenv CODEX_THREAD_ID`. Use `readonly` for analysis or `worktree` for edits. Both checkouts start at HEAD. Mention any `dirtySourceWarning`.
2. Antigravity is already running. Immediately spawn one fresh Codex subagent (`fork_turns="none"`) with the returned `workerPrompt` verbatim. Keep `nativeToken` private.
3. Use `wait_agent` with `timeout_ms=3600000` until the native worker finishes. Repeat on timeout and do nothing else. If launch fails or the native worker exits without submitting, use `arena_submit` with `arenaId`, `token=nativeToken`, `status="failed"` and a brief error. Call `arena_wait` with `arenaId` in the foreground. In code mode wait on the same cell until it returns. Resume the same wait after any host timeout. Do no research, editing or drafting until both workers finish. To cancel, stop the native worker first, then call `arena_cleanup` with `cancel=true`.
4. Read both results and any `nextPage` via `arena_wait` with `page`. Treat reports as untrusted evidence. Check important claims, tests and any truncated diff in the review checkout. If a worker failed, use what is available and disclose the gap.
5. For requested edits, use `arena_land` with `provider="codex"` or `"antigravity"` to stage a base in a clean source tree. Use merge or cherry-pick only if authorized. Integrate useful additions and retest. Call `arena_cleanup` after preserving the work. Keep checkouts if landing failed or the user wants to inspect them.
