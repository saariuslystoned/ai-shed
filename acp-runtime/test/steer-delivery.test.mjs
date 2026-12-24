import "./isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { brokerSteerDelivery, describeSteerDelivery, promptStartedDelivery } from "../job-text.mjs";

test("brokerSteerDelivery counts only an explicit boolean; a bare acceptance is unknown", () => {
  assert.deepEqual(brokerSteerDelivery({ steered: true }), { reached: null });
  assert.deepEqual(brokerSteerDelivery(undefined), { reached: null });
  assert.deepEqual(brokerSteerDelivery({ steered: true, reached: "yes" }), { reached: null });
  assert.deepEqual(brokerSteerDelivery({ reached: false }), { reached: false });
  assert.deepEqual(brokerSteerDelivery({ reached: true, reached_at: "2026-11-06T00:00:00.000Z" }), {
    reached: true,
    reachedAt: "2026-11-06T00:00:00.000Z",
  });
});

test("promptStartedDelivery: resolved is reached, pending is not, missing is unknown, early rejection throws", async () => {
  assert.deepEqual(await promptStartedDelivery(undefined), { reached: null });
  const now = () => "2026-11-06T00:00:00.000Z";
  assert.deepEqual(await promptStartedDelivery(Promise.resolve(), now), { reached: true, reachedAt: now() });
  let start;
  const pending = await promptStartedDelivery(new Promise((resolve) => { start = resolve; }), now);
  assert.equal(pending.reached, false);
  start();
  assert.equal(await pending.later, now());
  await assert.rejects(promptStartedDelivery(Promise.reject(new Error("turn refused"))), /turn refused/);
});

test("describeSteerDelivery names unreached steers at the end and unknown delivery", () => {
  assert.equal(describeSteerDelivery([]), null);
  assert.equal(describeSteerDelivery([{ steer_id: "steer-1", reached: true }]), null);
  assert.match(describeSteerDelivery([{ steer_id: "steer-1", reached: false }]), /not yet read.*steer-1/);
  const ended = describeSteerDelivery([{ steer_id: "steer-1", reached: false }], { terminal: true });
  assert.match(ended, /ended before the agent read 1 steer\(s\) \(steer-1\)/);
  assert.ok(!ended.includes("\n"), "one line");
  assert.match(describeSteerDelivery([{ steer_id: "steer-2", reached: null, reached_unknown: true }]), /no turn boundary/);
});
