import "./isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { randomUUID } from "node:crypto";
import {
  AntigravityAcpBroker,
  createProcessLifecycleTracker,
} from "../../antigravity-acp/broker.mjs";
import { currentPlatformId, platformLaunch, settingsPath } from "../../antigravity-acp/contract.mjs";
import { CursorAcpBroker } from "../../cursor-acp/broker.mjs";
import { GrokAcpBroker } from "../../grok-acp/broker.mjs";
import { MuseAcpBroker } from "../../muse-acp/broker.mjs";
import {
  CONVERSATION_BIND_SCHEMA,
  MAX_WORKERS_PER_CONVERSATION_ENV,
  WORKSPACE_SCOPED_MULTI_ACTIVE_JOB_ID,
  assertRebindAllowed,
  claimConversationBind,
  classifyConversationAdmission,
  conversationBindPath,
  decideConversationRebind,
  loadConversationBind,
} from "../host-policy.mjs";
import { main as recoverMain } from "../recover.mjs";
import { recoverConversation } from "../recovery.mjs";

const agyCatalog = JSON.parse(
  await readFile(new URL("../../antigravity-acp/fixtures/model-catalog.json", import.meta.url), "utf8"),
);
const cursorCatalog = JSON.parse(
  await readFile(new URL("../../cursor-acp/fixtures/model-catalog.json", import.meta.url), "utf8"),
);
const grokCatalog = JSON.parse(
  await readFile(new URL("../../grok-acp/fixtures/model-catalog.json", import.meta.url), "utf8"),
);
const museCatalog = JSON.parse(
  await readFile(new URL("../../muse-acp/fixtures/model-catalog.json", import.meta.url), "utf8"),
);

class ControllableRuntime {
  constructor({ model, available, withReasoning = false }) {
    this.model = model;
    this.available = available;
    this.withReasoning = withReasoning;
    this.reasoningEffort = "high";
    this.turns = new Map();
    this.turnWaiters = new Map();
    this.ensureCalls = [];
    this.closed = [];
    this.failCloseSessionKeys = new Set();
  }

  async ensureSession(input) {
    this.ensureCalls.push(input);
    return { sessionKey: input.sessionKey, cwd: input.cwd, backend: "fixture" };
  }

  async getStatus() {
    return {
      models: {
        currentModelId: this.model,
        availableModelIds: this.available,
        availableModels: this.available.map((modelId) => ({ modelId, name: modelId })),
      },
      ...(this.withReasoning
        ? {
            details: {
              configOptions: [{
                id: "reasoning_effort",
                category: "thought_level",
                type: "select",
                currentValue: this.reasoningEffort,
                options: ["xhigh", "high", "medium", "low"].map((value) => ({ value, name: value })),
              }],
            },
          }
        : {}),
    };
  }

  async setModel({ model }) {
    if (this.available.includes(model)) this.model = model;
  }

  async setConfigOption({ key, value }) {
    if (key === "reasoning_effort") this.reasoningEffort = value;
  }

  startTurn(input) {
    let finish;
    const result = new Promise((resolve) => { finish = resolve; });
    const sessionKey = input.handle.sessionKey;
    const record = { input, finish };
    this.turns.set(sessionKey, record);
    const waiter = this.turnWaiters.get(sessionKey);
    if (waiter) {
      this.turnWaiters.delete(sessionKey);
      waiter(record);
    }
    return {
      requestId: input.requestId,
      promptStarted: Promise.resolve(),
      events: (async function* () {})(),
      result,
      cancel: async () => finish({ status: "cancelled", stopReason: "cancelled" }),
    };
  }

  async release(sessionKey, outcome = { status: "completed", stopReason: "end_turn" }) {
    let turn = this.turns.get(sessionKey);
    if (!turn) {
      turn = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.turnWaiters.delete(sessionKey);
          reject(new Error(`timed out waiting for active turn ${sessionKey}`));
        }, 2_000);
        this.turnWaiters.set(sessionKey, (record) => {
          clearTimeout(timer);
          resolve(record);
        });
      });
    }
    turn.finish(outcome);
  }

  async close(input) {
    this.closed.push(input);
    if (this.failCloseSessionKeys.has(input.handle?.sessionKey)) {
      throw new Error("simulated cleanup failure");
    }
  }

  async shutdown() {}
}

async function waitForCleanup(broker, jobId, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = await broker.getJob(jobId);
    if (job.cleanup?.status === "completed" && !broker.active.has(jobId)) return job;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`cleanup did not complete for ${jobId}`);
}

async function createLaneHarness(lane, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), `acp-fanout-${lane}-`));
  const stateRoot = path.join(root, "state");
  const processEnv = { PATH: process.env.PATH ?? "", ...options.processEnv };
  const common = {
    stateRoot,
    processEnv,
    defaultHostConversationId: options.defaultHostConversationId ?? null,
    defaultBinderId: options.defaultBinderId ?? "owner-a",
    ownerPrune: false,
    ...(options.inspectProcess ? { inspectProcess: options.inspectProcess } : {}),
  };

  let broker;
  let runtime;
  let delegateDefaults = {};

  if (lane === "antigravity") {
    const launch = platformLaunch(currentPlatformId());
    const runtimeDir = path.join(root, "runtime");
    const geminiHome = path.join(root, "gemini-home");
    await mkdir(runtimeDir);
    const executable = path.join(runtimeDir, path.basename(launch.runtimeCommand));
    const helper = path.join(runtimeDir, path.basename(launch.helper));
    await writeFile(executable, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    await writeFile(helper, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    await chmod(executable, 0o700);
    await chmod(helper, 0o700);
    await mkdir(path.dirname(settingsPath(geminiHome)), { recursive: true });
    await writeFile(
      settingsPath(geminiHome),
      JSON.stringify({ auth: { type: "oauth-personal" }, useG1Credits: false }),
    );
    runtime = new ControllableRuntime({
      model: agyCatalog.currentModelId,
      available: agyCatalog.availableModelIds,
    });
    broker = new AntigravityAcpBroker({
      ...common,
      runtimeDir,
      geminiHome,
      runtime,
      processLifecycleTracker: createProcessLifecycleTracker(),
      workerExitWaitMs: 50,
    });
    delegateDefaults = { model: agyCatalog.currentModelId };
  } else if (lane === "cursor") {
    const executable = path.join(root, "cursor-agent");
    await writeFile(executable, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    await chmod(executable, 0o700);
    runtime = new ControllableRuntime({
      model: cursorCatalog.currentModelId,
      available: cursorCatalog.availableModelIds,
    });
    broker = new CursorAcpBroker({
      ...common,
      cursorExecutable: executable,
      runtime,
      execFile: async () => ({ stdout: "2026.08.11-e8db854\n", stderr: "" }),
    });
  } else if (lane === "grok") {
    const executable = path.join(root, "grok");
    await writeFile(executable, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    await chmod(executable, 0o700);
    runtime = new ControllableRuntime({
      model: grokCatalog.currentModelId,
      available: grokCatalog.availableModelIds,
      withReasoning: true,
    });
    broker = new GrokAcpBroker({
      ...common,
      grokExecutable: executable,
      runtime,
      execFile: async () => ({ stdout: "2026.08.11-e8db854\n", stderr: "" }),
    });
  } else if (lane === "muse") {
    const executable = path.join(root, "muse");
    await writeFile(executable, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    await chmod(executable, 0o700);
    runtime = new ControllableRuntime({
      model: museCatalog.currentModelId,
      available: museCatalog.availableModelIds,
      withReasoning: true,
    });
    broker = new MuseAcpBroker({
      ...common,
      museExecutable: executable,
      runtime,
      execFile: async (_exe, args) => ({
        stdout: args?.includes("serve")
          ? "muse serve — serve an MSP session host over stdio\n"
          : "2026.08.11-e8db854\n",
        stderr: "",
      }),
    });
  }

  await broker.init();
  return { root, broker, runtime, delegateDefaults };
}

for (const lane of ["antigravity", "cursor", "grok", "muse"]) {
  test(`${lane}: parallel fan-out across distinct worktrees, same-worktree symlink fencing, and bounded cap`, async (t) => {
    const { root, broker, runtime, delegateDefaults } = await createLaneHarness(lane, {
      processEnv: { [MAX_WORKERS_PER_CONVERSATION_ENV]: "2" },
    });
    t.after(() => broker.close());

    const wsA = path.join(root, "wt-a");
    const wsB = path.join(root, "wt-b");
    const wsC = path.join(root, "wt-c");
    const wsALink = path.join(root, "wt-a-symlink");
    await Promise.all([mkdir(wsA), mkdir(wsB), mkdir(wsC)]);
    await symlink(wsA, wsALink);

    // Parallel Promise.all admission for two distinct worktrees under the same conversation.
    const [jobA, jobB] = await Promise.all([
      broker.delegate({
        ...delegateDefaults,
        workspace: wsA,
        prompt: "parallel worker A",
        hostConversationId: "conv-parallel",
        binderId: "owner-a",
      }),
      broker.delegate({
        ...delegateDefaults,
        workspace: wsB,
        prompt: "parallel worker B",
        hostConversationId: "conv-parallel",
        binderId: "owner-a",
      }),
    ]);

    assert.notEqual(jobA.jobId, jobB.jobId);
    assert.notEqual(jobA.binding.bindingKey, jobB.binding.bindingKey);
    assert.equal(broker.active.size, 2);

    // Same worktree via symlink or trailing slash stays strictly fenced.
    for (const alias of [wsALink, `${wsA}/`]) {
      await assert.rejects(
        () => broker.delegate({
          ...delegateDefaults,
          workspace: alias,
          prompt: "must not overlap wsA",
          hostConversationId: "conv-parallel",
          binderId: "owner-a",
        }),
        (error) => error.code === "CONVERSATION_REBIND_UNSAFE" && error.details?.jobId === jobA.jobId,
      );
    }

    // 3rd distinct worktree fails closed with CONVERSATION_CONCURRENCY_LIMIT without clobbering A or B.
    const bindAPath = conversationBindPath(broker.bindingsRoot, "conv-parallel", wsA);
    const bindBPath = conversationBindPath(broker.bindingsRoot, "conv-parallel", wsB);
    const [bindABefore, bindBBefore] = await Promise.all([
      readFile(bindAPath, "utf8"),
      readFile(bindBPath, "utf8"),
    ]);
    await assert.rejects(
      () => broker.delegate({
        ...delegateDefaults,
        workspace: wsC,
        prompt: "must reject over cap",
        hostConversationId: "conv-parallel",
        binderId: "owner-a",
      }),
      (error) => error.code === "CONVERSATION_CONCURRENCY_LIMIT" &&
        error.details?.activeCount === 2 &&
        error.details?.maxWorkers === 2 &&
        error.details?.activeBindings?.length === 2,
    );
    assert.equal(await readFile(bindAPath, "utf8"), bindABefore);
    assert.equal(await readFile(bindBPath, "utf8"), bindBBefore);
    assert.equal(broker.active.size, 2);

    // Release jobA and wait for cleanup; now wsC admits cleanly while jobB keeps running.
    await runtime.release(`${lane}-acp:${jobA.jobId}`);
    const resultA = await broker.result({ jobId: jobA.jobId, waitMs: 2_000 });
    assert.equal(resultA.complete, true);
    await waitForCleanup(broker, jobA.jobId);

    const jobC = await broker.delegate({
      ...delegateDefaults,
      workspace: wsC,
      prompt: "worker C after A cleanup",
      hostConversationId: "conv-parallel",
      binderId: "owner-a",
    });
    assert.deepEqual(jobC.binding.concurrency, { active: 2, max: 2 });
    assert.equal(broker.active.size, 2);

    // Finish remaining active workers cleanly.
    await runtime.release(`${lane}-acp:${jobB.jobId}`);
    await runtime.release(`${lane}-acp:${jobC.jobId}`);
    const [resultB, resultC] = await Promise.all([
      broker.result({ jobId: jobB.jobId, waitMs: 2_000 }),
      broker.result({ jobId: jobC.jobId, waitMs: 2_000 }),
    ]);
    assert.equal(resultB.complete, true);
    assert.equal(resultC.complete, true);
    await Promise.all([waitForCleanup(broker, jobB.jobId), waitForCleanup(broker, jobC.jobId)]);
  });

  test(`${lane}: uncleaned terminal worker fences symlink alias with WORKSPACE_CLEANUP_PENDING`, async (t) => {
    const { root, broker, runtime, delegateDefaults } = await createLaneHarness(lane);
    t.after(() => broker.close());

    const wsA = path.join(root, "wt-unclean");
    const wsALink = path.join(root, "wt-unclean-link");
    await mkdir(wsA);
    await symlink(wsA, wsALink);

    const first = await broker.delegate({
      ...delegateDefaults,
      workspace: wsA,
      prompt: "cleanup will fail",
      hostConversationId: "conv-unclean-alias",
      binderId: "owner-a",
    });
    const sessionKey = `${lane}-acp:${first.jobId}`;
    runtime.failCloseSessionKeys.add(sessionKey);
    await runtime.release(sessionKey);
    const deadline = Date.now() + 2_000;
    let done = await broker.result({ jobId: first.jobId, waitMs: 2_000 });
    while (Date.now() < deadline && (broker.active.has(first.jobId) || done.cleanup?.status !== "uncertain")) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      done = await broker.result({ jobId: first.jobId, waitMs: 0 });
    }
    assert.equal(done.cleanupReady, false);
    assert.equal(done.cleanup.status, "uncertain");

    await assert.rejects(
      () => broker.delegate({
        ...delegateDefaults,
        workspace: wsALink,
        prompt: "symlink retry must stay fenced",
        hostConversationId: "conv-unclean-alias",
        binderId: "owner-a",
      }),
      (error) => error.code === "WORKSPACE_CLEANUP_PENDING" && error.details?.jobId === first.jobId,
    );
  });

  test(`${lane}: legacy single-key binding fences, counts toward cap, and recovers alongside isolated workspaces`, async (t) => {
    const deadOwner = { brokerId: randomUUID(), pid: 500, startTime: "ps-utc-v1:2020-01-01T02:34:23.000Z" };
    const { root, broker, runtime, delegateDefaults } = await createLaneHarness(lane, {
      processEnv: { [MAX_WORKERS_PER_CONVERSATION_ENV]: "1" },
      inspectProcess: async (pid) => (
        pid === process.pid
          ? { status: "alive", startTime: "ps-utc-v1:2020-01-01T07:05:34.000Z" }
          : { status: "missing" }
      ),
    });
    t.after(() => broker.close());

    const wsA = path.join(root, "wt-legacy-a");
    const wsB = path.join(root, "wt-legacy-b");
    const wsALink = path.join(root, "wt-legacy-a-link");
    await Promise.all([mkdir(wsA), mkdir(wsB)]);
    await symlink(wsA, wsALink);

    const legacyJobId = randomUUID();
    const runDir = path.join(broker.runsRoot, legacyJobId);
    await mkdir(runDir, { recursive: true });
    const sessionKey = `${lane}-acp:${legacyJobId}`;
    const legacyBind = {
      schema: CONVERSATION_BIND_SCHEMA,
      hostConversationId: "conv-legacy-int",
      binderId: "owner-a",
      jobId: legacyJobId,
      workspace: wsA,
      boundAt: "2026-01-01T00:00:00.000Z",
    };
    const legacyJob = {
      jobId: legacyJobId,
      status: "failed",
      owner: deadOwner,
      binding: legacyBind,
      sessionKey,
      workspace: wsA,
      route: { agent: lane === "grok" ? "grok-build" : lane, model: "fixture" },
      request: { promptSha256: "fixture" },
      handle: { sessionKey },
      admission: { state: "started" },
      cleanup: { status: "uncertain", observed: "runtime_close_failed" },
      workers: [{
        pid: 600,
        startedAt: "launch-time",
        processStartTime: "ps-utc-v1:2020-01-01T18:26:07.000Z",
        launchId: randomUUID(),
        scope: { kind: "runtime-session", sessionKey },
      }],
      runDir,
      proof: {
        events: path.join(runDir, "events.jsonl"),
        state: path.join(runDir, "STATE.md"),
        proof: path.join(runDir, "PROOF.md"),
      },
      error: { code: "BRIDGE_RESTARTED", message: "owner gone" },
    };
    await writeFile(legacyJob.proof.events, '{"event":"legacy"}\n');
    await broker.saveJob(legacyJob);
    await writeFile(path.join(broker.ownersRoot, `${deadOwner.brokerId}.json`), JSON.stringify(deadOwner));
    const legacyBindPath = conversationBindPath(broker.bindingsRoot, "conv-legacy-int");
    await writeFile(legacyBindPath, `${JSON.stringify(legacyBind, null, 2)}\n`);

    // Legacy binding counts toward cap=1, blocking wsB.
    await assert.rejects(
      () => broker.delegate({
        ...delegateDefaults,
        workspace: wsB,
        prompt: "blocked by legacy slot",
        hostConversationId: "conv-legacy-int",
        binderId: "owner-a",
      }),
      (error) => error.code === "CONVERSATION_CONCURRENCY_LIMIT" &&
        error.details?.activeCount === 1 &&
        error.details?.activeBindings?.[0]?.legacy === true,
    );

    // Recover legacy binding with symlink alias --workspace (plan), then apply without --workspace.
    const plan = await broker.recoverConversation({
      jobId: legacyJobId,
      hostConversationId: "conv-legacy-int",
      expectedBinderId: "owner-a",
      workspace: wsALink,
    });
    assert.equal(plan.applied, false);
    assert.equal(plan.legacyBinding, true);
    assert.equal(plan.workspace, wsA);

    const applied = await broker.recoverConversation({
      jobId: legacyJobId,
      hostConversationId: "conv-legacy-int",
      expectedBinderId: "owner-a",
      apply: true,
    });
    assert.equal(applied.applied, true);
    assert.equal(applied.cleanupReady, true);

    // After recovery, legacy slot is clean so wsB admits cleanly under cap=1.
    const jobB = await broker.delegate({
      ...delegateDefaults,
      workspace: wsB,
      prompt: "admits after legacy recovery",
      hostConversationId: "conv-legacy-int",
      binderId: "owner-a",
    });
    assert.deepEqual(jobB.binding.concurrency, { active: 1, max: 1 });
    await runtime.release(`${lane}-acp:${jobB.jobId}`);
    assert.equal((await broker.result({ jobId: jobB.jobId, waitMs: 2_000 })).complete, true);
  });
}

test("workspace-scoped recovery targets only the requested worktree and leaves sibling worktrees intact", async (t) => {
  const deadOwner = { brokerId: randomUUID(), pid: 500, startTime: "ps-utc-v1:2020-01-01T02:34:23.000Z" };
  const { root, broker, runtime, delegateDefaults } = await createLaneHarness("antigravity", {
    inspectProcess: async (pid) => (
      pid === process.pid
        ? { status: "alive", startTime: "ps-utc-v1:2020-01-01T07:05:34.000Z" }
        : { status: "missing" }
    ),
  });
  t.after(() => broker.close());

  const wsA = path.join(root, "wt-rec-a");
  const wsB = path.join(root, "wt-rec-b");
  const wsALink = path.join(root, "wt-rec-a-link");
  await Promise.all([mkdir(wsA), mkdir(wsB)]);
  await symlink(wsA, wsALink);

  // Start an active worker in wsB.
  const jobB = await broker.delegate({
    ...delegateDefaults,
    workspace: wsB,
    prompt: "active sibling worker B",
    hostConversationId: "conv-scoped-rec",
    binderId: "owner-a",
  });
  const bindBPath = conversationBindPath(broker.bindingsRoot, "conv-scoped-rec", wsB);
  const bindBBytes = await readFile(bindBPath, "utf8");

  // Seed a crashed workspace-scoped binding in wsA under the same conversation.
  const jobAId = randomUUID();
  const runDir = path.join(broker.runsRoot, jobAId);
  await mkdir(runDir, { recursive: true });
  const sessionKey = `antigravity-acp:${jobAId}`;
  const bindAPath = conversationBindPath(broker.bindingsRoot, "conv-scoped-rec", wsA);
  const bindA = {
    schema: CONVERSATION_BIND_SCHEMA,
    hostConversationId: "conv-scoped-rec",
    binderId: deadOwner.brokerId,
    jobId: jobAId,
    workspace: wsA,
    bindingKey: path.basename(bindAPath, ".json"),
    boundAt: "2026-01-01T00:00:00.000Z",
  };
  const jobA = {
    jobId: jobAId,
    status: "failed",
    owner: deadOwner,
    binding: bindA,
    sessionKey,
    workspace: wsA,
    route: { agent: "antigravity", model: "fixture" },
    request: { promptSha256: "fixture" },
    handle: { sessionKey },
    admission: { state: "started" },
    cleanup: { status: "uncertain", observed: "runtime_close_failed" },
    workers: [{
      pid: 601,
      startedAt: "launch-time",
      processStartTime: "ps-utc-v1:2020-01-01T18:26:07.000Z",
      launchId: randomUUID(),
      scope: { kind: "runtime-session", sessionKey },
    }],
    runDir,
    proof: {
      events: path.join(runDir, "events.jsonl"),
      state: path.join(runDir, "STATE.md"),
      proof: path.join(runDir, "PROOF.md"),
    },
    error: { code: "BRIDGE_RESTARTED", message: "owner gone" },
  };
  await writeFile(jobA.proof.events, '{"event":"scoped"}\n');
  await broker.saveJob(jobA);
  await writeFile(path.join(broker.ownersRoot, `${deadOwner.brokerId}.json`), JSON.stringify(deadOwner));
  await writeFile(bindAPath, `${JSON.stringify(bindA, null, 2)}\n`);

  // Passing the wrong workspace refuses cleanly.
  await assert.rejects(
    () => broker.recoverConversation({
      jobId: jobAId,
      hostConversationId: "conv-scoped-rec",
      expectedBinderId: deadOwner.brokerId,
      workspace: wsB,
      apply: true,
    }),
    /binding_changed_or_missing/,
  );

  // Recover wsA using its symlink alias; wsB's binding stays untouched.
  const recovered = await broker.recoverConversation({
    jobId: jobAId,
    hostConversationId: "conv-scoped-rec",
    expectedBinderId: deadOwner.brokerId,
    workspace: wsALink,
    apply: true,
  });
  assert.equal(recovered.applied, true);
  assert.equal(recovered.bindingKey, bindA.bindingKey);
  assert.equal(await readFile(bindBPath, "utf8"), bindBBytes);
  assert.equal((await broker.getJob(jobAId)).cleanup.status, "recovered");

  await runtime.release(`antigravity-acp:${jobB.jobId}`);
  assert.equal((await broker.result({ jobId: jobB.jobId, waitMs: 2_000 })).complete, true);
});

test("default cap of 4 admits 4 simultaneous Promise.all worktrees and rejects a 5th", async (t) => {
  const { root, broker, runtime, delegateDefaults } = await createLaneHarness("antigravity");
  t.after(() => broker.close());

  const workspaces = await Promise.all(
    [1, 2, 3, 4, 5].map(async (index) => {
      const dir = path.join(root, `wt-burst-${index}`);
      await mkdir(dir);
      return dir;
    }),
  );

  const burst = await Promise.allSettled(
    workspaces.map((workspace, index) => broker.delegate({
      ...delegateDefaults,
      workspace,
      prompt: `burst worker ${index + 1}`,
      hostConversationId: "conv-burst-cap4",
      binderId: "owner-a",
    })),
  );
  const fulfilled = burst.filter((item) => item.status === "fulfilled").map((item) => item.value);
  const rejected = burst.filter((item) => item.status === "rejected").map((item) => item.reason);
  assert.equal(fulfilled.length, 4);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].code, "CONVERSATION_CONCURRENCY_LIMIT");
  assert.equal(rejected[0].details?.activeCount, 4);
  assert.equal(rejected[0].details?.maxWorkers, 4);
  assert.equal(broker.active.size, 4);

  for (const job of fulfilled) {
    await runtime.release(`antigravity-acp:${job.jobId}`);
  }
  await Promise.all(fulfilled.map((job) => broker.result({ jobId: job.jobId, waitMs: 2_000 })));
});

test("invalid SAARIUS_ACP_MAX_WORKERS_PER_CONVERSATION fails closed before launching a worker", async (t) => {
  const { root, broker, runtime, delegateDefaults } = await createLaneHarness("antigravity", {
    processEnv: { [MAX_WORKERS_PER_CONVERSATION_ENV]: "99" },
  });
  t.after(() => broker.close());

  const ws = path.join(root, "wt-invalid-cap");
  await mkdir(ws);
  await assert.rejects(
    () => broker.delegate({
      ...delegateDefaults,
      workspace: ws,
      prompt: "must fail closed",
      hostConversationId: "conv-invalid-cap",
      binderId: "owner-a",
    }),
    (error) => error.code === "INVALID_CONVERSATION_CONCURRENCY_LIMIT",
  );
  assert.equal(runtime.turns.size, 0);
});

test("recover.mjs CLI advertises --workspace and rejects non-absolute workspace paths", async () => {
  const lines = [];
  const originalLog = console.log;
  console.log = (...args) => lines.push(args.join(" "));
  try {
    await recoverMain(["--help"]);
  } finally {
    console.log = originalLog;
  }
  assert.match(lines.join("\n"), /--workspace ABSOLUTE/);

  await assert.rejects(
    () => recoverMain([
      "--lane", "antigravity",
      "--state-root", "/tmp/state",
      "--job", randomUUID(),
      "--conversation", "conv-cli",
      "--expected-binder", "owner-a",
      "--workspace", "relative/path",
    ]),
    /Workspace must be an absolute path/,
  );
});

test("real acpx + real OS child proof: parallel fan-out, trailing-space symlink & foreign-binder refusal before session creation, and legacy-reader fence", { timeout: 45_000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "acp-real-fanout-proof-"));
  const stateRoot = path.join(root, "state");
  const traceFile = path.join(root, "peer-events.jsonl");
  const wsA = path.join(root, "wt-a");
  const wsALink = path.join(root, "wt-a-link");
  const wsB = path.join(root, "wt-b");
  const wsC = path.join(root, "wt-c");
  await Promise.all([mkdir(wsA), mkdir(wsB), mkdir(wsC)]);
  await symlink(wsA, wsALink);

  // Real local ACP child process spawned by pinned acpx/runtime.
  // Logs every session/new and session/prompt to traceFile and waits for a
  // per-workspace release flag before completing session/prompt.
  const peerScript = path.join(root, "real-acp-peer.mjs");
  const releaseDir = path.join(root, "release");
  await mkdir(releaseDir);
  await writeFile(peerScript, `
import { appendFileSync, existsSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

const traceFile = ${JSON.stringify(traceFile)};
const releaseDir = ${JSON.stringify(releaseDir)};
const log = (entry) => appendFileSync(traceFile, JSON.stringify({ pid: process.pid, ...entry }) + "\\n");
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");

let sessionCwd = "";
const waitForFlag = (flagPath) => new Promise((resolve) => {
  const tick = () => existsSync(flagPath) ? resolve() : setTimeout(tick, 15);
  tick();
});

createInterface({ input: process.stdin }).on("line", async (line) => {
  if (!line.trim()) return;
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    return send(id, {
      protocolVersion: params.protocolVersion,
      agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
      authMethods: [],
    });
  }
  if (method === "session/new") {
    sessionCwd = params.cwd ?? "";
    log({ method: "session/new", cwd: sessionCwd });
    return send(id, {
      sessionId: "real-peer-" + process.pid,
      models: {
        currentModelId: "candidate-default",
        availableModels: [{ modelId: "candidate-default", name: "candidate-default" }],
      },
    });
  }
  if (method === "session/prompt") {
    log({ method: "session/prompt", cwd: sessionCwd });
    const flagName = path.basename(sessionCwd).trim() + ".done";
    await waitForFlag(path.join(releaseDir, flagName));
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Completed in " + sessionCwd } },
      },
    }) + "\\n");
    return send(id, { stopReason: "end_turn" });
  }
  return send(id, {});
});
`);

  const executable = path.join(root, "fixture-cursor-real");
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
  await writeFile(
    executable,
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo synthetic-real-1; exit 0; fi\nif [ "$2" = "--help" ]; then echo Usage: cursor acp; exit 0; fi\nexec ${quote(process.execPath)} ${quote(peerScript)}\n`,
    { mode: 0o700 },
  );
  await chmod(executable, 0o700);

  const readTrace = async () => {
    try {
      const text = await readFile(traceFile, "utf8");
      return text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  };
  const waitForPrompts = async (count) => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const events = await readTrace();
      if (events.filter((event) => event.method === "session/prompt").length >= count) return events;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.fail(`timed out waiting for ${count} real session/prompt events`);
  };

  // Simulate exact pre-upgrade legacy reader (reads ONLY <conversationHash>.json).
  const legacyBrokerWouldAdmit = async (brokerForInspect, conversationId, binderId) => {
    const legacy = await loadConversationBind(brokerForInspect.bindingsRoot, conversationId);
    if (!legacy) return { ok: true, reason: "unbound" };
    assertRebindAllowed(legacy, binderId);
    let job;
    try {
      job = await brokerForInspect.getJob(legacy.jobId);
    } catch {
      return decideConversationRebind({ classification: { kind: "unreadable" }, isActive: false });
    }
    return decideConversationRebind({
      classification: classifyConversationAdmission(job),
      isActive: brokerForInspect.active.has(legacy.jobId),
      jobTerminal: ["completed", "failed", "cancelled", "needs-input"].includes(job.status),
      cleanupComplete: ["completed", "recovered"].includes(job.cleanup?.status),
    });
  };

  const baseOptions = {
    stateRoot,
    cursorExecutable: executable,
    model: "candidate-default",
    processEnv: { HOME: root, PATH: process.env.PATH ?? "", [MAX_WORKERS_PER_CONVERSATION_ENV]: "2" },
    defaultHostConversationId: "conv-real-proof",
    defaultBinderId: "owner-a",
    timeoutMs: 15_000,
    runtimeControlTimeoutMs: 15_000,
    workerExitWaitMs: 3_000,
    ownerPrune: false,
  };
  const broker = new CursorAcpBroker(baseOptions);
  const foreignBroker = new CursorAcpBroker({ ...baseOptions, defaultBinderId: "foreign-owner" });
  t.after(async () => {
    await Promise.allSettled([
      writeFile(path.join(releaseDir, "wt-a.done"), "1"),
      writeFile(path.join(releaseDir, "wt-b.done"), "1"),
      writeFile(path.join(releaseDir, "wt-c.done"), "1"),
    ]);
    await broker.close().catch(() => undefined);
    await foreignBroker.close().catch(() => undefined);
  });

  // 1. Admit first real worker in wsA (with trailing space!) and confirm legacy reader sees it.
  const jobA = await broker.delegate({ workspace: wsA, prompt: "real worker A" });
  const afterA = await waitForPrompts(1);
  assert.equal(afterA.filter((e) => e.method === "session/prompt").length, 1);

  // Legacy reader checks while 1 worker is active: foreign binder -> FORBIDDEN, same binder -> UNSAFE.
  await assert.rejects(
    () => legacyBrokerWouldAdmit(broker, "conv-real-proof", "foreign-owner"),
    { code: "CONVERSATION_REBIND_FORBIDDEN" },
  );
  const legacySameSingle = await legacyBrokerWouldAdmit(broker, "conv-real-proof", "owner-a");
  assert.equal(legacySameSingle.ok, false);

  // 2. Direct path 'wt-a ' followed by symlink 'wt-a-link' -> refused BEFORE session/new or session/prompt!
  await assert.rejects(
    () => broker.delegate({ workspace: wsALink, prompt: "symlink to trailing-space dir must fail" }),
    (error) => error.code === "CONVERSATION_REBIND_UNSAFE" && error.details?.jobId === jobA.jobId,
  );
  // Nearest forbidden foreign binder on distinct wsC -> refused BEFORE session/new or session/prompt!
  await assert.rejects(
    () => foreignBroker.delegate({ workspace: wsC, prompt: "foreign binder must fail" }),
    (error) => error.code === "CONVERSATION_REBIND_FORBIDDEN",
  );
  const afterRefusals = await readTrace();
  assert.equal(afterRefusals.filter((e) => e.method === "session/new").length, 1);
  assert.equal(afterRefusals.filter((e) => e.method === "session/prompt").length, 1);

  // 3. Second real worker in distinct wsB runs concurrently with wsA!
  const jobB = await broker.delegate({ workspace: wsB, prompt: "real worker B" });
  const afterB = await waitForPrompts(2);
  const promptPids = new Set(afterB.filter((e) => e.method === "session/prompt").map((e) => e.pid));
  assert.equal(promptPids.size, 2, "two distinct real OS ACP workers ran concurrently");
  assert.equal(broker.active.size, 2);

  // 3rd distinct workspace hits cap=2 BEFORE session/new or session/prompt!
  await assert.rejects(
    () => broker.delegate({ workspace: wsC, prompt: "over cap must fail" }),
    (error) => error.code === "CONVERSATION_CONCURRENCY_LIMIT" && error.details?.activeCount === 2,
  );
  const afterCapRefusal = await readTrace();
  assert.equal(afterCapRefusal.filter((e) => e.method === "session/new").length, 2);

  // Finish wsB while wsA stays active; legacy reader MUST STILL stay fenced by multi-active sentinel!
  await writeFile(path.join(releaseDir, "wt-b.done"), "1");
  const resultB = await broker.result({ jobId: jobB.jobId, waitMs: 10_000 });
  assert.equal(resultB.complete, true);
  await waitForCleanup(broker, jobB.jobId);

  const legacyFence = JSON.parse(await readFile(conversationBindPath(broker.bindingsRoot, "conv-real-proof"), "utf8"));
  assert.equal(legacyFence.workspaceScopedFence, true);
  assert.equal(legacyFence.jobId, WORKSPACE_SCOPED_MULTI_ACTIVE_JOB_ID);
  const legacyWhileAStillLive = await legacyBrokerWouldAdmit(broker, "conv-real-proof", "owner-a");
  assert.equal(legacyWhileAStillLive.ok, false);
  assert.equal(legacyWhileAStillLive.reason, "previous_job_unreadable");

  // Finish wsA cleanly.
  await writeFile(path.join(releaseDir, "wt-a.done"), "1");
  const resultA = await broker.result({ jobId: jobA.jobId, waitMs: 10_000 });
  assert.equal(resultA.complete, true);
  await waitForCleanup(broker, jobA.jobId);
});

test("direct path with trailing whitespace followed by symlink fences before session creation", async (t) => {
  const { root, broker, runtime, delegateDefaults } = await createLaneHarness("antigravity");
  t.after(() => broker.close());

  const spaceDir = path.join(root, "worktree ");
  const spaceLink = path.join(root, "worktree-link");
  await mkdir(spaceDir);
  await symlink(spaceDir, spaceLink);

  const first = await broker.delegate({
    ...delegateDefaults,
    workspace: spaceDir,
    prompt: "active worker in trailing-space directory",
    hostConversationId: "conv-space-broker",
    binderId: "owner-a",
  });
  const ensureCountAfterFirst = runtime.ensureCalls.length;
  assert.equal(broker.active.size, 1);

  await assert.rejects(
    () => broker.delegate({
      ...delegateDefaults,
      workspace: spaceLink,
      prompt: "symlink alias must be fenced before session creation",
      hostConversationId: "conv-space-broker",
      binderId: "owner-a",
    }),
    (error) => error.code === "CONVERSATION_REBIND_UNSAFE" && error.details?.jobId === first.jobId,
  );
  assert.equal(runtime.ensureCalls.length, ensureCountAfterFirst);
  assert.equal(broker.active.size, 1);

  await runtime.release(`antigravity-acp:${first.jobId}`);
  assert.equal((await broker.result({ jobId: first.jobId, waitMs: 2_000 })).complete, true);
});

test("rolling upgrade new-to-legacy-to-new preserves active legacy job and interrupted migration recovers cleanly", async (t) => {
  const deadOwner = { brokerId: randomUUID(), pid: 500, startTime: "ps-utc-v1:2020-01-01T02:34:23.000Z" };
  const { root, broker, runtime, delegateDefaults } = await createLaneHarness("antigravity", {
    processEnv: { [MAX_WORKERS_PER_CONVERSATION_ENV]: "2" },
    inspectProcess: async (pid) => (
      pid === process.pid
        ? { status: "alive", startTime: "ps-utc-v1:2020-01-01T07:05:34.000Z" }
        : { status: "missing" }
    ),
  });
  t.after(() => broker.close());

  const wsA = path.join(root, "wt-roll-a");
  const wsB = path.join(root, "wt-roll-b");
  const wsC = path.join(root, "wt-roll-c");
  await Promise.all([mkdir(wsA), mkdir(wsB), mkdir(wsC)]);

  // 1. New runtime completes jobA in wsA.
  const jobA = await broker.delegate({
    ...delegateDefaults,
    workspace: wsA,
    prompt: "new runtime job A",
    hostConversationId: "conv-rolling-e2e",
    binderId: "owner-a",
  });
  await runtime.release(`antigravity-acp:${jobA.jobId}`);
  assert.equal((await broker.result({ jobId: jobA.jobId, waitMs: 2_000 })).complete, true);
  await waitForCleanup(broker, jobA.jobId);

  // 2. Pre-upgrade broker writes active legacy jobB in wsA at <conversationHash>.json.
  const jobBId = randomUUID();
  const runDirB = path.join(broker.runsRoot, jobBId);
  await mkdir(runDirB, { recursive: true });
  const sessionKeyB = `antigravity-acp:${jobBId}`;
  const bindB = {
    schema: CONVERSATION_BIND_SCHEMA,
    hostConversationId: "conv-rolling-e2e",
    binderId: "owner-a",
    jobId: jobBId,
    workspace: wsA,
    boundAt: "2026-01-02T00:00:00.000Z",
  };
  await broker.saveJob({
    jobId: jobBId,
    status: "running",
    owner: broker.ownerIdentity(),
    binding: bindB,
    sessionKey: sessionKeyB,
    workspace: wsA,
    route: { agent: "antigravity", model: "fixture" },
    request: { promptSha256: "fixture" },
    handle: { sessionKey: sessionKeyB },
    admission: { state: "started" },
    runDir: runDirB,
    proof: {
      events: path.join(runDirB, "events.jsonl"),
      state: path.join(runDirB, "STATE.md"),
      proof: path.join(runDirB, "PROOF.md"),
    },
  });
  await writeFile(conversationBindPath(broker.bindingsRoot, "conv-rolling-e2e"), `${JSON.stringify(bindB, null, 2)}\n`);

  // 3. New runtime admits jobC in wsB -> preserves active jobB in wsA's scoped file.
  const jobC = await broker.delegate({
    ...delegateDefaults,
    workspace: wsB,
    prompt: "new runtime job C",
    hostConversationId: "conv-rolling-e2e",
    binderId: "owner-a",
  });
  assert.deepEqual(jobC.binding.concurrency, { active: 2, max: 2 });
  const ensureBeforeRefusals = runtime.ensureCalls.length;

  // 4. Re-delegating into wsA is refused BEFORE ensureSession citing jobB, and wsC hits cap=2!
  await assert.rejects(
    () => broker.delegate({
      ...delegateDefaults,
      workspace: wsA,
      prompt: "must not overlap preserved legacy jobB",
      hostConversationId: "conv-rolling-e2e",
      binderId: "owner-a",
    }),
    (error) => error.code === "CONVERSATION_REBIND_UNSAFE" && error.details?.jobId === jobBId,
  );
  await assert.rejects(
    () => broker.delegate({
      ...delegateDefaults,
      workspace: wsC,
      prompt: "must hit cap=2 with preserved jobB + jobC",
      hostConversationId: "conv-rolling-e2e",
      binderId: "owner-a",
    }),
    (error) => error.code === "CONVERSATION_CONCURRENCY_LIMIT" && error.details?.activeCount === 2,
  );
  assert.equal(runtime.ensureCalls.length, ensureBeforeRefusals);

  await runtime.release(`antigravity-acp:${jobC.jobId}`);
  assert.equal((await broker.result({ jobId: jobC.jobId, waitMs: 2_000 })).complete, true);

  // 5. Interrupted migration: both <conv>.json and <conv>--<wsA>.json reference the same crashed job.
  const crashedId = randomUUID();
  const crashedRunDir = path.join(broker.runsRoot, crashedId);
  await mkdir(crashedRunDir, { recursive: true });
  const crashedSessionKey = `antigravity-acp:${crashedId}`;
  const crashedBind = {
    schema: CONVERSATION_BIND_SCHEMA,
    hostConversationId: "conv-interrupted-mig",
    binderId: deadOwner.brokerId,
    jobId: crashedId,
    workspace: wsA,
    boundAt: "2026-01-03T00:00:00.000Z",
  };
  await broker.saveJob({
    jobId: crashedId,
    status: "failed",
    owner: deadOwner,
    binding: crashedBind,
    sessionKey: crashedSessionKey,
    workspace: wsA,
    route: { agent: "antigravity", model: "fixture" },
    request: { promptSha256: "fixture" },
    handle: { sessionKey: crashedSessionKey },
    admission: { state: "started" },
    cleanup: { status: "uncertain", observed: "runtime_close_failed" },
    workers: [{
      pid: 602,
      startedAt: "launch-time",
      processStartTime: "ps-utc-v1:2020-01-01T18:26:07.000Z",
      launchId: randomUUID(),
      scope: { kind: "runtime-session", sessionKey: crashedSessionKey },
    }],
    runDir: crashedRunDir,
    proof: {
      events: path.join(crashedRunDir, "events.jsonl"),
      state: path.join(crashedRunDir, "STATE.md"),
      proof: path.join(crashedRunDir, "PROOF.md"),
    },
    error: { code: "BRIDGE_RESTARTED", message: "interrupted migration" },
  });
  await writeFile(path.join(crashedRunDir, "events.jsonl"), '{"event":"interrupted"}\n');
  await writeFile(path.join(broker.ownersRoot, `${deadOwner.brokerId}.json`), JSON.stringify(deadOwner));
  const legacyDupPath = conversationBindPath(broker.bindingsRoot, "conv-interrupted-mig");
  const scopedDupPath = conversationBindPath(broker.bindingsRoot, "conv-interrupted-mig", wsA);
  await writeFile(legacyDupPath, `${JSON.stringify(crashedBind, null, 2)}\n`);
  await writeFile(scopedDupPath, `${JSON.stringify({ ...crashedBind, bindingKey: path.basename(scopedDupPath, ".json") }, null, 2)}\n`);

  // Recover using conversation+job (no --workspace): plan leaves files intact, apply reconciles both!
  const legacyBefore = await readFile(legacyDupPath, "utf8");
  const scopedBefore = await readFile(scopedDupPath, "utf8");
  const plan = await broker.recoverConversation({
    jobId: crashedId,
    hostConversationId: "conv-interrupted-mig",
    expectedBinderId: deadOwner.brokerId,
  });
  assert.equal(plan.applied, false);
  assert.equal(await readFile(legacyDupPath, "utf8"), legacyBefore);
  assert.equal(await readFile(scopedDupPath, "utf8"), scopedBefore);

  const applied = await broker.recoverConversation({
    jobId: crashedId,
    hostConversationId: "conv-interrupted-mig",
    expectedBinderId: deadOwner.brokerId,
    apply: true,
  });
  assert.equal(applied.applied, true);
  assert.equal(applied.cleanupReady, true);
  assert.equal(JSON.parse(await readFile(scopedDupPath, "utf8")).binderId, "owner-a");
  const fenceAfter = JSON.parse(await readFile(legacyDupPath, "utf8"));
  assert.equal(fenceAfter.workspaceScopedFence, true);
  assert.equal(fenceAfter.binderId, "owner-a");
  assert.equal(fenceAfter.jobId, crashedId);
});

test("recoverConversation stays restartable if interrupted mid-write on duplicate migration copies", async (t) => {
  const { root, broker } = await createLaneHarness("antigravity", {
    defaultBinderId: "owner-a",
    inspectProcess: async () => ({ status: "missing" }),
  });
  t.after(() => broker.close());

  const wsA = path.join(root, "wt-a");
  await mkdir(wsA);
  const deadOwner = {
    brokerId: "dead-dup-crash-owner",
    pid: 604,
    startTime: "ps-utc-v1:2020-01-01T18:26:07.000Z",
  };
  await writeFile(path.join(broker.ownersRoot, `${deadOwner.brokerId}.json`), JSON.stringify(deadOwner));

  async function seedDuplicateCrashedJob(conversationId) {
    const jobId = randomUUID();
    const runDir = path.join(broker.runsRoot, jobId);
    await mkdir(runDir, { recursive: true });
    const sessionKey = `antigravity-acp:${jobId}`;
    const bind = {
      schema: CONVERSATION_BIND_SCHEMA,
      hostConversationId: conversationId,
      binderId: deadOwner.brokerId,
      jobId,
      workspace: wsA,
      boundAt: "2026-01-03T00:00:00.000Z",
    };
    await broker.saveJob({
      jobId,
      status: "failed",
      owner: deadOwner,
      binding: bind,
      sessionKey,
      workspace: wsA,
      route: { agent: "antigravity", model: "fixture" },
      request: { promptSha256: "fixture" },
      handle: { sessionKey },
      admission: { state: "started" },
      cleanup: { status: "uncertain", observed: "runtime_close_failed" },
      workers: [{
        pid: 605,
        startedAt: "launch-time",
        processStartTime: "ps-utc-v1:2020-01-01T18:26:07.000Z",
        launchId: randomUUID(),
        scope: { kind: "runtime-session", sessionKey },
      }],
      runDir,
      proof: {
        events: path.join(runDir, "events.jsonl"),
        state: path.join(runDir, "STATE.md"),
        proof: path.join(runDir, "PROOF.md"),
      },
      error: { code: "BRIDGE_RESTARTED", message: "interrupted migration crash" },
    });
    await writeFile(path.join(runDir, "events.jsonl"), '{"event":"interrupted"}\n');
    const legacyPath = conversationBindPath(broker.bindingsRoot, conversationId);
    const scopedPath = conversationBindPath(broker.bindingsRoot, conversationId, wsA);
    await writeFile(legacyPath, `${JSON.stringify(bind, null, 2)}\n`);
    await writeFile(scopedPath, `${JSON.stringify({ ...bind, bindingKey: path.basename(scopedPath, ".json") }, null, 2)}\n`);
    return { jobId, legacyPath, scopedPath };
  }

  // Boundary A: crash after step 1 (fence written with old binder) and before step 2 (scoped publish).
  const caseA = await seedDuplicateCrashedJob("conv-rec-crash-step2");
  let writeCountA = 0;
  await assert.rejects(
    () => recoverConversation(
      broker,
      { jobId: caseA.jobId, hostConversationId: "conv-rec-crash-step2", expectedBinderId: deadOwner.brokerId, apply: true },
      claimConversationBind,
      async (filePath, text) => {
        writeCountA += 1;
        if (writeCountA === 2) throw new Error("simulated crash before scoped publish");
        await writeFile(filePath, text, "utf8");
      },
    ),
    /simulated crash before scoped publish/,
  );
  assert.equal(JSON.parse(await readFile(caseA.scopedPath, "utf8")).binderId, deadOwner.brokerId);
  assert.equal(JSON.parse(await readFile(caseA.legacyPath, "utf8")).workspaceScopedFence, true);
  assert.equal(JSON.parse(await readFile(caseA.legacyPath, "utf8")).binderId, deadOwner.brokerId);

  // Re-running the EXACT same recovery command succeeds and migrates both files!
  const retriedA = await broker.recoverConversation({
    jobId: caseA.jobId,
    hostConversationId: "conv-rec-crash-step2",
    expectedBinderId: deadOwner.brokerId,
    apply: true,
  });
  assert.equal(retriedA.applied, true);
  assert.equal(retriedA.cleanupReady, true);
  assert.equal(JSON.parse(await readFile(caseA.scopedPath, "utf8")).binderId, "owner-a");
  assert.equal(JSON.parse(await readFile(caseA.legacyPath, "utf8")).binderId, "owner-a");

  // Boundary B: crash after step 2 (scoped migrated) and before step 3 (fence binder sync).
  const caseB = await seedDuplicateCrashedJob("conv-rec-crash-step3");
  let writeCountB = 0;
  await assert.rejects(
    () => recoverConversation(
      broker,
      { jobId: caseB.jobId, hostConversationId: "conv-rec-crash-step3", expectedBinderId: deadOwner.brokerId, apply: true },
      claimConversationBind,
      async (filePath, text) => {
        writeCountB += 1;
        if (writeCountB === 3) throw new Error("simulated crash before fence sync");
        await writeFile(filePath, text, "utf8");
      },
    ),
    /simulated crash before fence sync/,
  );
  assert.equal(JSON.parse(await readFile(caseB.scopedPath, "utf8")).binderId, "owner-a");
  assert.equal(JSON.parse(await readFile(caseB.legacyPath, "utf8")).binderId, deadOwner.brokerId);

  // Dry-run stays read-only; apply heals the stale fence binderId!
  await broker.recoverConversation({
    jobId: caseB.jobId,
    hostConversationId: "conv-rec-crash-step3",
    expectedBinderId: "owner-a",
    apply: false,
  });
  assert.equal(JSON.parse(await readFile(caseB.legacyPath, "utf8")).binderId, deadOwner.brokerId);
  await broker.recoverConversation({
    jobId: caseB.jobId,
    hostConversationId: "conv-rec-crash-step3",
    expectedBinderId: "owner-a",
    apply: true,
  });
  assert.equal(JSON.parse(await readFile(caseB.legacyPath, "utf8")).binderId, "owner-a");
});
