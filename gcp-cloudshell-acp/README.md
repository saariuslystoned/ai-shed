# gcp-cloudshell-acp

Dependency-free Node 24 MCP server and raw ACP stdio transport proxy for running live **Antigravity CLI (`agy acp`)** sessions inside **Google Cloud Shell** over raw non-PTY `gcloud cloud-shell ssh` stdio.

Transport and permissions:
- Launches `env CLOUD_SHELL=true [DEVSHELL_PROJECT_ID=...] [GOOGLE_CLOUD_PROJECT=...] agy acp --process-per-session --sandbox --disable-telemetry` over raw non-PTY `gcloud cloud-shell ssh --authorize-session --command=...` (`gcloud 585.0.0` sets `tty=not args.command` -> `ssh -T`; never passes `-t`/`-T` in `--ssh-flag` and never wraps ACP in `tmux`).
- Runs a 28-minute (`1680 s`) background `AuthorizeEnvironment` keepalive (`MIN_CREDS_EXPIRY = 30m` minus 2m safety margin) while sessions stay active.
- Hardens `--command` framing against `gcloud 585.0.0`'s naive `args.command.split(' ')` pipeline via stdin-preserving base64 `bash -c` encoding when commands contain quotes, spaces, or shell metacharacters.
- Enforces fail-closed `approve-reads` by default (`SAARIUS_ACP_PERMISSION_MODE` or `~/.config/ai-shed/permission-mode`), blocking all `edit`/`execute` tool calls. Under explicit break-glass `approve-all` (matching `ai-shed`'s other ACP lanes), retains best-effort shell guardrails on `gcloud` secret-exposure commands and hard-denies `--dangerously-skip-permissions` (including after shell quote removal, ANSI-C/locale decoding, and wrapper unwrapping), while relying on remote Cloud Shell Google account IAM—not static lexical inspection of arbitrary Python/Node scripts—as the authoritative credential boundary.
- Scrubs tokens, JWTs, cookies, emails, Gaia IDs, project numbers, Cloud Shell env UUIDs, and host home paths before returning outputs or diagnostics.

## Modes

### 1. MCP Server (installed automatically via `ai-shed` plugin)
```bash
node gcp-cloudshell-acp/server.mjs           # stdio MCP server (7 tools)
node gcp-cloudshell-acp/server.mjs --check   # offline local prereq & permission check
node gcp-cloudshell-acp/server.mjs --probe --project <gcp-project-id>
```

Exposed MCP tools:
- `gcp_cloudshell_acp_readiness` — offline prereq/permission check; optional `probe: true` runs a live read-only ACP `initialize` + `session/new` + `session/close` handshake.
- `gcp_cloudshell_acp_delegate` — submit a bounded prompt to remote Cloud Shell `agy acp`; returns a `jobId`.
- `gcp_cloudshell_acp_status` — compact redacted status, telemetry, keepalive stats, and recent tool calls.
- `gcp_cloudshell_acp_result` — bounded scrubbed output (`untrusted_content: true`), `stopReason`, `sessionId`, `toolCalls`, and `permissionDecisions`.
- `gcp_cloudshell_acp_cancel` — send ACP `session/cancel` and tear down the SSH process group.
- `gcp_cloudshell_route_gcloud` — offline fail-closed classifier against `@google-cloud/gcloud-mcp`'s 10-entry `default_deny`, secret/flag guards, and read-only allowlist.
- `gcp_cloudshell_plan` — offline deterministic planners for `acp`, `stream` (optional isolated `--tmux`), `remote-control`, `file`/`ls` sidecar URLs, and `cdp` new-tab-only fallback.

### 2. Raw ACP Stdio Transport Proxy (for `acpx`, or any ACP client)
```bash
node gcp-cloudshell-acp/acp-stdio.mjs --project <gcp-project-id> --dry-run
node gcp-cloudshell-acp/acp-stdio.mjs --project <gcp-project-id>
```

## Configuration

| Env var | Default | Meaning |
| --- | --- | --- |
| `GCP_CLOUDSHELL_PROJECT` | unset | Default GCP launch project ID passed to `--project`, `DEVSHELL_PROJECT_ID`, and `GOOGLE_CLOUD_PROJECT`. |
| `GCP_CLOUDSHELL_ALLOWED_PROJECTS` | unset | Optional comma-separated fail-closed allowlist for **host-side launch-project selection**. When set, every request must target a listed project. This is a launch-project selector only; ambient remote Cloud Shell Google account IAM governs downstream resource access (Owner Decision **1A**). |
| `GCLOUD_EXECUTABLE` | `gcloud` | Override path to the `gcloud` executable. |
| `SAARIUS_ACP_PERMISSION_MODE` | `~/.config/ai-shed/permission-mode` or `approve-reads` | `approve-reads` (strict fail-closed default: `read`/`search`/`think` only; blocks all `edit`/`execute` calls) or explicit break-glass `approve-all` (unrestricted break-glass matching `ai-shed`'s other ACP lanes, with best-effort `gcloud`/flag shell guardrails; remote GCP IAM is the authoritative credential boundary, Owner Decision **2B**). |

## Permission & Credential Boundary

- **`approve-reads` (default, fail-closed):** Approves only `read`, `search`, and `think` ACP tool requests; denies all `edit`, `execute`, and unknown kinds, and refuses mutating session modes (`accept-edits`).
- **`approve-all` (explicit break-glass, Owner Decision 2B):** Matches `ai-shed`'s other ACP lanes by authorizing remote `edit` and `execute` requests under the Cloud Shell Google account's IAM authority. The host evaluator retains **best-effort shell guardrails** against direct/wrapped/compound `gcloud` secret-exposure and credential-override invocations and hard-denies `--dangerously-skip-permissions` (on both raw text and reconstructed/decoded argv tokens after quote removal, ANSI-C/locale decoding, and `env -S`/wrapper unwrapping). Static lexical shell inspection is **not** a confinement sandbox for arbitrary opaque interpreters or scripts (e.g., `python3 -c` or `node -e`); under `approve-all`, **remote Cloud Shell GCP IAM** is the authoritative credential and resource boundary.
- **`GCP_CLOUDSHELL_ALLOWED_PROJECTS` (Owner Decision 1A):** Launch-project selector only (`--project`, `DEVSHELL_PROJECT_ID`, `GOOGLE_CLOUD_PROJECT`); ambient Cloud Shell Google account IAM governs downstream remote resource access.

## Operational Notes (Cloud Shell agy 1.5.0)

- **10s `run_command` auto-backgrounding:** Cloud Shell `agy 1.5.0`'s internal `run_command` tool auto-backgrounds commands exceeding 10 seconds (`WaitMsBeforeAsync`) and ends the turn (`stopReason: "end_turn"`). For long-running GCP operations (such as `gcloud compute tpus tpu-vm create` or `delete`), pass `--async` and poll briefly, or resume across turns with `sessionId`.
- **`session/load` replay isolation:** During `session/load`, `agy` replays prior-turn `session/update` notifications before responding. `CloudShellAcpBroker` drops notifications arriving before `session/prompt` from the new job's `output` and `toolCalls` while counting them in `telemetry.replayedUpdates`.
- **`gcloud ... ssh --command='...'` recursive inspection:** Under `approve-all`, remote `--command` / `--command=...` payloads on verified `gcloud` SSH subcommands (`compute ssh`, `compute tpus tpu-vm ssh`, `compute tpus queued-resources ssh`, `cloud-shell ssh`, `workstations ssh`, `app instances ssh`) before `--` are recursively checked by `inspectCommandText` instead of triggering `rejected-shell-metachar`, while `@google-cloud/gcloud-mcp` routing in `bridge.mjs` remains strict and metacharacters/secret flags on outer flags stay blocked.
