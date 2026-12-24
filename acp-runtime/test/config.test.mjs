import "./isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Builder } from "../../builder/builder.mjs";
import { classifyLegacyEvent } from "../../builder/store.mjs";
import { resolveHttpConfig } from "../shed/http-host.mjs";
import { resolveSessionBaseUrl } from "../shed/sessions.mjs";
import { resolveQueueClientConfig } from "../../builder/queue/claim-client.mjs";
import { relayConfig } from "../../builder/queue/src/config.mjs";
import { configuredEnv, loadConfig } from "../owner-config.mjs";
import { createRepoOwnerGuard } from "../repo-allowlist.mjs";

const example = JSON.parse(readFileSync(new URL("../../docs/config.example.json", import.meta.url)));
function fixture(config) {
  const dir = mkdtempSync(join(tmpdir(), "owner-"));
  if (config !== undefined) writeFileSync(join(dir, "config.json"), JSON.stringify(config));
  return { AI_SHED_CONFIG_DIR: dir };
}
const runner = { stateDir: tmpdir(), owners: new Set(["example-org", "other"]) };

test("one synthetic owner file configures the guard, builder and Worker; explicit aliases win", () => {
  const env = fixture(example);
  assert.deepEqual(loadConfig(env), example);
  const options = configuredEnv(env);
  assert.equal(options.SAARIUS_ACP_REMOTE_REPOS_ROOT, example.reposRoot);
  assert.equal(options.SAARIUS_BUILDER_QUEUE_URL, example.builder.queueUrl);
  assert.equal(typeof createRepoOwnerGuard({ env }), "function");
  assert.equal(resolveSessionBaseUrl(env), example.sessionBaseUrl);
  assert.deepEqual(resolveHttpConfig(env).publicHosts, [example.publicHost]);
  assert.equal(resolveQueueClientConfig({ ...env, AI_SHED_BUILDER_QUEUE_SECRET: "x".repeat(40) }).hostId, example.builder.queueHost);
  const builder = new Builder({ env, runner, github: {}, queue: {} });
  const relay = relayConfig({ AI_SHED_CONFIG: JSON.stringify(example) });
  assert.deepEqual(builder.owners, new Set(example.tenants));
  assert.deepEqual(builder.owners, relay.owners);
  assert.equal(builder.appSlug, relay.slug);
  const legacy = { ...env, SAARIUS_ACP_REMOTE_REPO_OWNERS: "other" };
  assert.equal(configuredEnv(legacy).SAARIUS_ACP_REMOTE_REPO_OWNERS, "other");
  assert.throws(() => createRepoOwnerGuard({ env: { ...legacy, AI_SHED_ACP_REMOTE_REPO_OWNERS: "" } }), { code: "REMOTE_REPO_OWNERS_REQUIRED" });
});

test("no registry means no runner admission, builder startup, or legacy event", () => {
  for (const config of [undefined, { version: 1 }, { ...example, tenants: [] }]) {
    const env = fixture(config);
    assert.throws(() => createRepoOwnerGuard({ env }), { code: "REMOTE_REPO_OWNERS_REQUIRED" });
    assert.throws(() => new Builder({ env, runner, github: {}, queue: {} }), { code: "BUILDER_CONFIG_INVALID" });
  }
  assert.throws(() => createRepoOwnerGuard({ env: fixture(example), owners: [] }), { code: "REMOTE_REPO_OWNERS_REQUIRED" });
  const issue = { owner: "example-org", repo: "demo", number: 1, state: "open", label: "agent:build", event: "issues", action: "labeled", sender: "alice" };
  assert.equal(classifyLegacyEvent(issue, { slug: "example-app" }).kind, "ignore");
  assert.equal(classifyLegacyEvent(issue, { slug: "example-app", owners: new Set([issue.owner]) }).kind, "build");
});

test("malformed configuration is never partially applied", () => {
  for (const config of [null, [], {}, { version: 2 }, { ...example, unexpected: true },
    { ...example, tenants: ["ok", "*"] }, { ...example, tenants: "ok" }, { ...example, reposRoot: "relative" },
    { ...example, builder: { appSlug: "!" } }, { ...example, registration: {} }, { ...example, sessionBaseUrl: "http://example.invalid" }]) {
    assert.throws(() => loadConfig(fixture(config)), { code: "OWNER_CONFIG_INVALID" });
    assert.equal(relayConfig({ AI_SHED_CONFIG: config }).owners.size, 0);
  }
  const env = fixture();
  writeFileSync(join(env.AI_SHED_CONFIG_DIR, "config.json"), "not json");
  assert.throws(() => configuredEnv(env), { code: "OWNER_CONFIG_INVALID" });
});
