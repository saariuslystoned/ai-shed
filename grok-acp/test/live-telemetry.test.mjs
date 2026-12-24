import "../../acp-runtime/test/isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  GrokAcpBroker,
  TELEMETRY_EVENT_KINDS,
  TELEMETRY_PERSIST_INTERVAL_MS,
  classifyTelemetryEvent,
  classifyToolCallName,
  createBoundedFlusher,
  formatToolCallsByName,
} from "../broker.mjs";

// Issue #57: a running job must look busy while it is busy. These tests drive
// a turn whose events and result resolve only when the test says so, and read
// status/result, the job record, STATE.md, PROOF.md and events.jsonl while the
// turn is still open.

const fixtureCatalog = JSON.parse(
  await readFile(new URL("../fixtures/model-catalog.json", import.meta.url), "utf8"),
);
const FIXTURE_MODEL = fixtureCatalog.currentModelId;
// Appears only in event bodies; it must never reach any durable or public surface.
const MARKER = "PRIVATE-MARKER-7f3c9";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class ControlledRuntime {
  // deferCancel: turn.cancel() is acknowledged but the result stays pending
  // until the test calls finish(), like a runtime that takes time to stop.
  // deferClose: close() blocks until releaseClose(), holding the job in the
  // broker's active map after its terminal record is written.
  constructor({ deferCancel = false, deferClose = false } = {}) {
    this.deferCancel = deferCancel;
    this.deferClose = deferClose;
    this.closeGate = new Promise((resolve) => {
      this.releaseClose = resolve;
    });
    this.ensureCalls = [];
    this.closed = [];
    this.turn = null;
  }

  async ensureSession(input) {
    this.ensureCalls.push(input);
    return {
      sessionKey: input.sessionKey,
      backend: "fixture",
      runtimeSessionName: `fixture:${input.sessionKey}`,
      cwd: input.cwd,
      backendSessionId: `backend-${this.ensureCalls.length}`,
      agentSessionId: `agent-${this.ensureCalls.length}`,
    };
  }

  async getStatus() {
    return {
      models: {
        currentModelId: FIXTURE_MODEL,
        availableModelIds: fixtureCatalog.availableModelIds,
        availableModels: fixtureCatalog.availableModelIds.map((modelId) => ({ modelId, name: modelId })),
      },
      details: {
        configOptions: [{
          id: "reasoning_effort",
          category: "thought_level",
          type: "select",
          currentValue: this.reasoningEffort ?? "high",
          options: ["xhigh", "high", "medium", "low"].map((value) => ({ value, name: value })),
        }],
      },
    };
  }

  async setModel() {}

  async setConfigOption({ key, value }) {
    if (key === "reasoning_effort") this.reasoningEffort = value;
  }

  startTurn(input) {
    const queue = [];
    let wake = null;
    let ended = false;
    const notify = () => {
      const resolve = wake;
      wake = null;
      resolve?.();
    };
    const events = (async function* () {
      while (true) {
        if (queue.length > 0) {
          yield queue.shift();
          continue;
        }
        if (ended) return;
        await new Promise((resolve) => {
          wake = resolve;
        });
      }
    })();
    let resolveResult;
    const result = new Promise((resolve) => {
      resolveResult = resolve;
    });
    const finish = (value) => {
      ended = true;
      notify();
      resolveResult(value);
    };
    const controlled = {
      input,
      cancelCalls: 0,
      emit: (event) => {
        queue.push(event);
        notify();
      },
      finish,
    };
    this.turn = controlled;
    return {
      requestId: input.requestId,
      promptStarted: Promise.resolve(),
      events,
      result,
      cancel: async () => {
        controlled.cancelCalls += 1;
        if (!this.deferCancel) finish({ status: "cancelled", stopReason: "controlled cancel" });
      },
      closeStream: async () => undefined,
    };
  }

  async close(input) {
    this.closed.push(input);
    if (this.deferClose) await this.closeGate;
  }

  async shutdown() {}
}

function hermeticProcessEnv() {
  const env = { ...process.env };
  delete env.SAARIUS_ACP_PERMISSION_MODE;
  return env;
}

async function makeBroker(options = {}, runtimeOptions = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "ai-shed-grok-acp-telemetry-"));
  const workspace = path.join(root, "workspace");
  await mkdir(workspace);
  const executable = path.join(root, "grok");
  await writeFile(executable, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  await chmod(executable, 0o700);
  const runtime = new ControlledRuntime(runtimeOptions);
  const broker = new GrokAcpBroker({
    stateRoot: path.join(root, "state"),
    grokExecutable: executable,
    runtime,
    execFile: async () => ({ stdout: "2026.08.11-e8db854\n", stderr: "" }),
    processEnv: hermeticProcessEnv(),
    defaultHostConversationId: `conv-${path.basename(root)}`,
    defaultBinderId: "test-owner",
    ...options,
  });
  await broker.init();
  return { broker, runtime, workspace, root, executable };
}

async function waitUntil(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(5);
  }
  assert.fail("condition did not become true before timeout");
}

async function startRunningJob(fixture) {
  const job = await fixture.broker.delegate({
    workspace: fixture.workspace,
    prompt: "Do bounded work and report.",
  });
  await waitUntil(() => fixture.runtime.turn !== null);
  await waitUntil(async () => (await fixture.broker.status({ jobId: job.jobId })).status === "running");
  return job;
}

async function readJobRecord(fixture, jobId) {
  return JSON.parse(await readFile(path.join(fixture.broker.jobsRoot, `${jobId}.json`), "utf8"));
}

// A second broker over the same state root: what a restarted or foreign
// observer reads, with no live in-memory overlay.
async function observerOver(fixture) {
  const observer = new GrokAcpBroker({
    stateRoot: fixture.broker.stateRoot,
    grokExecutable: fixture.executable,
    runtime: new ControlledRuntime(),
    execFile: async () => ({ stdout: "2026.08.11-e8db854\n", stderr: "" }),
    processEnv: hermeticProcessEnv(),
    defaultHostConversationId: "conv-observer",
    defaultBinderId: "test-owner",
  });
  await observer.init();
  return observer;
}

async function statusWhenEventCount(fixture, jobId, expected) {
  let live;
  await waitUntil(async () => {
    live = await fixture.broker.status({ jobId });
    return live.telemetry?.eventCount === expected;
  });
  return live;
}

// Virtual clock and timer queue for the flusher: advanceTo runs every timer
// due by the target time in order and drains the flush promise chain.
function fakeScheduler() {
  let nowMs = 0;
  let nextId = 1;
  const timers = new Map();
  const drain = () => new Promise((resolve) => setImmediate(resolve));
  return {
    now: () => nowMs,
    schedule: (fn, delay) => {
      const id = nextId;
      nextId += 1;
      timers.set(id, { at: nowMs + delay, fn });
      return id;
    },
    unschedule: (id) => timers.delete(id),
    drain,
    async advanceTo(target) {
      while (true) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort((left, right) => left[1].at - right[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        nowMs = Math.max(nowMs, due[1].at);
        due[1].fn();
        await drain();
      }
      nowMs = target;
      await drain();
    },
    pendingTimers: () => timers.size,
  };
}

async function flusherHarness(intervalMs) {
  const clock = fakeScheduler();
  const flushes = [];
  const flusher = createBoundedFlusher({
    intervalMs,
    flush: async () => {
      flushes.push(clock.now());
    },
    now: clock.now,
    schedule: clock.schedule,
    unschedule: clock.unschedule,
  });
  const eventAt = async (ms) => {
    await clock.advanceTo(ms);
    await flusher.onEvent();
    await clock.drain();
  };
  return { clock, flushes, flusher, eventAt };
}

test("bounded flusher keeps one flush deadline across staggered events", async () => {
  // Review finding on #58: events at 0, 500, 2100 and 2200 ms used to flush at
  // 0, 2100 and 2500 ms (two writes 400 ms apart). With one deadline the
  // trailing timer fires at lastFlush + interval and an immediate flush clears it.
  const staggered = await flusherHarness(2_000);
  await staggered.eventAt(0);
  assert.deepEqual(staggered.flushes, [0]);
  await staggered.eventAt(500);
  assert.deepEqual(staggered.flushes, [0]);
  await staggered.eventAt(2_100);
  assert.deepEqual(staggered.flushes, [0, 2_000]);
  await staggered.eventAt(2_200);
  await staggered.clock.advanceTo(10_000);
  assert.deepEqual(staggered.flushes, [0, 2_000, 4_000]);
  for (let index = 1; index < staggered.flushes.length; index += 1) {
    assert.ok(staggered.flushes[index] - staggered.flushes[index - 1] >= 2_000);
  }
  await staggered.flusher.settle();
  assert.equal(staggered.clock.pendingTimers(), 0);

  // An event just before the deadline flushes at the deadline, not a full
  // interval later (persisted counters were up to two intervals stale).
  const late = await flusherHarness(2_000);
  await late.eventAt(0);
  await late.eventAt(1_900);
  await late.clock.advanceTo(2_000);
  assert.deepEqual(late.flushes, [0, 2_000]);
  await late.flusher.settle();

  // settle() cancels an armed trailing flush and blocks later events.
  const settled = await flusherHarness(2_000);
  await settled.eventAt(0);
  await settled.eventAt(100);
  assert.equal(settled.clock.pendingTimers(), 1);
  await settled.flusher.settle();
  assert.equal(settled.clock.pendingTimers(), 0);
  await settled.eventAt(5_000);
  await settled.clock.advanceTo(20_000);
  assert.deepEqual(settled.flushes, [0]);
});

test("classifyTelemetryEvent keeps a bounded kind and nothing else", () => {
  assert.equal(classifyTelemetryEvent({ type: "status", tag: "anything", text: MARKER }), "status");
  assert.equal(classifyTelemetryEvent({ type: "text_delta", stream: "output", text: MARKER }), "text");
  assert.equal(classifyTelemetryEvent({ type: "text_delta", stream: "thought", text: MARKER }), "thought");
  assert.equal(classifyTelemetryEvent({ type: "tool_call", title: MARKER, rawInput: { command: MARKER } }), "tool_call");
  assert.equal(classifyTelemetryEvent({ type: "something_new" }), "other");
  assert.equal(classifyTelemetryEvent(undefined), "other");
  assert.deepEqual([...TELEMETRY_EVENT_KINDS], ["status", "text", "thought", "tool_call", "other"]);
  assert.ok(Number.isInteger(TELEMETRY_PERSIST_INTERVAL_MS) && TELEMETRY_PERSIST_INTERVAL_MS > 0);
});

test("status exposes increasing counters and a fresh last-event time while the turn is open (#57)", async () => {
  const fixture = await makeBroker({ telemetryPersistIntervalMs: 0 });
  const job = await startRunningJob(fixture);

  const before = await fixture.broker.status({ jobId: job.jobId });
  assert.equal(before.telemetry.eventCount, 0);
  assert.equal(before.telemetry.toolCallCount, 0);
  assert.equal(before.telemetry.lastEventAt, null);
  assert.equal(before.telemetry.lastEventAgeMs, null);

  fixture.runtime.turn.emit({ type: "status", tag: "session_info_update", text: MARKER });
  fixture.runtime.turn.emit({ type: "text_delta", stream: "thought", text: `thinking ${MARKER}` });
  fixture.runtime.turn.emit({ type: "tool_call", toolCallId: "call-1", title: `Bash ${MARKER}`, rawInput: { command: MARKER } });

  let live = await statusWhenEventCount(fixture, job.jobId, 3);
  assert.equal(live.status, "running");
  assert.equal(live.taskComplete, false);
  assert.equal(live.telemetry.toolCallCount, 1);
  assert.equal(live.telemetry.lastEventKind, "tool_call");
  assert.deepEqual(live.telemetry.kinds, { status: 1, text: 0, thought: 1, tool_call: 1, other: 0 });
  assert.equal(typeof live.telemetry.lastEventAt, "string");
  assert.ok(Date.parse(live.telemetry.lastEventAt) >= Date.parse(live.startedAt));
  assert.equal(live.telemetry.lastToolCallAt, live.telemetry.lastEventAt);
  assert.equal(typeof live.telemetry.lastEventAgeMs, "number");
  const firstAt = live.telemetry.lastEventAt;

  await sleep(10);
  fixture.runtime.turn.emit({ type: "text_delta", stream: "output", text: "Changed files: none" });
  live = await statusWhenEventCount(fixture, job.jobId, 4);
  assert.equal(live.telemetry.lastEventKind, "text");
  assert.ok(Date.parse(live.telemetry.lastEventAt) > Date.parse(firstAt));
  assert.equal(live.telemetry.toolCallCount, 1);

  // Interval 0 persists every event; the record, STATE.md and heartbeat carry it before completion.
  await waitUntil(async () => (await readJobRecord(fixture, job.jobId)).telemetry?.eventCount === 4);
  const persisted = await readJobRecord(fixture, job.jobId);
  assert.equal(persisted.status, "running");
  assert.equal(persisted.telemetry.toolCallCount, 1);
  assert.equal(persisted.telemetry.lastEventKind, "text");
  assert.equal(typeof persisted.telemetry.persistedAt, "string");
  // The heartbeat is written right after the record; wait for that write rather than racing it.
  const heartbeatPath = path.join(persisted.runDir, "heartbeat");
  await waitUntil(async () => (await readFile(heartbeatPath, "utf8")).trim() === persisted.telemetry.persistedAt);
  const state = await readFile(persisted.proof.state, "utf8");
  assert.match(state, /^Status: running$/m);
  assert.match(state, /^Events: 4 \(1 tool calls\)$/m);
  assert.match(state, /^Last event: \S+ \(text\)$/m);

  // Payload-free: no event text, tag, tool title or argument reaches any surface.
  const eventsLog = await readFile(persisted.proof.events, "utf8");
  for (const surface of [JSON.stringify(persisted), state, JSON.stringify(live), eventsLog]) {
    assert.equal(surface.includes(MARKER), false);
  }

  // A restarted observer over the same state root sees the persisted counters.
  const observer = await observerOver(fixture);
  try {
    const observed = await observer.status({ jobId: job.jobId });
    assert.equal(observed.status, "running");
    assert.equal(observed.telemetry.eventCount, 4);
    assert.equal(observed.telemetry.toolCallCount, 1);
    assert.equal(observed.telemetry.lastEventAt, persisted.telemetry.lastEventAt);
  } finally {
    await observer.close();
  }

  fixture.runtime.turn.finish({ status: "completed", stopReason: "controlled complete" });
  const final = await fixture.broker.result({ jobId: job.jobId, waitMs: 5_000 });
  assert.equal(final.status, "completed");
  assert.equal(final.complete, true);
  assert.equal(final.telemetry.eventCount, 4);
  assert.equal(final.telemetry.toolCallCount, 1);
  assert.equal(final.telemetry.lastEventKind, "text");
  const proof = await readFile(persisted.proof.proof, "utf8");
  assert.match(proof, /^Events observed: 4$/m);
  assert.match(proof, /^Tool call events observed: 1$/m);
  assert.match(proof, /^Last event: \S+ \(text\)$/m);
  assert.equal(proof.includes(MARKER), false);
  await fixture.broker.close();
});

test("idle time is distinguishable from active delivery through lastEventAgeMs", async () => {
  let clock = Date.parse("2026-10-25T12:00:00.000Z");
  const fixture = await makeBroker({ now: () => new Date(clock).toISOString() });
  const job = await startRunningJob(fixture);

  fixture.runtime.turn.emit({ type: "text_delta", stream: "output", text: "a" });
  fixture.runtime.turn.emit({ type: "text_delta", stream: "output", text: "b" });
  let live = await statusWhenEventCount(fixture, job.jobId, 2);
  assert.equal(live.telemetry.lastEventAt, "2026-10-25T12:00:00.000Z");
  assert.equal(live.telemetry.lastEventAgeMs, 0);

  clock += 45_000;
  const idle = await fixture.broker.status({ jobId: job.jobId });
  assert.equal(idle.status, "running");
  assert.equal(idle.telemetry.eventCount, 2);
  assert.equal(idle.telemetry.lastEventAt, "2026-10-25T12:00:00.000Z");
  assert.equal(idle.telemetry.observedAt, "2026-10-25T12:00:45.000Z");
  assert.equal(idle.telemetry.lastEventAgeMs, 45_000);

  fixture.runtime.turn.emit({ type: "tool_call", toolCallId: "call-1" });
  live = await statusWhenEventCount(fixture, job.jobId, 3);
  assert.equal(live.telemetry.lastEventAt, "2026-10-25T12:00:45.000Z");
  assert.equal(live.telemetry.lastToolCallAt, "2026-10-25T12:00:45.000Z");
  assert.equal(live.telemetry.lastEventAgeMs, 0);

  fixture.runtime.turn.finish({ status: "completed", stopReason: "controlled complete" });
  const final = await fixture.broker.result({ jobId: job.jobId, waitMs: 5_000 });
  assert.equal(final.status, "completed");
  assert.equal(final.telemetry.eventCount, 3);
  await fixture.broker.close();
});

test("telemetry persistence is bounded, not per text delta, and never runs after the terminal write", async () => {
  const fixture = await makeBroker({ telemetryPersistIntervalMs: 1_000 });
  const { broker } = fixture;
  let persistCalls = 0;
  const persistTelemetry = broker.persistTelemetry.bind(broker);
  broker.persistTelemetry = async (job) => {
    persistCalls += 1;
    return persistTelemetry(job);
  };
  const job = await startRunningJob(fixture);

  for (let index = 0; index < 50; index += 1) {
    fixture.runtime.turn.emit({ type: "text_delta", stream: "output", text: `delta ${index}` });
  }
  const live = await statusWhenEventCount(fixture, job.jobId, 50);
  assert.equal(live.telemetry.lastEventKind, "text");
  assert.ok(persistCalls <= 2, `expected at most 2 persisted writes during the burst, saw ${persistCalls}`);

  // One trailing flush lands the real last event once the burst stops.
  await waitUntil(async () => (await readJobRecord(fixture, job.jobId)).telemetry?.eventCount === 50);
  const flushedCalls = persistCalls;
  assert.ok(flushedCalls <= 3, `expected at most 3 persisted writes overall, saw ${flushedCalls}`);
  const persisted = await readJobRecord(fixture, job.jobId);
  assert.equal(persisted.telemetry.lastEventAt, live.telemetry.lastEventAt);

  fixture.runtime.turn.finish({ status: "completed", stopReason: "controlled complete" });
  const final = await broker.result({ jobId: job.jobId, waitMs: 5_000 });
  assert.equal(final.status, "completed");
  assert.equal(final.telemetry.eventCount, 50);
  assert.equal((await readJobRecord(fixture, job.jobId)).status, "completed");

  await sleep(1_200);
  assert.equal(persistCalls, flushedCalls, "no telemetry flush may run after the terminal write");
  const settled = await readJobRecord(fixture, job.jobId);
  assert.equal(settled.status, "completed");
  assert.equal(settled.telemetry.eventCount, 50);
  await broker.close();
});

test("cancellation preserves counters and cleanup semantics", async () => {
  const fixture = await makeBroker({ telemetryPersistIntervalMs: 0 });
  const job = await startRunningJob(fixture);
  for (const event of [
    { type: "status", tag: "session_info_update" },
    { type: "tool_call", toolCallId: "a" },
    { type: "text_delta", stream: "thought", text: MARKER },
    { type: "tool_call", toolCallId: "b" },
    { type: "text_delta", stream: "output", text: "partial" },
  ]) {
    fixture.runtime.turn.emit(event);
  }
  await statusWhenEventCount(fixture, job.jobId, 5);

  const cancel = await fixture.broker.cancel({ jobId: job.jobId, reason: "operator stop" });
  assert.equal(cancel.status, "cancellation-requested");
  const final = await fixture.broker.result({ jobId: job.jobId, waitMs: 5_000 });
  assert.equal(final.status, "cancelled");
  assert.equal(final.complete, true);
  assert.equal(final.cleanup.status, "completed");
  assert.equal(final.telemetry.eventCount, 5);
  assert.equal(final.telemetry.toolCallCount, 2);
  assert.equal(final.telemetry.lastEventKind, "text");
  assert.equal(fixture.runtime.closed.length, 1);

  const persisted = await readJobRecord(fixture, job.jobId);
  assert.equal(persisted.status, "cancelled");
  assert.equal(persisted.telemetry.eventCount, 5);
  assert.equal(persisted.eventCount, 5);
  assert.equal(persisted.toolCallCount, 2);
  const proof = await readFile(persisted.proof.proof, "utf8");
  assert.match(proof, /^Outcome: cancelled$/m);
  assert.match(proof, /^Events observed: 5$/m);
  assert.match(proof, /^Tool call events observed: 2$/m);
  assert.equal(proof.includes(MARKER), false);
  const events = (await readFile(persisted.proof.events, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  const cancelled = events.find((entry) => entry.event === "cancelled");
  assert.equal(cancelled.details.eventCount, 5);
  assert.equal(cancelled.details.toolCallCount, 2);
  assert.equal(cancelled.details.lastEventAt, persisted.telemetry.lastEventAt);
  await fixture.broker.close();
});

test("telemetry flushes while cancellation is pending keep the persisted cancellation fields", async () => {
  // Review finding on #58: cancel() persists cancel_requested, cancelRequested
  // and cancelReason from its own copy of the record, then awaits the runtime.
  // A later flush used to write the runner's older whole-job object back,
  // so the record said running again with no cancellation metadata.
  const fixture = await makeBroker({ telemetryPersistIntervalMs: 0 }, { deferCancel: true });
  const job = await startRunningJob(fixture);
  fixture.runtime.turn.emit({ type: "tool_call", toolCallId: "a" });
  fixture.runtime.turn.emit({ type: "text_delta", stream: "output", text: "working" });
  await statusWhenEventCount(fixture, job.jobId, 2);

  const cancel = await fixture.broker.cancel({ jobId: job.jobId, reason: "operator stop" });
  assert.equal(cancel.status, "cancellation-requested");
  assert.equal(fixture.runtime.turn.cancelCalls, 1);
  const requested = await readJobRecord(fixture, job.jobId);
  assert.equal(requested.status, "cancel_requested");
  assert.equal(requested.cancelRequested, true);
  assert.equal(requested.cancelReason, "operator stop");

  // The runtime has not stopped yet; events keep arriving and flushing.
  fixture.runtime.turn.emit({ type: "text_delta", stream: "thought", text: MARKER });
  fixture.runtime.turn.emit({ type: "tool_call", toolCallId: "b" });
  await waitUntil(async () => (await readJobRecord(fixture, job.jobId)).telemetry?.eventCount === 4);
  const flushed = await readJobRecord(fixture, job.jobId);
  assert.equal(flushed.status, "cancel_requested");
  assert.equal(flushed.cancelRequested, true);
  assert.equal(flushed.cancelReason, "operator stop");
  assert.equal(flushed.telemetry.toolCallCount, 2);
  const live = await fixture.broker.status({ jobId: job.jobId });
  assert.equal(live.status, "cancel_requested");
  assert.equal(live.cancelRequested, true);
  assert.equal(live.telemetry.eventCount, 4);
  const state = await readFile(flushed.proof.state, "utf8");
  assert.match(state, /^Status: cancel_requested$/m);
  assert.match(state, /^Events: 4 \(2 tool calls\)$/m);

  fixture.runtime.turn.finish({ status: "cancelled", stopReason: "late cancel" });
  const final = await fixture.broker.result({ jobId: job.jobId, waitMs: 5_000 });
  assert.equal(final.status, "cancelled");
  assert.equal(final.complete, true);
  assert.equal(final.cancelRequested, true);
  assert.equal(final.telemetry.eventCount, 4);
  assert.equal(final.telemetry.toolCallCount, 2);
  const persisted = await readJobRecord(fixture, job.jobId);
  assert.equal(persisted.status, "cancelled");
  assert.equal(persisted.cancelRequested, true);
  assert.equal(persisted.cancelReason, "operator stop");
  assert.equal(persisted.telemetry.eventCount, 4);
  assert.equal(JSON.stringify(persisted).includes(MARKER), false);
  await fixture.broker.close();
});

test("cancellation saved after a newer telemetry flush keeps the newer counters for other observers", async () => {
  // Re-review finding on #58: cancel() read the record, then saveJob wrote
  // that snapshot whole. A telemetry flush committed in between was replaced,
  // so a second observer saw counters move backward until the next flush or
  // the terminal write. cancel() now merges into the latest locked record.
  const fixture = await makeBroker({ telemetryPersistIntervalMs: 0 }, { deferCancel: true });
  const { broker } = fixture;
  const job = await startRunningJob(fixture);
  fixture.runtime.turn.emit({ type: "tool_call", toolCallId: "a" });
  fixture.runtime.turn.emit({ type: "text_delta", stream: "output", text: "working" });
  await statusWhenEventCount(fixture, job.jobId, 2);
  await waitUntil(async () => (await readJobRecord(fixture, job.jobId)).telemetry?.eventCount === 2);

  // Pause cancel() right after its initial read of the record.
  const originalGetJob = broker.getJob.bind(broker);
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let pauseNext = true;
  broker.getJob = async (jobId) => {
    const record = await originalGetJob(jobId);
    if (pauseNext) {
      pauseNext = false;
      await gate;
    }
    return record;
  };
  const cancelling = broker.cancel({ jobId: job.jobId, reason: "operator stop" });
  await waitUntil(() => !pauseNext);
  broker.getJob = originalGetJob;

  // Newer telemetry commits while cancellation holds its older snapshot.
  fixture.runtime.turn.emit({ type: "text_delta", stream: "thought", text: MARKER });
  fixture.runtime.turn.emit({ type: "tool_call", toolCallId: "b" });
  await waitUntil(async () => (await readJobRecord(fixture, job.jobId)).telemetry?.eventCount === 4);
  const before = await readJobRecord(fixture, job.jobId);

  release();
  const cancel = await cancelling;
  assert.equal(cancel.status, "cancellation-requested");
  const persisted = await readJobRecord(fixture, job.jobId);
  assert.equal(persisted.status, "cancel_requested");
  assert.equal(persisted.cancelRequested, true);
  assert.equal(persisted.cancelReason, "operator stop");
  assert.equal(persisted.telemetry.eventCount, 4);
  assert.equal(persisted.telemetry.toolCallCount, 2);
  assert.equal(persisted.telemetry.lastEventAt, before.telemetry.lastEventAt);
  const events = (await readFile(persisted.proof.events, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(events.filter((entry) => entry.event === "cancel_requested").length, 1);

  const observer = await observerOver(fixture);
  try {
    const observed = await observer.status({ jobId: job.jobId });
    assert.equal(observed.status, "cancel_requested");
    assert.equal(observed.cancelRequested, true);
    assert.equal(observed.telemetry.eventCount, 4);
    assert.equal(observed.telemetry.toolCallCount, 2);
    assert.equal(observed.telemetry.lastEventAt, before.telemetry.lastEventAt);
  } finally {
    await observer.close();
  }

  fixture.runtime.turn.finish({ status: "cancelled", stopReason: "late cancel" });
  const final = await broker.result({ jobId: job.jobId, waitMs: 5_000 });
  assert.equal(final.status, "cancelled");
  assert.equal(final.cancelRequested, true);
  assert.equal(final.telemetry.eventCount, 4);
  await broker.close();
});

test("cancelling a job whose terminal record landed first does not overwrite it", async () => {
  // Same locked merge, other direction: the turn completes between cancel()'s
  // read and its write while cleanup still holds the job active. The terminal
  // record stays, cancel() reports no cancellation, no cancel_requested event
  // is recorded, and the finished turn is not cancelled.
  const fixture = await makeBroker({ telemetryPersistIntervalMs: 0 }, { deferClose: true });
  const { broker } = fixture;
  const job = await startRunningJob(fixture);
  fixture.runtime.turn.emit({ type: "text_delta", stream: "output", text: "done" });
  await statusWhenEventCount(fixture, job.jobId, 1);

  const originalGetJob = broker.getJob.bind(broker);
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let pauseNext = true;
  broker.getJob = async (jobId) => {
    const record = await originalGetJob(jobId);
    if (pauseNext) {
      pauseNext = false;
      await gate;
    }
    return record;
  };
  const cancelling = broker.cancel({ jobId: job.jobId, reason: "too late" });
  await waitUntil(() => !pauseNext);
  broker.getJob = originalGetJob;

  // Terminal record lands; runtime close (and so active-map removal) is held.
  fixture.runtime.turn.finish({ status: "completed", stopReason: "controlled complete" });
  await waitUntil(async () => (await readJobRecord(fixture, job.jobId)).status === "completed");
  await waitUntil(() => fixture.runtime.closed.length === 1);
  assert.equal(broker.active.has(job.jobId), true);

  release();
  const cancel = await cancelling;
  assert.equal(cancel.cancellationRequested, false);
  assert.equal(cancel.status, "completed");
  assert.equal(fixture.runtime.turn.cancelCalls, 0);
  const persisted = await readJobRecord(fixture, job.jobId);
  assert.equal(persisted.status, "completed");
  assert.equal(persisted.cancelRequested, undefined);
  assert.equal(persisted.telemetry.eventCount, 1);
  const events = (await readFile(persisted.proof.events, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(events.some((entry) => entry.event === "cancel_requested"), false);

  fixture.runtime.releaseClose();
  const final = await broker.result({ jobId: job.jobId, waitMs: 5_000 });
  assert.equal(final.status, "completed");
  assert.equal(final.complete, true);
  assert.equal(final.cancelRequested, undefined);
  await broker.close();
});

test("a failed turn keeps the counters it observed", async () => {
  const fixture = await makeBroker({ telemetryPersistIntervalMs: 0 });
  const job = await startRunningJob(fixture);
  fixture.runtime.turn.emit({ type: "tool_call", toolCallId: "a" });
  fixture.runtime.turn.emit({ type: "text_delta", stream: "output", text: "half" });
  await statusWhenEventCount(fixture, job.jobId, 2);

  fixture.runtime.turn.finish({ status: "failed", error: { code: "ACP_TURN_FAILED", message: "worker crashed" } });
  const final = await fixture.broker.result({ jobId: job.jobId, waitMs: 5_000 });
  assert.equal(final.status, "failed");
  assert.equal(final.error.code, "ACP_TURN_FAILED");
  assert.equal(final.telemetry.eventCount, 2);
  assert.equal(final.telemetry.toolCallCount, 1);
  const persisted = await readJobRecord(fixture, job.jobId);
  assert.equal(persisted.status, "failed");
  assert.equal(persisted.telemetry.eventCount, 2);
  assert.equal(persisted.toolCallCount, 1);
  await fixture.broker.close();
});

test("classifyToolCallName distinguishes confirmed names from title-inferred labels and ACP kinds without leaking arguments", () => {
  assert.equal(classifyToolCallName({ type: "tool_call", name: "x_user_search", kind: "search" }), "x_user_search");
  assert.equal(
    classifyToolCallName({
      type: "tool_call",
      title: "Read",
      kind: "read",
      _meta: { "x.ai/tool": { name: "read_file" } },
    }),
    "read_file",
  );
  assert.equal(
    classifyToolCallName({ type: "tool_call", name: "run_terminal_command", title: "Bash", kind: "execute" }),
    "run_terminal_command",
  );
  assert.equal(
    classifyToolCallName({ type: "tool_call", name: "spawn_subagent", title: "Task", kind: "other" }),
    "spawn_subagent",
  );
  assert.equal(classifyToolCallName({ type: "tool_call", title: "x_user_search", kind: "search" }), "title:x_user_search");
  assert.equal(
    classifyToolCallName({ type: "tool_call", title: `x_keyword_search: from:tobi ${MARKER}`, kind: "search" }),
    "title:x_keyword_search",
  );
  assert.equal(
    classifyToolCallName({ type: "tool_call", title: `x_user_search ${MARKER}`, kind: "search" }),
    "title:x_user_search",
  );
  assert.equal(classifyToolCallName({ type: "tool_call", title: "X Semantic Search", kind: "search" }), "title:x_semantic_search");
  assert.equal(classifyToolCallName({ type: "tool_call", title: "functions.web_search(query)" }), "title:web_search");
  assert.equal(classifyToolCallName({ type: "tool_call", title: `Bash: ${MARKER}`, rawInput: { command: MARKER } }), "title:bash");
  assert.equal(classifyToolCallName({ type: "tool_call", title: "Read the status page", kind: "fetch" }), "kind:fetch");
  assert.equal(classifyToolCallName({ type: "tool_call", title: "Find matching issues", kind: "search" }), "kind:search");
  assert.equal(classifyToolCallName({ type: "tool_call", title: MARKER, kind: "search" }), "kind:search");
  assert.equal(classifyToolCallName({ type: "tool_call", title: MARKER }), "other");
  assert.equal(classifyToolCallName({ type: "tool_call", title: "tool call", kind: "fetch" }), "kind:fetch");
  assert.equal(
    classifyToolCallName({ type: "tool_call", name: "find-matching-issues", title: "Find matching issues", kind: "search" }),
    "kind:search",
  );
  assert.equal(
    classifyToolCallName({ type: "tool_call", tool: "custom_unlisted_tool", title: "Read: /tmp/a" }),
    "other",
  );
  assert.equal(
    classifyToolCallName({ type: "tool_call", name: "web_fetch", title: "Read: status", kind: "fetch" }),
    "web_fetch",
  );
  assert.equal(classifyToolCallName({ type: "tool_call" }), "other");
  assert.equal(formatToolCallsByName({ web_search: 1, x_user_search: 3, x_keyword_search: 1 }), "x_user_search=3, web_search=1, x_keyword_search=1");
  assert.equal(formatToolCallsByName({}), "none");
});

test("PROOF.md records deduplicated per-tool counts and preserves ACP kind across sparse updates without leaking payloads", async () => {
  const fixture = await makeBroker({ telemetryPersistIntervalMs: 0 });
  const job = await startRunningJob(fixture);

  // Two x_user_search calls with start + update frames (4 events -> 2 distinct title-inferred calls).
  fixture.runtime.turn.emit({ type: "tool_call", tag: "tool_call", toolCallId: "x-1", title: "x_user_search", kind: "search" });
  fixture.runtime.turn.emit({ type: "tool_call", tag: "tool_call_update", toolCallId: "x-1", title: "tool call", status: "completed" });
  fixture.runtime.turn.emit({ type: "tool_call", tag: "tool_call", toolCallId: "x-2", title: `x_user_search: ${MARKER}`, kind: "search" });
  fixture.runtime.turn.emit({ type: "tool_call", tag: "tool_call_update", toolCallId: "x-2", title: "x_user_search", status: "completed" });

  // Generic start frame upgraded by a specific update frame (2 events -> 1 title:x_keyword_search call).
  fixture.runtime.turn.emit({ type: "tool_call", tag: "tool_call", toolCallId: "x-3", title: "tool call", kind: "search" });
  fixture.runtime.turn.emit({ type: "tool_call", tag: "tool_call_update", toolCallId: "x-3", title: `x_keyword_search: ${MARKER}`, kind: "search" });

  // Unlisted title containing a secret must bucket to "other" with zero leakage.
  fixture.runtime.turn.emit({ type: "tool_call", tag: "tool_call", toolCallId: "u-1", title: MARKER, rawInput: { secret: MARKER } });

  // Ambiguous prose title with status-only update must stay on its ACP kind, not guess "read".
  fixture.runtime.turn.emit({ type: "tool_call", tag: "tool_call", toolCallId: "p-1", title: "Read the status page", kind: "fetch" });
  fixture.runtime.turn.emit({ type: "tool_call", tag: "tool_call_update", toolCallId: "p-1", status: "completed" });

  // Delimited title guess superseded by an explicit name on a sparse update.
  fixture.runtime.turn.emit({ type: "tool_call", tag: "tool_call", toolCallId: "t-1", title: "Read: status", kind: "fetch" });
  fixture.runtime.turn.emit({ type: "tool_call", tag: "tool_call_update", toolCallId: "t-1", name: "web_fetch", status: "completed" });

  // Delimited title without an explicit name stays marked as title-inferred ("title:read").
  fixture.runtime.turn.emit({ type: "tool_call", tag: "tool_call", toolCallId: "t-2", title: "Read: status", kind: "fetch" });
  fixture.runtime.turn.emit({ type: "tool_call", tag: "tool_call_update", toolCallId: "t-2", status: "completed" });

  // Allowlisted title start frame with kind: "fetch" superseded by a sparse unlisted explicit name
  // must preserve the earlier ACP kind ("kind:fetch") rather than losing it to "other", and must
  // resist a subsequent title-only update.
  fixture.runtime.turn.emit({ type: "tool_call", tag: "tool_call", toolCallId: "e-1", title: "Read: status", kind: "fetch" });
  fixture.runtime.turn.emit({ type: "tool_call", tag: "tool_call_update", toolCallId: "e-1", name: "custom_http_get" });
  fixture.runtime.turn.emit({ type: "tool_call", tag: "tool_call_update", toolCallId: "e-1", title: "Read: status", status: "completed" });

  // Unlisted explicit name before kind arrives must upgrade from "other" to "kind:search" once kind lands.
  fixture.runtime.turn.emit({ type: "tool_call", tag: "tool_call", toolCallId: "e-2", name: "find-matching-issues" });
  fixture.runtime.turn.emit({ type: "tool_call", tag: "tool_call_update", toolCallId: "e-2", title: "Find: issues", kind: "search", status: "completed" });

  await statusWhenEventCount(fixture, job.jobId, 18);
  fixture.runtime.turn.finish({ status: "completed", stopReason: "end_turn" });

  const final = await fixture.broker.result({ jobId: job.jobId, waitMs: 5_000 });
  assert.equal(final.status, "completed");
  assert.equal(final.telemetry.toolCallCount, 18);
  assert.deepEqual(final.telemetry.toolCallsByName, {
    "title:x_user_search": 2,
    "title:x_keyword_search": 1,
    other: 1,
    "kind:fetch": 2,
    web_fetch: 1,
    "title:read": 1,
    "kind:search": 1,
  });

  const persisted = await readJobRecord(fixture, job.jobId);
  const proof = await readFile(persisted.proof.proof, "utf8");
  const state = await readFile(persisted.proof.state, "utf8");
  const eventsLog = await readFile(persisted.proof.events, "utf8");
  assert.match(proof, /^Tool call events observed: 18$/m);
  assert.match(proof, /^Distinct tool calls by name: kind:fetch=2, title:x_user_search=2, kind:search=1, other=1, title:read=1, title:x_keyword_search=1, web_fetch=1$/m);
  for (const surface of [proof, state, eventsLog, JSON.stringify(persisted), JSON.stringify(final)]) {
    assert.equal(surface.includes(MARKER), false);
  }
  await fixture.broker.close();
});

test("PROOF.md writes Distinct tool calls by name: none when no tool calls occurred", async () => {
  const fixture = await makeBroker({ telemetryPersistIntervalMs: 0 });
  const job = await startRunningJob(fixture);
  fixture.runtime.turn.emit({ type: "text_delta", stream: "output", text: "done" });
  await statusWhenEventCount(fixture, job.jobId, 1);
  fixture.runtime.turn.finish({ status: "completed", stopReason: "end_turn" });

  const final = await fixture.broker.result({ jobId: job.jobId, waitMs: 5_000 });
  assert.deepEqual(final.telemetry.toolCallsByName, {});
  const persisted = await readJobRecord(fixture, job.jobId);
  const proof = await readFile(persisted.proof.proof, "utf8");
  assert.match(proof, /^Tool call events observed: 0$/m);
  assert.match(proof, /^Distinct tool calls by name: none$/m);
  await fixture.broker.close();
});
