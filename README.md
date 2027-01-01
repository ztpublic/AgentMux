# AgentMux

**AgentMux** is a multi-agent multiplexer and orchestration suite for coding agents — letting one host agent coordinate, bridge, delegate, review, and blindly benchmark external coding agents (such as **OpenAI Codex**, **Claude Code**, **Grok**, and more) with isolated Git worktrees, a shared `@mention` board, persistent session notifications, and a live interactive dashboard.

## Repository Structure

Each host platform lives in its own self-contained plugin directory under `plugins/`:

| Host Plugin | Path | Status | Slash Commands |
|---|---|---|---|
| **Antigravity** | [`plugins/antigravity/`](plugins/antigravity/) | Available (OpenAI Codex backend; extensible to Claude Code, Grok, etc.) | `/mux-bot`, `/mux-swarm`, `/mux-delegate`, `/mux-arena`, `/mux-review` |
| **Codex** | `plugins/codex/` | Planned | — |
| **Claude Code** | `plugins/claude-code/` | Planned | — |
| **Grok** | `plugins/grok/` | Planned | — |

## Quick Start (Antigravity Plugin)

See [`plugins/antigravity/README.md`](plugins/antigravity/README.md) for full documentation.

### Install from a local checkout

```bash
agy plugin validate plugins/antigravity --strict --json
agy plugin install "$PWD/plugins/antigravity"
```

### Install from GitHub

```bash
agy plugin install https://github.com/ztpublic/agent-mux/tree/main/plugins/antigravity
```

## Development

Root convenience scripts forward to `plugins/antigravity/`:

```bash
npm --prefix plugins/antigravity install   # Dev dependencies (@modelcontextprotocol/ext-apps, esbuild)
npm run build:ui                           # Compiles ui-src/ -> self-contained ui/board.html
npm test                                   # Runs unit, session-bridge, and arena tests
npm run test:live                          # Runs live integration tests against local codex app-server
npm run validate                           # Validates plugins/antigravity via agy CLI
```

## License

MIT — see [LICENSE](LICENSE).
