# Codex Swarm — Antigravity Multi-Agent Plugin

An [Antigravity](https://antigravity.google) plugin that turns **Gemini** into a lean **Coordinator & Synthesizer** while orchestrating parallel **OpenAI Codex** workers over `codex app-server` (`gpt-6.3-astra` at `xhigh` / `max` / `ultra`)—complete with a shared `@mention` board, Git worktree isolation, independent adversarial review, and a live interactive MCP App dashboard.

## Why Codex Swarm?

- **Quota & Strength Synergy:** Keep Gemini focused on high-leverage orchestration, architecture trade-offs, creative framing, and final synthesis, while offloading heavy multi-file exploration, evidence gathering, implementation, and test/debug loops to local Codex workers.
- **Slash-Command Activated (Zero Global Pollution):** No global `~/.gemini/AGENTS.md` required. Normal Antigravity sessions stay completely untouched until you invoke `/codex-swarm`, `/codex-delegate`, or `/codex-review`.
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
