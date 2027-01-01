---
name: mux-review
description: Request an independent read-only Antigravity review of local changes, a branch, commit or custom scope and verify the findings in Codex. Use for explicit AgentMux reviews or /mux-review.
---

# Independent review

Use `code_review` on the AgentMux `hub` MCP server with the absolute project `workspace` and a fresh reviewer. Pass `hostConversationId` from the root shell's `printenv CODEX_THREAD_ID` when available.

| Scope | Arguments |
| --- | --- |
| Working tree, staged and non-ignored untracked files | `target="uncommitted"` (default) |
| Committed branch changes | `target="baseBranch"` and `baseBranch` |
| One commit | `target="commit"` and `commit` |
| Selected files or other focus | `target="custom"` and `customPrompt` |

Include any requested focus as `customPrompt`. Do not send secrets. Keep the review read-only. Avoid disclosing your current hypothesis to the reviewer.

If `timedOut`, use the returned `swarmId` and `workerName` with `worker_wait`, then `worker_result` using `name=workerName`. Use `worker_steer` for clarification. A failed or incomplete review cannot establish that a change is safe.

Check the findings against the actual diff. Lead with verified defects ordered by impact. Include precise file and line references, trigger, consequence and recommended fix. State remaining coverage gaps and tests run. If there are no actionable findings, say so. Close the review team with `swarm_status` and `close=true` when finished.
