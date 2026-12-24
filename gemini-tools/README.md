# gemini-tools

Dependency-free stdio MCP server that wraps the official `gemini-api` CLI (`--agent-mode --no-interactive -o json`) so any harness connected to `ai-shed` (Claude Code, Codex, Cursor, Antigravity, Grok, Muse, or remote shed callers) can invoke Gemini multimodal and Deep Research capabilities without ever exposing `GEMINI_API_KEY` into worker shells.

## Tools

| Tool | Wraps | Default status |
| --- | --- | --- |
| `gemini_tools_readiness` | `gemini-api --version` & `whoami` + broker credential & scope inspection (no network, no key value) | Enabled |
| `gemini_image` | `gemini-api image --no-interactive --agent-mode -o json` | Enabled (up to `2K`; `4K` requires opt-in) |
| `gemini_analyze` | `gemini-api analyze` (or `gemini-api generate --stream=false --body ...` with `store: false` when `schema` is provided) | Enabled |
| `gemini_transcribe` | `gemini-api transcribe --no-interactive --agent-mode -o json` | Enabled |
| `gemini_tts` | `gemini-api tts --no-interactive --agent-mode -o json` | Disabled (`SCOPE_DISABLED`) unless opted in |
| `gemini_video` | `gemini-api video --async` / `--resume` | Disabled (`SCOPE_DISABLED`) unless opted in |
| `gemini_research_start` | `gemini-api agent run --agent <agent> --background` | Enabled for `deep-research-preview-04-2026`; `max` requires opt-in |
| `gemini_research_status` | `gemini-api agent status --id <runId>` | Enabled |

> **CLI alignment note:** In `gemini-api 0.5.0`, `gemini-api analyze` already runs unstored and non-streaming (`store: false`, `stream: false`) and does not accept `--stream` or `--body`. When `gemini_analyze` is called with a JSON output `schema`, `gemini-tools` routes through `gemini-api generate --stream=false --body '{"response_format":...,"store":false}'`, which sends the identical Interactions API request with structured JSON output enabled.

## Zero-Key-Exposure Security Model

- `GEMINI_API_KEY` is resolved **only inside `gemini-tools`** and passed exclusively in an allowlisted child-process `env` to `execFile(geminiBin, args, { env })` (never as `--api-key` argv, never inherited into worker shells, and `GEMINI_NO_KEYRING=true` plus `--no-keyring` prevents silent fallback to unrelated OS keychain entries).
- Every tool response, stdout payload, and stderr error is scrubbed of the resolved key and passed through `acp-runtime/redaction.mjs` (`redactText`).
- All positional prompts/questions/text are passed after `--` to block flag injection, all `runId`/`resumeId`/model/format parameters are strictly validated, and all `--out` paths are sandboxed inside a verified owner-only (`0700`) output root whose complete canonical ancestry up to `/` is checked against user symlinks, foreign non-root owners, and non-sticky writable directories (default `~/.cache/ai-shed/gemini-tools`, failing closed with `UNTRUSTED_OUTPUT_ROOT` before credential resolution or CLI execution).
- Every `gemini-api` invocation runs with `cwd` set to a fresh, empty, private `0700` per-invocation staging directory (cleaned up in `finally`) so `files/<id>` URIs cannot resolve to local files in `process.cwd()`. Relative `GEMINI_API_BIN` paths (e.g. `./bin/gemini-api`) are resolved once against the broker's working directory before switching child `cwd`. Artifact-writing tools reserve target stems in-flight, pre-check exact, extension-replaced, and extension-appended collisions, write into the staging directory, match auto-named `gemini_image` extensions to the returned MIME type or magic bytes (`.jpg`/`.webp`/`.png`), and atomically publish via `fs.link` (`EEXIST` → `ARTIFACT_EXISTS` unless `overwrite: true`, which uses `fs.rename`).
- Local file attachments (`-i`) are restricted by canonical `realpath` to `GEMINI_TOOLS_ALLOWED_INPUT_DIRS` (defaulting **only** to `[outputRoot]`, excluding `process.cwd()` so broker/workspace `.env` files are never readable by default), always block `GEMINI_TOOLS_API_KEY_FILE`, configured broker env files (`SHED_ENV_FILE`, `SAARIUS_SHED_ENV_FILE`, `DOTENV_CONFIG_PATH`, `ENV_FILE`), `~/Shed/shed.env`, `.env`/`.env.*`/`*.env`/`*.env.*`/`shed.env` basenames, `~/.ssh`, `~/.gnupg`, `~/.aws`, and `~/.config/gemini-api` with `ATTACHMENT_OUTSIDE_ALLOWED_ROOT`, enforce trusted ancestor chains with broker-owned non-group/world-writable directories and zero intermediate symlinks from the authorized root down to the file, and are opened with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, re-verified post-open (`dev`/`ino`, ancestor chain, and `/proc/self/fd/<fd>` on Linux), and copied from the open FD into `<stagingDir>/.inputs/<index>-<safeBasename>` (mode `0600`, preserving extension) before credential resolution or CLI execution.
- Deny-first scope gating: `GEMINI_TOOLS_DISABLED_SCOPES=all` (or any matching scope alias) overrides `GEMINI_TOOLS_ENABLE_MEDIA_AV=1`, `GEMINI_TOOLS_SCOPES=all`, and every other enable flag before credentials or CLI execution, returning `reason: "explicit_disabled"` with an operator policy message distinct from default opt-in gates (`reason: "opt_in_required"`).

### Credential Resolution Order

1. `GEMINI_TOOLS_API_KEY_FILE`: absolute path to a mode `0600` regular file (not a symlink; opened with `O_NOFOLLOW` + `fstat`). If configured and invalid, fails closed without falling back.
2. `GEMINI_API_KEY`: broker service environment variable (e.g. `~/Shed/shed.env`).
3. macOS Keychain: `/usr/bin/security find-generic-password -s <service> [-a <account>] -w`, defaulting to service `api-oracle` and account `GEMINI_API_KEY` (overridable via `GEMINI_TOOLS_KEYCHAIN_SERVICE` and `GEMINI_TOOLS_KEYCHAIN_ACCOUNT`).

## Environment Variables

| Variable | Purpose | Default |
| --- | --- | --- |
| `GEMINI_API_BIN` | Override path to `gemini-api` binary (relative paths resolve against broker `cwd`) | `gemini-api` (searches `PATH` and `~/.local/bin`) |
| `GEMINI_TOOLS_DISABLED` | Set to `1` to disable all tools | unset |
| `GEMINI_TOOLS_API_KEY_FILE` | Absolute path to `0600` regular key file | unset |
| `GEMINI_API_KEY` | Broker-env API key (e.g. `~/Shed/shed.env`) | unset |
| `GEMINI_TOOLS_KEYCHAIN_SERVICE` | macOS Keychain service name | `api-oracle` |
| `GEMINI_TOOLS_KEYCHAIN_ACCOUNT` | macOS Keychain account name | `GEMINI_API_KEY` (when service is `api-oracle`) |
| `GEMINI_TOOLS_OUTPUT_DIR` | Bounded root directory for media/transcript artifacts (must be an owner-only `0700` non-symlink directory) | `~/.cache/ai-shed/gemini-tools` (mode `0700`) |
| `GEMINI_TOOLS_ALLOWED_INPUT_DIRS` | Path-delimiter-separated absolute roots authorized for local `-i` file attachments | `<outputRoot>` (explicit opt-in required for any external directory) |
| `GEMINI_TOOLS_MAX_INPUT_BYTES` | Maximum local inline attachment size in bytes (1024..52428800) | `20971520` (20 MiB) |
| `GEMINI_TOOLS_ENABLE_MEDIA_AV` | Set to `1` to enable `gemini_tts` and `gemini_video` | unset (disabled) |
| `GEMINI_TOOLS_ENABLE_DEEP_RESEARCH_MAX` | Set to `1` to allow `deep-research-max-preview-04-2026` | unset (disabled) |
| `GEMINI_TOOLS_ALLOW_4K_IMAGE` | Set to `1` to allow `4K` image output in `gemini_image` | unset (`2K` cap) |
| `GEMINI_TOOLS_ALLOW_4K_VIDEO` | Set to `1` to allow `4k` video resolution in `gemini_video` | unset (`1080p` cap) |
| `GEMINI_TOOLS_SCOPES` | Comma-separated opt-in scopes (`tts`, `video`, `media_av`, `deep_research_max`, `image_4k`, `video_4k`, `all`) | unset |
| `GEMINI_TOOLS_DISABLED_SCOPES` | Comma-separated scopes to disable | unset |
| `GEMINI_TOOLS_TIMEOUT_MS` | Per-invocation timeout override in ms (1000..600000; up to 1800000 for default `gemini_video` resume) | tool-specific defaults (10s–930s) |

## Usage

```bash
# Local readiness check (offline, no key values printed)
node gemini-tools/server.mjs --check

# Run as MCP stdio server
node gemini-tools/server.mjs

# Run offline unit tests
node --test gemini-tools/test/*.test.mjs
```
