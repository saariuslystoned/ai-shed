import "../../../acp-runtime/test/isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  createQueueClient,
  QUEUE_HOST_ENV,
  QUEUE_SECRET_ENV,
  QUEUE_URL_ENV,
  REPORT_RETRY_DELAYS_MS,
  resolveQueueClientConfig,
} from "../claim-client.mjs";
import worker from "../src/worker.mjs";
import { commentEvent, createNamespace, HOST, labelEvent, QUEUE_SECRET, WEBHOOK_SECRET, webhookRequest } from "./fakes.mjs";

const URL_ = "https://queue.example.invalid";

// A client whose fetch is the Worker itself, with the fake queue behind it.
function setup({ fetchWrap } = {}) {
  const clock = { now: Date.parse("2026-10-18T17:00:00Z") };
  const env = { GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET, BUILDER_QUEUE_SECRET: QUEUE_SECRET, BUILDER_APP_SLUG: "test-app", BUILDER_REPO_OWNERS: "example-org" };
  env.BUILDER_QUEUE = createNamespace(env, { now: () => clock.now });
  const calls = [];
  const viaWorker = async (url, init) => {
    calls.push({ url, method: init.method, headers: { ...init.headers } });
    return worker.fetch(new Request(url, init), env);
  };
  const waits = [];
  const client = createQueueClient({
    url: URL_,
    secret: QUEUE_SECRET,
    hostId: HOST,
    fetch: fetchWrap ? fetchWrap(viaWorker) : viaWorker,
    wait: async (ms) => waits.push(ms),
  });
  const deliver = (event, payload) => worker.fetch(webhookRequest(event, payload), env);
  return { client, clock, env, calls, waits, deliver };
}

test("settings: off when the URL is unset, otherwise checked, and the secret never enumerable", () => {
  assert.equal(resolveQueueClientConfig({}), null);
  const env = { [QUEUE_URL_ENV]: "https://queue.example.invalid", [QUEUE_SECRET_ENV]: QUEUE_SECRET, [QUEUE_HOST_ENV]: "worker-1" };
  const config = resolveQueueClientConfig(env);
  assert.deepEqual(config, { url: "https://queue.example.invalid", hostId: "worker-1" });
  assert.equal(config.secret, QUEUE_SECRET);
  assert.equal(JSON.stringify(config).includes(QUEUE_SECRET), false);
  const refused = (overrides) => assert.throws(() => resolveQueueClientConfig({ ...env, ...overrides }), (error) => {
    assert.equal(error.code, "BUILDER_QUEUE_CONFIG_INVALID");
    assert.equal(error.message.includes(QUEUE_SECRET), false);
    return true;
  });
  refused({ [QUEUE_URL_ENV]: "http://queue.example.invalid" });
  refused({ [QUEUE_URL_ENV]: "https://queue.example.invalid/v1" });
  refused({ [QUEUE_URL_ENV]: "https://user:pass@queue.example.invalid" });
  refused({ [QUEUE_URL_ENV]: "https://test-app-queue.someone.workers.dev" });
  refused({ [QUEUE_URL_ENV]: "not a url" });
  refused({ [QUEUE_SECRET_ENV]: "short" });
  refused({ [QUEUE_SECRET_ENV]: undefined });
  refused({ [QUEUE_HOST_ENV]: "CP 1" });
  refused({ [QUEUE_HOST_ENV]: "" });
});

test("a host claims a job, holds it, and reports it", async () => {
  const { client, deliver, clock, calls } = setup();
  await deliver("issue_comment", commentEvent());
  const claimed = await client.claim();
  assert.equal(claimed.claimed, true);
  const { job } = claimed;
  assert.equal(job.itemKey, "example-org/site#7");
  assert.deepEqual(await client.claim(), { claimed: false, reason: "empty" });
  clock.now += 60_000;
  const beat = await client.heartbeat(job);
  assert.equal(beat.ok, true);
  assert.equal(beat.cancel, false);
  assert.deepEqual(await client.complete(job, { outcome: "succeeded" }), { ok: true, state: "done" });
  assert.deepEqual(await client.complete(job, { outcome: "succeeded" }), { ok: true, duplicate: true, state: "done" });
  assert.equal((await client.stats()).items.done, 1);
  // Every request is signed; the secret itself never travels.
  for (const call of calls) {
    assert.match(call.headers["x-builder-queue-signature"], /^v1=[0-9a-f]{64}$/);
    assert.equal(JSON.stringify(call).includes(QUEUE_SECRET), false);
  }
});

test("a lost lease is an answer, not an error", async () => {
  const { client, deliver } = setup();
  await deliver("issues", labelEvent());
  const { job } = await client.claim();
  const stale = { ...job, fence: { ...job.fence, token: "someone-else" } };
  assert.deepEqual(await client.heartbeat(stale), { ok: false, reason: "lease_lost" });
  assert.deepEqual(await client.complete(stale, { outcome: "succeeded" }), { ok: false, reason: "lease_lost" });
  assert.deepEqual(await client.release(job, { failed: true, error: "the shed was busy" }), { ok: true, state: "waiting" });
});

test("complete and release are retried while the queue is down, then give up", async () => {
  let failures = 2;
  const { client, deliver, waits } = setup({
    fetchWrap: (viaWorker) => async (url, init) => {
      if (url.endsWith("/v1/complete") && failures-- > 0) return Response.json({ error: "unavailable" }, { status: 503 });
      return viaWorker(url, init);
    },
  });
  await deliver("issues", labelEvent());
  const { job } = await client.claim();
  assert.deepEqual(await client.complete(job, { outcome: "succeeded" }), { ok: true, state: "done" });
  assert.deepEqual(waits, REPORT_RETRY_DELAYS_MS.slice(0, 2));

  const down = setup({ fetchWrap: () => async () => { throw new TypeError("fetch failed"); } });
  await assert.rejects(down.client.release({ itemKey: "example-org/site#7", fence: { token: "t", generation: 1 } }), (error) => {
    assert.equal(error.code, "BUILDER_QUEUE_UNREACHABLE");
    assert.match(error.message, /network error/);
    return true;
  });
  assert.deepEqual(down.waits, REPORT_RETRY_DELAYS_MS);
  // A claim is not retried: the next poll is the retry.
  await assert.rejects(down.client.claim(), { code: "BUILDER_QUEUE_UNREACHABLE" });
  assert.equal(down.waits.length, REPORT_RETRY_DELAYS_MS.length);
});

test("a success whose body cannot be read is retried, and the repeat is a duplicate", async () => {
  let broken = 1;
  const { client, deliver, waits } = setup({
    fetchWrap: (viaWorker) => async (url, init) => {
      const response = await viaWorker(url, init);
      if (url.endsWith("/v1/complete") && broken-- > 0) return new Response("{\"ok\":tr", { status: 200 });
      return response;
    },
  });
  await deliver("issues", labelEvent());
  const { job } = await client.claim();
  assert.deepEqual(await client.complete(job, { outcome: "succeeded" }), { ok: true, duplicate: true, state: "done" });
  assert.deepEqual(waits, REPORT_RETRY_DELAYS_MS.slice(0, 1));
});

test("a refusal is not retried and names no secret", async () => {
  const { client, waits } = setup({
    fetchWrap: () => async () => Response.json({ error: "invalid_signature" }, { status: 401 }),
  });
  await assert.rejects(client.complete({ itemKey: "example-org/site#7", fence: { token: "t", generation: 1 } }, { outcome: "succeeded" }), (error) => {
    assert.equal(error.code, "BUILDER_QUEUE_REFUSED");
    assert.equal(error.details.status, 401);
    assert.match(error.message, /401 \(invalid_signature\)/);
    assert.equal(error.message.includes(QUEUE_SECRET), false);
    return true;
  });
  assert.deepEqual(waits, []);
  const garbled = setup({ fetchWrap: () => async () => new Response("<html>", { status: 502 }) });
  await assert.rejects(garbled.client.claim(), { code: "BUILDER_QUEUE_UNAVAILABLE" });
  assert.throws(() => createQueueClient({ url: URL_, secret: "short", hostId: HOST }), { code: "BUILDER_QUEUE_CONFIG_INVALID" });
  assert.throws(() => createQueueClient({ url: URL_, secret: QUEUE_SECRET, hostId: 123 }), { code: "BUILDER_QUEUE_CONFIG_INVALID" });
});

const until = async (check, ms = 2_000) => {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
};

test("a host whose clock is off still counts its lease by the time the queue said was left", async () => {
  const { env, deliver } = setup();
  const hostClock = { now: Date.parse("2030-01-01T00:00:00Z") };
  const skewed = createQueueClient({
    url: URL_, secret: QUEUE_SECRET, hostId: HOST, now: () => hostClock.now,
    fetch: async (url, init) => {
      // Sign with real time so the Worker accepts it; only the lease math uses the skewed clock.
      const { signRequest } = await import("../src/signing.mjs");
      const body = init.body ?? "";
      const headers = { ...init.headers, ...(await signRequest(QUEUE_SECRET, { method: init.method, path: new URL(url).pathname, body })) };
      return worker.fetch(new Request(url, { ...init, headers }), env);
    },
  });
  await deliver("issues", labelEvent());
  const { job } = await skewed.claim();
  assert.equal(job.leaseRemainingMs, 180_000);
  assert.equal(job.localLeaseExpiresAt, hostClock.now + 180_000);
});

test("holdLease heartbeats until stopped and reports a cancel once", async () => {
  const { client, deliver, clock } = setup();
  await deliver("issues", labelEvent());
  const { job } = await client.claim();
  let cancels = 0;
  let beats = 0;
  const originalBeat = client.heartbeat;
  client.heartbeat = async (j) => {
    beats += 1;
    clock.now += 1_000;
    return originalBeat(j);
  };
  const hold = client.holdLease(job, { everyMs: 1, onCancel: () => cancels++ });
  await until(() => beats >= 2);
  await deliver("issues", labelEvent({ action: "unlabeled" }));
  await until(() => cancels === 1 && beats >= 5);
  await hold.stop();
  const after = beats;
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(beats, after);
  assert.equal(cancels, 1);
  assert.equal(hold.lost, false);
});

test("holdLease survives async handlers that reject", async () => {
  const { client, deliver } = setup();
  await deliver("issues", labelEvent());
  const { job } = await client.claim();
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    await deliver("issues", labelEvent({ action: "unlabeled" }));
    let cancels = 0;
    const hold = client.holdLease(job, { everyMs: 1, onCancel: async () => { cancels++; throw new Error("handler bug"); } });
    await until(() => cancels === 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(hold.stopped, false);
    await hold.stop();
    const lost = client.holdLease({ ...job, fence: { ...job.fence, generation: 99 } }, { everyMs: 1, onLost: async () => { throw new Error("handler bug"); } });
    await until(() => lost.lost);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

// A client whose heartbeats are scripted, holding a lease that ends leaseMs from now.
function scripted(heartbeat, leaseMs) {
  const client = createQueueClient({ url: URL_, secret: QUEUE_SECRET, hostId: HOST, fetch: async () => { throw new Error("unused"); } });
  client.heartbeat = heartbeat;
  const job = { itemKey: "example-org/site#7", fence: { token: "t", generation: 1 }, localLeaseExpiresAt: Date.now() + leaseMs };
  return { client, job };
}

test("holdLease renews a lease shorter than its interval in time", async () => {
  let beats = 0;
  const { client, job } = scripted(async () => {
    beats += 1;
    return { ok: true, leaseRemainingMs: 300, cancel: false };
  }, 300);
  // Default interval (45 s): the first heartbeat still comes within a third of the lease.
  const hold = client.holdLease(job, { onLost: () => assert.fail("lost") });
  await until(() => beats >= 3, 1_000);
  assert.equal(hold.lost, false);
  await hold.stop();
});

test("holdLease ends the lease at its expiry while a heartbeat hangs, and ignores the late answer", async () => {
  let answer;
  const { client, job } = scripted(() => new Promise((resolve) => { answer = resolve; }), 150);
  const lost = [];
  const start = Date.now();
  const hold = client.holdLease(job, { everyMs: 10, onLost: (reason) => lost.push(reason), onCancel: () => assert.fail("cancel after loss") });
  await until(() => hold.lost, 1_000);
  assert.deepEqual(lost, ["lease_expired"]);
  assert.ok(Date.now() - start < 400, "lost at the lease's expiry, not after the next attempt");
  answer({ ok: true, leaseRemainingMs: 60_000, cancel: true });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(lost, ["lease_expired"]);
  await hold.stop();
});

test("holdLease does not burst heartbeats as the lease runs out", async () => {
  let beats = 0;
  // Renewals stop at the lease's deadline, so the time left keeps shrinking.
  const deadline = Date.now() + 450;
  const { client, job } = scripted(async () => {
    beats += 1;
    return { ok: true, leaseRemainingMs: Math.max(0, deadline - Date.now()), cancel: false };
  }, 450);
  const hold = client.holdLease(job, { onLost: () => {} });
  await until(() => hold.lost, 2_000);
  assert.ok(beats <= 5, `${beats} heartbeats`);
});

test("holdLease ends the lease at its expiry between failed attempts", async () => {
  const { client, job } = scripted(async () => { throw Object.assign(new Error("down"), { code: "BUILDER_QUEUE_UNREACHABLE" }); }, 150);
  const lost = [];
  const start = Date.now();
  const hold = client.holdLease(job, { everyMs: 5_000, onLost: (reason) => lost.push(reason) });
  await until(() => hold.lost, 1_000);
  assert.deepEqual(lost, ["lease_expired"]);
  assert.ok(Date.now() - start < 400);
});

test("holdLease reports a lost lease, and gives up on an unreachable queue once the lease is past", async () => {
  const { client, deliver, clock } = setup();
  await deliver("issues", labelEvent());
  const { job } = await client.claim();
  const lost = [];
  const stale = { ...job, fence: { ...job.fence, generation: 99 } };
  const hold = client.holdLease(stale, { everyMs: 1, onLost: (reason) => lost.push(reason) });
  await until(() => hold.lost);
  assert.deepEqual(lost, ["lease_lost"]);

  const reasons = [];
  let attempts = 0;
  client.heartbeat = async () => {
    attempts += 1;
    if (attempts === 3) clock.now = job.localLeaseExpiresAt;
    throw Object.assign(new Error("down"), { code: "BUILDER_QUEUE_UNREACHABLE" });
  };
  const offline = createQueueClient({ url: URL_, secret: QUEUE_SECRET, hostId: HOST, now: () => clock.now, fetch: async () => { throw new Error("down"); } });
  clock.now = Date.now();
  job.localLeaseExpiresAt = clock.now + 1_000;
  offline.heartbeat = client.heartbeat;
  const held = offline.holdLease(job, { everyMs: 1, onLost: (reason) => reasons.push(reason), onCancel: () => { throw new Error("handler bug"); } });
  await until(() => held.lost);
  assert.deepEqual(reasons, ["lease_expired"]);
  assert.equal(attempts, 3);
});
