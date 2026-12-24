# stitch-mcp

Zero-dependency local stdio MCP server in `ai-shed` that connects Claude Code,
Codex, Cursor, and Antigravity directly to Google's official Stitch MCP
(`/mcp` V1 and `/mcp/v2` Canvas V2 + `stitch://` / `ui://` resources) and REST
endpoints for screen uploads and Loop discovery, plan retrieval, and saves.

- **No third-party packages.** Runs on plain Node 22+ (`fetch` + `node:readline`),
  matching `decision-switch`. No `@_davideast/stitch-mcp` or `npx` wrapper needed.
- **Upstream first:** upstream tools and their schemas come from Stitch's own
  `tools/list`, fetched once per server process. A tool or field Google adds
  appears without an ai-shed release. `upstream-tools.json` is a snapshot of
  that list, served only when Stitch cannot be reached; refresh it with
  `--refresh-tools` instead of editing schemas by hand.
- **ai-shed additions, kept small and explicit:**
  - `stitch_status` reports the configured route and MCP version (`v1` or `v2`).
    `stitch_upload_file` (with optional `deviceType`, defaulting to `DESKTOP`
    for `.html`/`.htm`) and `stitch_download_screen` handle HTML, `DESIGN.md`,
    and high-res screenshots in-process.
  - Read-only Loop discovery tools (`GET /v2alpha/*` only; zero mutations):
    - `stitch_loop_list_workspaces`: lists accessible Loop workspaces (`name`,
      `displayName`, `organization`, `repositoryCount`, `userCount`,
      `nextPageToken`).
    - `stitch_loop_list_goals`: lists workspace Loop goals preserving live
      `health`, `healthReason`, `autonomyLevel`, `objective`, and `states`.
    - `stitch_loop_find_solutions`: lists compact solution cards (`name`,
      `title`, `spec.summary`, `insights`, `solutionSetInfo.recommendedRank`,
      `taskCreated`, `specMarkdownBytes`) with optional `insightId` /
      `recommendedRank` filters and live schema-drift normalization
      (`comparisonData.axes[]`, `Insight.etag`, `artifacts`).
  - `stitch_loop_get_solution` takes the canonical `workspaceId` and exact
    `solutionId` of a selected Loop option. It reads one assessment with
    `GET /v2alpha/workspaces/{workspaceId}/assessments/{solutionId}` and
    returns the complete `specMarkdown` verbatim, the title, linked insight
    IDs, last update time, normalized optional live drift fields, and request
    provenance.
  - `stitch_loop_save_plan` replaces `specMarkdown` on one exact Loop option.
    Pass `workspaceId`, `solutionId`, and the full replacement `specMarkdown`.
    Pass `expectedUpdatedAt` from the export to check for a stale draft before
    saving. The tool sends one PATCH with `updateMask=spec.specMarkdown` and
    verifies the text with a fresh GET. It returns `status: "ok"` when the
    stored text matches, including `changed: false` if it already matched.
    On `status: "unverified"`, read the current plan before retrying. The
    freshness check applies to the pre-read, since the assessment endpoint
    exposes no version precondition.
    Start is a separate action.
  - `get_screen` also takes `projectId` + `screenId` and forwards only the
    `name` live Stitch accepts (extra fields are rejected as invalid).
  - `upload_design_md` also takes plain `designMd` text and sends it as
    `designMdBase64`.
- **Canvas V2 (`/mcp/v2`), MCP App visibility, and resources:**
  - Set `STITCH_MCP_VERSION=v2` (default `v1`) or point `STITCH_BASE_URL` to
    `https://stitch.googleapis.com/mcp/v2` to route upstream tool calls to
    Canvas V2.
  - Upstream tools with `_meta.ui.visibility: ["app"]` (UI-only handlers) are
    withheld from LLM callers unless the MCP client advertises the
    `io.modelcontextprotocol/ui` extension capability or
    `STITCH_INCLUDE_APP_TOOLS=1` is set.
  - `resources/list`, `resources/templates/list`, and `resources/read` forward
    to upstream Stitch (`stitch://projects/{project_id}/files/{+path}` and
    `ui://stitch.googleapis.com/project-viewer`), with clean empty-list
    fallbacks when an upstream does not implement resources.
  - Legacy V1 `HTTP 400` (`"requires a Stitch canvas project"`) errors on V2
    calls are classified as `reason: "legacy-v1-project"` with upgrade guidance
    instead of raw transport errors.
- Prefer the official `@google/stitch` CLI and its `stitch mcp start` server
  where they cover a need; extend here only for what they lack, and offer
  fixes upstream ([google-labs-code/stitch-sdk](https://github.com/google-labs-code/stitch-sdk)).

## Routes

Picked from local settings on every call, first match wins:

| Setting | Route |
| --- | --- |
| `STITCH_DISABLED=1` | none (`disabled`) |
| `STITCH_API_KEY` in the server's environment | `X-Goog-Api-Key` to `/mcp` or `/mcp/v2` (`env`) |
| macOS Keychain item `google-stitch` (or `STITCH_KEYCHAIN_SERVICE`) | `X-Goog-Api-Key` to `/mcp` or `/mcp/v2` (`keychain`) |
| none of the above | none (`credentials-unavailable`) |

Optional endpoint selectors: `STITCH_MCP_VERSION=v1|v2` (default `v1`),
`STITCH_BASE_URL` (https or loopback http), and `STITCH_INCLUDE_APP_TOOLS=1`.

## Set up on a Mac (once)

Configure the `stitch` selector in [owner config](../docs/CONFIG.md) before syncing your 1Password item
into macOS Keychain (`google-stitch`) and verify the route in one attended
desktop-app batch:

```sh
node stitch-mcp/server.mjs --sync-1pass
node stitch-mcp/server.mjs --check   # route status, no network, no key shown
node stitch-mcp/server.mjs --probe   # live tools/list check against Google Stitch
node stitch-mcp/server.mjs --refresh-tools  # rewrite upstream-tools.json from live tools/list
```

## Tests

```sh
node --test stitch-mcp/test/*.test.mjs
```
