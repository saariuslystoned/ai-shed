# AI Shed

[AI Shed](https://github.com/saariuslystoned/ai-shed) is a multi-harness MCP plugin. Use individual tools locally, delegate jobs to ACP workers, or connect a GitHub App to turn issues into draft pull requests. No remote host, repository owner, or App is enabled by default.

## Start locally

Use Node.js 24. Most tool servers need no npm install. For example, check the read-only gateway configuration without calling a model:

```sh
git clone https://github.com/saariuslystoned/ai-shed.git
cd ai-shed
node tool-gateway/server.mjs --check
```

In an MCP client, register `node` with the absolute path to `tool-gateway/server.mjs` as its argument. Or use the plugin manifests for Claude Code, Codex, Cursor, or Antigravity. For example, in Claude Code:

```sh
claude plugin marketplace add saariuslystoned/ai-shed
claude plugin install ai-shed@ai-shed
```

For delegation, install and sign in to the chosen vendor CLI separately (`cursor-agent` for `cursor-acp`, `grok` for `grok-acp`, `muse` for `muse-acp`, or `agy_acp_server.par` for `antigravity-acp`; see [routes](docs/ROUTES.md#acp-delegation-bridges) for the subscription/auth split between `cursor-agent` and `grok`). Prepare the pinned runtime from the plugin checkout, using the same Node version as your client:

```sh
node acp-runtime/prepare.mjs --bridge cursor-acp
# Alternatively, prepare all four bridges:
node acp-runtime/prepare.mjs --all
```

Restart the client and call the bridge's `*_readiness` tool before delegating. Re-prepare after source or Node changes. Local workers default to `approve-reads`; authenticated remote service and builder setup are separate, optional steps.

## Configure

The owner file is `$AI_SHED_CONFIG_DIR/config.json` (default `~/.config/ai-shed/config.json`). Start with `{"version":1,"tenants":[]}`. Keep credentials out of it and out of Git. See [configuration](docs/CONFIG.md), [service setup](docs/SERVICE.md), and [issue builder](docs/BUILDER.md).

See [routes](docs/ROUTES.md) for available tools and [the feature map](FEATURE_MAP.md) for entry points and test coverage.

## Verify

With Node 24, Python 3, Git and actionlint on PATH:

```sh
for p in antigravity-acp cursor-acp grok-acp muse-acp muse-agent-acp; do
  npm ci --ignore-scripts --no-audit --no-fund --prefix "$p"
done
./bin/verify-ai-shed quick
```

The quick tier is offline. `full` also checks installed dependency trees. `live` inspects a configured machine and is not a CI test.

[MIT](LICENSE) · [Vision](VISION.md) · [Contributing](CONTRIBUTING.md). Third-party tools and services retain their own licenses and terms.
