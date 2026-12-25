# Routes

| Need | Entry point | Boundary |
| --- | --- | --- |
| Run one tool | [Tool gateway](../tool-gateway/README.md) | Read-only profile by default; explicit backend and tool lists |
| Delegate work | `node acp-runtime/launcher.mjs <bridge>` | Prepared `cursor-acp`, `antigravity-acp`, `muse-acp`, or `grok-acp` runtime |
| Share a worker | [HTTP service](SERVICE.md) | Loopback server, authenticated callers, repository owner allowlist |
| Build from an issue | [Builder](BUILDER.md) | Signed GitHub events, repository checks, leased work, draft PR |
| Evaluate a decision | [Decision switch](../decision-switch/README.md) | Explicit provider; no automatic fallback |
| Use Google tools | [Stitch](../stitch-mcp/README.md), [NotebookLM](../notebooklm-mcp/README.md), [Gemini](../gemini-tools/README.md), [Cloud Shell](../gcp-cloudshell-acp/README.md) | Each server has its own credential and capability checks |

The plugin manifests omit a client's own worker to avoid self-delegation. For a single tool, register its `server.mjs` directly rather than adding the full plugin.

## ACP delegation bridges

Each bridge keeps a stable `<name>-acp` ID and wraps its matching vendor CLI:

| Bridge | CLI | Subscription pool | Auth & headless note |
| --- | --- | --- | --- |
| `cursor-acp` | `cursor-agent acp` | Legacy Cursor / Grok Build App multi-model plan | OS keychain on macOS (requires an unlocked login keychain on headless Macs) |
| `grok-acp` | `grok agent stdio` | Standalone xAI `grok` CLI plan (`grok-4.7`, `grok-4.7-build-fast`, `grok-4.6`, `grok-4.5`) | File-based (`$GROK_HOME/auth.json`, `grok login --device-auth`); works headless |
| `muse-acp` | `muse serve` | Muse Code plan | File-based; works headless |
| `antigravity-acp` | `agy_acp_server.par` | Personal Google OAuth (`GEMINI_HOME`, requires `"useG1Credits": false`) | OS keychain / OAuth profile |

Cursor rebranded to Grok Build while keeping `cursor-agent` and `grok` as separate CLIs and billing pools; `cursor-acp` and `grok-acp` stay separate bridges until those plans unify.
