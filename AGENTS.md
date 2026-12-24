# Working on AI Shed

- Start with `FEATURE_MAP.md` and the relevant package tests. Use Node 24.
- Keep machine policy in the owner configuration. Never add deployment identities, credentials, real transcripts, or local paths to fixtures.
- Preserve deny-by-default admission, worker isolation, redaction, lease fencing, and human review. Never use a live service to prove an offline change.
- Keep plugin manifests in sync. Include new runtime imports in `acp-runtime/runtime-store.mjs` and its fixture trees.
- Map and stage new files before `./bin/verify-ai-shed quick`. Update `oss-export-allowlist.json` only for reviewed public files. Report any failing checks.
