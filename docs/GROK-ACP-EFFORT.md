# Grok ACP request effort

`grok_acp_readiness` and `grok_acp_delegate` accept optional `effort`:
`low`, `medium`, `high`, `xhigh`, or `inherit`. For example:

```json
{"workspace":"/absolute/task/worktree","effort":"xhigh"}
```

For delegation, also supply the usual bounded `prompt` and conversation identity.
Omitting `effort` retains the broker's startup default:
`SAARIUS_GROK_ACP_REASONING_EFFORT`, or `high` when unset. A request override
never changes that default or another job. `inherit` leaves the session's
advertised current effort untouched, including changes caused by model selection.

The broker selects the model first, reads its advertised ACP config options,
sets the requested effort through `session/set_config_option`, and confirms
acceptance. Before prompting, it rechecks the bound model and effort together.
Unsupported values, refused setters, or a final model/config mismatch fail
without a prompt or a silent downgrade. Readiness also verifies a coherent final
snapshot and never prompts. This uses ACP config, not a Grok CLI launch flag.

Job status/result and readiness return `reasoningEffort` with `requested`,
`effective`, `source`, `current` (the existing accepted-value field), and
`available`. Sources are `request`, `environment`, `default`, or `constructor`
(for programmatic broker configuration). Job JSON stores the request selection;
STATE.md, PROOF.md, and the model-confirmed event record effort evidence. A later
request or a restarted observer does not reinterpret an old job using a new
default. Before any successful confirmation, the effective value is null. The existing
`route.reasoningEffort` remains the requested policy (`inherited` for `inherit`);
use `reasoningEffort.effective` for the observed accepted value.

This feature does not change authentication, permission policy, or the installed
plugin. Protocol tests use fake ACP sessions; live native Grok proof is separate.
