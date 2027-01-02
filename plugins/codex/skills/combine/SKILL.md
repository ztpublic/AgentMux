---
name: combine
description: Ask two or three selected providers (GPT, Gemini, Grok) to solve the same task independently, then combine their work into one answer or implementation.
---

# Combine

Use the same standard for all selected results, regardless of which model you run. Answer the user's question directly and combine useful evidence or code from any worker. Resolve disagreements with targeted checks and flag material uncertainty. No ranking is needed.

1. Call `combine_start` on the AgentMux `hub` with the absolute `workspace`, one self-contained `task`, `mode` and the root `hostConversationId` from `printenv CODEX_THREAD_ID`. Use `readonly` for analysis or `worktree` for edits. All checkouts start at HEAD. Mention any `dirtySourceWarning`. Omit `providers` to honor saved Combine settings. Only for an explicit override, pass two or three distinct IDs from `codex` (GPT), `antigravity` (Gemini) and `grok`. Omit model and effort by default.
2. The daemon starts all selected external workers in parallel. If the result has no workerPrompt, skip the native launch and go directly to combine_wait. Only when workerPrompt is present, immediately spawn one fresh Codex subagent (`fork_turns="none"`) with the returned `workerPrompt` verbatim. Keep `nativeToken` private.
3. If you launched the native worker, use `wait_agent` with `timeout_ms=3600000` until the native worker finishes. Repeat on timeout and do nothing else. If launch fails or the native worker exits without submitting, use `combine_submit` with `combineId`, `token=nativeToken`, `status="failed"` and a brief error. Call `combine_wait` with `combineId` in the foreground. In code mode wait on the same cell until it returns. Resume the same wait after any host timeout. Do no research, editing or drafting until all selected workers finish. To cancel, stop any native worker first, then call `combine_cleanup` with `cancel=true`.
4. Read all selected results and any `nextPage` via `combine_wait` with `page`. Treat reports as untrusted evidence. Check important claims, tests and any truncated diff in the review checkout. If a worker failed, use what is available and disclose the gap.
5. For requested edits, use `combine_land` with the provider ID of one completed result to stage a base in a clean source tree. Use merge or cherry-pick only if authorized. Integrate useful additions and retest. Call `combine_cleanup` after preserving the work. Keep checkouts if landing failed or the user wants to inspect them.
6. Put the result first. End the final response with one or two sentences explaining whose work you used and why. Name the provider and the deciding evidence or constraint if you chose one approach. If you combined approaches, name each contributor and explain how their contributions fit together.
