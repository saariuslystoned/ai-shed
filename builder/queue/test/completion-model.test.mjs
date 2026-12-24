// Bounded specification model, not a replacement for Builder/SQLite fault tests.
// Two logical stores: authoritative queue Q and host disk H. Process restart
// loses no disk data. One input round, <=2 generations, <=1 restart; no pruning,
// new instructions, label/App changes or filesystem write failures in this model.
import "../../../acp-runtime/test/isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import test from "node:test";

const initial = () => ({
  q: { generation: 1, expired: false, accepted: null },
  h: { saved: null, ack: false, reported: false, dropped: false },
  restarted: false,
  executions: 1,
  reports: 0,
});

function transitions(s) {
  const edges = [];
  const edge = (name, mutate) => {
    const next = structuredClone(s);
    mutate(next);
    edges.push([name, next]);
  };
  if (!s.h.saved && !s.h.dropped) edge("save", (n) => { n.h.saved = "original"; });
  if (!s.restarted && s.h.saved && !s.h.dropped) edge("restart", (n) => { n.restarted = true; });
  if (!s.q.expired && !s.q.accepted) edge("expire", (n) => { n.q.expired = true; });
  if (s.q.expired && !s.q.accepted && s.q.generation === 1) edge("takeover", (n) => {
    n.q.generation = 2;
    n.executions += 1;
  });
  if (s.q.generation === 2 && !s.q.accepted) edge("successor-complete", (n) => { n.q.accepted = "successor"; });
  if (s.h.saved && !s.h.ack && !s.h.dropped) {
    if (s.q.generation !== 1) edge("reject-late-original", (n) => { n.h.dropped = true; });
    else if (!s.q.accepted) {
      // Same host disk state as queue unavailable BEFORE accept; different Q.
      edge("accept-lose-ack", (n) => { n.q.accepted = n.h.saved; });
      edge("accept-ack", (n) => { n.q.accepted = n.h.saved; n.h.ack = true; });
    } else edge("duplicate-ack", (n) => { n.h.ack = true; });
  }
  if (s.h.ack && !s.h.reported) edge("report", (n) => { n.h.reported = true; n.reports += 1; });
  return edges;
}

function invariant(s, previous) {
  assert.ok(s.reports <= 1, "one logical final report");
  assert.equal(s.executions, s.q.generation, "restart/accepted completion never executes another worker");
  if (s.h.ack || s.h.reported) assert.equal(s.q.accepted, "original", "only queue-accepted original may report");
  if (s.q.accepted === "successor") assert.equal(s.q.generation, 2);
  if (previous?.h.saved) assert.equal(s.h.saved, previous.h.saved, "saved original is immutable across reconciliation");
  if (previous?.q.accepted) assert.equal(s.q.accepted, previous.q.accepted, "one authoritative logical result; no late supersession");
  if (previous?.q.accepted) assert.equal(s.executions, previous.executions, "accepted outcome cannot be re-executed");
}

const step = (state, name) => {
  const next = transitions(state).find(([event]) => event === name)?.[1];
  assert.ok(next, `enabled transition: ${name}`);
  invariant(next, state);
  return next;
};

test("two-store completion model explores crash/ACK cuts and generation takeover", (t) => {
  const seen = new Set();
  const events = new Set();
  const visit = (s) => {
    const key = JSON.stringify(s);
    if (seen.has(key)) return;
    seen.add(key);
    invariant(s);
    for (const [event, next] of transitions(s)) {
      events.add(event);
      invariant(next, s);
      visit(next);
    }
  };
  visit(initial());
  assert.deepEqual([...events].sort(), ["save", "restart", "expire", "takeover", "successor-complete", "reject-late-original", "accept-lose-ack", "accept-ack", "duplicate-ack", "report"].sort());
  t.diagnostic(`bounded states=${seen.size}, transitions=${events.size}`);

  const pending = step(initial(), "save");
  const uncertain = step(pending, "accept-lose-ack");
  assert.deepEqual(uncertain.h, pending.h, "host disk alone cannot distinguish unaccepted from accepted/ACK-lost");
  assert.equal(pending.q.accepted, null);
  assert.equal(uncertain.q.accepted, "original");
  const done = ["restart", "duplicate-ack", "report"].reduce(step, uncertain);
  assert.equal(done.h.saved, "original");
  assert.equal(done.reports, 1);
  assert.equal(done.executions, 1);

  const expired = step(pending, "expire");
  assert.equal(step(expired, "accept-ack").q.accepted, "original", "elapsed lease alone is not a new generation");
  const taken = ["takeover", "successor-complete", "restart", "reject-late-original"].reduce(step, expired);
  assert.equal(taken.q.accepted, "successor");
  assert.equal(taken.reports, 0);
  assert.equal(taken.h.dropped, true);
});
