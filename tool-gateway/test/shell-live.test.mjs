import "../../acp-runtime/test/isolated-tmpdir.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { liveGateway, localShed } from "../shell-live.mjs";
import { startHttpServer } from "../server.mjs";

const code = {
  requestId: "coding-example",
  userRequested: true,
  repo: "commerce",
  harness: "codex",
  task: "Test adapter",
};
const panel = {
  requestId: "public-example",
  userRequested: true,
  publicBriefConfirmed: true,
  brief: "Evaluate two protocols for inventory replication.",
  maxRounds: 4,
  trigger_class: "multi_system_lock",
  alternatives: ["A", "B"],
  stakes: "Compatibility",
  uncertainty: "Replication",
  decision_impact: "Choose a protocol",
  pre_brief_done: true,
  reversible_by_simple_revert: false,
  routine_or_decision_switch_eligible: false,
  failed_approaches: 0,
  eng_days: 0,
  material_spend: false,
};
const caller = { clientId: "test", pinnedProfile: "shell-live", assertAuthorized() {} };
const repo = {
  code: 0,
  data: { full_name: "exampleteam/commerce", archived: false, disabled: false, default_branch: "main" },
};
const unavailable = async () => {
  throw new Error("offline");
};

async function setup(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "live-"));
  const open = () => liveGateway({ directory, shell: { host: "worker-1", owner: "exampleteam", caller: "example-shell", oracleRoot: "/services/oracle", router: "/services/route", routerSchema: "ai-shed.token-router.converge.v1" }, run: unavailable, shed: unavailable, ...options });
  let g = open();
  t.after(async () => {
    await g.close();
    await rm(directory, { recursive: true, force: true });
  });
  const call = async (name, args, c = caller) => (await g.callToolByName(name, args, c)).payload;
  async function poll(requestId) {
    for (let i = 0; i < 100; i++) {
      const r = await call("shell_job_status", { requestId });
      if (!["starting", "running"].includes(r.status)) return r;
      await tick();
    }
    throw new Error("No receipt");
  }
  return {
    g,
    call,
    poll,
    reopen: async () => {
      await g.close();
      g = open();
    },
  };
}

test("live listener requires its own binding and the original caller across sessions", async (t) => {
  const { g } = await setup(t);
  const a = randomUUID(),
    b = randomUUID();
  const binding = (k) => createHash("sha256").update(k).digest("hex");
  const server = await startHttpServer({
    gateway: g,
    port: 0,
    pinnedProfile: "shell-live",
    config: { profiles: { "shell-live": {} } },
    env: {
      AI_SHED_TOOL_GATEWAY_TOKENS: binding(a) + "=first:shell-live," + binding(b) + "=second:shell-live",
    },
  });
  t.after(() => server.close());
  async function rpc(auth, method, params, headers = {}) {
    return fetch(server.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + auth, ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  }
  assert.equal((await rpc("unknown", "tools/list")).status, 401);
  assert.equal((await rpc(a, "tools/list", {}, { "x-gateway-profile": "shell" })).status, 403);
  const catalog = await (await rpc(a, "tools/list")).json();
  assert.equal(catalog.result.tools.length, 5);
  const result = await (await rpc(a, "tools/call", { name: "shed_task_run", arguments: code })).json();
  assert.equal(result.result.structuredContent.status, "uncertain");
  const status = { name: "shell_job_status", arguments: { requestId: code.requestId } };
  assert.equal((await (await rpc(b, "tools/call", status)).json()).result.isError, true);
  assert.equal((await (await rpc(a, "tools/call", status)).json()).result.structuredContent.status, "uncertain");
});

test("coding retries and restarts share one receipt and never expose foreign jobs", async (t) => {
  const sent = [];
  const { call, poll, reopen } = await setup(t, {
    run: async () => repo,
    shed: async (name, args) => {
      if (name === "shed_task_run") {
        sent.push(args);
        return { taskId: "shed-1" };
      }
      return {
        status: "pr_opened",
        summary: "Ready",
        session_url: "private",
        prUrl: "https://github.com/exampleteam/commerce/pull/1",
      };
    },
  });
  await Promise.all([call("shed_task_run", code), call("shed_task_run", code)]);
  assert.equal((await poll(code.requestId)).status, "pr_opened");
  await reopen();
  const r = await call("shed_task_run", code);
  assert.equal(r.prUrl, "https://github.com/exampleteam/commerce/pull/1");
  assert.equal(r.session_url, undefined);
  assert.deepEqual(sent, [
    {
      owner: "exampleteam",
      repo: "commerce",
      baseBranch: "main",
      requested_by: "example-shell",
      task: code.task,
      harness: "codex",
    },
  ]);
  await assert.rejects(call("shed_task_run", { ...code, task: "new" }), { code: "CONFLICT" });
  await assert.rejects(call("shell_job_status", { requestId: code.requestId }, { ...caller, clientId: "other" }), {
    code: "NOT_FOUND",
  });
});

test("closed scope, no extra CLI options or auto dispatch", async (t) => {
  const { call } = await setup(t);
  for (const change of [
    { repo: "../x" },
    { repo: ".." },
    { owner: "elsewhere" },
    { headBranch: "main" },
    { harness: "any" },
    { userRequested: false },
    { task: " " },
  ]) {
    await assert.rejects(call("shed_task_run", { ...code, ...change }), { code: "INVALID_ARGUMENT" });
  }
  for (const change of [
    { max_usd: 21 },
    { resume: "existing" },
    { publicBriefConfirmed: false },
    { maxRounds: 6 },
    { pre_brief_done: false },
    { brief: " " },
    { evidence_changed: true },
  ]) {
    await assert.rejects(call("roundtable_converge_run", { ...panel, ...change }), { code: "INVALID_ARGUMENT" });
  }
  await assert.rejects(call("shed_task_run", code, { ...caller, pinnedProfile: "shell" }), {
    code: "ACCESS_DENIED",
  });
});

test("archive, transfer, disablement and mid-check revocation stop dispatch", async (t) => {
  let sent = 0;
  for (const change of [{ archived: true }, { disabled: true }, { full_name: "other/commerce" }, {}]) {
    let revoked = false;
    const { call, poll } = await setup(t, {
      run: async () => {
        if (!Object.keys(change).length) revoked = true;
        return { code: 0, data: { ...repo.data, ...change } };
      },
      shed: async () => {
        sent++;
      },
    });
    await call("shed_task_run", code, {
      ...caller,
      assertAuthorized() {
        if (revoked) throw new Error("revoked");
      },
    }).catch(() => {});
    await poll(code.requestId);
  }
  assert.equal(sent, 0);
});

test("only an admitted exact brief runs Oracle once with fixed cap, even on budget exhaustion", async (t) => {
  const calls = [];
  const { call, poll } = await setup(t, {
    run: async (file, args) => {
      calls.push(args);
      if (args[0] === "route") {
        const brief = join(dirname(args.at(-2)), "brief.md");
        return {
          code: 0,
          data: {
            schema: "ai-shed.token-router.converge.v1",
            authority_host: "worker-1",
            decision: "converge_ready",
            task: args[args.indexOf("--task") + 1],
            brief_ref: brief,
            max_usd: 20,
            max_rounds: 4,
            auto_fire_eligible: true,
          },
        };
      }
      return {
        code: 1,
        data: {
          status: "budget_exhausted",
          actualSpentUsd: 17,
          dir: "private",
          candidate: { decisions: [{ text: "Choose A" }] },
        },
      };
    },
  });
  await call("roundtable_converge_run", panel);
  const receipt = await poll(panel.requestId);
  assert.equal(receipt.status, "budget_exhausted");
  assert.equal(receipt.dir, undefined);
  assert.deepEqual(receipt.decisions, ["Choose A"]);
  await call("roundtable_converge_run", panel);
  assert.equal(calls.length, 2);
  const packet = JSON.parse(await readFile(calls[0].at(-2), "utf8"));
  assert.equal(packet.max_usd, 20);
  assert.equal(await readFile(calls[1][4], "utf8"), panel.brief);
  assert.deepEqual(calls[1].slice(5), ["--max-usd", "20", "--max-rounds", "4", "--json"]);
});

test("route refusal is terminal and never invokes Oracle", async (t) => {
  let calls = 0;
  const { call, poll } = await setup(t, {
    run: async () => {
      calls++;
      return { code: 2, data: { decision: "converge_refused" } };
    },
  });
  await call("roundtable_converge_run", panel);
  assert.equal((await poll(panel.requestId)).status, "refused");
  assert.equal(calls, 1);
});

test("private MCP handshake rechecks authority at the outbound request", async () => {
  const methods = [];
  const send = async (url, options) => {
    assert.equal(url, "http://127.0.0.1:8765/mcp");
    assert.equal(options.redirect, "manual");
    if (options.method === "DELETE") return new Response(null, { status: 204 });
    const message = JSON.parse(options.body);
    methods.push(message.method);
    if (message.method === "notifications/initialized") return new Response(null, { status: 202 });
    const result =
      message.method === "initialize"
        ? { protocolVersion: "2025-03-26", capabilities: { tools: {} } }
        : message.method === "tools/list"
          ? { tools: [{ name: "shed_task_run", inputSchema: { type: "object" } }] }
          : { content: [{ type: "text", text: JSON.stringify({ taskId: "shed-1" }) }] };
    return Response.json({ jsonrpc: "2.0", id: message.id, result }, { headers: { "mcp-session-id": "fake" } });
  };
  const options = { env: { SHELL_SHED_BEARER: randomUUID() }, send };
  assert.equal((await localShed("shed_task_run", code, caller, options)).taskId, "shed-1");
  assert.deepEqual(methods, ["initialize", "notifications/initialized", "tools/list", "tools/call"]);
  methods.length = 0;
  await assert.rejects(
    localShed(
      "shed_task_run",
      code,
      {
        ...caller,
        assertAuthorized() {
          if (methods.includes("tools/list")) throw new Error("revoked");
        },
      },
      options,
    ),
  );
  assert.ok(!methods.includes("tools/call"));
});

test("panel receipt survives a one-command session and excludes paths", async (t) => {
  let finish;
  const completion = new Promise((resolve) => {
    finish = resolve;
  });
  const { call, poll } = await setup(t, {
    run: async (file, args) => {
      if (args[0] !== "route") return completion;
      return {
        code: 0,
        data: {
          schema: "ai-shed.token-router.converge.v1",
          authority_host: "worker-1",
          decision: "converge_ready",
          task: args[5],
          brief_ref: join(dirname(args.at(-2)), "brief.md"),
          max_usd: 20,
          max_rounds: 4,
          auto_fire_eligible: true,
        },
      };
    },
  });
  const controller = new AbortController();
  const r = await call("roundtable_converge_run", panel, { ...caller, signal: controller.signal });
  assert.equal(r.status, "running");
  controller.abort();
  finish({
    code: 0,
    data: { status: "consensus", dir: "private", candidate: { decisions: [{ text: "Use events" }] } },
  });
  assert.deepEqual(await poll(panel.requestId), {
    requestId: panel.requestId,
    status: "consensus",
    decisions: ["Use events"],
  });
});

test("Shell offers worker-specific choices and binds them to the job receipt", async t => {
  const sent = [];
  const { call, g } = await setup(t, {
    run: async () => repo,
    shed: async (name, args) => {
      if (args.includeModels) return { modelCatalog: {
        antigravity: { models: ["gemini-4-neon-high", "gemini-4-carbon-high", "gemini-helium-medium", "gemini-4-hydrogen-low"] },
        claude: { models: ["claude-opus-5-6"], defaultModel: "claude-opus-5-6" },
        codex: { models: ["gpt-6.3-astra"], defaultModel: "gpt-6.3-astra" },
        muse: { models: ["muse-wonder-1.0"] },
        "grok-build": { models: ["grok-4.7-build-fast"] },
      }, tasks: [{ private: true }] };
      if (name === "shed_task_status") return { status: "no_changes", resolvedModel: sent.at(-1).model };
      sent.push(args);
      return { taskId: "shed-model-test" };
    },
  });
  const info = await call("shed_availability", {});
  const { inputSchema } = (await g.listToolsForCaller(caller)).find(tool => tool.name === "shed_task_run");
  assert.deepEqual(info.jobTargets, ["codex", "antigravity", "grok-build", "muse", "claude"]);
  assert.deepEqual(info.antigravityModels, info.modelCatalog.antigravity.models);
  assert.equal(info.modelCatalog.codex.defaultModel, "gpt-6.3-astra");
  assert.equal(info.tasks, undefined);
  assert.ok(!inputSchema.required.includes("model"));
  const job = { ...code, harness: "antigravity", model: "gemini-4-carbon-high" };
  for (const changes of [{ model: "gemini-4-argon-medium" }, { harness: "codex" }, { extra: true }, { model: "gemini-4-carbon-xhigh" }]) {
    await assert.rejects(call("shed_task_run", { ...job, ...changes }), { code: "INVALID_ARGUMENT" });
  }
  for (const model of ["gemini-4-neon-high", "gemini-4-carbon-high", "gemini-helium-medium", "gemini-4-hydrogen-low"]) {
    await call("shed_task_run", { ...job, requestId: "test-" + model, model });
    assert.equal(sent.at(-1).model, model);
  }
  assert.equal(sent.length, 4);
  for (const harness of ["codex", "muse", "grok-build", "claude"]) {
    const model = info.modelCatalog[harness].models[0];
    const requestId = "live-model-" + harness;
    const receipt = await call("shed_task_run", { ...code, requestId, harness, model });
    assert.equal(receipt.requestedModel, model);
    assert.equal(receipt.resolvedModel, null);
    assert.equal(sent.at(-1).model, model);
    assert.equal((await call("shell_job_status", { requestId })).resolvedModel, model);
  }
  await assert.rejects(call("shed_task_run", { ...job, requestId: "test-gemini-4-neon-high" }), { code: "CONFLICT" });
});
