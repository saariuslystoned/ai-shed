import "../../../acp-runtime/test/isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { relayConfig } from "../src/config.mjs";
import { readDelivery } from "../src/github.mjs";
import { handleRequest } from "../src/routes.mjs";
import { labelEvent } from "./fakes.mjs";

test("without an explicit App and tenant registry, refuse all deliveries and claims before storage", async () => {
  for (const settings of [{}, { BUILDER_APP_SLUG: "test-app", BUILDER_REPO_OWNERS: "" },
    { BUILDER_REPO_OWNERS: "example-org" }, { BUILDER_APP_SLUG: "test-app", BUILDER_REPO_OWNERS: "example-org,*" },
    { AI_SHED_CONFIG: { version: 1, tenants: [], builder: { appSlug: "test-app" } } }]) {
    let calls = 0;
    const env = { ...settings, GITHUB_WEBHOOK_SECRET: "a".repeat(40), BUILDER_QUEUE_SECRET: "b".repeat(40), get BUILDER_QUEUE() { calls++; } };
    for (const event of ["issues", "pull_request", "issue_comment", "ping"]) {
      assert.equal(readDelivery(event, labelEvent(), relayConfig(env)).instruction, null);
    }
    for (const route of ["/webhook/github", "/v1/claim"]) {
      const response = await handleRequest(new Request(`https://queue.example.invalid${route}`, { method: "POST" }), env);
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { error: "relay_not_configured" });
    }
    assert.equal(calls, 0);
  }
});
