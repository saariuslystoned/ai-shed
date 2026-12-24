import "../../../acp-runtime/test/isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_LEASE_MS } from "../src/config.mjs";
import { QUEUE_NAME } from "../src/queue-do.mjs";
import { MAX_HOST_BODY_BYTES, MAX_WEBHOOK_BYTES } from "../src/routes.mjs";
import { MAX_SKEW_MS, signRequest } from "../src/signing.mjs";
import * as entry from "../src/worker.mjs";
import worker from "../src/worker.mjs";
import { commentEvent, createNamespace, gitHubSignature, HOST, labelEvent, QUEUE_SECRET, WEBHOOK_SECRET, webhookRequest } from "./fakes.mjs";

const ORIGIN = "https://queue.example.invalid";

function setup(vars = {}) {
  const clock = { now: Date.parse("2026-10-18T17:00:00Z") };
  const env = {
    GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
    BUILDER_QUEUE_SECRET: QUEUE_SECRET,
    BUILDER_APP_SLUG: "test-app",
    BUILDER_REPO_OWNERS: "example-org",
    ...vars,
  };
  let tokens = 0;
  env.BUILDER_QUEUE = createNamespace(env, { now: () => clock.now, newToken: () => `token-${++tokens}` });
  const send = (request) => worker.fetch(request, env);
  // A host request signed the way the claim client signs it. The Worker checks
  // signatures against real time; the queue's clock is the fake one.
  const signed = async (method, path, payload, { secret = QUEUE_SECRET, timestamp = Date.now(), tamper } = {}) => {
    const body = payload === undefined ? "" : JSON.stringify(payload);
    const headers = await signRequest(secret, { method, path, body, timestamp });
    return new Request(`${ORIGIN}${path}`, { method, headers: { ...headers, "content-type": "application/json" }, body: tamper ?? (body || undefined) });
  };
  return { env, clock, send, signed };
}

const reply = async (response) => ({ status: response.status, body: await response.json() });

// workerd refuses to start a Worker whose main module exports anything else.
test("the Worker's entry exports only its fetch handler and the Durable Object class", () => {
  assert.deepEqual(Object.keys(entry).sort(), ["BuilderQueue", "default"]);
  assert.equal(typeof entry.BuilderQueue, "function");
  assert.deepEqual(Object.keys(entry.default), ["fetch"]);
});

test("health answers, and the workers.dev hostname is refused", async () => {
  const { send } = setup();
  assert.deepEqual(await reply(await send(new Request(`${ORIGIN}/health`))), { status: 200, body: { ok: true } });
  assert.equal((await send(new Request("https://test-app-queue.example.workers.dev/health"))).status, 404);
  assert.equal((await send(new Request(`${ORIGIN}/elsewhere`))).status, 404);
});

test("the relay records a signed delivery before answering 200, and a redelivery is a duplicate", async () => {
  const { send, env } = setup();
  const first = await reply(await send(webhookRequest("issues", labelEvent(), { deliveryId: "d-1" })));
  assert.deepEqual(first, { status: 200, body: { ok: true, duplicate: false, result: "queued", reason: "new item" } });
  const again = await reply(await send(webhookRequest("issues", labelEvent(), { deliveryId: "d-1" })));
  assert.deepEqual(again, { status: 200, body: { ok: true, duplicate: true, result: "queued", reason: "new item" } });
  const merged = await reply(await send(webhookRequest("issue_comment", commentEvent())));
  assert.equal(merged.body.result, "merged");
  assert.deepEqual(env.BUILDER_QUEUE.names, [QUEUE_NAME, QUEUE_NAME, QUEUE_NAME]);
  const rows = env.BUILDER_QUEUE.storage.sql.exec("SELECT item_key, state, instructions FROM items").toArray();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].item_key, "example-org/site#7");
  assert.deepEqual(JSON.parse(rows[0].instructions).map((i) => i.type), ["label", "comment"]);
});

test("ignored deliveries are recorded too, so their redeliveries are duplicates", async () => {
  const { send } = setup();
  const own = labelEvent({ sender: { login: "test-app[bot]", type: "Bot" } });
  assert.deepEqual((await reply(await send(webhookRequest("issues", own, { deliveryId: "own" })))).body, {
    ok: true, duplicate: false, result: "ignored", reason: "sent by the App itself",
  });
  assert.equal((await reply(await send(webhookRequest("issues", own, { deliveryId: "own" })))).body.duplicate, true);
  assert.equal((await reply(await send(webhookRequest("ping", { zen: "hi" })))).body.reason, "ping");
});

test("the relay refuses unsigned, oversized or malformed deliveries without recording them", async () => {
  const { send, env } = setup();
  const count = () => env.BUILDER_QUEUE.storage.sql.exec("SELECT COUNT(*) AS n FROM deliveries").one().n;
  assert.equal((await send(webhookRequest("issues", labelEvent(), { secret: "wrong-secret" }))).status, 401);
  assert.equal((await send(webhookRequest("issues", labelEvent(), { signature: "sha256=00" }))).status, 401);
  assert.equal((await send(new Request(`${ORIGIN}/webhook/github`))).status, 405);
  const noId = webhookRequest("issues", labelEvent());
  noId.headers.delete("x-github-delivery");
  assert.equal((await send(noId)).status, 400);
  const body = "not json";
  const notJson = new Request(`${ORIGIN}/webhook/github`, {
    method: "POST",
    headers: { "x-github-event": "issues", "x-github-delivery": "d-x", "x-hub-signature-256": gitHubSignature(body) },
    body,
  });
  assert.equal((await send(notJson)).status, 400);
  const huge = "x".repeat(MAX_WEBHOOK_BYTES + 1);
  const tooBig = new Request(`${ORIGIN}/webhook/github`, {
    method: "POST",
    headers: { "x-github-event": "issues", "x-github-delivery": "d-y", "x-hub-signature-256": gitHubSignature(huge) },
    body: huge,
  });
  assert.equal((await send(tooBig)).status, 413);
  assert.equal(count(), 0);
});

test("without its secret the relay answers 503, and so do the host routes", async () => {
  const { send, signed } = setup({ GITHUB_WEBHOOK_SECRET: "", BUILDER_QUEUE_SECRET: "too-short" });
  assert.equal((await send(webhookRequest("issues", labelEvent()))).status, 503);
  assert.equal((await send(await signed("POST", "/v1/claim", { hostId: HOST }))).status, 503);
});

test("a delivery the queue could not record is not acknowledged", async () => {
  const { send, env } = setup();
  env.BUILDER_QUEUE.get = () => ({ fetch: async () => Response.json({ error: "boom" }, { status: 500 }) });
  assert.deepEqual(await reply(await send(webhookRequest("issues", labelEvent()))), { status: 503, body: { error: "not_recorded" } });
  env.BUILDER_QUEUE.get = () => ({ fetch: async () => { throw new Error("Durable Object reset"); } });
  assert.deepEqual(await reply(await send(webhookRequest("issues", labelEvent()))), { status: 503, body: { error: "not_recorded" } });
  const headers = await signRequest(QUEUE_SECRET, { method: "GET", path: "/v1/stats", body: "" });
  assert.deepEqual(await reply(await send(new Request(`${ORIGIN}/v1/stats`, { headers }))), { status: 503, body: { error: "queue_unavailable" } });
});

test("host routes need a fresh signature over the exact request", async () => {
  const { send, signed } = setup();
  await send(webhookRequest("issues", labelEvent()));
  const unsigned = new Request(`${ORIGIN}/v1/claim`, { method: "POST", body: JSON.stringify({ hostId: HOST }) });
  assert.equal((await send(unsigned)).status, 401);
  assert.equal((await send(await signed("POST", "/v1/claim", { hostId: HOST }, { secret: "x".repeat(40) }))).status, 401);
  assert.equal((await send(await signed("POST", "/v1/claim", { hostId: HOST }, { tamper: JSON.stringify({ hostId: "worker-2" }) }))).status, 401);
  // A correctly signed but stale request names the likely cause.
  for (const timestamp of [Date.now() - MAX_SKEW_MS - 1_000, Date.now() + MAX_SKEW_MS + 1_000]) {
    assert.deepEqual(await reply(await send(await signed("POST", "/v1/claim", { hostId: HOST }, { timestamp }))), { status: 401, body: { error: "clock_skew" } });
  }
  const wrongAndStale = await signed("POST", "/v1/claim", { hostId: HOST }, { secret: "x".repeat(40), timestamp: Date.now() - MAX_SKEW_MS - 1_000 });
  assert.deepEqual(await reply(await send(wrongAndStale)), { status: 401, body: { error: "invalid_signature" } });
  assert.equal((await send(await signed("GET", "/v1/claim"))).status, 405);
  const big = { hostId: HOST, pad: "x".repeat(MAX_HOST_BODY_BYTES) };
  assert.equal((await send(await signed("POST", "/v1/claim", big))).status, 413);
});

test("a host claims, heartbeats and completes through the Worker", async () => {
  const { send, signed, clock } = setup();
  const sign = signed;
  await send(webhookRequest("issue_comment", commentEvent()));
  const claimed = await reply(await send(await sign("POST", "/v1/claim", { hostId: HOST })));
  assert.equal(claimed.status, 200);
  assert.equal(claimed.body.claimed, true);
  const { job } = claimed.body;
  assert.equal(job.kind, "run");
  assert.deepEqual(job.fence, { token: "token-1", generation: 1 });
  assert.equal(job.instructions[0].text, "add a dark mode toggle");
  assert.deepEqual((await reply(await send(await sign("POST", "/v1/claim", { hostId: HOST })))).body, { claimed: false, reason: "empty" });
  clock.now += 60_000;
  const lease = { hostId: HOST, itemKey: job.itemKey, fence: job.fence };
  assert.deepEqual(await reply(await send(await sign("POST", "/v1/heartbeat", lease))), {
    status: 200, body: { ok: true, leaseExpiresAt: clock.now + DEFAULT_LEASE_MS, leaseRemainingMs: DEFAULT_LEASE_MS, cancel: false },
  });
  assert.deepEqual(await reply(await send(await sign("POST", "/v1/heartbeat", { ...lease, fence: { token: "token-9", generation: 1 } }))), {
    status: 409, body: { ok: false, reason: "lease_lost" },
  });
  assert.deepEqual(await reply(await send(await sign("POST", "/v1/complete", { ...lease, outcome: "succeeded" }))), { status: 200, body: { ok: true, state: "done" } });
  const stats = await reply(await send(await sign("GET", "/v1/stats")));
  assert.equal(stats.status, 200);
  assert.equal(stats.body.items.done, 1);
  assert.equal(JSON.stringify(stats.body).includes("token-1"), false);
});

test("the queue refuses malformed host requests", async () => {
  const { send, signed } = setup();
  const sign = (path, payload) => signed("POST", path, payload);
  const lease = { hostId: HOST, itemKey: "example-org/site#7", fence: { token: "token-1", generation: 1 } };
  const bad = async (path, payload) => (await reply(await send(await sign(path, payload)))).status;
  assert.equal(await bad("/v1/claim", { hostId: "CP 1" }), 400);
  // A number would be stored as text and never match its own later requests.
  assert.equal(await bad("/v1/claim", { hostId: 123 }), 400);
  assert.equal(await bad("/v1/heartbeat", { ...lease, hostId: 123 }), 400);
  assert.equal(await bad("/v1/heartbeat", { ...lease, itemKey: "example-org/site" }), 400);
  assert.equal(await bad("/v1/heartbeat", { ...lease, fence: { token: "token-1" } }), 400);
  assert.equal(await bad("/v1/complete", { ...lease, outcome: "great" }), 400);
  assert.equal(await bad("/v1/release", { ...lease, failed: "yes" }), 400);
  assert.equal(await bad("/v1/release", { ...lease, retryAfterMs: -1 }), 400);
  assert.equal(await bad("/v1/complete", { ...lease, outcome: "succeeded", error: 42 }), 400);
  assert.equal(await bad("/v1/complete", { ...lease, outcome: "succeeded" }), 409);
  const notJson = new Request(`${ORIGIN}/v1/claim`, { method: "POST", headers: await signRequest(QUEUE_SECRET, { method: "POST", path: "/v1/claim", body: "{" }), body: "{" });
  assert.equal((await send(notJson)).status, 400);
});

// The Operator cutover as the Worker runs it: the same Durable Object storage,
// first acting for test-app, then redeployed with BUILDER_APP_SLUG=second-app.
test("redeployed for another App, the Worker runs only the new App's work", async () => {
  const before = setup();
  const queued = await reply(await before.send(webhookRequest("issue_comment", commentEvent({ body: "@test-app old work", number: 3 }))));
  assert.equal(queued.body.result, "queued");

  const env = { ...before.env, BUILDER_APP_SLUG: "second-app" };
  const { storage } = before.env.BUILDER_QUEUE;
  const { BuilderQueue } = entry;
  const instance = new BuilderQueue({ storage }, env, { now: () => before.clock.now });
  env.BUILDER_QUEUE = { idFromName: (name) => ({ name }), get: () => ({ fetch: (input, init) => instance.fetch(new Request(input, init)) }) };
  const send = (request) => worker.fetch(request, env);
  const claim = async () => (await reply(await send(await before.signed("POST", "/v1/claim", { hostId: HOST })))).body;

  assert.deepEqual(await claim(), { claimed: false, reason: "empty" });
  const oldHandle = await reply(await send(webhookRequest("issue_comment", commentEvent({ body: "@test-app more old work", number: 3 }))));
  assert.equal(oldHandle.body.result, "ignored");
  const oldLabel = await reply(await send(webhookRequest("issues", labelEvent({ label: "test-app", number: 3 }))));
  assert.equal(oldLabel.body.result, "ignored");
  const operator = await reply(await send(webhookRequest("issue_comment", commentEvent({ body: "@second-app new work", number: 4 }))));
  assert.equal(operator.body.result, "queued");
  const claimed = await claim();
  assert.equal(claimed.claimed, true);
  assert.equal(claimed.job.number, 4);
  assert.equal(claimed.job.instructions[0].text, "new work");
});
