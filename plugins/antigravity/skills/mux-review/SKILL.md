---
name: mux-review
description: Run an independent read-only adversarial code review via AgentMux (currently OpenAI Codex gpt-6.3-astra at xhigh/max) against uncommitted changes, a base branch, a commit, or targeted files, then present prioritized findings in Gemini.
disable-model-invocation: true
metadata:
  icon: policy
---

# Independent Adversarial Code Review (`/mux-review`)

Run a fresh, independent **read-only** external reviewer (currently OpenAI Codex `gpt-6.3-astra`) via `agent-mux_hub` to catch bugs, edge cases, race conditions, security flaws, and silent regressions without confirmation bias from your current conversation.

## Workflow

1. **Determine the review scope** from the user's prompt:
   - Uncommitted working-tree changes (default): `target: "uncommitted"`
   - Branch comparison (e.g., against `main`): `target: "baseBranch"`, `baseBranch: "<branch>"`
   - Specific commit: `target: "commit"`, `commit: "<sha>"`
   - Specific files, PR, or custom audit focus: `target: "custom"`, `customPrompt: "<detailed audit scope>"`
2. **Invoke `code_review` on `agent-mux_hub`**:
   ```json
   {
     "workspace": "<absolute workspace path>",
     "target": "uncommitted",
     "effort": "max",
     "customPrompt": "<optional focus areas>"
   }
   ```
   - Use `effort: "xhigh"` for routine reviews and `effort: "max"` for security-critical, concurrency-heavy, or release-blocking audits.
   - The reviewer always runs strictly **`read-only`** so it cannot modify workspace files.
3. **Evaluate & Prioritize in Gemini**:
   - Inspect Codex's findings critically — discard false positives, verify disputed lines directly if needed, and group real issues cleanly by severity (**Critical**, **High**, **Medium**, **Low**) with exact clickable `file://` line links and concrete recommended fixes.
   - If the user wants follow-up deep-dives on a finding, continue the reviewer's persistent Codex thread via `worker_steer` using the returned `swarmId` and `workerName`.
   - Close the review session with `swarm_status({ swarmId, close: true })` once finished.
