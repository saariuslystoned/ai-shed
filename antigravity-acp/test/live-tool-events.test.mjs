import "../../acp-runtime/test/isolated-tmpdir.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AntigravityAcpBroker, formatAge } from "../broker.mjs";
import { buildView } from "../../acp-runtime/shed/sessions.mjs";

const FIXTURE_DIR = path.dirname(fileURLToPath(import.meta.url));
const TOOL_PEER = path.resolve(FIXTURE_DIR, "fixtures/tool-call-peer.mjs");

async function waitUntil(predicate, { timeoutMs = 15_000, intervalMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

test("live tool-call events: shell commands show in events.jsonl and status while job is running", { timeout: 30_000 }, async () => {
  const stateRoot = await mkdtemp(path.join(tmpdir(), "agy-tool-events-state-"));
  const workspace = await mkdtemp(path.join(tmpdir(), "agy-tool-events-ws-"));
  const readyFile = path.join(stateRoot, "tools-ready.json");

  const broker = new AntigravityAcpBroker({
    stateRoot,
    defaultWorkspace: workspace,
    defaultHostConversationId: "conv-tool-events",
    runtimeServer: TOOL_PEER,
    helperPath: process.execPath,
    readAuthPolicy: async () => ({
      settingsPresent: true,
      authType: "oauth-personal",
      overageState: "never",
    }),
    processEnv: {
      PATH: process.env.PATH,
      TMPDIR: stateRoot,
      TOOL_READY_FILE: readyFile,
    },
  });

  try {
    const delegateResult = await broker.delegate({
      workspace,
      model: "gemini-3.8-flash-high",
      prompt: "Execute two shell commands",
    });

    const jobId = delegateResult.jobId;

    // Wait until both tools finished executing while turn is still running in tool-peer
    const ready = await waitUntil(async () => {
      try {
        const content = await readFile(readyFile, "utf8");
        return JSON.parse(content).ready === true;
      } catch {
        return false;
      }
    });

    assert.ok(ready, "Expected tools to execute in tool-peer");

    // The peer writes the ready file right after its last tool_call_update notify,
    // so the broker may not have recorded tool_call_finished yet. The peer holds
    // the turn until tools-release exists, so wait for the broker-observed events.
    const eventsPath = path.join(stateRoot, "runs", jobId, "events.jsonl");
    let liveStatus;
    const settled = await waitUntil(async () => {
      liveStatus = await broker.status({ jobId });
      if (liveStatus.status !== "running") return true;
      if (liveStatus.latestEvent?.event !== "tool_call_finished") return false;
      const raw = await readFile(eventsPath, "utf8").catch(() => "");
      const finished = raw.split("\n").filter((line) => {
        try {
          return JSON.parse(line).event === "tool_call_finished";
        } catch {
          return false;
        }
      });
      return finished.length >= 2;
    }, { timeoutMs: 5_000, intervalMs: 10 });
    assert.ok(settled, `tool events never settled: ${JSON.stringify(liveStatus?.latestEvent)}`);

    // Check status while the job is still running!
    assert.equal(liveStatus.jobId, jobId);
    assert.equal(liveStatus.complete, false, "Job should still be running");
    assert.equal(liveStatus.status, "running", "Job status should be running");

    // Status shows latest event and age
    assert.ok(liveStatus.latestEvent, "status must show latestEvent");
    assert.equal(liveStatus.latestEvent.event, "tool_call_finished");
    assert.equal(liveStatus.latestEvent.tool, "Bash");
    assert.ok(liveStatus.latestEventAge, "status must show latestEventAge");
    assert.ok(typeof liveStatus.latestEventAgeMs === "number");

    // Session viewer (/s/) buildView shows latest event and age
    const view = buildView({
      sessionId: "tool-session",
      task: {
        taskId: "task-test-tool",
        status: "running",
        latestEvent: liveStatus.latestEvent,
      },
    });
    assert.ok(view.latestEvent, "Session view must include latestEvent");
    assert.equal(view.latestEvent.event, "tool_call_finished");
    assert.equal(view.latestEvent.tool, "Bash");
    assert.ok(view.latestEventAge, "Session view must include latestEventAge");

    // Read events.jsonl while running
    const eventsRaw = await readFile(eventsPath, "utf8");
    const events = eventsRaw.trim().split("\n").map((line) => JSON.parse(line));

    // Verify tool_call_started and tool_call_finished for both commands in events.jsonl
    const startedEvents = events.filter((e) => e.event === "tool_call_started");
    const finishedEvents = events.filter((e) => e.event === "tool_call_finished");

    assert.equal(startedEvents.length, 2, "Expected 2 tool_call_started events in events.jsonl");
    assert.equal(finishedEvents.length, 2, "Expected 2 tool_call_finished events in events.jsonl");

    // Verify first command tool call
    const start1 = startedEvents[0];
    assert.equal(start1.details.tool, "Bash");
    assert.ok(start1.details.summary.includes("[redacted]"), "Secrets in command 1 must be redacted");
    assert.equal(start1.details.summary.includes("sk-secret12345678901234"), false, "Secret token must not leak");
    assert.ok(start1.details.summary.length <= 200, "Summary must be under 200 chars");

    const finish1 = finishedEvents[0];
    assert.equal(finish1.details.tool, "Bash");
    assert.ok(typeof finish1.details.duration === "number", "Must carry duration");
    assert.ok(typeof finish1.details.durationMs === "number", "Must carry durationMs");
    assert.equal(finish1.details.exitStatus, 0, "Must carry exit status 0");

    // Verify second command tool call
    const start2 = startedEvents[1];
    assert.equal(start2.details.tool, "Bash");
    assert.ok(start2.details.summary.includes("[redacted]"), "Secrets in command 2 must be redacted");
    assert.equal(start2.details.summary.includes("cf-secret-token"), false, "Secret CF token must not leak");
    assert.ok(start2.details.summary.length <= 200, "Summary must be under 200 chars");

    const finish2 = finishedEvents[1];
    assert.equal(finish2.details.tool, "Bash");
    assert.ok(typeof finish2.details.duration === "number", "Must carry duration");
    assert.equal(finish2.details.exitStatus, 0, "Must carry exit status 0");

    // Heartbeat check: heartbeat file updated on events
    const heartbeatPath = path.join(stateRoot, "runs", jobId, "heartbeat");
    const heartbeatContent = await readFile(heartbeatPath, "utf8");
    assert.ok(heartbeatContent.trim().length > 0, "Heartbeat file must be written and non-empty");

    // Release the peer's held turn and let the job complete normally
    await writeFile(path.join(stateRoot, "tools-release"), "");
    const result = await broker.result({ jobId, waitMs: 5_000 });
    assert.equal(result.status, "completed");
    assert.equal(result.taskComplete, true);

    // Each started/completed pair is one tool call, not two lifecycle updates.
    const finalEvents = (await readFile(eventsPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    const completedEvent = finalEvents.find((e) => e.event === "completed");
    assert.ok(completedEvent, "completed event must be recorded");
    assert.equal(completedEvent.details.toolCallCount, 2, "tool calls must be counted once each");
  } finally {
    await broker.close();
    await new Promise((r) => setTimeout(r, 100));
    await rm(stateRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("live tool-call events: started tool is finalized when the worker dies mid-turn", { timeout: 30_000 }, async () => {
  const stateRoot = await mkdtemp(path.join(tmpdir(), "agy-tool-fail-state-"));
  const workspace = await mkdtemp(path.join(tmpdir(), "agy-tool-fail-ws-"));

  const broker = new AntigravityAcpBroker({
    stateRoot,
    defaultWorkspace: workspace,
    defaultHostConversationId: "conv-tool-fail",
    runtimeServer: TOOL_PEER,
    helperPath: process.execPath,
    readAuthPolicy: async () => ({
      settingsPresent: true,
      authType: "oauth-personal",
      overageState: "never",
    }),
    processEnv: {
      PATH: process.env.PATH,
      TMPDIR: stateRoot,
    },
  });

  try {
    const delegateResult = await broker.delegate({
      workspace,
      model: "gemini-3.8-flash-high",
      prompt: "FAIL_AFTER_TOOL_START please",
    });
    const jobId = delegateResult.jobId;

    const result = await broker.result({ jobId, waitMs: 15_000 });
    assert.notEqual(result.status, "completed");
    assert.notEqual(result.status, "running");
    assert.equal(result.taskComplete, true);
    assert.equal(result.cleanupReady, true);
    assert.equal(result.complete, true);
    assert.equal(result.waitExpired, false);
    assert.equal(result.cleanup.observed, "local_worker_terminated_backend_session_discard_unsupported");
    assert.equal(result.cleanup.backendSessionDiscard, "unsupported");

    const eventsPath = path.join(stateRoot, "runs", jobId, "events.jsonl");
    const eventsRaw = await readFile(eventsPath, "utf8");
    const events = eventsRaw.trim().split("\n").map((line) => JSON.parse(line));
    const started = events.filter((e) => e.event === "tool_call_started");
    const finished = events.filter((e) => e.event === "tool_call_finished");
    assert.equal(started.length, 1, "expected one tool_call_started");
    assert.equal(finished.length, 1, "started tool must be finalized on turn rejection");
    assert.equal(finished[0].details.toolCallId, started[0].details.toolCallId);
    assert.equal(finished[0].details.exitStatus, "interrupted");
  } finally {
    await broker.close();
    await new Promise((r) => setTimeout(r, 100));
    await rm(stateRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("unanswered advertised session close stays pending and fences the workspace", { timeout: 30_000 }, async () => {
  const stateRoot = await mkdtemp(path.join(tmpdir(), "agy-close-pending-state-"));
  const workspace = await mkdtemp(path.join(tmpdir(), "agy-close-pending-ws-"));
  const peer = path.join(stateRoot, "unanswered-close-peer.mjs");
  const requestFile = path.join(stateRoot, "close-requested");
  const fixture = await readFile(TOOL_PEER, "utf8");
  const capability = '          promptCapabilities: { image: false, audio: false, embeddedContext: false },';
  const cancelHandler = '  if (method === "session/cancel") {';
  assert.ok(fixture.includes(capability) && fixture.includes(cancelHandler));
  await writeFile(peer, fixture
    .replace(capability, `${capability}\n          sessionCapabilities: { close: {} },`)
    .replace(cancelHandler, `  if (method === "session/close") {\n    writeFileSync(${JSON.stringify(requestFile)}, "requested");\n    return;\n  }\n\n${cancelHandler}`), { mode: 0o700 });

  const broker = new AntigravityAcpBroker({
    stateRoot,
    defaultWorkspace: workspace,
    defaultHostConversationId: "conv-unanswered-close",
    runtimeServer: peer,
    helperPath: process.execPath,
    readAuthPolicy: async () => ({ settingsPresent: true, authType: "oauth-personal", overageState: "never" }),
    processEnv: { PATH: process.env.PATH, TMPDIR: stateRoot },
  });
  let completion;
  try {
    const submitted = await broker.delegate({
      workspace,
      model: "gemini-3.8-flash-high",
      prompt: "FAIL_AFTER_TOOL_START please",
    });
    completion = broker.active.get(submitted.jobId)?.promise;
    assert.ok(completion, "The submitted job must have an active completion promise");
    const requested = await waitUntil(async () => (await readFile(requestFile, "utf8").catch(() => "")) === "requested");
    assert.ok(requested, "The close-only peer must receive session/close");
    const result = await broker.result({ jobId: submitted.jobId, waitMs: 100 });
    assert.equal(result.status, "failed");
    assert.equal(result.taskComplete, true);
    assert.equal(result.cleanup.status, "pending");
    assert.equal(result.cleanupReady, false);
    assert.equal(result.complete, false);
    assert.equal(result.waitExpired, true);
    await assert.rejects(
      () => broker.delegate({ workspace, model: "gemini-3.8-flash-high", prompt: "Must remain fenced." }),
      (error) => error.code === "WORKSPACE_CLEANUP_PENDING",
    );
  } finally {
    await broker.close();
    await completion;
    await rm(stateRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("latestEvent persistence is serialized with terminal job saves", { timeout: 30_000 }, async () => {
  const stateRoot = await mkdtemp(path.join(tmpdir(), "agy-latest-race-state-"));
  const workspace = await mkdtemp(path.join(tmpdir(), "agy-latest-race-ws-"));
  const broker = new AntigravityAcpBroker({ stateRoot, defaultWorkspace: workspace });
  try {
    await broker.init();
    const runDir = path.join(stateRoot, "runs", "race-job-1");
    await mkdir(runDir, { recursive: true });
    const job = {
      jobId: "race-job-1",
      status: "running",
      workspace,
      route: { model: "gemini-3.8-flash-high" },
      owner: { brokerId: "another-broker" },
      cleanup: { status: "pending" },
      updatedAt: new Date().toISOString(),
      runDir,
      request: { promptSha256: "0".repeat(64) },
      proof: {
        events: path.join(runDir, "events.jsonl"),
        state: path.join(runDir, "STATE.md"),
        proof: path.join(runDir, "PROOF.md"),
      },
    };
    await broker.saveJob(job);
    const eventWrite = broker.recordEvent(job, "tool_call_started", { tool: "Bash", summary: "echo hi" });
    job.status = "cancelled";
    job.cancelRequested = true;
    const terminalWrite = broker.saveJob(job);
    await Promise.all([eventWrite, terminalWrite]);
    const persisted = JSON.parse(await readFile(path.join(stateRoot, "jobs", "race-job-1.json"), "utf8"));
    assert.equal(persisted.status, "cancelled", "terminal status must not be resurrected by latestEvent write");
    assert.equal(persisted.cancelRequested, true);
    assert.equal(persisted.latestEvent?.event, "tool_call_started");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(broker.jobWriteQueues.has("race-job-1"), false, "settled job write queue must be released");
  } finally {
    await broker.close();
    await new Promise((r) => setTimeout(r, 100));
    await rm(stateRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
