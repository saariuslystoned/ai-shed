# tool-gateway

Zero-dependency Progressive MCP Tool Gateway for `ai-shed`. Exposes 5 compact meta-tools so Claude Code, Codex (GPT), Cursor, Antigravity, Pi, OpenClaw (Operator), and Grok Bot can discover and call Local backends (`okf-recall`, `ai-shed-memory`, `api-oracle`, `decision-switch`, `stitch-mcp`, `notebooklm-mcp`, `gemini-tools`, `gcp-cloudshell-acp`, `unifi`, `docs-guide`, and ACP brokers) through a single MCP registration without burning 15k+ tokens of eager tool schemas or hitting client tool limits.

## Meta-tool contract

1. **`gateway_list_backends`** (`{ refresh?, profile? }`) — lists backends allowlisted for the caller's L4 profile, with enabled/health state, circuit-breaker state, and tool counts (`null` until lazily connected unless `refresh: true`).
2. **`gateway_search_tools`** (`{ query?, backend?, limit?, profile? }`) — lazily connects to matching enabled backends and returns compact matches (`backend`, `name`, `summary`, `readOnly`, `argsHint`) without full JSON schemas.
3. **`gateway_describe`** (`{ backend, tool?, tools?, profile? }`) — returns full `inputSchema`, description, and annotations for up to 20 allowlisted tools on a backend. Fails closed on disallowed backends/tools or read-only mutation blocks.
4. **`gateway_run_tool`** (`{ backend, tool, arguments?, timeoutMs?, profile? }`) — enforces profile, backend, tool pattern, and mutation-deny gates before lazily connecting and dispatching `tools/call` within clamped timeout bounds (`250ms`–`300000ms`).
5. **`gateway_debug_recent_calls`** (`{ limit?, backend?, status?, profile? }`) — inspects the bounded in-memory ring buffer (default capacity `100`) of recent calls with `decision`, `status`, `latencyMs`, `errorCode`, and strict redaction of tokens, secrets, auth headers, JWTs, and private keys.

### Optional eager hot-path pass-through

By default (`eagerTools: []`), `tools/list` advertises only the 5 meta-tools above. Profiles (or `AI_SHED_TOOL_GATEWAY_EAGER_TOOLS=backend:tool,...`) may expose up to 5 hot-path pass-through tools (`<backend>__<tool>`), gated through the same profile/mutation policy.

## L4 profile & fail-closed security model

Built-in profiles (`ai-shed.agent-profile.v1`):

- `readonly` (default when unpinned in local stdio mode): `mutatesRepos: false`, `readOnly: true`, `denyMutations: true`
- `docs-guide`: `mutatesRepos: false`, `readOnly: true`, `allowedBackends: ["docs-guide", "okf-recall", "notebooklm-mcp"]`
- `developer`: `mutatesRepos: true`, `readOnly: false`, ExampleTeam dev backends
- `operator`: `mutatesRepos: true`, `readOnly: false`, full Operator Local + `ai-shed` backend set

Fail-closed invariants:
- **Unknown profiles** or **unlisted backends** are rejected (`UNKNOWN_PROFILE`, `BACKEND_NOT_ALLOWED`).
- **Pinned profiles** (via `--profile`, `AI_SHED_TOOL_GATEWAY_PROFILE`, or HTTP Bearer token binding) cannot be overridden by tool arguments or `X-Gateway-Profile` (`PROFILE_MISMATCH`).
- **Read-only / `mutates_repos: false` profiles** block mutating tools and unannotated tools lacking `readOnlyHint: true` or explicit `readOnlyTools` allowlisting (`MUTATION_DENIED`).
- **Per-backend circuit breaker** opens after consecutive transport/init/timeout failures (`failureThreshold: 3`, `cooldownMs: 30000`) and fails fast with `CIRCUIT_OPEN` during cooldown to prevent reconnection storms.
- **Scrubbed child environments** forward only minimal OS essentials plus backend-declared `passEnv` variables; gateway tokens never reach child stdio backends.
- **Zero machine pinning**: workspace/repo roots resolve via `AI_SHED_REPOS_ROOT` or `os.homedir()`, never hardcoded OS-specific user home directory paths.

### Overlay config schema (`--config` / `AI_SHED_TOOL_GATEWAY_CONFIG`)

```json
{
  "defaultProfile": "readonly",
  "debugBufferSize": 100,
  "backends": {
    "okf-recall": {
      "transport": "http",
      "url": "https://worker-1.<tailnet>/okf/mcp",
      "authEnv": "AI_SHED_OKF_MCP_TOKEN",
      "readOnlyTools": ["okf_search", "okf_read"],
      "timeoutMs": 15000
    },
    "custom-stdio": {
      "transport": "stdio",
      "command": "node",
      "args": ["${AI_SHED_REPOS_ROOT}/example-org/example/server.mjs"],
      "passEnv": ["EXAMPLE_TOKEN"],
      "readOnlyTools": ["example_get"]
    }
  },
  "profiles": {
    "researcher": {
      "schema": "ai-shed.agent-profile.v1",
      "mutates_repos": false,
      "allowedBackends": ["okf-recall", "custom-stdio"],
      "allowTools": ["okf_*", "example_get"],
      "denyTools": ["*_delete"],
      "eagerTools": ["okf-recall:okf_search"]
    }
  }
}
```

## Connecting to a remote gateway

Run the loopback gateway behind an authenticated TLS proxy such as Tailscale Serve. Set `AI_SHED_TOOL_GATEWAY_URL` to the published MCP endpoint. Clients have two options:

- **Direct Streamable HTTP** (for harnesses with native HTTP + Bearer support, e.g. OpenClaw / Claude Code / Codex / Cursor)
- **Portable stdio-to-HTTP bridge (`node tool-gateway/client-proxy.mjs`)** for uniform cross-OS support and dynamic token commands (`AI_SHED_TOOL_GATEWAY_TOKEN_CMD`, cached in-memory only, never written to disk or logged).

### Server commands

```sh
# Readiness check (offline, zero secrets)
node tool-gateway/server.mjs --check

# Local stdio MCP server (used directly by ai-shed plugin manifests)
node tool-gateway/server.mjs --profile readonly

# Loopback HTTP JSON-RPC 2.0 server (publish via Tailscale Serve / Cloudflare Access)
AI_SHED_TOOL_GATEWAY_TOKENS="$(printf '%s' "$TOKEN" | shasum -a 256 | awk '{print $1}')=maintainer:operator" \
AI_SHED_TOOL_GATEWAY_PUBLIC_HOSTS="worker-1.<tailnet>" \
node tool-gateway/server.mjs --transport http --host 127.0.0.1 --port 8766

# Or reload/revoke tokens live via a tokens file (--tokens-file / AI_SHED_TOOL_GATEWAY_TOKENS_FILE, SIGHUP or mtime change)
# Note: when supplying AI_SHED_TOOL_GATEWAY_TOKENS purely via startup process.env, restart the daemon after revoking or rotating tokens.
node tool-gateway/server.mjs --transport http --host 127.0.0.1 --port 8766 --tokens-file /path/to/gateway-tokens.txt

# Portable stdio-to-HTTP client bridge readiness check
AI_SHED_TOOL_GATEWAY_URL="https://worker-1.<tailnet>/mcp" \
AI_SHED_TOOL_GATEWAY_TOKEN_CMD="/path/to/token-helper" \
node tool-gateway/client-proxy.mjs --check
```

## Drop-in configs across harnesses

Replace `<path-to-ai-shed>` with your checkout/plugin path (or rely on the `ai-shed` plugin's built-in `tool-gateway` stdio entry). All snippets below avoid hardcoded machine usernames and secrets.

### 1. Claude Code (`~/.claude.json` or project `.mcp.json`)

**Via portable `client-proxy.mjs` (recommended across macOS + Linux):**

```json
{
  "mcpServers": {
    "tool-gateway": {
      "command": "node",
      "args": ["<path-to-ai-shed>/tool-gateway/client-proxy.mjs"],
      "env": {
        "AI_SHED_TOOL_GATEWAY_URL": "https://worker-1.<tailnet>/mcp",
        "AI_SHED_TOOL_GATEWAY_PROFILE": "operator",
        "AI_SHED_TOOL_GATEWAY_TOKEN_CMD": "/path/to/token-helper"
      }
    }
  }
}
```

**Direct Streamable HTTP:**

```json
{
  "mcpServers": {
    "tool-gateway": {
      "type": "http",
      "url": "https://worker-1.<tailnet>/mcp",
      "headers": {
        "Authorization": "Bearer ${AI_SHED_TOOL_GATEWAY_TOKEN}",
        "X-Gateway-Profile": "operator"
      }
    }
  }
}
```

### 2. Codex (GPT) (`~/.codex/config.toml`)

**Via portable `client-proxy.mjs`:**

```toml
[mcp_servers.tool-gateway]
command = "node"
args = ["<path-to-ai-shed>/tool-gateway/client-proxy.mjs"]

[mcp_servers.tool-gateway.env]
AI_SHED_TOOL_GATEWAY_URL = "https://worker-1.<tailnet>/mcp"
AI_SHED_TOOL_GATEWAY_PROFILE = "operator"
AI_SHED_TOOL_GATEWAY_TOKEN_CMD = "/path/to/token-helper"
```

**Direct Streamable HTTP:**

```toml
[mcp_servers.tool-gateway]
url = "https://worker-1.<tailnet>/mcp"
bearer_token_env_var = "AI_SHED_TOOL_GATEWAY_TOKEN"
```

### 3. Cursor (`~/.cursor/mcp.json`)

**Via portable `client-proxy.mjs`:**

```json
{
  "mcpServers": {
    "tool-gateway": {
      "command": "node",
      "args": ["<path-to-ai-shed>/tool-gateway/client-proxy.mjs"],
      "env": {
        "AI_SHED_TOOL_GATEWAY_URL": "https://worker-1.<tailnet>/mcp",
        "AI_SHED_TOOL_GATEWAY_PROFILE": "operator",
        "AI_SHED_TOOL_GATEWAY_TOKEN_CMD": "/path/to/token-helper"
      }
    }
  }
}
```

**Direct Streamable HTTP:**

```json
{
  "mcpServers": {
    "tool-gateway": {
      "url": "https://worker-1.<tailnet>/mcp",
      "headers": {
        "Authorization": "Bearer ${env:AI_SHED_TOOL_GATEWAY_TOKEN}",
        "X-Gateway-Profile": "operator"
      }
    }
  }
}
```

### 4. Antigravity (`~/.gemini/antigravity/mcp_config.json`)

**Via portable `client-proxy.mjs` (or local `ai-shed` plugin `tool-gateway`):**

```json
{
  "mcpServers": {
    "tool-gateway": {
      "command": "node",
      "args": ["<path-to-ai-shed>/tool-gateway/client-proxy.mjs"],
      "env": {
        "AI_SHED_TOOL_GATEWAY_URL": "https://worker-1.<tailnet>/mcp",
        "AI_SHED_TOOL_GATEWAY_PROFILE": "operator",
        "AI_SHED_TOOL_GATEWAY_TOKEN_CMD": "/path/to/token-helper"
      }
    }
  }
}
```

**Direct Streamable HTTP:**

```json
{
  "mcpServers": {
    "tool-gateway": {
      "serverUrl": "https://worker-1.<tailnet>/mcp",
      "headers": {
        "Authorization": "Bearer ${AI_SHED_TOOL_GATEWAY_TOKEN}",
        "X-Gateway-Profile": "operator"
      }
    }
  }
}
```

### 5. Pi (`~/.pi/agent/mcp.json` / agent MCP config)

**Via portable `client-proxy.mjs`:**

```json
{
  "mcpServers": {
    "tool-gateway": {
      "command": "node",
      "args": ["<path-to-ai-shed>/tool-gateway/client-proxy.mjs"],
      "env": {
        "AI_SHED_TOOL_GATEWAY_URL": "https://worker-1.<tailnet>/mcp",
        "AI_SHED_TOOL_GATEWAY_PROFILE": "operator",
        "AI_SHED_TOOL_GATEWAY_TOKEN_CMD": "/path/to/token-helper"
      }
    }
  }
}
```

## Dedicated listeners

The optional `shell.mjs` and `shell-live.mjs` listeners use separate binding files and never mount the general gateway. Live jobs require a complete `shell` section in [owner config](../docs/CONFIG.md), an authenticated loopback worker, and an operator-provided routing and estimation service. Leave them disabled unless you run those dependencies.
