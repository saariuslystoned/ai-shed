# `notebooklm-mcp`

Zero-dependency stdio MCP server for Google NotebookLM in `ai-shed`, enforcing a strict two-tier capability boundary over consumer Boq RPCs (`batchexecute` and `GenerateFreeFormStreamed`).

## Capability Modes

1. **Default `observe` mode (`7` tools, all strictly read-only):**
   - `notebooklm_status`: Value-free local readiness and allowlist summary (`--check` CLI equivalent).
   - `notebook_list` (`wXbhsf`): List accessible notebooks, filtered to `AI_SHED_NOTEBOOKLM_ALLOWED_IDS` when configured.
   - `notebook_get` (`rLM1Ne` + `EEr8Nb`): Read notebook metadata, source summaries, and Connected Apps preferences (`ListNotebookToolsetPreferences`).
   - `source_list` (`rLM1Ne`): List indexed sources and processing states.
   - `source_read` (`hizoJc` + `tr032e`): Read full indexed source text plus optional summary/keywords guide.
   - `notebook_search_passages` (`ASU5Oe`): Retrieve grounded source passages (`RetrieveRelevantChunks`) sorted globally by relevance rank across sources (with unranked entries preserved stably at the end) before applying `limit`, without creating server-persisted chat turns.
   - `quota_status` (`EylDcb`): Inspect NotebookLM quota summary.

2. **Opt-in `query` mode (`AI_SHED_NOTEBOOKLM_ENABLE_ASK=1`, `8` tools):**
   - Registers `notebook_ask` using the live-verified 9-slot `GenerateFreeFormStreamed` payload (`laWbsf`, sending `slot[4] = null` for server-assigned chat threads, correlating the persisted `conversationId` to the originating query and answer via `ConversationTurnKey` + `hPTbtc` + `khqZz` turn-history verification, and decoding `citedSourceIds` strictly from `CitationSource.ingestedSource` at `first[4][3][i][1][5]` intersected with the notebook's verified `rLM1Ne` source set), local `hPTbtc` thread-membership verification for explicit `conversationId` arguments, and detached in-process polling (`detach: true` / `taskId`).
   - Structural, destructive, sharing, Studio artifact generation, and Connected Apps write RPCs (`s0tc2d`, `CCqFvf`, `WWINqb`, `tGMBJ`, `izGDGc`, `R7cb6c`, `QDy5Rd`, `x8h5wd`) are never registered in either mode.

## Session Resolution & Guardrails

- **Rung 1:** `AI_SHED_NOTEBOOKLM_STORAGE_STATE` explicit Playwright `storage_state.json` path.
- **Rung 2:** `~/.notebooklm/profiles/<AI_SHED_NOTEBOOKLM_PROFILE>/storage_state.json` (fails closed when set and missing; never falls back to another account).
- **Rung 3:** `~/.notebooklm/storage_state.json` (or `~/.notebooklm/profiles/default/storage_state.json`).
- **Owner-only permissions:** Refuses symlinks, directories, and any `storage_state.json` whose POSIX mode has group/other bits set (`chmod 600` required).
- **RFC 6265 host, path & `Secure` cookie scoping:** Matches stored Playwright cookies against each request URL's host (respecting host-only vs `.`-prefixed domain cookies and blocking sibling Google product hosts such as `myaccount.google.com`, `accounts.google.com`, and `notebook.google.com`), path (RFC 6265 §5.1.4 segment-boundary matching across `/` and `/_/LabsTailwindUi/...`), and `Secure` flag before resolving duplicate cookie names by path/domain specificity.
- **Master-token refusal:** Hard-refuses `master_token.json` paths, `master_token` JSON keys, and `*NOTEBOOKLM*MASTER_TOKEN*` environment variables.
- **Notebook, source & conversation membership guard:** Set `AI_SHED_NOTEBOOKLM_ALLOWED_IDS=uuid-1,uuid-2` to filter `notebook_list` and refuse out-of-scope `notebookId` calls locally before any network request. Source-scoped operations (`source_read`, `notebook_search_passages` with `sourceIds`, and `notebook_ask` with `sourceIds`) verify that every requested `sourceId` belongs to the target `notebookId` via `rLM1Ne` before issuing downstream RPCs (`hizoJc`, `tr032e`, `ASU5Oe`, or `GenerateFreeFormStreamed`). Explicit `conversationId` arguments to `notebook_ask` (sync or detached) verify that the conversation appears in the target notebook's `hPTbtc` session listing before calling `GenerateFreeFormStreamed` (`conversation-not-in-notebook` on mismatch).
- **Detached task session binding:** Detached `notebook_ask` tasks (`detach: true` / `taskId`) are bound to a SHA-256 fingerprint of the originating session route and re-verified against active credentials, permissions (`0600`), session identity, and `AI_SHED_NOTEBOOKLM_ALLOWED_IDS` on every poll.
- **Untrusted content framing:** All returned titles, source text, passages, and grounded answers carry `untrusted_content: true`.

## CLI Usage

```sh
node notebooklm-mcp/server.mjs --check
node --test notebooklm-mcp/test/*.test.mjs
```
