# Codex Swarm — Antigravity Multi-Agent Plugin

An [Antigravity](https://antigravity.google) plugin that turns **Gemini** into a lean **Coordinator & Synthesizer** while orchestrating parallel **OpenAI Codex** workers over `codex app-server` (`gpt-6.3-astra` at `xhigh` / `max` / `ultra`)—complete with a shared `@mention` board, Git worktree isolation, independent adversarial review, and a live interactive MCP App dashboard.

## Why Codex Swarm?

- **Quota & Strength Synergy:** Keep Gemini focused on high-leverage orchestration, architecture trade-offs, creative framing, and final synthesis, while offloading heavy multi-file exploration, evidence gathering, implementation, and test/debug loops to local Codex workers.
- **Slash-Command Activated (Zero Global Pollution):** No global `~/.gemini/AGENTS.md` required. Background notifications require an explicit attachment or a background swarm. The bundled Sidecar stays idle between checks.
- **True `codex app-server` Control:** Multiplexes persistent multi-turn worker threads over a detached daemon running `codex app-server --stdio`—supporting live streaming, mid-turn `turn/steer`, clean `turn/interrupt`, `thread/fork` verifiers, and `dynamicTools` (`item/tool/call`) for worker-to-board communication.
- **Safe Parallel Writes:** Automatically isolates write-capable workers into dedicated Git worktrees (`codex-swarm/<swarm>/<worker>`) with diff inspection, independent verification, squash/merge landing, and cleanup.
- **Native Antigravity MCP App Dashboard:** Live side-pane (`aux_pane`) and sidebar (`global`) UI showing Overview, shared Board with `@mention` posting, Worker logs/diffs with click-to-open-file, and an interactive `@mention` topology Graph.
- **Zero Runtime Dependencies:** The MCP server, detached daemon, and hooks run on pure Node.js ESM (`>=20`) with zero runtime `node_modules` required; `ui/board.html` is pre-bundled as a single self-contained HTML artifact.

---

## Architecture

```text
Antigravity (Gemini Coordinator)
 ├── /codex-swarm, /codex-delegate, /codex-review  (skills/*/SKILL.md)
 ├── Scoped PreToolUse + Stop hooks                (active only during a swarm)
 ├── MCP Server (scripts/mcp-server.mjs)           (zero-dep stdio JSON-RPC + MCP App ui://)
 │    └── Live Dashboard (ui/board.html)           (Overview / Board / Workers / Graph)
 └── Detached Controller Daemon (scripts/daemon.mjs, Unix socket in PLUGIN_DATA)
      ├── Atomic State Store + Shared @mention Board (board.jsonl + wakeup scheduler)
      ├── Git Worktree Manager                     (isolated branch + diff + merge + cleanup)
      └── Persistent `codex app-server --stdio`    (multiplexed worker threads + dynamicTools)
           ├── @worker-a  (worktree, gpt-6.3-astra, xhigh/max/ultra)
           ├── @worker-b  (worktree, gpt-6.3-astra, xhigh/max/ultra)
           └── @verifier  (read-only / forked, gpt-6.3-astra, max)
```

---

## Slash Commands

| Command | When to Use |
|---|---|
| `/codex-bot <request>` | Follow an existing Codex Desktop thread or delegate a new task and get a completion notice in this Antigravity Desktop conversation. |
| `/codex-swarm <goal>` | Full multi-worker swarm: Gemini decomposes the task, opens the live dashboard, spawns parallel Codex workers on isolated worktrees, coordinates via the shared `@mention` board, verifies diffs with a read-only `@verifier`, lands approved changes, and synthesizes the final result. |
| `/codex-delegate <task>` | Lightweight 1–N worker delegation for concrete investigation, evidence collection, debugging, or coding without full swarm ceremony. |
| `/codex-review [scope]` | Independent read-only adversarial code review of uncommitted changes, a base branch, a commit, or custom targets using Codex at `xhigh`/`max`. |

---

## Installation

### Prerequisites
- [Antigravity](https://antigravity.google) App or CLI (`agy`)
- [OpenAI Codex CLI](https://github.com/openai/codex) (`v0.180.0+`, authenticated via `codex login`)
- Node.js `>= 20` (or Antigravity's bundled Node runtime)

### Install

#### One-command install (Antigravity CLI)

```bash
agy plugin install https://github.com/ztpublic/codex-subagents
```

#### Manual install (App or CLI)

```bash
git clone https://github.com/ztpublic/codex-subagents.git ~/.gemini/config/plugins/codex-swarm
```

Validate with Antigravity CLI:

```bash
agy plugin validate ~/.gemini/config/plugins/codex-swarm --strict --json
```

Antigravity automatically discovers the plugin directory under `~/.gemini/config/plugins/codex-swarm/`—no `npm install`, no build step, and no manual edits to `config.json` required.

---

## Desktop sessions and background notifications

Install this checkout as a **global** Antigravity Desktop plugin to try the bridge. From the repository root, run `agy plugin validate . --strict --json` and `agy plugin install "$PWD"`. Keep the app running. The Antigravity CLI and workspace plugins do not host [Sidecars](https://antigravity.google/docs/sidecars/). The installation from the upstream URL only includes this feature once the branch lands.

In the conversation that should receive updates, try one of these prompts.

```text
/codex-bot Show recent Desktop threads in /absolute/path/to/repo by title. Mark those with a local rollout.
/codex-bot Watch thread <UUID> in read-only mode. Notify me when a turn ends and open the board.
/codex-bot Ask thread <UUID> to summarize yesterday's work. Resume it if needed, bring me its questions and relay its final reply.
/codex-bot Run a new read-only worker to review the tests in /absolute/path/to/repo. Report back when it finishes.
/codex-bot Stop watching thread <UUID>. Leave the original session running.
```

Open **Codex Swarm → Overview** in the global sidebar to see attached Desktop threads and standalone sessions grouped by full workspace path, 40 per page. Workers for the selected swarm have conversation and question controls on their existing cards. Use the selector to view another swarm. The bot opens its own view with `open_board({ hostConversationId })` using the current root conversation ID. Opening a named swarm also uses its owning conversation. Selecting a swarm in the global view keeps all bots visible. A named swarm without a conversation ID shows only its own workers. Workspace groups are for display only.

If the session bridge state is unreadable, the board reports a warning and keeps the original swarm controls available. It retries automatically and leaves the damaged file untouched. Large boards reuse worker metadata for the chat panel and may hide extra session controls to keep the roster and board available.

The visible board polls every 1.5–2.5 seconds, including when empty, and refreshes when you return. A dispatch needs no extra `open_board` call. Cards show the session title, latest task, turn duration and last activity. Run time starts with Codex's turn and stops when it ends. A queued task has no run time yet. The app shows up to 120 characters from the first paragraph of the bot's task. Keep that paragraph concise and free of secrets. The daemon caches the excerpt in memory and can recover it from a matching local user message after Codex consumes the queue. After a restart, an unconsumed task can lack a preview until then. Question replies and final answers are excluded.

| MCP tool | Behavior |
|---|---|
| `session_create` | Start an independent background session with `hostConversationId`, absolute `workspace` and `message`. Defaults to readonly. A named swarm is optional. |
| `session_fork` | Start a new session from a managed `threadId` with its own first message. Requires write-enabled routing on Desktop attachments. |
| `session_history` | Request a page of user and assistant messages, including mid-turn guidance. Use `nextCursor` for earlier pages. |
| `session_steer` | Send `message` to an active plugin-owned turn using `threadId`, `hostConversationId` and `expectedTurnId`. A stale turn is rejected. |
| `session_interrupt` | Interrupt that exact turn with the same identifiers. Check `session_status` for the end event. The session remains available. |
| `session_list` | Pass `hostConversationId` for this bot's managed threads. Without it, use Codex `thread/list` for Desktop titles, IDs, update times and local rollout availability by absolute workspace. Accepts `searchTerm`, `cursor` and `limit` (default 15, maximum 50). |
| `session_read` | Include `hostConversationId` for a managed session and its controls. Use the ID alone for Desktop discovery. Omits the preview, turns and server-local runtime status. |
| `session_attach` | Bind a thread ID to one conversation. Start after the current history, including future completions of an in-progress turn. No past notifications. |
| `session_status` | Show managed threads, current control capabilities, Sidecar heartbeat, dispatch phase, question IDs and recent delivery receipts. |
| `session_result` | Retrieve up to 8,000 characters of final text from a selected attached thread, only on request. Supply `turnId` to pin one of the last 32 endings. This shares text with Antigravity. |
| `session_queue` | Resume an idle worker or send a Desktop follow-up using the Codex queue. Requires `allowQueue: true` on attach. Pass `autoResume: false` for queue-only delivery. |
| `session_question` | Read the question and options identified by `hostConversationId`, `threadId`, `turnId` and `questionId` from a wake. Check `answerIn` before asking the user. |
| `session_answer` | Only for `answerIn=antigravity`. Supply the same IDs and an `answers` array containing one explicit answer per question, in order. |
| `session_detach` | Remove the binding and unsent notices after any bridge-managed turn finishes. An in-flight notice can still arrive. Already queued work stays in Codex. |

Use **Conversation** on any session card to read recent messages. **Send** continues an idle plugin session or submits an authorized Desktop follow-up. **Steer** inserts guidance into a turn held by the plugin. **Interrupt** asks for confirmation and stops only that turn. No action forwards control to a different turn. Background sessions can present questions in the same dialog.

When Desktop owns the running turn, its separate app server handles live guidance and interruption. Click the Desktop session title to open the attached thread in Codex Desktop. The title also works with Enter or Space. On macOS the plugin uses the registered Codex app. Other platforms require a host that supports `codex://` links. This action sends no prompt and issues no queue or resume request.

### Finding a thread

The default list follows the current account's unarchived Desktop history, sorted by update time. Pass `nextCursor` as `cursor` with the same filters for another page. A thread with `hasLocalRollout: false` can be listed and inspected but cannot currently be watched or queued through this bridge.

Use `source: "local"` for the original file-based view by initial workspace, including subagents. This view uses the latest names in the Codex session index. It also serves as a fallback for basic lists when the CLI or list method is missing. Child labels combine the parent title and task name. `titleSource` distinguishes Codex titles, parent-derived labels and generic fallbacks. A title is display data. Use the full thread ID to select the target.

### Resuming an existing thread

A verified queue receipt reserves the submission until the matching user message appears. If a turn ends and the receipt is still marked queued, the bridge rechecks the native queue after a short grace period. Only a complete empty result with an unchanged binding and turn retires that reservation. Previous request IDs still deduplicate retries. No message is replayed. Native async replies are matched by question call ID and answer indices independently of the client message ID.

The bridge watches local `Codex Desktop` JSONL rollouts under `$CODEX_HOME/sessions` (default `~/.codex/sessions`). Use the same local account and Codex home for both apps. This depends on the rollout format. Cloud-only sessions and threads without those files are unsupported. Conversation IDs identify routing destinations. Use the plugin only with trusted local projects.

On the tested macOS build, Desktop owns a private stdio app server. A different server can report `notLoaded` even when Desktop is working. To send a task, attach the selected thread with `allowQueue: true`, then call `session_queue` with `hostConversationId`, `threadId`, `message` and preferably the last observed `expectedTurnId`. Queue access is revoked on workspace change or reattachment without the flag. Resumed sessions can retain the original thread's permissions, including broad access. Never send secrets.

1. The daemon reserves the thread under a shared lock and submits one `thread/queue/add` through Codex app-server. It rejects an existing backlog. A caller-supplied `requestId` (UUID) gives duplicate detection across reconnects for the last 64 submissions on that binding.
2. If Desktop holds the rollout open, it consumes the queue itself. Automatic recovery requires a completed or aborted previous turn, an unchanged workspace and turn, a healthy Sidecar, two clear macOS `lsof` checks, and the same single pending Codex queue entry. The bridge issues `thread/resume` on the original ID and lets Codex consume that entry. If the resumed thread stays idle, the bridge starts only the single matching queue entry by ID. It never resends the prompt via `turn/start`.
3. `status: queued` acknowledges submission. Inspect `dispatch.phase`, `dispatch.resume` and `dispatch.turnId` in `session_status` for execution. A matching Codex client message ID ties the queued request to the observed turn. `owner-present` means Desktop can pick it up. `bridge` means the daemon resumed it. An unknown owner, unsupported OS or a race can leave work queued. These checks cannot lock an independent Desktop process against reopening a thread. Avoid manual edits or reopening it during recovery.
4. If delivery is uncertain or the daemon exits mid-request, check the original session and queue before any retry. The plugin never automatically resubmits a prompt. Once the outcome is reconciled, detach and reattach to clear a stranded reservation. This also resets request history.

### Handling questions

Read `question.answerIn` on the session or `answerIn` from `session_question`. The board offers **Answer** for `antigravity`, **Answer in Codex** for `desktop`, and waits for confirmation for `pending`. Never send an answer using chat, `session_queue` or `session_steer`.

- An **async question** uses Codex's structured `send_user_message_question_reply` with the original call ID, question index, title and explicit answer. During a plugin-owned turn the plugin steers that payload on the owning connection. After the turn ends it can start the reply on the same managed worker or on the retained connection of an automatically resumed Desktop attachment. The latter stays available for up to 30 minutes with write permission. Opening it in Desktop releases the idle connection. This format depends on the installed Codex version.
- **Desktop-owned or disconnected attachments** require the original Codex question card. Queue permission alone cannot answer the card. A plain follow-up and a queue receipt never resolve a question. A new turn supersedes the previous prompt. Verify a `submitted` receipt against session status before taking further action. Do not retry uncertain deliveries.
- A **blocking request owned by the plugin** (resumed thread or background worker) waits on the original `item/tool/requestUserInput` RPC. Reply within 30 minutes while the daemon remains connected. Cancellation, expiry or a disconnect invalidates that request.
- A **blocking request owned by Desktop** must be answered in Desktop. The plugin can alert the coordinator when a matching request appears in the rollout. Some interactive requests are only visible to Desktop. The question relay cannot grant approvals or forward fields marked secret.

The Sidecar checks complete records every two seconds for questions, `task_complete` and `turn_aborted`. A stale working state (15 minutes), parse errors and missing terminal records cannot establish success. Notifications carry IDs and status through `agentapi send-message`. Text is retrieved separately when authorized. A receipt confirms API acceptance. A retry can deliver the same notice twice if interrupted during acknowledgment.

**New workers.** Pass `background: true` and a valid `hostConversationId` to `swarm_create`, then use the returned `swarmId` with `worker_spawn`. Background mode requires a recent Sidecar heartbeat, uses `workspace-write` for writers, and lets the host finish its current turn while workers run. Background swarms do not take over foreground hooks or implicit dispatch. Always pass the background swarm ID for its workers. If the Sidecar goes offline, the Stop hook also waits for background work. Board mentions wait behind pending questions, including when Steer active is checked. The worker can read the queued mentions after answering, and any unread mentions wake it when the turn ends. Use `worker_result` for managed workers. A turn ending never establishes that acceptance criteria passed.

## Configuration (Environment Variables)

All defaults enforce strict high-reasoning Codex execution out of the box and can be overridden via environment variables:

| Variable | Default | Description |
|---|---|---|
| `CODEX_SWARM_BIN` | `codex` | Path to the `codex` executable. |
| `CODEX_SWARM_MODEL` | `gpt-6.3-astra` | Default Codex model slug. |
| `CODEX_SWARM_ALLOWED_MODELS` | `gpt-6.3-astra` | Comma-separated allowlist, or `*` to permit any model. |
| `CODEX_SWARM_DEFAULT_EFFORT` | `xhigh` | Default reasoning effort (`xhigh`, `max`, or `ultra`). |
| `CODEX_SWARM_ALLOW_ALL_EFFORTS` | `0` | Set to `1` to permit `none`, `minimal`, `low`, `medium` and `high` if supported by the selected model. |
| `CODEX_SWARM_APPROVAL_POLICY` | `never` | Codex `approvalPolicy` (`never`, `on-request`, `untrusted`, `granular`). |
| `CODEX_SWARM_WRITE_SANDBOX` | `danger-full-access` | Sandbox for write-capable workers (`danger-full-access` or `workspace-write`). Read-only workers always use `read-only`. |
| `CODEX_SWARM_RESPECT_SYSTEM_PROXY` | `1` | Passes `--enable respect_system_proxy` when launching `codex app-server` (set `0` to disable). |
| `CODEX_SWARM_IDLE_MS` | `3600000` | Daemon idle auto-shutdown timeout (only when 0 workers are active). |
| `CODEX_SWARM_APP_HTML` | *(unset)* | Optional path override for live-reloading `ui/board.html` during UI development. |

---

## Development

```bash
npm install        # Installs devDependencies only (@modelcontextprotocol/ext-apps, esbuild)
npm run build:ui   # Compiles ui-src/ -> self-contained ui/board.html
npm test           # Runs unit tests (no live Codex API calls)
npm run test:live  # Runs live end-to-end integration tests against local codex app-server
npm run validate   # Validates plugin manifest and structure via agy CLI
```

## License

MIT — see [LICENSE](LICENSE).
