# GitHub issue → draft PR

The optional builder runs inside the [worker service](SERVICE.md). A separate [queue Worker](../builder/queue/README.md) verifies GitHub deliveries, deduplicates them and issues time-limited leases. Neither component accepts work without a tenant registry.

1. Create a GitHub App for selected repositories. Subscribe to issues, issue comments and pull requests. Grant only the repository permissions needed to read metadata and write issues, contents and pull requests. Keep workflow editing disabled.
2. Configure the queue with the App slug and authorized owner names. Point the App webhook at the queue's `/webhook/github` route.
3. Configure the worker with matching `tenants`, `builder.appSlug`, numeric-string `builder.appId`, HTTPS `builder.queueUrl` and unique `builder.queueHost`. Set `AI_SHED_BUILDER_QUEUE_SECRET` and exactly one of `AI_SHED_BUILDER_GITHUB_APP_KEYCHAIN_REF` (`service[:account]`) or `AI_SHED_BUILDER_GITHUB_APP_PEM_PATH` (absolute, owner-only). Restart the service. The App identity comes from GitHub, not the payload.
4. Add the App slug as a label to an issue, or start a comment with `@<slug>` and instructions. The worker checks live write access and ownership, posts a status comment and runs the task on a `builder/` branch. Remove the label to stop work. Further comments can request repairs. Review the draft before merging.

`AI_SHED_BUILDER_HARNESS` and `AI_SHED_BUILDER_MODEL` select the worker. Review markers are not trusted unless `builder.reviewLogins` is configured. Migrating old state without a recorded App requires explicit `builder.legacyAppSlug`; otherwise prior work is discarded rather than attributed to a new App.
