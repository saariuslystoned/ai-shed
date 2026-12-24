# Builder queue

This Cloudflare Worker uses a SQLite Durable Object. The supplied `wrangler.jsonc` has no route or tenants. Keep deployment values outside source control. Supply your own Worker name, custom HTTPS route, and `AI_SHED_CONFIG` JSON binding containing only `version`, `tenants` and `builder.appSlug` from the [shared config](../../docs/CONFIG.md). The Worker does not read local files. Existing string bindings `BUILDER_APP_SLUG` and `BUILDER_REPO_OWNERS` (comma-separated) override JSON; `AI_SHED_BUILDER_*` equivalents take priority. Invalid or empty settings disable ingestion and claims.

Use separate Worker secrets `GITHUB_WEBHOOK_SECRET` and `BUILDER_QUEUE_SECRET`. The latter must match the [claiming host](../../docs/BUILDER.md). Never set secrets as plain Wrangler vars. Keep the same Durable Object binding and Worker name when upgrading an existing deployment.

- `POST /webhook/github` verifies the webhook signature before recording a delivery.
- `/v1/claim`, `/v1/heartbeat`, `/v1/complete`, `/v1/release` and `/v1/stats` require signed requests. Jobs carry a lease token and generation. Losing a lease invalidates the old completion.
- `GET /health` checks reachability, not tenant readiness.

Run `node --test builder/queue/test/*.test.mjs` from the project root. The tests use a local SQLite binding, fake deliveries, and no network credentials.
