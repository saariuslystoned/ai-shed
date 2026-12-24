# Optional HTTP worker

Prepare `antigravity-acp` on the serving machine. Set `tenants` and absolute `reposRoot` in [owner config](CONFIG.md). Repositories live at `<reposRoot>/<owner>/<repo>`. For isolation set `AI_SHED_ACP_AGENT_USER` and `AI_SHED_ACP_AGENT_HOME` to a separate, unprivileged account and its absolute home. Without isolation the worker runs as the service user.

Configure an authentication mode before starting:

- `AI_SHED_ACP_TAILNET_CALLERS`: comma-separated `<sha256-hex>=<label>` mappings for high-entropy bearer tokens. Never put raw tokens in the map. Use distinct digests for `AI_SHED_ACP_TAILNET_VIEWERS` and `AI_SHED_ACP_TAILNET_GROKBOT_RECEIPTS` if needed.
- Or configure Cloudflare Access with `AI_SHED_ACP_ACCESS_TEAM_DOMAIN`, `AI_SHED_ACP_ACCESS_AUD` and `AI_SHED_ACP_REMOTE_CALLERS` (`<client-id>=<label>`). Viewer access is separate.

Run `npm run serve --prefix antigravity-acp` with these settings in the environment. The service binds loopback on port 8765 by default. Keep it behind a trusted TLS proxy; set `publicHost` for its Host header and `sessionBaseUrl` for links. Unauthenticated MCP calls must fail. A permitted caller uses `/mcp` to start, inspect, steer and cancel jobs. Authorize write-capable sessions only on trusted, isolated machines.

On macOS `scripts/shed-serve.sh` reads literal `KEY=VALUE` lines from a user-owned mode-0600 `shed.env` in the config directory. `SHED_ENV_FILE` and `SHED_NODE_BIN` override its file and pinned Node directory. `--check` validates startup files without launching the service. Review provisioning and deployment scripts before using them; neither is needed for local stdio.
