import "../../../acp-runtime/test/isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_LEASE_MS, DEFAULT_MAX_LEASE_MS, queueConfig } from "../src/config.mjs";
import {
  DELIVERY_RETENTION_MS,
  DONE_RETENTION_MS,
  PARKED_RETENTION_MS,
  IGNORED_DELIVERY_RETENTION_MS,
  MAX_INSTRUCTIONS,
  PRUNE_EVERY_MS,
  QueueStore,
} from "../src/store.mjs";
import { createStorage, HOST } from "./fakes.mjs";

const T0 = Date.parse("2026-10-18T17:00:00Z");
const MIN = 60_000;
const SITE = "example-org/site";
const OTHER = "example-org/other";
const configured = (env = {}) => ({ ...queueConfig(env), owners: new Set(["example-org"]) });

function setup(env = {}) {
  let n = 0;
  const storage = createStorage();
  const store = new QueueStore(storage, configured(env), { newToken: () => `token-${++n}` });
  let ids = 0;
  const deliver = (instruction, { repository = SITE, number = 7, isPull = false, at = T0, deliveryId = `d-${++ids}` } = {}) =>
    store.deliver({ deliveryId, event: "issue_comment", action: "created", target: { repository, number, isPull }, instruction }, at);
  const row = (key) => storage.sql.exec("SELECT * FROM items WHERE item_key = ?", key).toArray()[0];
  return { store, storage, deliver, row };
}

const comment = (text, extra = {}) => ({ type: "comment", sender: "carol", association: "MEMBER", commentId: 1, url: null, text, at: null, ...extra });
const label = { type: "label", sender: "carol", at: null };
const stop = { type: "stop", sender: "carol", at: null };

test("an empty or narrowed registry cannot deliver, claim or renew old work", () => {
  const { storage, store, deliver } = setup();
  deliver(label);
  deliver(label, { number: 8 });
  const { job } = store.claim(HOST, T0);
  for (const owners of [undefined, new Set(), new Set(["other"])]) {
    const closed = new QueueStore(storage, { ...queueConfig({}), owners }, { now: T0 });
    assert.equal(closed.deliver({ deliveryId: "refused", event: "issues", target: { repository: SITE, number: 9 }, instruction: label }, T0).result, "ignored");
    assert.equal(closed.claim(HOST, T0).claimed, false);
    assert.equal(closed.heartbeat(HOST, job.itemKey, job.fence, T0).ok, false);
    assert.equal(closed.stats(T0).deliveries, 2);
  }
});

test("a delivery is recorded once; a redelivery of the same id changes nothing", () => {
  const { store, deliver, row } = setup();
  assert.deepEqual(deliver(comment("first"), { deliveryId: "abc" }), { duplicate: false, result: "queued", reason: "new item", itemKey: `${SITE}#7` });
  const again = deliver(comment("first"), { deliveryId: "abc" });
  assert.deepEqual(again, { duplicate: true, result: "queued", reason: "new item", itemKey: `${SITE}#7` });
  assert.equal(JSON.parse(row(`${SITE}#7`).instructions).length, 1);
  const ignored = store.deliver({ deliveryId: "zzz", event: "issues", action: "opened", target: null, instruction: null, reason: "issues.opened is not read" }, T0);
  assert.deepEqual(ignored, { duplicate: false, result: "ignored", reason: "issues.opened is not read", itemKey: null });
  assert.equal(store.deliver({ deliveryId: "zzz", event: "issues", action: "opened", target: null, instruction: null }, T0).duplicate, true);
  assert.equal(store.stats(T0).deliveries, 2);
});

test("one item per issue or PR: instructions merge into a waiting item and go out together", () => {
  const { store, deliver } = setup();
  deliver(label);
  assert.equal(deliver(comment("use the header")).result, "merged");
  deliver(comment("other issue"), { number: 8 });
  const first = store.claim(HOST, T0 + 1);
  assert.equal(first.claimed, true);
  assert.equal(first.job.kind, "run");
  assert.equal(first.job.itemKey, `${SITE}#7`);
  assert.deepEqual(first.job.instructions.map((i) => i.type), ["label", "comment"]);
  assert.deepEqual(first.job.fence, { token: "token-1", generation: 1 });
  assert.equal(first.job.leaseExpiresAt, T0 + 1 + DEFAULT_LEASE_MS);
  assert.equal(first.job.leaseRemainingMs, DEFAULT_LEASE_MS);
  assert.equal(first.job.leaseDeadlineAt, T0 + 1 + DEFAULT_MAX_LEASE_MS);
  assert.deepEqual(store.stats(T0 + 1).items, { waiting: 1, running: 1, parking: 0, noticing: 0, parked: 0, done: 0 });
});

test("instructions that arrive during a round start the next one, with only what is new", () => {
  const { store, deliver } = setup();
  deliver(comment("one"));
  const { job } = store.claim(HOST, T0);
  assert.equal(deliver(comment("two")).result, "next_round");
  assert.equal(deliver(comment("three")).result, "next_round");
  assert.deepEqual(store.complete(HOST, job.itemKey, job.fence, { outcome: "succeeded" }, T0 + MIN), { ok: true, state: "waiting" });
  const next = store.claim(HOST, T0 + MIN);
  assert.deepEqual(next.job.instructions.map((i) => i.text), ["two", "three"]);
  assert.deepEqual(next.job.fence, { token: "token-2", generation: 2 });
  assert.deepEqual(store.complete(HOST, next.job.itemKey, next.job.fence, { outcome: "succeeded" }, T0 + 2 * MIN), { ok: true, state: "done" });
  assert.deepEqual(store.claim(HOST, T0 + 2 * MIN), { claimed: false, reason: "empty" });
});

test("an item keeps the newest instructions up to its cap", () => {
  const { store, deliver } = setup();
  for (let i = 0; i < MAX_INSTRUCTIONS + 5; i++) deliver(comment(`c${i}`));
  const { job } = store.claim(HOST, T0);
  assert.equal(job.instructions.length, MAX_INSTRUCTIONS);
  assert.equal(job.instructions[0].text, "c5");
});

test("leases are fenced by host, token and generation, and renew only up to their deadline", () => {
  const { store, deliver } = setup({ BUILDER_QUEUE_MAX_LEASE_MS: String(10 * MIN) });
  deliver(comment("go"));
  const { job } = store.claim(HOST, T0);
  const key = job.itemKey;
  assert.deepEqual(store.heartbeat("worker-2", key, job.fence, T0 + MIN), { ok: false, reason: "lease_lost" });
  assert.deepEqual(store.heartbeat(HOST, key, { ...job.fence, token: "token-x" }, T0 + MIN), { ok: false, reason: "lease_lost" });
  assert.deepEqual(store.heartbeat(HOST, key, { ...job.fence, generation: 2 }, T0 + MIN), { ok: false, reason: "lease_lost" });
  assert.deepEqual(store.heartbeat(HOST, key, job.fence, T0 + MIN), { ok: true, leaseExpiresAt: T0 + MIN + DEFAULT_LEASE_MS, leaseRemainingMs: DEFAULT_LEASE_MS, cancel: false });
  for (const at of [3, 5, 7]) store.heartbeat(HOST, key, job.fence, T0 + at * MIN);
  assert.deepEqual(store.heartbeat(HOST, key, job.fence, T0 + 9 * MIN), { ok: true, leaseExpiresAt: T0 + 10 * MIN, leaseRemainingMs: MIN, cancel: false });
  // The deadline passes: the lease ends as a failed try, and heartbeats are refused.
  assert.deepEqual(store.heartbeat(HOST, key, job.fence, T0 + 10 * MIN), { ok: false, reason: "lease_lost" });
  assert.equal(store.stats(T0 + 10 * MIN).items.waiting, 1);
});

test("caps are counted in the queue: globally and per repository, without blocking other repositories", () => {
  const { store, deliver } = setup({ BUILDER_QUEUE_MAX_RUNNING: "2", BUILDER_QUEUE_MAX_RUNNING_PER_REPO: "1" });
  deliver(comment("a1"), { number: 1, at: T0 });
  deliver(comment("a2"), { number: 2, at: T0 + 1 });
  deliver(comment("b1"), { repository: OTHER, number: 1, at: T0 + 2 });
  deliver(comment("b2"), { repository: OTHER, number: 2, at: T0 + 3 });
  const a1 = store.claim(HOST, T0 + 10).job;
  const b1 = store.claim("worker-2", T0 + 10).job;
  assert.deepEqual([a1.itemKey, b1.itemKey], [`${SITE}#1`, `${OTHER}#1`]);
  assert.deepEqual(store.claim(HOST, T0 + 10), { claimed: false, reason: "at_capacity" });
  store.complete(HOST, a1.itemKey, a1.fence, { outcome: "succeeded" }, T0 + 20);
  assert.equal(store.claim(HOST, T0 + 20).job.itemKey, `${SITE}#2`);
  assert.deepEqual(store.claim(HOST, T0 + 20), { claimed: false, reason: "at_capacity" });
  assert.deepEqual(store.stats(T0 + 20).caps, { maxRunning: 2, maxRunningPerRepo: 1 });
});

test("a dead host's job is tried again after 2 then 15 minutes, then parked with one note", () => {
  const { store, deliver, row } = setup();
  deliver(comment("go"));
  const key = `${SITE}#7`;
  let { job } = store.claim(HOST, T0);
  // First lease expires: claimable again 2 minutes after it expired.
  const expired1 = T0 + DEFAULT_LEASE_MS;
  assert.deepEqual(store.claim(HOST, expired1), { claimed: false, reason: "empty" });
  assert.equal(row(key).attempts, 1);
  assert.match(row(key).last_error, /lease expired/);
  assert.equal(store.claim(HOST, expired1 + 2 * MIN - 1).claimed, false);
  ({ job } = store.claim(HOST, expired1 + 2 * MIN));
  assert.equal(job.attempts, 1);
  assert.equal(job.fence.generation, 2);
  // Second lease expires: 15 minutes.
  const expired2 = expired1 + 2 * MIN + DEFAULT_LEASE_MS;
  assert.equal(store.claim(HOST, expired2 + 15 * MIN - 1).claimed, false);
  ({ job } = store.claim(HOST, expired2 + 15 * MIN));
  assert.equal(job.attempts, 2);
  // Third: parked, and the one note is claimable at once, outside the caps.
  const expired3 = expired2 + 15 * MIN + DEFAULT_LEASE_MS;
  const note = store.claim(HOST, expired3);
  assert.equal(note.job.kind, "notice");
  assert.equal(note.job.attempts, 3);
  assert.match(note.job.lastError, /lease expired/);
  assert.equal(store.stats(expired3).parked[0].state, "noticing");
  assert.deepEqual(store.complete(HOST, key, note.job.fence, { outcome: "succeeded" }, expired3 + 1), { ok: true, state: "parked" });
  assert.deepEqual(store.claim(HOST, expired3 + 60 * MIN), { claimed: false, reason: "empty" });
  // A maintainer's new instruction starts it over.
  assert.equal(deliver(comment("try again"), { at: expired3 + 61 * MIN }).result, "queued");
  const fresh = store.claim(HOST, expired3 + 61 * MIN).job;
  assert.equal(fresh.attempts, 0);
  assert.deepEqual(fresh.instructions.map((i) => i.text), ["try again"]);
});

test("the retry delays come from the Worker's vars", () => {
  const { store, deliver } = setup({ BUILDER_QUEUE_RETRY_DELAYS_MS: "60000" });
  deliver(comment("go"));
  store.claim(HOST, T0);
  const expired = T0 + DEFAULT_LEASE_MS;
  assert.equal(store.claim(HOST, expired + MIN).job.attempts, 1);
  assert.equal(store.claim(HOST, expired + MIN + DEFAULT_LEASE_MS).job.kind, "notice");
});

test("an agent failure is never retried", () => {
  const { store, deliver, row } = setup();
  deliver(comment("go"));
  const { job } = store.claim(HOST, T0);
  assert.deepEqual(store.complete(HOST, job.itemKey, job.fence, { outcome: "failed", error: "the agent gave up" }, T0 + MIN), { ok: true, state: "done" });
  assert.equal(row(job.itemKey).outcome, "failed");
  assert.equal(row(job.itemKey).last_error, "the agent gave up");
  assert.deepEqual(store.claim(HOST, T0 + 60 * MIN), { claimed: false, reason: "empty" });
});

test("a restarted host reports a job it finished, unless the job went to another lease", () => {
  const { store, deliver } = setup();
  deliver(comment("one"), { number: 1 });
  deliver(comment("two"), { repository: OTHER, number: 2 });
  const one = store.claim(HOST, T0).job;
  const two = store.claim(HOST, T0).job;
  const later = T0 + DEFAULT_LEASE_MS + MIN;
  // #1 expired but was not claimed again: the late report is accepted.
  assert.deepEqual(store.complete(HOST, one.itemKey, one.fence, { outcome: "succeeded" }, later), { ok: true, state: "done" });
  // #2 expired and another host took it after the retry delay.
  const other = store.claim("worker-2", T0 + DEFAULT_LEASE_MS + 2 * MIN).job;
  assert.equal(other.itemKey, two.itemKey);
  assert.deepEqual(store.complete(HOST, two.itemKey, two.fence, { outcome: "succeeded" }, later + 2 * MIN), { ok: false, reason: "lease_lost" });
  assert.deepEqual(store.complete("worker-2", other.itemKey, other.fence, { outcome: "succeeded" }, later + 2 * MIN), { ok: true, state: "done" });
});

test("a late report still leaves instructions that arrived after its lease for the next round", () => {
  const { store, deliver } = setup();
  deliver(comment("one"));
  const { job } = store.claim(HOST, T0);
  const expired = T0 + DEFAULT_LEASE_MS;
  assert.equal(deliver(comment("two"), { at: expired + 1 }).result, "merged");
  assert.deepEqual(store.complete(HOST, job.itemKey, job.fence, { outcome: "succeeded" }, expired + 2), { ok: true, state: "waiting" });
  const next = store.claim(HOST, expired + 3).job;
  assert.deepEqual(next.instructions.map((i) => i.text), ["two"]);
  assert.equal(next.attempts, 0);
});

test("complete and release are safe to repeat, and do not stand in for each other", () => {
  const { store, deliver } = setup();
  deliver(comment("one"), { number: 1 });
  deliver(comment("two"), { number: 2 });
  const one = store.claim(HOST, T0).job;
  assert.deepEqual(store.complete(HOST, one.itemKey, one.fence, { outcome: "succeeded" }, T0 + 1), { ok: true, state: "done" });
  assert.deepEqual(store.complete(HOST, one.itemKey, one.fence, { outcome: "succeeded" }, T0 + 2), { ok: true, duplicate: true, state: "done" });
  assert.deepEqual(store.release(HOST, one.itemKey, one.fence, {}, T0 + 2), { ok: false, reason: "lease_lost" });
  const two = store.claim(HOST, T0 + 3).job;
  assert.deepEqual(store.release(HOST, two.itemKey, two.fence, {}, T0 + 4), { ok: true, state: "waiting" });
  assert.deepEqual(store.release(HOST, two.itemKey, two.fence, {}, T0 + 5), { ok: true, duplicate: true, state: "waiting" });
  assert.deepEqual(store.complete(HOST, two.itemKey, two.fence, { outcome: "succeeded" }, T0 + 5), { ok: false, reason: "lease_lost" });
});

test("a plain release counts no try; a failed release counts like an expired lease", () => {
  const { store, deliver, row } = setup();
  deliver(comment("go"));
  let { job } = store.claim(HOST, T0);
  assert.deepEqual(store.release(HOST, job.itemKey, job.fence, { retryAfterMs: 30_000 }, T0 + 1), { ok: true, state: "waiting" });
  assert.equal(row(job.itemKey).attempts, 0);
  assert.equal(store.claim(HOST, T0 + 30_000).claimed, false);
  ({ job } = store.claim(HOST, T0 + 30_001));
  assert.deepEqual(store.release(HOST, job.itemKey, job.fence, { failed: true, error: "GITHUB_TOKEN_UNAVAILABLE" }, T0 + MIN), { ok: true, state: "waiting" });
  assert.equal(row(job.itemKey).attempts, 1);
  assert.equal(row(job.itemKey).last_error, "GITHUB_TOKEN_UNAVAILABLE");
  assert.equal(store.claim(HOST, T0 + 3 * MIN - 1).claimed, false);
  assert.equal(store.claim(HOST, T0 + 3 * MIN).claimed, true);
});

test("removing the label drops a waiting item and cancels a running one", () => {
  const { store, deliver, row } = setup();
  deliver(comment("waiting"), { number: 1 });
  assert.deepEqual(deliver(stop, { number: 1 }), { duplicate: false, result: "stopped", reason: "a waiting item was dropped", itemKey: `${SITE}#1` });
  assert.equal(row(`${SITE}#1`).outcome, "stopped");
  assert.equal(deliver(stop, { number: 1 }).result, "ignored");
  assert.equal(deliver(stop, { number: 9 }).reason, "nothing to stop");

  deliver(comment("running"), { number: 2 });
  const { job } = store.claim(HOST, T0);
  deliver(comment("queued behind"), { number: 2 });
  assert.equal(deliver(stop, { number: 2 }).result, "cancelling");
  assert.deepEqual(store.heartbeat(HOST, job.itemKey, job.fence, T0 + MIN), { ok: true, leaseExpiresAt: T0 + MIN + DEFAULT_LEASE_MS, leaseRemainingMs: DEFAULT_LEASE_MS, cancel: true });
  // What arrived before the stop is dropped; the round ends as the host reports it.
  assert.deepEqual(store.complete(HOST, job.itemKey, job.fence, { outcome: "cancelled" }, T0 + 2 * MIN), { ok: true, state: "done" });
  assert.equal(row(job.itemKey).outcome, "cancelled");
});

test("an instruction after the stop still runs once the cancelled round ends", () => {
  const { store, deliver } = setup();
  deliver(comment("first"));
  const { job } = store.claim(HOST, T0);
  deliver(stop);
  deliver(label);
  assert.deepEqual(store.complete(HOST, job.itemKey, job.fence, { outcome: "cancelled" }, T0 + MIN), { ok: true, state: "waiting" });
  assert.deepEqual(store.claim(HOST, T0 + MIN).job.instructions.map((i) => i.type), ["label"]);
});

test("a stopped item whose host died is done, not retried", () => {
  const { store, deliver, row } = setup();
  deliver(comment("go"));
  const { job } = store.claim(HOST, T0);
  deliver(stop);
  assert.deepEqual(store.claim(HOST, T0 + DEFAULT_LEASE_MS), { claimed: false, reason: "empty" });
  assert.equal(row(job.itemKey).state, "done");
  assert.equal(row(job.itemKey).outcome, "stopped");
  // The late report is accepted and changes nothing.
  assert.deepEqual(store.complete(HOST, job.itemKey, job.fence, { outcome: "succeeded" }, T0 + DEFAULT_LEASE_MS + 1), { ok: true, state: "done" });
  assert.equal(row(job.itemKey).outcome, "stopped");
});

test("an old lease cannot report into a round that started over", () => {
  const { store, deliver } = setup();
  deliver(comment("one"));
  const { job } = store.claim(HOST, T0);
  const expired = T0 + DEFAULT_LEASE_MS;
  deliver(stop, { at: expired + 1 });
  deliver(comment("two"), { at: expired + 2 });
  assert.deepEqual(store.complete(HOST, job.itemKey, job.fence, { outcome: "succeeded" }, expired + 3), { ok: false, reason: "lease_lost" });
  assert.deepEqual(store.claim(HOST, expired + 3).job.instructions.map((i) => i.text), ["two"]);
});

test("a parked item's note is retried when its lease lapses, and a stop ends it", () => {
  const { store, deliver, row } = setup({ BUILDER_QUEUE_RETRY_DELAYS_MS: "60000" });
  deliver(comment("go"));
  const key = `${SITE}#7`;
  store.claim(HOST, T0);
  store.claim(HOST, T0 + DEFAULT_LEASE_MS + MIN);
  const parkedAt = T0 + 2 * DEFAULT_LEASE_MS + MIN;
  const note = store.claim(HOST, parkedAt).job;
  assert.equal(note.kind, "notice");
  // The note's lease lapses: claimable again after the last retry delay, with no try counted.
  const lapsed = parkedAt + DEFAULT_LEASE_MS;
  assert.equal(store.claim(HOST, lapsed + MIN - 1).claimed, false);
  const again = store.claim(HOST, lapsed + MIN).job;
  assert.equal(again.kind, "notice");
  assert.equal(again.attempts, 2);
  assert.equal(deliver(stop, { at: lapsed + MIN + 1 }).result, "cancelling");
  assert.deepEqual(store.complete(HOST, key, again.fence, { outcome: "succeeded" }, lapsed + MIN + 2), { ok: true, state: "done" });
  assert.equal(row(key).outcome, "stopped");
});

// Parks #7 with one retry delay of a minute; returns the note's lease and when it was claimed.
function parkWithNote(store, deliver) {
  deliver(comment("go"));
  store.claim(HOST, T0);
  store.claim(HOST, T0 + DEFAULT_LEASE_MS + MIN);
  const parkedAt = T0 + 2 * DEFAULT_LEASE_MS + MIN;
  return { note: store.claim(HOST, parkedAt).job, parkedAt };
}

test("an instruction that arrives while the note is out starts a round, even if the note's lease lapses", () => {
  const { store, deliver, row } = setup({ BUILDER_QUEUE_RETRY_DELAYS_MS: "60000" });
  const { note, parkedAt } = parkWithNote(store, deliver);
  assert.equal(deliver(comment("try again"), { at: parkedAt + 1 }).result, "next_round");
  const lapsed = parkedAt + DEFAULT_LEASE_MS;
  const fresh = store.claim(HOST, lapsed).job;
  assert.equal(fresh.kind, "run");
  assert.equal(fresh.attempts, 0);
  assert.deepEqual(fresh.instructions.map((i) => i.text), ["try again"]);
  // The lapsed note's lease cannot report into the new round.
  assert.deepEqual(store.complete(HOST, note.itemKey, note.fence, { outcome: "succeeded" }, lapsed + 1), { ok: false, reason: "lease_lost" });
  assert.equal(row(note.itemKey).state, "running");
});

test("instructions that arrive during the last failed run start a round once the note is posted", () => {
  const { store, deliver, row } = setup({ BUILDER_QUEUE_RETRY_DELAYS_MS: "60000" });
  deliver(comment("go"));
  store.claim(HOST, T0);
  store.claim(HOST, T0 + DEFAULT_LEASE_MS + MIN);
  // A maintainer writes during the last run, which then dies.
  assert.equal(deliver(comment("also fix the footer"), { at: T0 + DEFAULT_LEASE_MS + 2 * MIN }).result, "next_round");
  const parkedAt = T0 + 2 * DEFAULT_LEASE_MS + MIN;
  const note = store.claim(HOST, parkedAt).job;
  assert.equal(note.kind, "notice");
  assert.deepEqual(store.complete(HOST, note.itemKey, note.fence, { outcome: "succeeded" }, parkedAt + 1), { ok: true, state: "waiting" });
  const fresh = store.claim(HOST, parkedAt + 2).job;
  assert.equal(fresh.kind, "run");
  assert.equal(fresh.attempts, 0);
  assert.deepEqual(fresh.instructions.map((i) => i.text), ["also fix the footer"]);
  assert.equal(row(fresh.itemKey).taken, 1);
});

test("a note whose lease lapses keeps what arrived during the last run", () => {
  const { store, deliver } = setup({ BUILDER_QUEUE_RETRY_DELAYS_MS: "60000" });
  deliver(comment("go"));
  store.claim(HOST, T0);
  store.claim(HOST, T0 + DEFAULT_LEASE_MS + MIN);
  deliver(comment("late follow-up"), { at: T0 + DEFAULT_LEASE_MS + 2 * MIN });
  const parkedAt = T0 + 2 * DEFAULT_LEASE_MS + MIN;
  store.claim(HOST, parkedAt);
  // The note's lease lapses: the follow-up gets its round instead of another note.
  const next = store.claim(HOST, parkedAt + DEFAULT_LEASE_MS).job;
  assert.equal(next.kind, "run");
  assert.deepEqual(next.instructions.map((i) => i.text), ["late follow-up"]);
});

test("a new instruction on a parking item keeps what arrived during the last run", () => {
  const { store, deliver } = setup({ BUILDER_QUEUE_RETRY_DELAYS_MS: "60000" });
  deliver(comment("go"));
  store.claim(HOST, T0);
  store.claim(HOST, T0 + DEFAULT_LEASE_MS + MIN);
  deliver(comment("first follow-up"), { at: T0 + DEFAULT_LEASE_MS + 2 * MIN });
  const parkedAt = T0 + 2 * DEFAULT_LEASE_MS + MIN;
  assert.equal(deliver(comment("second follow-up"), { at: parkedAt }).result, "queued");
  assert.deepEqual(store.claim(HOST, parkedAt).job.instructions.map((i) => i.text), ["first follow-up", "second follow-up"]);
});

test("a stop during the note ends the item when the note's lease lapses", () => {
  const { store, deliver, row } = setup({ BUILDER_QUEUE_RETRY_DELAYS_MS: "60000" });
  const { note, parkedAt } = parkWithNote(store, deliver);
  assert.equal(deliver(stop, { at: parkedAt + 1 }).result, "cancelling");
  assert.deepEqual(store.claim(HOST, parkedAt + DEFAULT_LEASE_MS + 2 * MIN), { claimed: false, reason: "empty" });
  assert.equal(row(note.itemKey).state, "done");
  assert.equal(row(note.itemKey).outcome, "stopped");
});

test("a stopped item's dropped instructions do not come back with a later one", () => {
  const { store, deliver } = setup();
  deliver(comment("one"));
  deliver(comment("two"));
  deliver(stop);
  deliver(comment("three"));
  assert.deepEqual(store.claim(HOST, T0).job.instructions.map((i) => i.text), ["three"]);
});

test("a round that starts over from a parked item keeps at most MAX_INSTRUCTIONS, the newest", () => {
  const { store, deliver } = setup({ BUILDER_QUEUE_RETRY_DELAYS_MS: "60000" });
  deliver(comment("go"));
  store.claim(HOST, T0);
  store.claim(HOST, T0 + DEFAULT_LEASE_MS + MIN);
  for (let i = 0; i < MAX_INSTRUCTIONS; i++) deliver(comment(`f${i}`), { at: T0 + DEFAULT_LEASE_MS + 2 * MIN });
  const parkedAt = T0 + 2 * DEFAULT_LEASE_MS + MIN;
  assert.equal(deliver(comment("newest"), { at: parkedAt }).result, "queued");
  const job = store.claim(HOST, parkedAt).job;
  assert.equal(job.instructions.length, MAX_INSTRUCTIONS);
  assert.equal(job.instructions.at(-1).text, "newest");
  assert.equal(job.instructions[0].text, "f1");
});

test("a parked item keeps the error that parked it after its note is posted", () => {
  const { store, deliver, row } = setup({ BUILDER_QUEUE_RETRY_DELAYS_MS: "60000" });
  const { note, parkedAt } = parkWithNote(store, deliver);
  store.complete(HOST, note.itemKey, note.fence, { outcome: "succeeded" }, parkedAt + 1);
  assert.equal(row(note.itemKey).state, "parked");
  assert.match(store.stats(parkedAt + 2).parked[0].lastError, /lease expired/);
});

test("a note released after a stop is not posted again", () => {
  const { store, deliver, row } = setup({ BUILDER_QUEUE_RETRY_DELAYS_MS: "60000" });
  const { note, parkedAt } = parkWithNote(store, deliver);
  assert.equal(deliver(stop, { at: parkedAt + 1 }).result, "cancelling");
  assert.deepEqual(store.release(HOST, note.itemKey, note.fence, {}, parkedAt + 2), { ok: true, state: "done" });
  assert.equal(row(note.itemKey).outcome, "stopped");
  assert.deepEqual(store.claim(HOST, parkedAt + 60 * MIN), { claimed: false, reason: "empty" });
});

test("a host's error text is redacted before it is kept", () => {
  const { store, deliver, row } = setup();
  deliver(comment("go"));
  const { job } = store.claim(HOST, T0);
  const token = `ghs_${"a".repeat(36)}`;
  store.release(HOST, job.itemKey, job.fence, { failed: true, error: `push failed: https://x-access-token:${token}@github.com/a/b token=${token}` }, T0 + 1);
  assert.equal(row(job.itemKey).last_error.includes(token), false);
  assert.match(row(job.itemKey).last_error, /push failed/);
  // A password in a URL has no token prefix to recognize.
  const next = store.claim(HOST, T0 + 3 * MIN).job;
  store.release(HOST, next.itemKey, next.fence, { failed: true, error: "clone failed: https://maintainer:hunter2-plain@example.com/repo.git" }, T0 + 3 * MIN + 1);
  assert.equal(row(next.itemKey).last_error.includes("hunter2-plain"), false);
  assert.match(row(next.itemKey).last_error, /clone failed: https:\/\/\[redacted\]@example\.com/);
});

test("a failed note release waits the last retry delay; a parked item can be stopped", () => {
  const { store, deliver, row } = setup({ BUILDER_QUEUE_RETRY_DELAYS_MS: "60000" });
  deliver(comment("go"));
  const key = `${SITE}#7`;
  store.claim(HOST, T0);
  store.claim(HOST, T0 + DEFAULT_LEASE_MS + MIN);
  const parkedAt = T0 + 2 * DEFAULT_LEASE_MS + MIN;
  const note = store.claim(HOST, parkedAt).job;
  assert.deepEqual(store.release(HOST, key, note.fence, { failed: true, error: "GitHub was down" }, parkedAt + 1), { ok: true, state: "parking" });
  assert.equal(store.claim(HOST, parkedAt + MIN).claimed, false);
  const retry = store.claim(HOST, parkedAt + 1 + MIN).job;
  store.complete(HOST, key, retry.fence, { outcome: "succeeded" }, parkedAt + 2 * MIN);
  assert.equal(row(key).state, "parked");
  assert.equal(deliver(stop, { at: parkedAt + 3 * MIN }).result, "stopped");
  assert.equal(row(key).state, "done");
});

test("old rows are pruned: ignored deliveries after a day, the rest and done items after 30 days", () => {
  const { store, deliver, storage } = setup();
  const count = (table) => storage.sql.exec(`SELECT COUNT(*) AS n FROM ${table}`).one().n;
  store.deliver({ deliveryId: "ignored", event: "ping", action: "", target: null, instruction: null, reason: "ping" }, T0);
  deliver(comment("go"));
  const { job } = store.claim(HOST, T0);
  store.complete(HOST, job.itemKey, job.fence, { outcome: "succeeded" }, T0 + 1);
  deliver(comment("still waiting"), { number: 8 });
  assert.equal(count("deliveries"), 3);
  // The first request already pruned (nothing old yet); the next prune waits an hour.
  store.stats(T0 + IGNORED_DELIVERY_RETENTION_MS + 1);
  assert.equal(count("deliveries"), 2);
  store.stats(T0 + IGNORED_DELIVERY_RETENTION_MS + 2 + PRUNE_EVERY_MS / 2);
  assert.equal(count("deliveries"), 2);
  store.stats(T0 + DELIVERY_RETENTION_MS + 1);
  assert.equal(count("deliveries"), 0);
  assert.equal(count("items"), 2);
  store.stats(T0 + DONE_RETENTION_MS + 2 + PRUNE_EVERY_MS);
  // The done item goes; the waiting one stays however old it is.
  assert.deepEqual(storage.sql.exec("SELECT item_key, state FROM items").toArray(), [{ item_key: `${SITE}#8`, state: "waiting" }]);
  assert.ok(PARKED_RETENTION_MS > DONE_RETENTION_MS);
});

test("a parked item nobody touched is pruned after PARKED_RETENTION_MS", () => {
  const { store, deliver, storage } = setup({ BUILDER_QUEUE_RETRY_DELAYS_MS: "60000" });
  const { note, parkedAt } = parkWithNote(store, deliver);
  store.complete(HOST, note.itemKey, note.fence, { outcome: "succeeded" }, parkedAt + 1);
  const states = () => storage.sql.exec("SELECT state FROM items").toArray().map((r) => r.state);
  store.stats(parkedAt + PARKED_RETENTION_MS - PRUNE_EVERY_MS);
  assert.deepEqual(states(), ["parked"]);
  store.stats(parkedAt + PARKED_RETENTION_MS + PRUNE_EVERY_MS);
  assert.deepEqual(states(), []);
});

test("a request that throws leaves storage as it was", () => {
  const { store, storage } = setup();
  const before = storage.sql.exec("SELECT COUNT(*) AS n FROM deliveries").one().n;
  // The item is written first; recording the delivery then fails on a bad binding.
  assert.throws(() => store.deliver({ deliveryId: "bad", event: {}, action: "labeled", target: { repository: SITE, number: 7, isPull: false }, instruction: label }, T0), /unsupported SQL binding/);
  assert.equal(storage.sql.exec("SELECT COUNT(*) AS n FROM deliveries").one().n, before);
  assert.equal(storage.sql.exec("SELECT COUNT(*) AS n FROM items").one().n, 0);
});

test("switching the App drops the old App's queued work and revokes its running leases", () => {
  let n = 0;
  const storage = createStorage();
  const old = new QueueStore(storage, { ...configured(), appSlug: "test-app" }, { newToken: () => `token-${++n}`, now: T0 });
  const deliver = (store, instruction, number, deliveryId) =>
    store.deliver({ deliveryId, event: "issue_comment", action: "created", target: { repository: SITE, number, isPull: false }, instruction }, T0);
  deliver(old, comment("run me"), 1, "d-1");
  deliver(old, comment("finished"), 5, "d-0");
  const finished = old.claim(HOST, T0).job;
  assert.deepEqual(old.complete(HOST, finished.itemKey, finished.fence, { outcome: "succeeded" }, T0), { ok: true, state: "done" });
  const { job } = old.claim(HOST, T0);
  deliver(old, comment("after it"), 1, "d-2");
  deliver(old, comment("waiting"), 2, "d-3");
  const row = (key) => storage.sql.exec("SELECT * FROM items WHERE item_key = ?", key).toArray()[0];

  const operator = new QueueStore(storage, { ...configured(), appSlug: "second-app" }, { newToken: () => `token-${++n}`, now: T0 + MIN });
  assert.equal(row(`${SITE}#2`).state, "done");
  assert.equal(row(`${SITE}#2`).outcome, "stopped");
  assert.match(row(`${SITE}#2`).last_error, /test-app App/);
  assert.deepEqual(operator.claim(HOST, T0 + MIN), { claimed: false, reason: "empty" });
  // The old fence is revoked: no heartbeat, result or release is accepted, so
  // restart reconciliation (which completes without a heartbeat) can't record
  // a PR under the new App either. What was queued behind the round is gone.
  const lost = { ok: false, reason: "lease_lost" };
  assert.deepEqual(operator.complete(HOST, job.itemKey, job.fence, { outcome: "succeeded" }, T0 + MIN), lost);
  assert.deepEqual(operator.heartbeat(HOST, job.itemKey, job.fence, T0 + MIN), lost);
  assert.deepEqual(operator.release(HOST, job.itemKey, job.fence, {}, T0 + MIN), lost);
  // A finished round's repeat of its complete (its first answer lost) is refused too.
  assert.deepEqual(operator.complete(HOST, finished.itemKey, finished.fence, { outcome: "succeeded" }, T0 + MIN), lost);
  assert.equal(row(`${SITE}#1`).state, "done");
  assert.equal(storage.sql.exec("SELECT COUNT(*) AS n FROM items WHERE lease_token IS NOT NULL").toArray()[0].n, 0);
  assert.deepEqual(JSON.parse(row(`${SITE}#1`).instructions), []);

  // Reopening with the same App changes nothing, and new work runs.
  const again = new QueueStore(storage, { ...configured(), appSlug: "second-app" }, { newToken: () => `token-${++n}`, now: T0 + 2 * MIN });
  deliver(again, comment("operator work"), 3, "d-4");
  assert.equal(again.claim(HOST, T0 + 2 * MIN).claimed, true);
  assert.equal(storage.sql.exec("SELECT value FROM meta WHERE key = 'app_slug'").toArray()[0].value, "second-app");
});

test("a store from before the App was recorded holds test-app work; an empty one just records the App", () => {
  const legacy = createStorage();
  const before = new QueueStore(legacy, configured(), { now: T0 });
  before.deliver({ deliveryId: "d-1", event: "issues", action: "labeled", target: { repository: SITE, number: 4, isPull: false }, instruction: label }, T0);
  new QueueStore(legacy, { ...configured(), appSlug: "second-app" }, { now: T0 + MIN });
  assert.equal(legacy.sql.exec("SELECT state FROM items").toArray()[0].state, "done");

  // Only finished items: their fences are still revoked, so an old host's
  // repeated complete is refused.
  const finishedOnly = createStorage();
  const legacyDone = new QueueStore(finishedOnly, configured(), { now: T0 });
  legacyDone.deliver({ deliveryId: "d-1", event: "issues", action: "labeled", target: { repository: SITE, number: 4, isPull: false }, instruction: label }, T0);
  const done = legacyDone.claim(HOST, T0).job;
  assert.equal(legacyDone.complete(HOST, done.itemKey, done.fence, { outcome: "succeeded" }, T0).ok, true);
  assert.equal(legacyDone.complete(HOST, done.itemKey, done.fence, { outcome: "succeeded" }, T0).duplicate, true);
  const afterDone = new QueueStore(finishedOnly, { ...configured(), appSlug: "second-app" }, { now: T0 + MIN });
  assert.deepEqual(afterDone.complete(HOST, done.itemKey, done.fence, { outcome: "succeeded" }, T0 + MIN), { ok: false, reason: "lease_lost" });

  const kept = createStorage();
  const same = new QueueStore(kept, configured(), { now: T0 });
  same.deliver({ deliveryId: "d-1", event: "issues", action: "labeled", target: { repository: SITE, number: 4, isPull: false }, instruction: label }, T0);
  new QueueStore(kept, { ...configured(), appSlug: "test-app", legacyAppSlug: "test-app" }, { now: T0 + MIN });
  assert.equal(kept.sql.exec("SELECT state FROM items").toArray()[0].state, "waiting");

  const empty = createStorage();
  new QueueStore(empty, { ...configured(), appSlug: "second-app" }, { now: T0 });
  assert.equal(empty.sql.exec("SELECT value FROM meta WHERE key = 'app_slug'").toArray()[0].value, "second-app");
});
