# One Harness2 replay

This optional Python integration runs the **upstream** `run_sequential(k=1)`,
`trivial_selection`, `reflect_adoption`, and `Library.add` against a frozen,
sanitized text task. It is not a scheduler or an installed plugin change.

The default adapter launches `codex app-server` over stdio. `exec` cannot select the
permission profile explicitly, and app-server rejects `--ignore-user-config`.
An empty `mcp_servers` table does not remove inherited servers. Before any
model turn, the session reads MCP server names only, applies an
invocation-local `enabled: false` overlay on `thread/start`, and refuses
unless the fresh profile is attested, apps/plugins/skills features are
disabled, installed apps are not callable, and no MCP server remains
callable. The non-model qualification is in
[the repair proof](../proof/harness2-runner-repair-20261020/PROOF.md). The
earlier blocker is recorded in
[the diagnostic](../proof/harness2-legacy-policy-20261020/DIAGNOSIS.md).
Do not start a model trial from this repository until that experiment is
explicitly requested.

Supply a clean checkout of [google-research/harness2](https://github.com/google-research/harness2)
at `1cfe254e8d25b15f37048c3730134686abe60335`. No upstream modules are vendored
in this repository. Before importing, the loader compares package/manifest
bytes with original pinned Git blobs (replacement objects disabled on every
verification read) and rejects missing/modified files, symlinks,
untracked or ignored package files, and a present upstream `.env`. Existing
`__pycache__/*.pyc` files may remain but are never imported: execution uses a
private temporary export of verified blobs. Its verified `pyproject.toml`
fixes the upstream dotenv root, preventing fallback to the caller directory. Python 3.12–3.13 (the upstream supported range) and an already
signed-in Codex CLI supporting the checked flags are required.

```sh
python3 harness2-replay/replay.py \
  --upstream /path/to/pinned-harness2 \
  --fixture harness2-replay/fixture.json \
  --output /path/to/private/new-trial \
  --model YOUR_AUTHORIZED_MODEL
python3 -m unittest discover -s harness2-replay/tests -v
```

`--executor` is `codex` (the default), `claude`, `grok`, or `cursor`. `codex`
keeps the app-server route below. `claude` is a subscription text lane: native
auth, no API-key fallback, empty built-in tools, a strict empty MCP config, and
hooks, plugins, and discovery disabled. Naming `grok` or `cursor` fails closed
before the output directory is created, before the pinned upstream is imported,
and before any client process. See [Executor lanes](#executor-lanes).

Unsupported Python versions fail before model calls unless explicitly opted into with
`--allow-unsupported-python`; such runs remain experimental.

A run makes four solver calls, three improvement calls, and one reflection
call. Upstream permits one invalid-proposal repair per improvement stage,
which can reach eleven calls in total. This adapter intentionally caps the
entire trial at nine attempts: only one additional call across the trial.
Exhausting that budget produces an incomplete result with no promotion; the
adapter does not claim to support every upstream recovery sequence.

The output directory must not already exist, including as a symlink; the
runner creates it with mode `0700` before importing upstream or starting a
provider. It never changes permissions on an existing directory. A failed or
interrupted attempt is preserved and cannot be resumed into the same output
directory. All sessions
are sequential and timeout after 120 seconds each (maximum configurable: 180).
Cleanup kills only the subprocess group created by that call, including when
its leader already exited; pipe drain and process reaping have bounded waits.
The CLI installs a scoped SIGTERM handler before launch, so ordinary supervisor
termination unwinds through that cleanup. No API-key
fallback, sign-in, installation, or global model/config modification occurs.

The adapter supplies immutable task requirements separately from editable
`AGENTS.md` guidance. The improvement transport serializes the exact upstream
context directory into the prompt, then materializes the returned JSON tree
locally for upstream validation. This replaces the upstream file-editing
transport, not its recursion, composition, selection, or library logic. Only
`AGENTS.md` is accepted; hooks, scripts, tools, and subagents are unavailable.
The upstream `ChannelSpec` is metadata only; the custom transport is explicitly
reported as `codex-app-server-response-only` and invokes the requested Codex model.

Before creating the provider transport, the runner validates the initial guidance
with the same pinned upstream surface rules used for proposals. `guidance` must
be a standalone `AGENTS.md` within its 8,000-character cap and must not invoke
missing helper scripts. Put larger existing skills in immutable `task` context
and use a short supplemental instruction as the editable guidance; this does
not grant those skills' tools or scripts to the response-only solver.

Codex runs through one ephemeral app-server thread with strict configuration
validation. Every call defines a fresh invocation-local `h2-response-only-<id>`
profile. Its filesystem policy allows `:minimal` runtime reads and reads of
that call's exact temporary workspace; it grants no writes and disables
command networking. The legacy `--sandbox` option is absent because it
overrides permission-profile selection. `thread/start` requests that profile
by name, and the call continues only when `activePermissionProfile` matches
it with no parent profile. See the official
[permission profile contract](https://learn.chatgpt.com/docs/permissions)
and [app-server contract](https://learn.chatgpt.com/docs/app-server).

Shell, code-mode host, apps, plugins, hooks, browser, computer use, image tools,
subagents, skill search, and skill MCP dependency installation are explicitly
disabled. Web search is disabled
and approval escalation is disabled. Inherited MCP servers are disabled by
the thread-local overlay described above; server commands, tools, and auth
are not retained. The same process then runs `command/exec` under that
profile and requires an allowed workspace read, denied outside read, denied
symlink escape, denied write, and denied direct loopback connect. Missing
CLI flags, failed attestation, a callable MCP server or app, or an unknown
protocol message fails the attempt before a turn and without a permissive
retry. The event parser also rejects every observed tool/action or unknown event.

The child receives a fixed system `PATH` and locale, plus only the existing
`HOME`, `CODEX_HOME`, `USER`, `LOGNAME`, and `TMPDIR` values when present. Other
ambient environment values are not forwarded. The signed-in auth loader and
inherited system instructions still apply. Permission profiles constrain
model-directed local commands; they do not sandbox the Codex client's own
bootstrap/auth reads or service traffic needed for model calls. The separate
action-surface controls close the browser, connector, MCP, and search routes.
Do not feed private credentials or unsanitized material to this integration.
Inputs and answers are saved privately; raw stderr and reasoning text are discarded.
The model requested is recorded; the CLI event stream does not expose an
independently verified effective model identifier. Token counts are preserved
when reported; currency cost remains unavailable.

`summary.json` distinguishes a full loop from fallback/incomplete outcomes.
An explicit upstream `NO_ENTRY` is a completed reflection with no transferable
lesson; it correctly leaves the library empty, rather than inventing a lesson.
`recursion.json`, per-call records, `selection/`, `reflection/`, and `library/`
provide method evidence. The sole composed final at k=1 is automatically
selected: selection is **not evidence of improvement**. Run independent hard
checks and blinded evaluation only after the pipeline finishes; never put
held-out judgments into the optimizer context. Equivalent or insufficient
results are valid. Library material is local experimental output, not live
skill adoption.

The included fixture freezes the facts from a handoff-omission replay. Its
baseline is fresh and may already satisfy the task. It does not claim that a
new model reproduced a historical failure from another harness.

The fixture may optionally include strict benchmark metadata when a future
trial needs a different identity or prompt profile:

```json
{
  "task": "...",
  "guidance": "...",
  "benchmark": {
    "name": "acceptance-planning-replay",
    "task_id": "acceptance-plan",
    "domain": "acceptance-planning",
    "prompts": {
      "work": "...",
      "inv_levers": "...",
      "dom_levers": "...",
      "yardstick": "..."
    }
  }
}
```

The metadata object and prompt object are complete schemas: blank values and
unknown keys are rejected before pinned-upstream import or provider setup.
`task_id` and `domain` become library directory components, so each must start
with an ASCII letter or digit and contain only ASCII letters, digits,
underscores, or hyphens. Dot components, separators, NUL, and whitespace
are therefore rejected before output creation. The display
`name` and prose prompts retain their existing text validation.
Without it, the original `handoff-replay` identity, `handoff` task,
`worker-handoff` domain, and existing prompts are retained exactly. The chosen
metadata is bound to the actual benchmark spec/task adapter and recorded in
`identity.json` and `summary.json` for reproducibility. This is parameterization
only and does not support arbitrary code execution.

## Executor lanes

`codex` is unchanged: one ephemeral app-server thread, an invocation-local
permission profile, disabled action surfaces, a thread-local MCP disable
overlay, and the pre-turn `command/exec` boundary probe described above. Its
channel remains `codex-app-server-response-only`. The effective model is still
recorded as `not_exposed` because that CLI does not return an independent
model id.

`claude` runs the same upstream Propose–Probe–Compose and reflection loop.
The transport is one `claude --print` process per call, not the visual tool
runner. Check it before a trial:

```sh
python3 harness2-replay/replay.py --executor claude --model claude-fable-5-1 --preflight
```

Preflight prints metadata only: version, flag presence, `loggedIn`,
`authMethod`, `apiProvider`, subscription type, and plugin ids that the next
call will switch off. It does not print tokens, read credential files, or send
a prompt. Exit 0 means the CLI advertises the closed-tool flags and the
subscription status matches `harness2-replay/claude-text.json`.

```sh
python3 harness2-replay/replay.py \
  --executor claude \
  --upstream /path/to/pinned-harness2 \
  --fixture harness2-replay/fixture.json \
  --output /path/to/private/new-trial \
  --model claude-fable-5-1
```

Each call passes `--tools ''`, `--strict-mcp-config`, an empty MCP config,
`--setting-sources ''`, `--disable-slash-commands`, and settings that disable
hooks, Claude.ai connectors, every plugin id returned by `plugin list`, and
the built-in `name@builtin` ids named in `harness2-replay/claude-text.json`.
`plugin list` does not return those built-in plugins. Claude Code 2.1.283
still seats `agents-md`, `telemetry`, and `plugin-authoring` unless each
`name@builtin` entry is false. The same build's init `agents` list names
`claude`, `Explore`, `general-purpose`, `Plan`, and `statusline-setup` unless
`CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS` is set. That variable empties the
built-in agent list only for a non-interactive session, which `--print` is.
Live qualification on 2026-10-26 passed with the exact model and all six
required inventories explicitly empty. See
[the live proof](../proof/harness2-claude-live-20261026/PROOF.md).
Earlier failed canaries remain in `proof/harness2-claude-text-20261025/`.
The child environment is a fixed PATH plus isolation switches. `ANTHROPIC_API_KEY`,
auth tokens, Bedrock, and Vertex variables are refused and are not forwarded.
The stream `init` must report that same model and exact empty lists for
`tools`, `mcp_servers`, `plugins`, `skills`, `agents`, and `slash_commands`.
A missing one of those keys is a refusal, not a closed inventory. Claude Code
2.1.283 omits `plugin_errors` and `mcp_server_errors` when they are empty, and
its init object has no `hooks` field. Those keys are refused when present and
non-empty. Hook disabling is the launch setting `disableAllHooks`, not an
init attestation. `apiKeySource` must be absent or `none`, and permission mode
must be `dontAsk` when the CLI reports one. The kept
answer is the result text only. A secret-shaped answer is discarded. Auth,
model, inventory, and isolation failures abort the trial. A timeout, the
nine-call cap, or the fresh-token cap stops that call and kills the owned
process group, including descendants whose leader has already exited. The
channel is `claude-cli-subscription-response-only`. The durable contract is
`harness2-replay/claude-text.json`.

`grok` and `cursor` are selectable so a trial can name the subscription CLI it
intended to use. Both are unsupported. Observed flags are recorded and then
refused; they are not treated as a closed tool inventory. A later Cursor
`2026.10.22-27dcf5f` help probe still has no `--tools` or strict MCP flag. That
build was not installed over the active CLI.

The pattern is the Claude subscription transport in PR 51
(`4ec9e06170cbc36c8e64a0d9865f799484755950`,
`harness2-replay/visual/claude.py`), read only and not imported. That transport
checks `auth status` for a subscription method and no API-key source, launches
with `--tools ''` and a strict empty MCP config, and accepts the answer only
when the stream `init` tools, plugins, and model match. Deadlines, usage, and
process-group cleanup belong to that call. Provider traffic needs network.
Model-directed actions stay on the separate Codex command controller in
`visual/controller.py`, which never takes a model turn. A recall text trial
needs no action tools, so this lane does not vendor that visual subtree and
does not require a whole-client network deny.

- Grok 1.0.70 documents `--tools` as a named built-in allowlist. An entry that
  names no tool leaves the other tools available, and the final toolset keeps
  always-on MCP meta-tools. There is no per-invocation strict MCP config.
  `streaming-messages-json` init can list tools, skills, slash commands, model,
  and `apiKeySource` (`user` or `oauth`); it omits plugins. `grok login` has
  no auth status. No canary was sent.
- Cursor agent `2026.10.16-e3cb207` has no `--tools` flag. `--print` documents
  write and shell access. Its stream-json `system/init` has no tool, MCP,
  plugin, or skill list, hardcodes `permissionMode` to `default`, defaults
  `apiKeySource` to `login` when unset, and reports `model` as a display name.
  `status --format json` reports `authenticated` and token presence, not a
  subscription method. No canary was sent.
- `--api-key`, `CURSOR_API_KEY`, `XAI_API_KEY`, and `GROK_API_KEY` remain
  refusals, not fallbacks.

Earlier whole-client helper probes stay as evidence and are not this blocker:
`proof/harness2-grok-cursor-20261025/` and
`proof/harness2-grok-cursor-sandbox-wrap-20261025/`. The reuse audit is
`proof/harness2-claude-reuse-20261025/`. The Claude text executor proof is
`proof/harness2-claude-text-20261025/`.

A closed lane does not create a trial directory and does not send a prompt.
Readiness for these two lanes is a forced-empty init inventory plus a
subscription and model receipt. Codex keeps its own command boundary because
that client executes commands. Until a Grok or Cursor build exposes the closed
inventory, no model canary is authorized.

The offline tests inspect the exact launch arguments, profile, environment,
MCP disable overlay, and refusal paths for all nine possible attempts,
including startup failure and lifecycle cases. A controlled non-model
qualification of this app-server session is recorded in
`proof/harness2-runner-repair-20261020/`. It uses the adapter's session code,
checks the same read, symlink, write, and loopback boundaries, and does not
start a turn. The older `proof/harness2-response-only-20261020/` sandbox
probe is not evidence of the effective `exec` or app-server policy. This is
not a live replay, model behavior proof, or evidence of improved task
performance.
