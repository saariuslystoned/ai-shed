import "../../acp-runtime/test/isolated-tmpdir.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  BridgeError,
  DEFAULT_MUSE_REASONING_EFFORT,
  MUSE_REASONING_EFFORTS,
  MuseAcpBroker,
  museReasoningEffortZod,
  resolveReasoningEffort,
} from "../broker.mjs";
import { createMuseMcpServer } from "../tools.mjs";

test("delegated jobs pin high reasoning effort by default", () => {
  assert.equal(DEFAULT_MUSE_REASONING_EFFORT, "high");
  assert.equal(resolveReasoningEffort({}), "high");
});

test("the effort can be overridden or inherited, and bad values fail closed", () => {
  assert.equal(resolveReasoningEffort({ SAARIUS_MUSE_ACP_REASONING_EFFORT: " Medium " }), "medium");
  assert.equal(resolveReasoningEffort({ SAARIUS_MUSE_ACP_REASONING_EFFORT: "inherit" }), null);
  assert.throws(() => resolveReasoningEffort({ SAARIUS_MUSE_ACP_REASONING_EFFORT: "turbo" }), (e) => e instanceof BridgeError && e.code === "INVALID_CONFIG");
});

function fakeRuntime({ advertise = true, obey = true, current = "xhigh" } = {}) {
  const rt = {
    effort: current,
    sets: [],
    async getStatus() {
      return {
        models: { currentModelId: "fixture-c", availableModelIds: ["fixture-c"] },
        details: advertise
          ? { configOptions: [{ id: "reasoning_effort", category: "thought_level", currentValue: rt.effort, options: ["xhigh", "high", "medium", "low"].map((value) => ({ value })) }] }
          : {},
      };
    },
    async setConfigOption({ key, value }) { rt.sets.push([key, value]); if (obey) rt.effort = value; },
  };
  return rt;
}

async function broker(runtime, env = {}) {
  const stateRoot = await mkdtemp(path.join(os.tmpdir(), "muse-effort-"));
  const b = new MuseAcpBroker({ stateRoot, museExecutable: "/usr/bin/true", processEnv: env, runtime });
  return { b, cleanup: () => rm(stateRoot, { recursive: true, force: true }) };
}

test("the ACP reasoning_effort option is set and confirmed after model selection", async () => {
  const rt = fakeRuntime();
  const { b, cleanup } = await broker(rt);
  try {
    const m = await b.verifyModel({ sessionKey: "k" }, "/tmp");
    assert.deepEqual(rt.sets, [["reasoning_effort", "high"]]);
    assert.deepEqual({ requested: m.reasoningEffort.requested, current: m.reasoningEffort.current }, { requested: "high", current: "high" });
  } finally { await cleanup(); }
});

test("inherit leaves the CLI default untouched", async () => {
  const rt = fakeRuntime();
  const { b, cleanup } = await broker(rt, { SAARIUS_MUSE_ACP_REASONING_EFFORT: "inherit" });
  try {
    const m = await b.verifyModel({ sessionKey: "k" }, "/tmp");
    assert.deepEqual(rt.sets, []);
    assert.equal(m.reasoningEffort.current, "xhigh");
  } finally { await cleanup(); }
});

test("missing, unavailable or unconfirmed effort fails closed", async () => {
  for (const [rt, env, code] of [
    [fakeRuntime({ advertise: false }), {}, "REASONING_EFFORT_UNSUPPORTED"],
    [fakeRuntime(), { SAARIUS_MUSE_ACP_REASONING_EFFORT: "xhigh" }, null],
    [fakeRuntime({ obey: false }), {}, "REASONING_EFFORT_UNCONFIRMED"],
  ]) {
    const { b, cleanup } = await broker(rt, env);
    try {
      if (code) await assert.rejects(() => b.verifyModel({ sessionKey: "k" }, "/tmp"), (e) => e instanceof BridgeError && e.code === code);
      else assert.equal((await b.verifyModel({ sessionKey: "k" }, "/tmp")).reasoningEffort.current, "xhigh");
    } finally { await cleanup(); }
  }
});

// setModel resets thought_level to Low. The realistic success path drifts the
// advertised current model once after the initial High confirmation and before
// the pre-prompt check, so recheck must setModel again. Repeated/coupled drift
// after every effort setter is a separate fail-closed fixture.
class PrePromptReselectionRuntime {
  constructor({
    currentModel = "fixture-a",
    available = ["fixture-a", "fixture-b", "fixture-c"],
    effort = "xhigh",
    resetEffort = "low",
    advertise = true,
    availableEfforts = ["xhigh", "high", "medium", "low"],
    obey = true,
    driftAfterEffortSet = false,
    driftOnceAfterInitialHigh = true,
    driftAfterFirstStatus = false,
    afterReselection = {},
  } = {}) {
    this.currentModel = currentModel;
    this.available = [...available];
    this.effort = effort;
    this.resetEffort = resetEffort;
    this.advertise = advertise;
    this.availableEfforts = [...availableEfforts];
    this.obey = obey;
    this.driftAfterEffortSet = driftAfterEffortSet;
    this.driftOnceAfterInitialHigh = driftOnceAfterInitialHigh;
    this.driftAfterFirstStatus = driftAfterFirstStatus;
    this.afterReselection = afterReselection;
    this.effortSets = 0;
    this.statusCalls = 0;
    this.modelSets = [];
    this.turns = [];
    this.effortAtStartTurn = null;
    this.armDrift = false;
    this.armedOnceDrift = false;
  }

  status() {
    return {
      models: {
        currentModelId: this.currentModel,
        availableModelIds: this.available,
        availableModels: this.available.map((modelId) => ({ modelId, name: modelId })),
      },
      details: this.advertise
        ? {
          configOptions: [{
            id: "reasoning_effort",
            category: "thought_level",
            type: "select",
            currentValue: this.effort,
            options: this.availableEfforts.map((value) => ({ value, name: value })),
          }],
        }
        : {},
    };
  }

  applyReselectionSideEffects() {
    const next = this.afterReselection;
    if (next.advertise !== undefined) this.advertise = next.advertise;
    if (next.availableEfforts) this.availableEfforts = [...next.availableEfforts];
    if (next.obey !== undefined) this.obey = next.obey;
  }

  async ensureSession(input) {
    return { sessionKey: input.sessionKey, cwd: input.cwd, backend: "fixture" };
  }

  async getStatus() {
    if (this.armDrift) {
      this.currentModel = "fixture-a";
      this.armDrift = false;
    }
    const status = this.status();
    this.statusCalls += 1;
    if (this.driftAfterFirstStatus && this.statusCalls === 1) this.armDrift = true;
    if (
      this.driftOnceAfterInitialHigh
      && this.effortSets === 1
      && this.effort === "high"
      && !this.armedOnceDrift
    ) {
      this.armDrift = true;
      this.armedOnceDrift = true;
    }
    return status;
  }

  async setModel({ model }) {
    this.modelSets.push(model);
    if (this.available.includes(model)) this.currentModel = model;
    this.effort = this.resetEffort;
    if (this.effortSets > 0) this.applyReselectionSideEffects();
  }

  async setConfigOption({ key, value }) {
    if (key !== "reasoning_effort") return;
    this.effortSets += 1;
    if (this.obey) this.effort = value;
    if (this.driftAfterEffortSet) this.armDrift = true;
  }

  startTurn(input) {
    this.effortAtStartTurn = this.effort;
    const turn = {
      requestId: input.requestId,
      promptStarted: Promise.resolve(),
      events: (async function* () {})(),
      result: Promise.resolve({ status: "completed", stopReason: "fixture complete" }),
      cancel: async () => undefined,
      closeStream: async () => undefined,
    };
    this.turns.push({ input, effort: this.effort, model: this.currentModel });
    return turn;
  }

  async close() {}
  async shutdown() {}
}

function hermeticProcessEnv(overrides = {}) {
  const env = { ...process.env, ...overrides };
  delete env.SAARIUS_ACP_PERMISSION_MODE;
  if (!Object.hasOwn(overrides, "SAARIUS_MUSE_ACP_REASONING_EFFORT")) {
    delete env.SAARIUS_MUSE_ACP_REASONING_EFFORT;
  }
  return env;
}

async function delegateHarness({ runtime, processEnv } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "ai-shed-muse-effort-delegate-"));
  const workspace = path.join(root, "workspace");
  await mkdir(workspace);
  const executable = path.join(root, "muse");
  await writeFile(executable, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  await chmod(executable, 0o700);
  const broker = new MuseAcpBroker({
    stateRoot: path.join(root, "state"),
    museExecutable: executable,
    runtime,
    execFile: async (_exe, args) => ({ stdout: args?.includes("serve") ? "muse serve \u2014 serve an MSP session host over stdio\n" : "2026.08.11-e8db854\n", stderr: "" }),
    processEnv: hermeticProcessEnv(processEnv),
    defaultBinderId: "test-owner",
  });
  await broker.init();
  return { broker, runtime, workspace, root };
}

test("pre-prompt model reselection keeps required High effort at startTurn", async () => {
  const runtime = new PrePromptReselectionRuntime();
  const { broker, workspace } = await delegateHarness({ runtime });
  const submitted = await broker.delegate({
    workspace,
    prompt: "Keep required High after pre-prompt model reselection.",
    model: "fixture-c",
    hostConversationId: "conv-effort-reselection",
  });
  const completed = await broker.result({ jobId: submitted.jobId, waitMs: 1_000 });
  assert.equal(completed.status, "completed");
  assert.equal(runtime.turns.length, 1);
  assert.equal(runtime.effortAtStartTurn, "high");
  assert.equal(runtime.turns[0].model, "fixture-c");
  assert.equal(runtime.turns[0].model, completed.model);
  const persisted = JSON.parse(await readFile(path.join(broker.jobsRoot, `${submitted.jobId}.json`), "utf8"));
  assert.equal(persisted.model.selectedModelId, "fixture-c");
  assert.equal(persisted.model.currentModelId, runtime.turns[0].model);
  assert.equal(persisted.model.reasoningEffort.requested, "high");
  assert.equal(persisted.model.reasoningEffort.current, "high");
  assert.equal(completed.route.reasoningEffort, "high");
  await broker.close();
});

test("pre-prompt coupled model drift after every effort set fails closed without a prompt", async () => {
  const runtime = new PrePromptReselectionRuntime({
    driftAfterEffortSet: true,
    driftOnceAfterInitialHigh: false,
  });
  const { broker, workspace } = await delegateHarness({ runtime });
  const submitted = await broker.delegate({
    workspace,
    prompt: "Do not prompt when effort confirmation drifts the bound model.",
    model: "fixture-c",
    hostConversationId: "conv-effort-coupled-drift",
  });
  const completed = await broker.result({ jobId: submitted.jobId, waitMs: 1_000 });
  assert.equal(completed.status, "failed");
  assert.equal(completed.error.code, "MODEL_SELECTION_UNCONFIRMED");
  assert.equal(runtime.turns.length, 0);
  assert.equal(runtime.effortAtStartTurn, null);
  assert.equal(completed.model, "fixture-c");
  await broker.close();
});

test("pre-prompt effort setting unsupported, unavailable, or refused sends no prompt", async () => {
  for (const [afterReselection, code] of [
    [{ advertise: false }, "REASONING_EFFORT_UNSUPPORTED"],
    [{ availableEfforts: ["low", "medium"] }, "REASONING_EFFORT_UNAVAILABLE"],
    [{ obey: false }, "REASONING_EFFORT_UNCONFIRMED"],
  ]) {
    const runtime = new PrePromptReselectionRuntime({ afterReselection });
    const { broker, workspace } = await delegateHarness({ runtime });
    const submitted = await broker.delegate({
      workspace,
      prompt: "Do not prompt when pre-prompt effort cannot be confirmed.",
      model: "fixture-c",
      hostConversationId: `conv-effort-${code.toLowerCase()}`,
    });
    const completed = await broker.result({ jobId: submitted.jobId, waitMs: 1_000 });
    assert.equal(completed.status, "failed");
    assert.equal(completed.error.code, code);
    assert.equal(runtime.turns.length, 0);
    assert.equal(runtime.effortAtStartTurn, null);
    await broker.close();
  }
});

test("inherit leaves the actual changed current effort after pre-prompt reselection", async () => {
  const runtime = new PrePromptReselectionRuntime({
    currentModel: "fixture-c",
    driftAfterEffortSet: false,
    driftOnceAfterInitialHigh: false,
    driftAfterFirstStatus: true,
  });
  const { broker, workspace } = await delegateHarness({
    runtime,
    processEnv: { SAARIUS_MUSE_ACP_REASONING_EFFORT: "inherit" },
  });
  const submitted = await broker.delegate({
    workspace,
    prompt: "Inherit must record the effort left by model reselection.",
    hostConversationId: "conv-effort-inherit-reselection",
  });
  const completed = await broker.result({ jobId: submitted.jobId, waitMs: 1_000 });
  assert.equal(completed.status, "completed");
  assert.equal(runtime.turns.length, 1);
  assert.equal(runtime.effortAtStartTurn, "low");
  const persisted = JSON.parse(await readFile(path.join(broker.jobsRoot, `${submitted.jobId}.json`), "utf8"));
  assert.equal(persisted.model.reasoningEffort.requested, "inherit");
  assert.equal(persisted.model.reasoningEffort.current, "low");
  assert.equal(completed.route.reasoningEffort, "inherited");
  await broker.close();
});

// Each session owns its config, as it does in ACP. Holding the first prompt
// open proves a later request cannot overwrite its bound effort or receipt.
class IsolatedEffortRuntime {
  sessions = new Map();
  turns = [];
  async ensureSession(input) {
    this.sessions.set(input.sessionKey, { model: "fixture-a", effort: "low" });
    return { sessionKey: input.sessionKey, cwd: input.cwd, backend: "fixture" };
  }
  async getStatus({ handle }) {
    const session = this.sessions.get(handle.sessionKey);
    return {
      models: { currentModelId: session.model, availableModelIds: ["fixture-a", "fixture-c"] },
      details: {
        configOptions: [{
          id: "reasoning_effort",
          category: "thought_level",
          currentValue: session.effort,
          options: MUSE_REASONING_EFFORTS.map((value) => ({ value })),
        }],
      },
    };
  }
  async setModel({ handle, model }) { Object.assign(this.sessions.get(handle.sessionKey), { model, effort: "low" }); }
  async setConfigOption({ handle, value }) { this.sessions.get(handle.sessionKey).effort = value; }
  startTurn(input) {
    const session = this.sessions.get(input.handle.sessionKey);
    let finish;
    const result = new Promise((resolve) => { finish = () => resolve({ status: "completed", stopReason: "fixture complete" }); });
    this.turns.push({ ...session, finish });
    return {
      requestId: input.requestId,
      promptStarted: Promise.resolve(),
      events: (async function* () {})(),
      result,
      cancel: async () => finish(),
      closeStream: async () => {},
    };
  }
  async close() {}
  async shutdown() {}
}

async function waitForTurns(runtime, count) {
  for (let i = 0; i < 200 && runtime.turns.length < count; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(runtime.turns.length, count);
}

test("per-job ultra, high, and omitted reasoningEffort stay isolated across active jobs and historical status", async (t) => {
  const runtime = new IsolatedEffortRuntime();
  const { broker, workspace, root } = await delegateHarness({
    runtime,
    processEnv: { SAARIUS_MUSE_ACP_REASONING_EFFORT: "medium" },
  });
  t.after(async () => {
    for (const turn of runtime.turns) turn.finish();
    await broker.close();
    await rm(root, { recursive: true, force: true });
  });
  const jobs = [];
  for (const [index, reasoningEffort] of ["ultra", "high", undefined].entries()) {
    jobs.push(await broker.delegate({
      workspace,
      prompt: "Bound reasoningEffort fixture",
      hostConversationId: `isolated-${index}`,
      reasoningEffort,
    }));
    await waitForTurns(runtime, index + 1);
  }
  assert.deepEqual(runtime.turns.map((turn) => turn.effort), ["ultra", "high", "medium"]);
  assert.equal(broker.reasoningEffort, "medium");

  for (const [index, job] of jobs.entries()) {
    const expected = ["ultra", "high", "medium"][index];
    const source = index < 2 ? "request" : "environment";
    runtime.turns[index].finish();
    const result = await broker.result({ jobId: job.jobId, waitMs: 1_000 });
    assert.equal(result.status, "completed");
    assert.equal(result.reasoningEffort.requested, expected);
    assert.equal(result.reasoningEffort.effective, expected);
    assert.equal(result.reasoningEffort.source, source);
    assert.equal(result.route.reasoningEffort, expected);
    const persisted = JSON.parse(await readFile(path.join(broker.jobsRoot, `${job.jobId}.json`), "utf8"));
    assert.deepEqual(persisted.request.effortSelection, { requested: expected, source });
    for (const file of [result.proof.state, result.proof.proof]) {
      const text = await readFile(file, "utf8");
      assert.ok(text.includes(`Requested effort: ${expected}`));
      assert.ok(text.includes(`Effective effort: ${expected}`));
      assert.ok(text.includes(`Effort source: ${source}`));
    }
  }

  const stored = JSON.parse(await readFile(path.join(broker.jobsRoot, `${jobs[0].jobId}.json`), "utf8"));
  const reconnected = await runtime.ensureSession({ sessionKey: "reconnected", cwd: workspace });
  await broker.recheckBoundModel(reconnected, stored);
  assert.equal(runtime.sessions.get("reconnected").effort, "ultra");
  assert.equal(stored.model.reasoningEffort.source, "request");

  const events = (await readFile(jobs[0].proof.events, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  const confirmed = events.find((event) => event.event === "model_confirmed");
  assert.equal(confirmed.details.reasoningEffort.effective, "ultra");

  await broker.close();
  const observer = new MuseAcpBroker({
    stateRoot: broker.stateRoot,
    runtime: new IsolatedEffortRuntime(),
    processEnv: hermeticProcessEnv({ SAARIUS_MUSE_ACP_REASONING_EFFORT: "low" }),
  });
  t.after(() => observer.close());
  const historical = await observer.status({ jobId: jobs[0].jobId });
  assert.equal(historical.reasoningEffort.effective, "ultra");
  assert.equal(historical.reasoningEffort.source, "request");
});

test("readiness reasoningEffort overrides and inherit preserve startup default without prompting", async (t) => {
  const runtime = new PrePromptReselectionRuntime({
    availableEfforts: [...MUSE_REASONING_EFFORTS],
    driftOnceAfterInitialHigh: false,
  });
  const { broker, workspace, root } = await delegateHarness({ runtime });
  t.after(async () => {
    await broker.close();
    await rm(root, { recursive: true, force: true });
  });
  for (const [reasoningEffort, expected, source] of [
    ["ultra", "ultra", "request"],
    ["inherit", "ultra", "request"],
    [undefined, "high", "default"],
  ]) {
    const report = await broker.discover({ workspace, reasoningEffort });
    assert.equal(report.ready, true);
    assert.equal(report.reasoningEffort.requested, reasoningEffort ?? "high");
    assert.equal(report.reasoningEffort.effective, expected);
    assert.equal(report.reasoningEffort.source, source);
  }
  assert.equal(runtime.turns.length, 0);
  assert.equal(broker.reasoningEffort, "high");
});

test("invalid and unadvertised reasoningEffort values fail closed listing allowed values with zero prompts", async (t) => {
  const runtime = new PrePromptReselectionRuntime({
    availableEfforts: ["low", "medium", "high"],
    driftOnceAfterInitialHigh: false,
  });
  const { broker, workspace, root } = await delegateHarness({ runtime });
  t.after(async () => {
    await broker.close();
    await rm(root, { recursive: true, force: true });
  });
  const schema = museReasoningEffortZod(z);
  for (const reasoningEffort of ["turbo", "", "Ultra", null, 3]) {
    assert.equal(schema.safeParse(reasoningEffort).success, false);
    await assert.rejects(
      () => broker.delegate({ workspace, prompt: "Never prompt", hostConversationId: "invalid-effort", reasoningEffort }),
      (err) => err instanceof BridgeError && err.code === "INVALID_EFFORT" && err.message.includes("ultra") && Array.isArray(err.details?.allowed),
    );
    const readiness = await broker.discover({ workspace, reasoningEffort });
    assert.equal(readiness.ready, false);
    assert.equal(readiness.error.code, "INVALID_EFFORT");
    assert.match(readiness.error.message, /ultra/);
  }
  for (const reasoningEffort of [undefined, "inherit", ...MUSE_REASONING_EFFORTS]) {
    assert.equal(schema.safeParse(reasoningEffort).success, true);
  }
  // Live-advertised subset excludes "ultra": must fail closed listing live-advertised values.
  await assert.rejects(
    () => broker.delegate({ workspace, prompt: "Never prompt", hostConversationId: "unavailable-effort", reasoningEffort: "ultra" }),
    (err) => err instanceof BridgeError
      && err.code === "REASONING_EFFORT_UNAVAILABLE"
      && err.message.includes("low, medium, high")
      && JSON.stringify(err.details?.available) === JSON.stringify(["low", "medium", "high"]),
  );
  const readiness = await broker.discover({ workspace, reasoningEffort: "ultra" });
  assert.equal(readiness.ready, false);
  assert.equal(readiness.reasoningEffort.requested, "ultra");
  assert.equal(readiness.error.code, "REASONING_EFFORT_UNAVAILABLE");
  assert.match(readiness.error.message, /low, medium, high/);
  assert.equal(runtime.turns.length, 0);
});

test("requested ultra is reapplied after model reselection and post-setter drift fails closed", async (t) => {
  for (const [afterReselection, expectedCode] of [
    [{}, null],
    [{ availableEfforts: ["low", "high"] }, "REASONING_EFFORT_UNAVAILABLE"],
    [{ obey: false }, "REASONING_EFFORT_UNCONFIRMED"],
  ]) {
    const runtime = new PrePromptReselectionRuntime({
      currentModel: "fixture-c",
      effort: "low",
      availableEfforts: [...MUSE_REASONING_EFFORTS],
      driftAfterFirstStatus: true,
      driftOnceAfterInitialHigh: false,
      afterReselection,
    });
    const { broker, workspace, root } = await delegateHarness({ runtime });
    t.after(async () => {
      await broker.close();
      await rm(root, { recursive: true, force: true });
    });
    const job = await broker.delegate({
      workspace,
      prompt: "Recheck request ultra",
      model: "fixture-c",
      hostConversationId: "request-recheck-ultra",
      reasoningEffort: "ultra",
    });
    const result = await broker.result({ jobId: job.jobId, waitMs: 1_000 });
    if (expectedCode) {
      assert.equal(result.error.code, expectedCode);
      assert.equal(runtime.turns.length, 0);
    } else {
      assert.equal(result.status, "completed");
      assert.equal(runtime.turns[0].effort, "ultra");
      assert.equal(result.reasoningEffort.effective, "ultra");
      assert.equal(result.reasoningEffort.source, "request");
    }
  }
});

test("MCP server schemas expose optional reasoningEffort on muse_acp_readiness and muse_acp_delegate", async (t) => {
  const runtime = new IsolatedEffortRuntime();
  const { broker, workspace, root } = await delegateHarness({ runtime });
  const mcpServer = createMuseMcpServer(broker);
  const client = new Client({ name: "effort-schema-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => {
    for (const turn of runtime.turns) turn.finish();
    await client.close();
    await mcpServer.close();
    await broker.close();
    await rm(root, { recursive: true, force: true });
  });

  const { tools } = await client.listTools();
  for (const name of ["muse_acp_readiness", "muse_acp_delegate"]) {
    const tool = tools.find((entry) => entry.name === name);
    assert.ok(tool, `missing tool ${name}`);
    const prop = tool.inputSchema?.properties?.reasoningEffort;
    assert.ok(prop, `${name} must advertise reasoningEffort`);
    assert.deepEqual(prop.enum, [...MUSE_REASONING_EFFORTS, "inherit"]);
  }

  const readyRes = await client.callTool({
    name: "muse_acp_readiness",
    arguments: { workspace, reasoningEffort: "ultra" },
  });
  assert.equal(readyRes.isError ?? false, false);
  const readyPayload = JSON.parse(readyRes.content[0].text);
  assert.equal(readyPayload.ready, true);
  assert.equal(readyPayload.reasoningEffort.effective, "ultra");
  assert.equal(readyPayload.reasoningEffort.source, "request");

  const delegateRes = await client.callTool({
    name: "muse_acp_delegate",
    arguments: { workspace, prompt: "MCP ultra turn", hostConversationId: "mcp-ultra", reasoningEffort: "ultra" },
  });
  assert.equal(delegateRes.isError ?? false, false);
  const submitted = JSON.parse(delegateRes.content[0].text);
  assert.equal(submitted.route.reasoningEffort, "ultra");
  await waitForTurns(runtime, 1);
  assert.equal(runtime.turns[0].effort, "ultra");
  runtime.turns[0].finish();
  const finalResult = await broker.result({ jobId: submitted.jobId, waitMs: 1_000 });
  assert.equal(finalResult.status, "completed");
  assert.equal(finalResult.reasoningEffort.effective, "ultra");
});

test("upgrading preserves configured env defaults and reads pre-upgrade legacy job records without rewriting historical receipts", async (t) => {
  const runtime = new IsolatedEffortRuntime();
  const { broker: upgraded, workspace, root } = await delegateHarness({
    runtime,
    processEnv: { SAARIUS_MUSE_ACP_REASONING_EFFORT: "low" },
  });
  const stateRoot = upgraded.stateRoot;
  const museExecutable = upgraded.museExecutable;
  t.after(async () => {
    for (const turn of runtime.turns) turn.finish();
    await upgraded.close();
    await rm(root, { recursive: true, force: true });
  });

  // Seed realistic pre-upgrade saarius.muse-acp.job.v1 records created before
  // request.effortSelection and reasoningEffort.{source,effective} existed.
  const jobsDir = path.join(stateRoot, "jobs");
  const ownersDir = path.join(stateRoot, "owners");
  await mkdir(jobsDir, { recursive: true });
  await mkdir(ownersDir, { recursive: true });

  const completedId = "11111111-1111-4111-8111-111111111111";
  const completedRunDir = path.join(stateRoot, "runs", completedId);
  await mkdir(completedRunDir, { recursive: true });
  const legacyCompleted = {
    schema: "saarius.muse-acp.job.v1",
    jobId: completedId,
    status: "completed",
    createdAt: "2026-11-28T12:00:00.000Z",
    updatedAt: "2026-11-28T12:01:00.000Z",
    route: { executable: museExecutable, model: "fixture-a", reasoningEffort: "medium" },
    workspace,
    runDir: completedRunDir,
    timeoutMs: 3_600_000,
    request: { promptSha256: "legacy-sha-completed", promptChars: 12, requestedModel: null, fallbackModels: null },
    model: {
      selectedModelId: "fixture-a",
      currentModelId: "fixture-a",
      availableModelIds: ["fixture-a", "fixture-c"],
      reasoningEffort: { requested: "medium", current: "medium", available: [...MUSE_REASONING_EFFORTS] },
    },
    proof: {
      state: path.join(completedRunDir, "STATE.md"),
      events: path.join(completedRunDir, "events.jsonl"),
      proof: path.join(completedRunDir, "PROOF.md"),
    },
  };
  const completedPath = path.join(jobsDir, `${completedId}.json`);
  const completedBefore = `${JSON.stringify(legacyCompleted, null, 2)}\n`;
  await writeFile(completedPath, completedBefore);

  const failedId = "22222222-2222-4222-8222-222222222222";
  const failedRunDir = path.join(stateRoot, "runs", failedId);
  await mkdir(failedRunDir, { recursive: true });
  const legacyFailed = {
    schema: "saarius.muse-acp.job.v1",
    jobId: failedId,
    status: "failed",
    createdAt: "2026-11-28T12:02:00.000Z",
    updatedAt: "2026-11-28T12:02:01.000Z",
    route: { executable: museExecutable, model: "host default", reasoningEffort: "high" },
    workspace,
    runDir: failedRunDir,
    timeoutMs: 3_600_000,
    request: { promptSha256: "legacy-sha-failed", promptChars: 9, requestedModel: null, fallbackModels: null },
    error: { code: "EXECUTABLE_UNAVAILABLE", message: "missing muse" },
    proof: {
      state: path.join(failedRunDir, "STATE.md"),
      events: path.join(failedRunDir, "events.jsonl"),
      proof: path.join(failedRunDir, "PROOF.md"),
    },
  };
  const failedPath = path.join(jobsDir, `${failedId}.json`);
  const failedBefore = `${JSON.stringify(legacyFailed, null, 2)}\n`;
  await writeFile(failedPath, failedBefore);

  const runningId = "33333333-3333-4333-8333-333333333333";
  const runningRunDir = path.join(stateRoot, "runs", runningId);
  await mkdir(runningRunDir, { recursive: true });
  const deadOwner = { brokerId: "dead-legacy-owner", pid: 8_888_888, startTime: "Sun Jan  1 00:00:00 2023" };
  await writeFile(
    path.join(ownersDir, `${deadOwner.brokerId}.json`),
    `${JSON.stringify({ schema: "saarius.muse-acp.owner.v1", ...deadOwner, heartbeatAt: "2026-11-28T12:03:00.000Z" }, null, 2)}\n`,
  );
  const legacyRunning = {
    schema: "saarius.muse-acp.job.v1",
    jobId: runningId,
    status: "running",
    createdAt: "2026-11-28T12:03:00.000Z",
    updatedAt: "2026-11-28T12:03:05.000Z",
    route: { executable: museExecutable, model: "fixture-a", reasoningEffort: "high" },
    workspace,
    runDir: runningRunDir,
    timeoutMs: 3_600_000,
    request: { promptSha256: "legacy-sha-running", promptChars: 14, requestedModel: null, fallbackModels: null },
    model: {
      selectedModelId: "fixture-a",
      currentModelId: "fixture-a",
      availableModelIds: ["fixture-a", "fixture-c"],
      reasoningEffort: { requested: "high", current: "high", available: [...MUSE_REASONING_EFFORTS] },
    },
    owner: deadOwner,
    proof: {
      state: path.join(runningRunDir, "STATE.md"),
      events: path.join(runningRunDir, "events.jsonl"),
      proof: path.join(runningRunDir, "PROOF.md"),
    },
  };
  await writeFile(path.join(jobsDir, `${runningId}.json`), `${JSON.stringify(legacyRunning, null, 2)}\n`);

  // Initialize upgraded broker (configured with a DIFFERENT default: "low") over the legacy stateRoot.
  await upgraded.init();

  // 1. Legacy completed job loads cleanly and its persisted JSON is NOT rewritten.
  const completedStatus = await upgraded.status({ jobId: completedId });
  const completedResult = await upgraded.result({ jobId: completedId });
  assert.equal(completedStatus.status, "completed");
  assert.equal(completedStatus.route.reasoningEffort, "medium");
  assert.deepEqual(completedStatus.reasoningEffort, legacyCompleted.model.reasoningEffort);
  assert.deepEqual(completedResult.reasoningEffort, legacyCompleted.model.reasoningEffort);
  assert.equal(await readFile(completedPath, "utf8"), completedBefore);

  // 2. Legacy pre-model-failure job loads cleanly with null reasoningEffort and is NOT rewritten.
  const failedStatus = await upgraded.status({ jobId: failedId });
  const failedResult = await upgraded.result({ jobId: failedId });
  assert.equal(failedStatus.status, "failed");
  assert.equal(failedStatus.reasoningEffort, null);
  assert.equal(failedResult.reasoningEffort, null);
  assert.equal(await readFile(failedPath, "utf8"), failedBefore);

  // 3. Legacy dead-owner running job recovers cleanly and renders effort receipts from legacy fields.
  const recoveredStatus = await upgraded.status({ jobId: runningId });
  assert.equal(recoveredStatus.status, "failed");
  assert.equal(recoveredStatus.error.code, "BRIDGE_RESTARTED");
  assert.equal(recoveredStatus.reasoningEffort.requested, "high");
  assert.equal(recoveredStatus.reasoningEffort.current, "high");
  const recoveredState = await readFile(legacyRunning.proof.state, "utf8");
  const recoveredProof = await readFile(legacyRunning.proof.proof, "utf8");
  for (const doc of [recoveredState, recoveredProof]) {
    assert.match(doc, /Requested effort: high/);
    assert.match(doc, /Effort source: unknown/);
    assert.match(doc, /Effective effort: high/);
  }

  // 4. Configured env default ("low") is preserved for omitted requests while explicit "ultra" overrides only that job.
  const readyDefault = await upgraded.discover({ workspace });
  assert.equal(readyDefault.ready, true);
  assert.equal(readyDefault.reasoningEffort.requested, "low");
  assert.equal(readyDefault.reasoningEffort.effective, "low");
  assert.equal(readyDefault.reasoningEffort.source, "environment");

  const defaultJob = await upgraded.delegate({ workspace, prompt: "Post-upgrade default", hostConversationId: "post-upgrade-default" });
  await waitForTurns(runtime, 1);
  assert.equal(runtime.turns[0].effort, "low");
  runtime.turns[0].finish();
  assert.equal((await upgraded.result({ jobId: defaultJob.jobId, waitMs: 1_000 })).reasoningEffort.effective, "low");

  const ultraJob = await upgraded.delegate({
    workspace,
    prompt: "Post-upgrade ultra",
    hostConversationId: "post-upgrade-ultra",
    reasoningEffort: "ultra",
  });
  await waitForTurns(runtime, 2);
  assert.equal(runtime.turns[1].effort, "ultra");
  runtime.turns[1].finish();
  assert.equal((await upgraded.result({ jobId: ultraJob.jobId, waitMs: 1_000 })).reasoningEffort.effective, "ultra");
  assert.equal(upgraded.reasoningEffort, "low");
});
