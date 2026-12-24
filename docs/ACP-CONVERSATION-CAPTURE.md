# Shared ACP conversation capture

The four local ACP brokers use `acp-runtime/conversation-capture.mjs` as the
sole durable conversation writer. Relay is intentionally outside this
protocol.

Each terminal job may produce one private JSON record at:

`~/.local/state/ai-shed/acp-conversation-captures/{harness}/{jobId}.json`

The record uses the exact `ai-shed.acp.conversation.v1` root schema agreed with
the capture receiver. It contains only the admitted user prompt and assembled
visible assistant text. Thought, tool, error, and auth streams are never
captured. Redaction runs over the complete assembled strings, so a secret
split across deltas or occurring after the UI handoff window is still
filtered. A message above 8 MiB UTF-8 is marked `overflow` and its response is
discarded rather than retaining an uncertified prefix.

The writer first creates a safe prompt-only `.pending.json` progress marker.
Pending files are evidence of an interrupted capture and are not terminal
ingest. Final records are written through a same-directory temporary file and
rename, with owner-only permissions and symlink/path-bound checks. Capture
state and fixed issue codes are reported separately from the broker's live
task status; a capture failure never changes a completed, failed, cancelled,
or needs-input task outcome.

The producer applies the archive's whole-message privacy boundary before
persisting either body: sensitive, instruction-envelope, and opaque
credential-like text is omitted and marked `capture_filtered`; it is never
masked into a supposedly safe message. Session metadata is screened by the
same boundary. A broker constructed with an explicit/injected `stateRoot`
derives its capture root at `<stateRoot>/conversation-captures`, keeping
fake-broker and fixture runs out of the default home spool. The production
default remains the path above.

The capture root and harness directories must be owned by the effective user
with exactly 0700 permissions; existing pending/terminal files must be regular
files owned by that user with exactly 0600 permissions. Unsafe existing paths
are refused, never chmodded. Every ancestor is checked for symlinks; ordinary
ancestors outside the capture root may retain normal permissions. Callers using
macOS temporary directories must supply the canonical path (for example, resolve
the system temporary root before constructing a fixture), because `/var` may be
a system symlink to `/private/var`. The writer does not generally resolve and
trust symlinked input paths.

Every two-message capture is ordered user then assistant, including failed or
incomplete jobs. Single safe messages remain supported; empty text is rejected.

Password-bearing URI userinfo is filtered for arbitrary schemes, including
Postgres, MySQL, MongoDB, Redis with an empty username, and nested JDBC URLs.
Ordinary password-free URLs remain eligible. This is checked on the assembled
message, including late text and credentials split across streamed chunks.

The existing sensitive-assignment labels reject any nonempty value, including
values of one to three characters. Merely mentioning passwords or tokens in
ordinary prose does not trigger this assignment rule.

Capture admission also runs the existing shared `redactText` policy over the
entire message. If that policy would change anything, capture omits the whole
message; it never saves masked output. This keeps established generic credential
fields, authentication headers, and token-prefix classes aligned with broker
redaction without duplicating them in the capture module.

After capture starts, admission or runtime-session setup failures also finalize
a terminal capture containing the safe prompt. Finalization runs even when
admission cleanup throws, preserves an existing terminal classification, and
otherwise records failure. The delegate call still rejects with its existing
error behavior; capture does not turn failed admission into a successful task.
