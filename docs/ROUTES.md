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
