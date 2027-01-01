# AgentMux

**AgentMux** is a multi-agent multiplexer and orchestration suite for coding agents — letting one host agent coordinate, bridge, delegate, review, and combine work from external coding agents (such as **OpenAI Codex**, **Claude Code**, **Grok**, and more) with isolated Git worktrees, a shared `@mention` board, persistent session notifications, and a live interactive dashboard.

## Repository Structure

Each host platform lives in its own self-contained plugin directory under `plugins/`:

| Host Plugin | Path | Status | Commands |
|---|---|---|---|
| **Antigravity** | [`plugins/antigravity/`](plugins/antigravity/) | Available (OpenAI Codex backend; extensible to Claude Code, Grok, etc.) | `/mux-bot`, `/mux-swarm`, `/mux-delegate`, `/mux-arena`, `/mux-review` |
| **Codex** | [`plugins/codex/`](plugins/codex/) | Available (Antigravity via `agy acp`) | `$mux:bot`, `$mux:swarm`, `$mux:delegate`, `$mux:arena`, `$mux:review` |
| **Claude Code** | `plugins/claude-code/` | Planned | — |
| **Grok** | `plugins/grok/` | Planned | — |

## Arena

Use `$mux:arena` in Codex or `/mux-arena` in Antigravity when you want two independent approaches to the same question. The coordinator waits for both workers, verifies important points and produces one answer or implementation. For example, ask Arena to investigate an intermittent test failure and combine the best explanation with a regression test.

## Quick Start (Codex Plugin)

With Node.js 20+, Git, Codex and an authenticated Antigravity CLI, run these commands from this repository root.

```bash
codex plugin marketplace add "$PWD"
codex plugin add mux@agent-mux-local
```

In a new Codex conversation, select `$mux:delegate` and describe a task. Codex coordinates the work and calls Antigravity through the plugin's local MCP server. See the [Codex plugin guide](plugins/codex/README.md) for all five skills, worktree behavior, background updates and permissions.

## Quick Start (Antigravity Plugin)

See [`plugins/antigravity/README.md`](plugins/antigravity/README.md) for full documentation.

### Install from a local checkout

```bash
agy plugin validate plugins/antigravity --strict --json
agy plugin install "$PWD/plugins/antigravity"
```

### Install from GitHub

```bash
agy plugin install https://github.com/ztpublic/AgentMux/tree/main/plugins/antigravity
```

## Development

Both plugins run without runtime npm dependencies. Only rebuilding the Antigravity dashboard needs a dependency install.

```bash
npm --prefix plugins/antigravity install   # Dev dependencies (@modelcontextprotocol/ext-apps, esbuild)
npm run build:ui                           # Compiles ui-src/ -> self-contained ui/board.html
npm test                                   # Runs both offline test suites
npm run test:live                          # Runs live integration tests against local codex app-server
npm run test:live:codex                    # Runs real Antigravity turns through an isolated Codex install
npm run validate                           # Checks both plugins with their host CLIs
npm run validate:codex                     # Tests Codex discovery and dispatch with a mock agy
```

## License

MIT — see [LICENSE](LICENSE).
