# Owner configuration v1

Node reads `config.json` from `AI_SHED_CONFIG_DIR`, then the legacy `SAARIUS_ACP_CONFIG_DIR`, then `$XDG_CONFIG_HOME/ai-shed` or `~/.config/ai-shed` (first configured location wins). No checkout-local discovery. A missing file grants no tenants. Malformed JSON, unknown fields or wrong types stop startup. Remote task state defaults to `<reposRoot>/.ai-shed`; set `AI_SHED_ACP_SHED_STATE_DIR` to keep an existing state directory when upgrading. Protect the directory and files from other writers. Restart after editing.

[Example](config.example.json) · [Executable schema](../acp-runtime/config-schema.mjs). Check a directory without printing settings:

```sh
AI_SHED_CONFIG_DIR="$HOME/.config/ai-shed" node --input-type=module -e 'import {loadConfig} from "./acp-runtime/owner-config.mjs"; loadConfig()'
```

Set the directory to the one containing your `config.json`. Only `version: 1` is required. Other fields are optional:

| Field | Meaning | Environment override |
| --- | --- | --- |
| `tenants` | Array of GitHub owner names, not URLs or globs. Empty denies all. | `AI_SHED_ACP_REMOTE_REPO_OWNERS` (comma-separated); `AI_SHED_BUILDER_REPO_OWNERS` can narrow the builder within the runner's owners |
| `originOwners` | Optional array of Origin namespaces | `AI_SHED_ACP_REMOTE_ORIGIN_OWNERS` |
| `reposRoot` | Absolute checkout directory | `AI_SHED_ACP_REMOTE_REPOS_ROOT` |
| `publicHost`, `sessionBaseUrl` | Proxy hostname and HTTPS origin; default links use `.invalid` | `AI_SHED_ACP_HTTP_PUBLIC_HOST`, `AI_SHED_ACP_SESSION_BASE_URL` |
| `commitAuthor` | Codex worker `Name <email>` when not acting as the App | `AI_SHED_ACP_COMMIT_AUTHOR` |
| `claudeCallers` | Array of authenticated Tailnet labels allowed to use Claude with an isolated worker; none by default | `AI_SHED_ACP_CLAUDE_CALLERS` |
| `builder` | Optional `appSlug`, `legacyAppSlug`, `appId` (decimal string), `queueHost`, `queueUrl`, `callerLabel`, `reviewLogins` (array) | `AI_SHED_BUILDER_` + `APP_SLUG`, `LEGACY_APP_SLUG`, `GITHUB_APP_ID`, `QUEUE_HOST`, `QUEUE_URL`, `CALLER_LABEL`, `CLAWSWEEPER_LOGINS` |
| `gatewayConfig` | Absolute path to the gateway's [profile overlay](../tool-gateway/README.md) | `AI_SHED_TOOL_GATEWAY_CONFIG` |
| `registration` | Optional local caller activation: short `host`, OS `user`, absolute `directory`, ordered `labels` array | File only |
| `shell` | Optional dedicated listener: short `host`, repository `owner`, absolute `oracleRoot` and `router` paths, `routerSchema` and audit `caller` | File only; supply trusted executables only |
| `stitch` | Optional attended desktop sync selector: `account`, `vault`, `item` (strings, not credentials) | File only |

Without `registration` the launcher never reads a caller file. If enabled, the owner-only directory (0700) may contain `shed-callers.active` (0400, single link): comma-separated `<sha256-hex>=<label>` pairs, in configured order with no trailing newline. Activation adds `-live` to each label, checks for digest and label conflicts, and requires an existing caller map. No label implicitly grants Claude access.

The launcher accepts `AI_SHED_ACP_*`, `AI_SHED_<BRIDGE>_ACP_*` and `AI_SHED_BUILDER_*` before equivalent `SAARIUS_*` settings, then file values, then inert defaults. For example, `AI_SHED_ACP_PERMISSION_MODE` supersedes `SAARIUS_ACP_PERMISSION_MODE` and the legacy one-line `permission-mode` file. The default is `approve-reads`; `approve-all` is an explicit high-risk override. Keep authentication settings in the service environment, not JSON. The gateway and NotebookLM also accept their prior environment prefixes for compatibility. See [queue bindings](../builder/queue/README.md) for the filesystem-free Worker equivalent.
