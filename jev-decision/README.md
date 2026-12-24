# jev-decision (deprecated compatibility alias)

`jev-decision` has been renamed to **[`decision-switch`](../decision-switch/README.md)** in `0.2.5` now that the bridge routes across TypeSafe Jev / local Kev, OpenAI Decisions (`gpt-6-luna`), and Cloudflare Clef (`@cf/cloudflare/clef`).

## Staged `0.2.5` deprecation contract

To ensure zero-breakage upgrades across existing checkouts, manual MCP entries, and installed skills (such as `jevsweeper`):

1. **Runnable legacy launch path preserved:** `node jev-decision/server.mjs` (including `--check` and `--probe`) remains executable and delegates directly to [`../decision-switch/server.mjs`](../decision-switch/server.mjs). Unchanged manual MCP configurations launching `/path/to/ai-shed/jev-decision/server.mjs` continue working after `git pull`.
2. **Dual plugin MCP registration during `0.2.5`:** All four plugin manifests (`.claude-plugin/plugin.json`, `.codex-plugin/mcp.json`, `.cursor-plugin/mcp.json`, and `mcp_config.json`) register canonical `decision-switch` alongside deprecated `jev-decision`, so callers invoking `mcp__jev-decision__decision_evaluate`, `mcp__plugin_ai-shed_jev-decision__decision_evaluate`, or `ai-shed_jev-decision` continue working until downstream skills complete migration.
3. **Tool compatibility:** Both registrations expose `decision_evaluate`, `decision_status`, and legacy alias `jev_status`.

See **[`decision-switch/README.md`](../decision-switch/README.md)** for full provider setup, environment variables, and canonical configuration.
