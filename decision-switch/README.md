# decision-switch

A local MCP server that gives Claude Code, Cursor, Codex and Antigravity the
same `decision_evaluate` tool OpenClaw has, so skills like
[jevsweeper](../../skills/jevsweeper/SKILL.md) can ask the configured decision provider from any harness. Jev remains the default provider, alongside OpenAI Decisions (`gpt-6-luna`) and Cloudflare Clef (`@cf/cloudflare/clef`).

- Same request and result shape as OpenClaw's core tool: `state`, a
  `questions` map of `boolean`, `choice` or `score` questions, and a result of
  `status: ok` with `answers` and `provenance`, or `status: unavailable` with a
  `reason`.
- No dependencies. Plain `node` (22 or later) runs it; there is nothing to
  install, so a missing `npm install` can never take the judge down.
- Never blocks. Every failure (no key, wrong key, rate limit, network, a hung
  call after `JEV_TIMEOUT_MS`: 30 seconds by default like OpenClaw, at most
  60) comes back as `status: unavailable` with guidance to apply the rubric by
  hand. It never throws and never retries on its own.

## Provider selection (explicit, no cross-provider fallback)

Set `DECISION_PROVIDER` in the existing MCP server environment. This is local
operator configuration, never a field the model can change in a tool request.

| Value | Credentials/configuration | Fixed API/model |
| --- | --- | --- |
| unset or `jev` | Existing TypeSafe environment/Keychain/local Kev settings below | TypeSafe `/v1/systemone`, `jev-1.13.0` by default |
| `openai-decisions` | `OPENAI_API_KEY` (Platform API credential) | OpenAI `/v1/decisions`, `gpt-6-luna` |
| `cloudflare-clef` | `CLOUDFLARE_ACCOUNT_ID` (32 hex characters), `CLOUDFLARE_API_TOKEN` (or `CLOUDFLARE_AUTH_TOKEN`) | Workers AI `@cf/cloudflare/clef`, body model `clef` |

The latter providers read only their own environment credentials, not the Jev
Keychain. Neither the presence of another key nor a provider failure changes
the selected host. Invalid/unknown configuration returns `unavailable` before
sending anything. No credentials are created or installed by this module.
A ChatGPT subscription credential is not an OpenAI Platform API credential.
`OPENAI_DECISION_MODEL` may be omitted or `gpt-6-luna`; arbitrary model overrides
are rejected until an adapter contract is verified. Clef Flash is not enabled
in this first adapter. New providers require a reviewed route and codec in
`providers.mjs`, not an arbitrary endpoint URL or dynamic code from settings.

`DECISION_DISABLED=1` disables every provider. `JEV_DISABLED=1` remains scoped
to Jev. `DECISION_TIMEOUT_MS` sets the shared deadline (default 30 seconds,
maximum 60); `JEV_TIMEOUT_MS` remains a legacy Jev fallback. Timeout results
retain `reason: transport` for compatibility and add `detail: timeout`.
The deadline also covers response reading; responses are streamed with a
4 MiB cap. Error bodies are not read, redirects are rejected, requests are not
retried, and credentials are withheld from status/results.

`decision_status` describes the selected provider (`jev_status` is kept as a
legacy alias for installed consumers). `--check` remains network-free. `--probe`
is an explicit, potentially paid call to the selected provider; it is never
automatic.

### Contract and capability differences

- The shared input stays `{state, questions}` with text/JSON evidence and
  boolean, choice, and score questions. No media, remote URLs, action execution,
  or new permission grants are enabled. A result never authorizes an action.
- Jev and Clef map booleans to System One `noul`. Clef's REST envelope must
  report `success: true` and contain a valid result. HTTP 200 alone is not success.
- OpenAI maps booleans to `predicate`, choice criteria to named alternatives,
  and score levels to ordinal labels. JSON state is serialized as evidence text.
  This is the **actual Decisions API**, not structured output via `/v1/responses`.
- New providers require explicit non-empty question instructions. The common
  ceiling remains 256 questions for compatibility, even though OpenAI permits
  400; OpenAI choice questions allow at most 255 alternatives. Clef accepts at
  most 64 questions, 1–100-character ASCII letter/digit/underscore/dot/hyphen
  IDs, and at most 255 non-empty choice labels.
- Clef can silently truncate long text to fit its 65,536-token context. This
  text-only adapter instead refuses batches above **32 KiB** and null state.
  This conservative byte bound is not an exact tokenizer guarantee. Keep inputs
  small and representative; do not assume an arbitrary full log fits safely.
- Responses must match every question and its labels, finite probabilities,
  distributions summing to one within two-decimal wire-rounding bounds
  (`min(0.25, max(0.015, 0.005 * k))`), selected maximum-probability choices
  (`0.01` rounding tolerance), and weighted score values (`0.01 + 0.005 * L*(L-1)/2`
  two-decimal rounding tolerance). The new providers must
  return the selected model (or OpenAI's dated `gpt-6-luna-YYYY-MM-DD` snapshot
  or Cloudflare's `@cf/cloudflare/clef` canonical ID). Missing optional usage
  remains unknown, not zero.
- A refusal to any OpenAI question makes the entire legacy batch unavailable
  with `provider-refusal`; it is **not false** and not a partial success.
  Clef `success: false` yields `provider-error`. Callers keep their own manual
  or deterministic fallback; these providers are not fallback authorization.

Verified wire references (2026-11-01):
[OpenAI Decisions guide](https://developers.openai.com/api/docs/guides/decisions),
[OpenAI API reference](https://developers.openai.com/api/reference/resources/decisions/methods/create),
[Clef model](https://developers.cloudflare.com/workers-ai/models/clef/),
[Clef input schema](https://developers.cloudflare.com/workers-ai/models/clef/schema-input.json),
[Clef output schema](https://developers.cloudflare.com/workers-ai/models/clef/schema-output.json).
The existing Jev mapping remains the System One contract. Provider probabilities
and confidence are not calibrated across providers; evaluate before changing
production thresholds. Mock tests prove codec behavior, not account access,
live model quality, latency, cost savings, or deployment.

## Jev routes (unchanged default)

Picked from local settings on every call, first match wins:

| Setting | Route |
| --- | --- |
| `JEV_DISABLED=1` | none (`disabled`) |
| `TYPESAFE_BASE_URL=http://127.0.0.1:<port>` | local Kev System One server, no key, loopback only |
| `TYPESAFE_API_KEY` in the server's environment | hosted Jev at `api.typesafe.ai` |
| macOS Keychain item `typesafe-jev` (or `JEV_KEYCHAIN_SERVICE`) | hosted Jev |
| none of the above | none (`credentials-unavailable`) |

`JEV_MODEL` picks the hosted model. The default is pinned to `jev-1.13.0`, the
model the OpenClaw Gateway's decision picker uses, so every harness gets the
same judge; change both together. Hosted calls send the supplied `state` to
TypeSafe and are billed to that key.

## Set up on a Mac (once)

The Keychain route is the one that works for every app, including Cursor and
Antigravity launched from the Dock, which do not see shell variables.

```sh
security add-generic-password -U -s typesafe-jev -a "$USER" -w
# paste the TypeSafe key at the prompt; it is not echoed or written to a file
node decision-switch/server.mjs --check   # which route, no network, no key shown
node decision-switch/server.mjs --probe   # one tiny paid call to prove it works
```

The tests below prove the request and answer mapping with a stand-in judge;
only `--probe` proves this Mac can reach hosted Jev with this key. Run it once
after setup and again after changing the key or model.

### One key, two stores

OpenClaw keeps its own copy of the key (`TYPESAFE_API_KEY` in Settings →
Secrets), and this bridge reads the Keychain item. Apps opened from the Dock
cannot see OpenClaw's store, so the two copies can drift: rotate one and the
other keeps the old key. Either rotate both together, or point OpenClaw at the
same Keychain item with an exec secret provider (not yet tried on this
Gateway; the Gateway must run as your user to read your login Keychain):

```json5
{
  secrets: {
    providers: {
      keychain_typesafe: {
        source: "exec",
        command: "/usr/bin/security",
        trustedDirs: ["/usr/bin"],
        args: ["find-generic-password", "-s", "typesafe-jev", "-w"],
        jsonOnly: false,
      },
    },
  },
  plugins: {
    entries: {
      typesafe: {
        config: { apiKey: { source: "exec", provider: "keychain_typesafe", id: "value" } },
      },
    },
  },
}
```

To turn it off without deleting the key: set `JEV_DISABLED=1` in the harness's
MCP entry, or remove the Keychain item with
`security delete-generic-password -s typesafe-jev`.

## Harnesses

- **OpenClaw:** not needed. Its own `decision_evaluate` uses the agent's
  `decisionModel`; jevsweeper tries that first.
- **Claude Code, Codex, Cursor:** install the `ai-shed` plugin (see the
  [repository README](../README.md#install-as-a-plugin)); it starts this
  server. Disable any duplicate registration in the same harness so only one runs.
  The canonical tool shows up as `mcp__decision-switch__decision_evaluate` (plugin installs
  add a prefix). During the `0.2.5` deprecation window, the plugin manifests also
  retain `jev-decision` (`mcp__jev-decision__decision_evaluate` / `ai-shed_jev-decision`)
  so installed skills like `jevsweeper` continue working without interruption.
- **Antigravity (and any manual MCP config):** use the checkout's real path
  (`jev-decision/server.mjs` also remains runnable as a compatibility shim so
  existing manual MCP entries do not break on `git pull`):

  ```json
  { "mcpServers": { "decision-switch": { "command": "node", "args": ["/path/to/ai-shed/decision-switch/server.mjs"] } } }
  ```

## Tests

```sh
node --test decision-switch/test/*.test.mjs
```

The tests use no network and no key: a fake judge for every failure path, and
a real stdio round trip against a stand-in Kev server on loopback.
