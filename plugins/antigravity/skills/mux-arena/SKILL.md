---
name: mux-arena
description: Run a blind head-to-head Arena via AgentMux where an external agent (currently OpenAI Codex) and an Antigravity (Gemini) subagent independently solve the exact same task in isolated Git worktrees, then blindly evaluate Candidate A vs Candidate B, land or combine the best result, and reveal identities only after deciding.
disable-model-invocation: true
metadata:
  icon: compare_arrows
---

# Blind Cross-Model Arena (`/mux-arena`)

Run a **truly blind A/B head-to-head evaluation** between **OpenAI Codex** (`gpt-6.3-astra`) and an **Antigravity subagent** (running on the exact same Gemini model as you), each working independently in an isolated Git worktree (or read-only mode for analysis/design tasks).

You inspect anonymized, randomly ordered **Candidate A** and **Candidate B** without knowing which is Gemini and which is Codex — eliminating self-preference and position bias — then choose the stronger result, take one as the base and supplement it with the best pieces of the other, or combine both into the best final solution. Identities are revealed **only after** your verdict is locked in.

## Available Arena Tools on `agent-mux_hub`

Call via `call_mcp_tool` with `ServerName: "agent-mux_hub"`:

| ToolName | Purpose & Key Arguments |
|---|---|
| `arena_start` | Launch Codex in an isolated worktree (or `readonly`) and initialize a blind Arena: `{ workspace, task, title?, mode?: "worktree"\|"readonly", effort?: "xhigh"\|"max"\|"ultra", hostConversationId }`. Returns `arenaId`, `nativeToken`, and `contestantPrompt` with zero identity or path leaks. |
| `arena_claim_worktree` | **Contestant-only:** Lazily allocates a plugin-managed Git worktree pinned to `baseCommit` if the Antigravity subagent isn't already in an isolated checkout. |
| `arena_submit` | **Contestant-only:** Submits the Antigravity subagent's structured report and snapshots its isolated worktree into the daemon without exposing details to the orchestrator. |
| `arena_wait` | Wait for contestant completion without leaking diffs, summaries, or mapping: `{ arenaId, waitFor?: "codex"\|"both"\|"any", timeoutSeconds? }` (`0` for an immediate status check). |
| `arena_packet` | Seal both completed runs into symmetric neutral `Candidate A` / `Candidate B` worktrees (removing raw worktrees/branches) and return anonymized reports and diffs: `{ arenaId, maxDiffBytes?, allowPartial? }`. |
| `arena_land` | Merge, squash, or cherry-pick `Candidate A` or `Candidate B` into the source repository using neutral Git metadata: `{ arenaId, candidate: "A"\|"B", strategy?: "squash"\|"merge"\|"cherry-pick" }`. Stays blind if called before `arena_verdict`. |
| `arena_verdict` | Lock in the blind judgment and **reveal** which candidate was Codex vs Antigravity: `{ arenaId, outcome, rationale, strengthsA?, strengthsB?, combinationPlan? }`. |
| `arena_cleanup` | Remove all Arena worktrees and branches (pass `cancel: true` to interrupt an active Codex contestant): `{ arenaId, cancel? }`. |

## Step-by-Step Orchestrator Playbook

### 1. Frame One Exact Task & Mode
- Write a single, self-contained, unambiguous `task` specification (requirements, scope, constraints, and acceptance criteria). Both contestants will receive this exact prompt verbatim.
- Pick `mode`:
  - **`"worktree"` (default for coding/refactoring/bug-fix tasks):** Requires a Git repository with at least one commit. If `arena_start` returns `dirtySourceWarning`, note to the user that both worktrees start at clean `HEAD` (excluding uncommitted edits) and merging requires a clean source tree.
  - **`"readonly"`:** Use for architecture proposals, audits, root-cause analysis, planning, or non-Git workspaces.
- Pick Codex `effort`: `"xhigh"` (default), `"max"` (deep debugging or complex refactors), or `"ultra"` (large multi-part tasks).

### 2. Launch Both Contestants in Parallel
1. Call `arena_start` with `{ workspace, task, title, mode, effort, hostConversationId }` (pass your own root Conversation ID).
2. Immediately launch the Antigravity contestant via `invoke_subagent`:
   - `TypeName`: `"self"`
   - `Role`: `"Arena Contestant"`
   - `Model`: `"inherit"` *(must match your Gemini model)*
   - `Workspace`: `"share"` for `mode: "worktree"` (if `dirtySourceWarning` is present, prefer `"inherit"` so the subagent calls `arena_claim_worktree` at clean `HEAD` matching Codex; if `"share"` is unsupported or errors, retry with `"branch"`, or `"inherit"` — `contestantPrompt` automatically instructs the subagent to call `arena_claim_worktree` if it is not already isolated); `"inherit"` for `mode: "readonly"`.
   - `Prompt`: Pass the returned `contestantPrompt` **verbatim**. Do not add extra hints or mention the other contestant.

### 3. Wait Reactively Without Peeking
1. Call `arena_wait({ arenaId, waitFor: "codex", timeoutSeconds: 180 })`.
2. Check the result:
   - If `readyForBlindReview` is `true`, go straight to Step 4.
   - If `codexStatus` is terminal (`completed`/`failed`) while `nativeStatus` is still `pending`/`working`, post a brief one-line status update and **stop calling tools** — Antigravity will automatically wake you the instant the native contestant finishes.
   - If `timedOut` is `true` while `codexStatus` is still `working`, call `arena_wait` again (or `arena_cleanup({ arenaId, cancel: true })` if aborting).
   - If the native subagent failed or errored out without calling `arena_submit`, call `arena_submit({ arenaId, token: nativeToken, status: "failed", error: "<concise error>" })` so you can still open the packet for the surviving candidate.
3. **Blindness discipline:** Never read `arena.json`, raw Codex logs, or `.git/worktrees` before `arena_verdict`.

### 4. Verify Blindness (Contamination Safeguard)
- **Clean path (default):** The Antigravity subagent's reply to you is ONLY `SUBMITTED` (or `FAILED`). Your context has zero linkage between candidates and providers — proceed directly to Step 5 yourself.
- **Contaminated fallback:** If the Antigravity subagent accidentally leaked implementation details, filenames, or reasoning in its reply to you, your context is no longer blind. Delegate Step 5 to a **fresh clean-context Blind Judge** (`invoke_subagent` with `TypeName: "self"`, `Role: "Blind Arena Judge"`, `Model: "inherit"`, `Workspace: "inherit"`), passing ONLY `{ arenaId, task }` (never the leaked reply!). Instruct the Blind Judge to call `arena_packet({ arenaId })`, inspect/verify Candidate A and Candidate B objectively, and return a structured recommendation (`outcome`, `rationale`, `strengthsA`, `strengthsB`, `combinationPlan`).

### 5. Inspect & Verify Blindly (`arena_packet`)
1. Call `arena_packet({ arenaId })`. Both contestants are sealed into symmetric neutral worktrees (`candidate-a`, `candidate-b`) with identical commit metadata and randomized order, and raw worktrees are already deleted.
2. Evaluate **Candidate A** and **Candidate B** strictly on technical merit:
   - Correctness, edge cases, and completeness against the task spec
   - Code clarity, modularity, minimalism, and repository conventions
   - Real verification: for non-trivial code changes, independently run build/test commands inside `candidates.A.worktreePath` and `candidates.B.worktreePath` (and inspect full files if a diff was truncated).
3. Choose the best outcome:
   - `pick_a` / `pick_b`: One candidate is clearly superior overall.
   - `base_a_supplement_b` / `base_b_supplement_a`: One candidate is the stronger foundation, and specific improvements, edge-case fixes, or tests from the other make it even better.
   - `combine`: Synthesize a combined solution taking substantial components from both.
   - `neither`: Neither candidate meets requirements as-is.

### 6. Land / Combine While Still Blind, Then Lock Verdict & Reveal
To keep even subtle merge/supplement choices 100% free of model bias, prefer landing and combining **before** calling `arena_verdict`:

- **For `mode: "worktree"`:**
  - **`pick_a` / `pick_b`:** Call `arena_land({ arenaId, candidate: "A" | "B", strategy: "squash" })` (or `"merge"` / `"cherry-pick"` if the user prefers commit history), then run verification in the main workspace.
  - **`base_a_supplement_b` / `base_b_supplement_a` / `combine`:** Call `arena_land({ arenaId, candidate: "<base>", strategy: "squash" })` while still blind, read the selected improvements from the other candidate's `worktreePath`, fold them cleanly into the main workspace, and run full verification/tests.
- **Lock verdict & reveal:** Call `arena_verdict({ arenaId, outcome, rationale, strengthsA, strengthsB, combinationPlan })`. This locks your blind decision and reveals which candidate was **OpenAI Codex** and which was **Antigravity (Gemini)**.
- **Clean up:** Always call `arena_cleanup({ arenaId })` once landing/combining is done so no arena worktrees or branches remain behind.

### 7. Deliver the Final Result & Blind Reveal
Present a crisp, decisive summary to the user:
1. **Final Result:** What was landed/combined (or the winning/synthesized answer in `readonly` mode) and exact verification results.
2. **Blind Evaluation Summary:** The chosen `outcome`, concise strengths/weaknesses of Candidate A vs Candidate B, and how supplements/combinations were integrated.
3. **Post-Decision Reveal:** Clearly state which candidate turned out to be **OpenAI Codex** and which was **Antigravity (Gemini)**.
