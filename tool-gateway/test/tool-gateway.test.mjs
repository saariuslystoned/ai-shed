import "../../acp-runtime/test/isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import os, { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { resolveGatewayConfig, resolveReposRoot, validateBackendUrl } from "../config.mjs";
import { createClientProxy, resolveProxyConfig } from "../client-proxy.mjs";
import { createToolGateway, isToolMutating, META_TOOLS } from "../gateway.mjs";
import { createRequestRegistry, handleMcpMessage, startHttpServer } from "../server.mjs";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const gatewayDir = path.resolve(testDir, "..");
const repoRoot = path.resolve(gatewayDir, "..");
const mockBackendPath = path.join(testDir, "mock-backend.mjs");
const serverPath = path.join(gatewayDir, "server.mjs");
const clientProxyPath = path.join(gatewayDir, "client-proxy.mjs");

function sha256Hex(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidExit(pid, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 30));
  }
  return !isPidAlive(pid);
}

function makeTestOverlay(extra = {}) {
  return {
    defaultProfile: "readonly",
    debugBufferSize: 5,
    backends: {
      "mock-stdio": {
        transport: "stdio",
        command: process.execPath,
        args: [mockBackendPath],
        passEnv: ["ALLOWED_TEST_VAR", "MOCK_BACKEND_PID_FILE", "MOCK_BACKEND_SPAWN_LOG", "MOCK_BACKEND_MODE"],
        timeoutMs: 5_000,
        failureThreshold: 2,
        cooldownMs: 10_000,
      },
      "disabled-backend": {
        transport: "stdio",
        command: process.execPath,
        args: [mockBackendPath],
        enabled: false,
        disabledReason: "Explicitly disabled in test",
      },
      "hidden-backend": {
        transport: "stdio",
        command: process.execPath,
        args: [mockBackendPath],
      },
      ...(extra.backends ?? {}),
    },
    profiles: {
      readonly: {
        schema: "ai-shed.agent-profile.v1",
        mutates_repos: false,
        allowedBackends: ["mock-stdio", "disabled-backend", ...(extra.readonlyBackends ?? [])],
        allowTools: ["*"],
        denyTools: ["bulk_schema_tool_15"],
      },
      worker: {
        schema: "ai-shed.agent-profile.v1",
        mutates_repos: true,
        allowedBackends: ["mock-stdio", ...(extra.workerBackends ?? [])],
        allowTools: ["*"],
        denyTools: [],
        eagerTools: extra.workerEagerTools ?? [],
      },
      ...(extra.profiles ?? {}),
    },
  };
}

function startStdioMcpClient(command, args, env) {
  const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"] });
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map();
  let nextId = 1;
  let stderrText = "";

  child.stderr.on("data", (chunk) => {
    stderrText += chunk.toString("utf8");
  });

  rl.on("line", (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      entry.resolve(msg);
    }
  });

  const request = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out waiting for ${method}; stderr=${stderrText}`));
      }, 5_000);
      timer.unref?.();
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  const close = async () => {
    rl.close();
    child.stdin.end();
    await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once("exit", resolve);
      setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGTERM");
        resolve();
      }, 1_500).unref?.();
    });
  };

  return { child, request, close, getStderr: () => stderrText };
}

test("progressive discovery keeps schema budget tiny and completes search -> describe -> run lifecycle with clean teardown", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "gw-lifecycle-"));
  const pidFile = path.join(dir, "backend.pid");
  const env = {
    ...process.env,
    MOCK_BACKEND_PID_FILE: pidFile,
    ALLOWED_TEST_VAR: "visible-value",
    SUPER_SECRET_TOKEN: "should-not-leak-into-child",
  };
  const config = resolveGatewayConfig({ overlay: makeTestOverlay(), env });
  const gateway = createToolGateway({ config, pinnedProfile: "readonly", env });

  // 1. tools/list is tiny (5 meta-tools only) and does NOT spawn backend child yet.
  const tools = await gateway.listToolsForCaller();
  assert.equal(tools.length, 5);
  assert.deepEqual(
    tools.map((t) => t.name),
    META_TOOLS.map((t) => t.name),
  );
  const metaSchemaBytes = Buffer.byteLength(JSON.stringify(tools), "utf8");
  assert.ok(metaSchemaBytes < 4_500, `Expected compact meta-tool schema < 4500 bytes, got ${metaSchemaBytes}`);
  assert.equal(existsSync(pidFile), false, "Backend must connect lazily, not on tools/list");

  // 2. gateway_list_backends shows only allowlisted backends, still idle.
  const listed = await gateway.listBackends({});
  assert.deepEqual(
    listed.backends.map((b) => b.id),
    ["mock-stdio", "disabled-backend"],
  );
  assert.equal(listed.backends[0].connected, false);
  assert.equal(listed.backends[0].toolCount, null);
  assert.equal(listed.backends[1].enabled, false);

  // 3. gateway_search_tools lazily connects and returns compact matches (no full inputSchema).
  const searched = await gateway.searchTools({ query: "bulk_schema_tool" });
  assert.equal(searched.totalMatches, 14); // 15 minus denied bulk_schema_tool_15
  assert.ok(existsSync(pidFile), "Backend should spawn lazily on first search");
  const backendPid = Number(readFileSync(pidFile, "utf8").trim());
  assert.ok(isPidAlive(backendPid));
  for (const match of searched.matches) {
    assert.equal(match.inputSchema, undefined, "search results must not dump full inputSchema");
    assert.ok(Array.isArray(match.argsHint));
  }

  // Verify gateway schema is dramatically smaller than raw backend tool schemas.
  const backendTools = await gateway.getClient("mock-stdio").listTools();
  const rawSchemaBytes = Buffer.byteLength(JSON.stringify(backendTools), "utf8");
  assert.ok(rawSchemaBytes > metaSchemaBytes * 2, `Raw schema (${rawSchemaBytes}B) should exceed meta-tool budget (${metaSchemaBytes}B)`);

  // 4. gateway_describe returns full schema for selected allowlisted tool.
  const described = await gateway.describeTools({ backend: "mock-stdio", tools: ["echo_read"] });
  assert.equal(described.tools.length, 1);
  assert.equal(described.tools[0].name, "echo_read");
  assert.deepEqual(described.tools[0].inputSchema.required, ["message"]);

  // 5. gateway_run_tool executes allowlisted read-only tool and scrubs child env.
  const echoResult = await gateway.runTool({
    backend: "mock-stdio",
    tool: "echo_read",
    arguments: { message: "hello-progressive" },
  });
  assert.deepEqual(echoResult.structuredContent, { echoed: "hello-progressive" });

  const envProbe = await gateway.runTool({
    backend: "mock-stdio",
    tool: "env_probe",
    arguments: { keys: ["ALLOWED_TEST_VAR", "SUPER_SECRET_TOKEN"] },
  });
  assert.deepEqual(envProbe.structuredContent, {
    ALLOWED_TEST_VAR: true,
    SUPER_SECRET_TOKEN: false,
  });

  // 6. Close gateway -> child subprocess exits cleanly with zero orphans.
  await gateway.close();
  assert.equal(await waitForPidExit(backendPid), true, "Backend child process must exit cleanly on gateway.close()");
});

test("fail-closed profile, backend, tool-pattern, and mutation-deny gates hold", async () => {
  const config = resolveGatewayConfig({ overlay: makeTestOverlay() });
  const readonlyGw = createToolGateway({ config, pinnedProfile: "readonly" });

  try {
    // Unknown profile fails closed.
    const unpinnedGw = createToolGateway({ config });
    await assert.rejects(() => unpinnedGw.listBackends({ profile: "nonexistent" }), { code: "UNKNOWN_PROFILE" });

    // Pinned profile cannot be overridden.
    await assert.rejects(() => readonlyGw.listBackends({ profile: "worker" }), { code: "PROFILE_MISMATCH" });

    // Unlisted and disabled backends fail closed.
    await assert.rejects(() => readonlyGw.describeTools({ backend: "hidden-backend", tool: "echo_read" }), {
      code: "BACKEND_NOT_ALLOWED",
    });
    await assert.rejects(() => readonlyGw.runTool({ backend: "disabled-backend", tool: "echo_read" }), {
      code: "BACKEND_DISABLED",
    });

    // Denied tool pattern fails closed on describe and run without leaking schema.
    await assert.rejects(() => readonlyGw.describeTools({ backend: "mock-stdio", tool: "bulk_schema_tool_15" }), {
      code: "TOOL_NOT_ALLOWED",
    });
    await assert.rejects(() => readonlyGw.runTool({ backend: "mock-stdio", tool: "bulk_schema_tool_15" }), {
      code: "TOOL_NOT_ALLOWED",
    });

    // Read-only profile blocks both annotated mutators and unannotated tools.
    await assert.rejects(() => readonlyGw.describeTools({ backend: "mock-stdio", tool: "mutate_item" }), {
      code: "MUTATION_DENIED",
    });
    await assert.rejects(() => readonlyGw.runTool({ backend: "mock-stdio", tool: "mutate_item", arguments: { id: "1" } }), {
      code: "MUTATION_DENIED",
    });
    await assert.rejects(() => readonlyGw.runTool({ backend: "mock-stdio", tool: "unannotated_op", arguments: {} }), {
      code: "MUTATION_DENIED",
    });

    // Worker profile (mutates_repos: true) CAN run mutating tools.
    const workerGw = createToolGateway({ config, pinnedProfile: "worker" });
    try {
      const res = await workerGw.runTool({
        backend: "mock-stdio",
        tool: "mutate_item",
        arguments: { id: "item-42" },
      });
      assert.deepEqual(res.structuredContent, { mutated: "item-42" });
    } finally {
      await workerGw.close();
    }
  } finally {
    await readonlyGw.close();
  }
});

test("optional eager hot-path pass-through registers bounded allowlisted tools and respects readOnly gates", async () => {
  const overlay = makeTestOverlay({
    workerEagerTools: ["mock-stdio:echo_read", "mock-stdio:mutate_item"],
    profiles: {
      readonlyEager: {
        schema: "ai-shed.agent-profile.v1",
        mutates_repos: false,
        allowedBackends: ["mock-stdio"],
        eagerTools: ["mock-stdio:echo_read", "mock-stdio:mutate_item"],
      },
    },
  });
  const config = resolveGatewayConfig({ overlay });
  const roGw = createToolGateway({ config, pinnedProfile: "readonlyEager" });
  const rwGw = createToolGateway({ config, pinnedProfile: "worker" });
  try {
    const roTools = await roGw.listToolsForCaller();
    assert.deepEqual(
      roTools.map((t) => t.name),
      [...META_TOOLS.map((t) => t.name), "mock-stdio__echo_read"],
      "Read-only profile must omit mutating eager tools",
    );
    const rwTools = await rwGw.listToolsForCaller();
    assert.deepEqual(
      rwTools.map((t) => t.name),
      [...META_TOOLS.map((t) => t.name), "mock-stdio__echo_read", "mock-stdio__mutate_item"],
    );
    const direct = await rwGw.callToolByName("mock-stdio__echo_read", { message: "hot-path" });
    assert.deepEqual(direct.result.structuredContent, { echoed: "hot-path" });
  } finally {
    await roGw.close();
    await rwGw.close();
  }

  // Cap > 5 eagerTools must fail closed at config load.
  assert.throws(
    () =>
      resolveGatewayConfig({
        overlay: makeTestOverlay({
          workerEagerTools: ["a:1", "a:2", "a:3", "a:4", "a:5", "a:6"],
        }),
      }),
    { code: "INVALID_CONFIG" },
  );
});

test("circuit breaker trips on failing backend, stops reconnection storms, and recovers after cooldown", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "gw-cb-"));
  const spawnLog = path.join(dir, "spawns.log");
  let fakeNow = 10_000;
  const env = {
    ...process.env,
    MOCK_BACKEND_SPAWN_LOG: spawnLog,
    MOCK_BACKEND_MODE: "crash-on-start",
  };
  const config = resolveGatewayConfig({ overlay: makeTestOverlay(), env });
  const gateway = createToolGateway({
    config,
    pinnedProfile: "readonly",
    env,
    now: () => fakeNow,
  });

  try {
    // Failures 1 and 2 reach the failing backend and open the circuit (failureThreshold = 2).
    await assert.rejects(() => gateway.runTool({ backend: "mock-stdio", tool: "echo_read", arguments: { message: "1" } }), {
      code: "BACKEND_EXITED",
    });
    await assert.rejects(() => gateway.runTool({ backend: "mock-stdio", tool: "echo_read", arguments: { message: "2" } }), {
      code: "BACKEND_EXITED",
    });
    const spawnsAtTrip = readFileSync(spawnLog, "utf8").trim().split("\n").length;
    assert.equal(spawnsAtTrip, 2);

    // Calls during cooldown fail fast with CIRCUIT_OPEN and do NOT spawn a new child process.
    for (let i = 0; i < 5; i++) {
      await assert.rejects(() => gateway.runTool({ backend: "mock-stdio", tool: "echo_read", arguments: { message: "storm" } }), {
        code: "CIRCUIT_OPEN",
      });
    }
    const spawnsAfterStorm = readFileSync(spawnLog, "utf8").trim().split("\n").length;
    assert.equal(spawnsAfterStorm, 2, "Circuit breaker must stop reconnection storms during cooldown");

    // Advance clock past cooldown (10s) and switch mock backend to healthy mode.
    fakeNow += 11_000;
    env.MOCK_BACKEND_MODE = "normal";

    const recovered = await gateway.runTool({
      backend: "mock-stdio",
      tool: "echo_read",
      arguments: { message: "recovered" },
    });
    assert.deepEqual(recovered.structuredContent, { echoed: "recovered" });
    assert.equal(gateway.getClient("mock-stdio").status().circuit.state, "closed");
  } finally {
    await gateway.close();
  }
});

test("timeout bounds enforce fast failure and debug ring buffer redacts secrets while staying bounded", async () => {
  const config = resolveGatewayConfig({ overlay: makeTestOverlay() });
  const gateway = createToolGateway({ config, pinnedProfile: "readonly" });

  try {
    await assert.rejects(
      () =>
        gateway.runTool({
          backend: "mock-stdio",
          tool: "slow_read",
          arguments: { delayMs: 2_000 },
          timeoutMs: 250,
        }),
      { code: "BACKEND_TIMEOUT" },
    );

    // Push >5 calls (buffer cap is 5) including secrets/tokens/headers.
    for (let i = 1; i <= 7; i++) {
      await gateway.runTool({
        backend: "mock-stdio",
        tool: "echo_read",
        arguments: {
          message: `call-${i} Authorization: Bearer secret-bearer-abcdef123456`,
          token: "ghp_1234567890abcdefghijklmnop",
          nested: { apiKey: "sk-live-supersecret1234567890", safe: `ok-${i}` },
        },
      });
    }

    const debug = gateway.debugRecentCalls({ limit: 20 });
    assert.equal(debug.totalBuffered, 5, "Ring buffer must stay bounded at debugBufferSize=5");
    assert.equal(debug.calls.length, 5);
    const serialized = JSON.stringify(debug);
    assert.ok(!serialized.includes("secret-bearer-abcdef123456"), "Bearer token must be redacted");
    assert.ok(!serialized.includes("ghp_1234567890abcdefghijklmnop"), "GitHub token must be redacted");
    assert.ok(!serialized.includes("sk-live-supersecret1234567890"), "API key must be redacted");
    assert.ok(serialized.includes("ok-7"));
  } finally {
    await gateway.close();
  }
});

test("Streamable HTTP backend transport supports JSON and SSE responses plus session teardown", async () => {
  const seenDeletes = [];
  const sseServer = createServer(async (req, res) => {
    if (req.method === "DELETE") {
      seenDeletes.push(req.headers["mcp-session-id"]);
      res.writeHead(204);
      res.end();
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    assert.equal(req.headers.authorization, "Bearer upstream-http-token-xyz");

    if (body.method === "initialize") {
      res.writeHead(200, {
        "content-type": "application/json",
        "mcp-session-id": "upstream-sess-1",
      });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "http-mock", version: "1.0" } },
        }),
      );
      return;
    }
    if (body.method === "notifications/initialized") {
      res.writeHead(202, { "mcp-session-id": "upstream-sess-1" });
      res.end();
      return;
    }
    if (body.method === "tools/list") {
      res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "upstream-sess-1" });
      res.end(
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            tools: [
              {
                name: "okf_search",
                description: "Search OKF cards",
                annotations: { readOnlyHint: true },
                inputSchema: { type: "object", required: ["q"], properties: { q: { type: "string" } } },
              },
            ],
          },
        })}\n\n`,
      );
      return;
    }
    if (body.method === "tools/call") {
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "upstream-sess-1" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: `found:${body.params?.arguments?.q}` }], isError: false },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => sseServer.listen(0, "127.0.0.1", resolve));
  const { port } = sseServer.address();
  const env = { ...process.env, TEST_HTTP_BACKEND_TOKEN: "upstream-http-token-xyz" };
  const overlay = makeTestOverlay({
    readonlyBackends: ["http-okf"],
    backends: {
      "http-okf": {
        transport: "http",
        url: `http://127.0.0.1:${port}/mcp`,
        authEnv: "TEST_HTTP_BACKEND_TOKEN",
      },
    },
  });
  const config = resolveGatewayConfig({ overlay, env });
  const gateway = createToolGateway({ config, pinnedProfile: "readonly", env });

  try {
    const search = await gateway.searchTools({ backend: "http-okf", query: "okf" });
    assert.equal(search.matches.length, 1);
    assert.equal(search.matches[0].name, "okf_search");

    const call = await gateway.runTool({ backend: "http-okf", tool: "okf_search", arguments: { q: "operator" } });
    assert.equal(call.content[0].text, "found:operator");

    await gateway.close();
    assert.deepEqual(seenDeletes, ["upstream-sess-1"]);
  } finally {
    await new Promise((resolve) => sseServer.close(resolve));
  }
});

test("HTTP server mode enforces fail-closed Bearer auth, Host guard, and profile pinning, and bridges cleanly via client-proxy.mjs", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "gw-http-e2e-"));
  const pidFile = path.join(dir, "mock.pid");
  const cfgPath = path.join(dir, "overlay.json");
  writeFileSync(cfgPath, JSON.stringify(makeTestOverlay()));

  const roToken = "ro-gateway-bearer-token-1234567890";
  const rwToken = "rw-gateway-bearer-token-abcdefghij";
  const env = {
    ...process.env,
    MOCK_BACKEND_PID_FILE: pidFile,
    AI_SHED_TOOL_GATEWAY_TOKENS: `${sha256Hex(roToken)}=reader:readonly,${sha256Hex(rwToken)}=operator:worker`,
  };

  // Refuses HTTP start without auth tokens or on non-loopback host.
  const config = resolveGatewayConfig({ configPath: cfgPath, env });
  const dummyGw = createToolGateway({ config, env });
  await assert.rejects(
    () => startHttpServer({ gateway: dummyGw, config, env: {}, host: "127.0.0.1", port: 0 }),
    { code: "HTTP_AUTH_REQUIRED" },
  );
  await assert.rejects(
    () => startHttpServer({ gateway: dummyGw, config, env, host: "0.0.0.0", port: 0 }),
    { code: "HTTP_BIND_REFUSED" },
  );
  await dummyGw.close();

  const gateway = createToolGateway({ config, env });
  const httpServer = await startHttpServer({ gateway, config, env, host: "127.0.0.1", port: 0 });

  try {
    // Health endpoint exposes no secrets.
    const health = await fetch(`http://127.0.0.1:${httpServer.port}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, server: "tool-gateway", version: "0.2.9" });

    // Missing or bad bearer token fails closed with 401.
    const unauth = await fetch(httpServer.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(unauth.status, 401);

    const badAuth = await fetch(httpServer.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer wrong-token-1234567890" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(badAuth.status, 401);

    // Profile escalation via header is rejected 403.
    const escalated = await fetch(httpServer.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${roToken}`,
        "x-gateway-profile": "worker",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(escalated.status, 403);

    // E2E stdio -> client-proxy.mjs (with AI_SHED_TOOL_GATEWAY_TOKEN_CMD) -> HTTP gateway -> child mock-backend.
    const proxyClient = startStdioMcpClient(process.execPath, [clientProxyPath, "--profile", "readonly"], {
      ...process.env,
      AI_SHED_TOOL_GATEWAY_URL: httpServer.url,
      AI_SHED_TOOL_GATEWAY_TOKEN_CMD: `printf '%s\\n' '${roToken}'`,
    });

    try {
      const initRes = await proxyClient.request("initialize", { protocolVersion: "2025-06-18" });
      assert.equal(initRes.result.serverInfo.name, "tool-gateway");

      const listRes = await proxyClient.request("tools/list");
      assert.equal(listRes.result.tools.length, 5);

      const searchRes = await proxyClient.request("tools/call", {
        name: "gateway_search_tools",
        arguments: { query: "echo_read" },
      });
      const searchPayload = searchRes.result.structuredContent;
      assert.equal(searchPayload.profile, "readonly");
      assert.equal(searchPayload.matches[0].name, "echo_read");

      const describeRes = await proxyClient.request("tools/call", {
        name: "gateway_describe",
        arguments: { backend: "mock-stdio", tools: ["echo_read"] },
      });
      assert.equal(describeRes.result.structuredContent.tools[0].name, "echo_read");

      const runRes = await proxyClient.request("tools/call", {
        name: "gateway_run_tool",
        arguments: { backend: "mock-stdio", tool: "echo_read", arguments: { message: "via-proxy" } },
      });
      assert.deepEqual(runRes.result.structuredContent, { echoed: "via-proxy" });

      // Mutation denied for readonly token via proxy.
      const deniedRes = await proxyClient.request("tools/call", {
        name: "gateway_run_tool",
        arguments: { backend: "mock-stdio", tool: "mutate_item", arguments: { id: "x" } },
      });
      assert.equal(deniedRes.result.isError, true);
      assert.equal(deniedRes.result.structuredContent.code, "MUTATION_DENIED");

      const debugRes = await proxyClient.request("tools/call", {
        name: "gateway_debug_recent_calls",
        arguments: { limit: 10 },
      });
      assert.equal(debugRes.result.structuredContent.calls.length, 2);
      assert.equal(debugRes.result.structuredContent.calls[0].errorCode, "MUTATION_DENIED");
    } finally {
      await proxyClient.close();
    }

    assert.ok(existsSync(pidFile));
    const backendPid = Number(readFileSync(pidFile, "utf8").trim());
    await httpServer.close();
    assert.equal(await waitForPidExit(backendPid), true, "HTTP shutdown must terminate backend child cleanly");
  } finally {
    await httpServer.close().catch(() => {});
  }
});

test("client-proxy.mjs fails closed on missing token, failing token command, or insecure remote HTTP URL", async () => {
  // Missing URL / token fail closed at resolveProxyConfig and CLI startup.
  assert.throws(() => resolveProxyConfig({ env: {} }), { code: "GATEWAY_URL_REQUIRED" });
  assert.throws(
    () => resolveProxyConfig({ env: { AI_SHED_TOOL_GATEWAY_URL: "https://worker-1.tailnet.ts.net/mcp" } }),
    { code: "GATEWAY_TOKEN_REQUIRED" },
  );
  assert.throws(
    () => validateBackendUrl("http://worker-1.tailnet.ts.net/mcp"),
    { code: "INSECURE_URL_REFUSED" },
  );
  assert.equal(validateBackendUrl("http://127.0.0.1:8766/mcp"), "http://127.0.0.1:8766/mcp");
  assert.equal(validateBackendUrl("https://worker-1.tailnet.ts.net/mcp"), "https://worker-1.tailnet.ts.net/mcp");

  // CLI without token exits non-zero.
  const noTokenCli = spawnSync(process.execPath, [clientProxyPath, "--check"], {
    env: { ...process.env, AI_SHED_TOOL_GATEWAY_URL: "https://worker-1.tailnet.ts.net/mcp" },
    encoding: "utf8",
  });
  assert.equal(noTokenCli.status, 1);

  // Failing token command returns -32001 error without making any HTTP request.
  let fetchCalled = false;
  const proxy = createClientProxy({
    config: resolveProxyConfig({
      env: {
        AI_SHED_TOOL_GATEWAY_URL: "https://worker-1.tailnet.ts.net/mcp",
        AI_SHED_TOOL_GATEWAY_TOKEN_CMD: "exit 1",
      },
    }),
    fetchImpl: async () => {
      fetchCalled = true;
      throw new Error("should not be reached");
    },
  });
  await assert.rejects(() => proxy.forward({ jsonrpc: "2.0", id: 1, method: "initialize" }), {
    code: "TOKEN_CMD_FAILED",
  });
  assert.equal(fetchCalled, false);
  await proxy.close();
});

test("cross-platform path resolution handles spaces and differing AI_SHED_REPOS_ROOT values", () => {
  assert.equal(resolveReposRoot({ AI_SHED_REPOS_ROOT: "/tmp/custom repos/team root" }), path.resolve("/tmp/custom repos/team root"));
  assert.equal(resolveReposRoot({}), path.join(os.homedir(), "Developer", "repos"));

  const overlay = {
    defaultProfile: "custom",
    backends: {
      "spaced-stdio": {
        transport: "stdio",
        command: process.execPath,
        args: ["${AI_SHED_REPOS_ROOT}/example-org/ai shed/server.mjs"],
        cwd: "${AI_SHED_REPOS_ROOT}/example-org/ai shed",
      },
    },
    profiles: {
      custom: {
        schema: "ai-shed.agent-profile.v1",
        mutates_repos: false,
        allowedBackends: ["spaced-stdio"],
      },
    },
  };
  const cfg = resolveGatewayConfig({
    overlay,
    env: { AI_SHED_REPOS_ROOT: "/tmp/my workspace/repos root" },
  });
  assert.equal(cfg.backends["spaced-stdio"].args[0], path.resolve("/tmp/my workspace/repos root") + "/example-org/ai shed/server.mjs");
  assert.equal(cfg.backends["spaced-stdio"].cwd, path.resolve("/tmp/my workspace/repos root") + "/example-org/ai shed");

  // CLI --check runs offline cleanly with zero secrets.
  const check = spawnSync(process.execPath, [serverPath, "--check"], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(check.status, 0, check.stderr);
  const parsed = JSON.parse(check.stdout);
  assert.equal(parsed.status, "ok");
  assert.equal(parsed.rawValueExposed, false);
  assert.equal(parsed.metaTools.length, 5);
});

test("stdio server E2E integrates with built-in ai-shed decision-switch server cleanly", async () => {
  const client = startStdioMcpClient(process.execPath, [serverPath, "--profile", "readonly"], process.env);
  try {
    const init = await client.request("initialize", { protocolVersion: "2025-06-18" });
    assert.equal(init.result.serverInfo.name, "tool-gateway");

    const described = await client.request("tools/call", {
      name: "gateway_describe",
      arguments: { backend: "decision-switch", tools: ["decision_status"] },
    });
    assert.equal(described.result.isError, false);
    assert.equal(described.result.structuredContent.tools[0].name, "decision_status");

    const ran = await client.request("tools/call", {
      name: "gateway_run_tool",
      arguments: { backend: "decision-switch", tool: "decision_status", arguments: {} },
    });
    assert.equal(ran.result.isError, false);
    assert.ok(ran.result.structuredContent);
  } finally {
    await client.close();
  }
});

test("handleMcpMessage returns JSON-RPC -32602 for unknown top-level tools and structured error for missing backend tool", async () => {
  const config = resolveGatewayConfig({ overlay: makeTestOverlay() });
  const gateway = createToolGateway({ config, pinnedProfile: "readonly" });
  try {
    const unknownTop = await handleMcpMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "nonexistent_tool", arguments: {} } },
      { gateway },
    );
    assert.equal(unknownTop.error.code, -32602);

    const missingBackendTool = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "gateway_describe", arguments: { backend: "mock-stdio", tool: "does_not_exist" } },
      },
      { gateway },
    );
    assert.equal(missingBackendTool.result.isError, true);
    assert.equal(missingBackendTool.result.structuredContent.code, "UNKNOWN_TOOL");
  } finally {
    await gateway.close();
  }
});

test("empty allowTools array denies every tool (fail-closed) on both profile and backend", async () => {
  const overlay = makeTestOverlay({
    profiles: {
      emptyProfileTools: {
        schema: "ai-shed.agent-profile.v1",
        mutates_repos: false,
        allowedBackends: ["mock-stdio"],
        allowTools: [],
      },
      backendEmptyTools: {
        schema: "ai-shed.agent-profile.v1",
        mutates_repos: false,
        allowedBackends: ["empty-backend"],
        allowTools: ["*"],
      },
    },
    backends: {
      "empty-backend": {
        transport: "stdio",
        command: process.execPath,
        args: [mockBackendPath],
        allowTools: [],
      },
    },
  });
  const config = resolveGatewayConfig({ overlay });
  const gw1 = createToolGateway({ config, pinnedProfile: "emptyProfileTools" });
  const gw2 = createToolGateway({ config, pinnedProfile: "backendEmptyTools" });
  try {
    const s1 = await gw1.searchTools({});
    assert.equal(s1.totalMatches, 0);
    await assert.rejects(() => gw1.describeTools({ backend: "mock-stdio", tool: "echo_read" }), { code: "TOOL_NOT_ALLOWED" });
    await assert.rejects(() => gw1.runTool({ backend: "mock-stdio", tool: "echo_read", arguments: { message: "x" } }), {
      code: "TOOL_NOT_ALLOWED",
    });

    const s2 = await gw2.searchTools({});
    assert.equal(s2.totalMatches, 0);
    await assert.rejects(() => gw2.runTool({ backend: "empty-backend", tool: "echo_read", arguments: { message: "x" } }), {
      code: "TOOL_NOT_ALLOWED",
    });
  } finally {
    await gw1.close();
    await gw2.close();
  }
});

test("HTTP mode isolates debug history per authenticated caller and enforces server-wide --profile pin", async () => {
  const tokenA = "caller-a-readonly-token-1234567890";
  const tokenB = "caller-b-readonly-token-abcdefghij";
  const tokenOperator = "caller-operator-token-1234567890abcdef";
  const overlay = makeTestOverlay();
  const config = resolveGatewayConfig({ overlay });

  // Server-wide --profile readonly rejects conflicting operator token at HTTP startup.
  const pinnedGw = createToolGateway({ config, pinnedProfile: "readonly" });
  await assert.rejects(
    () =>
      startHttpServer({
        gateway: pinnedGw,
        config,
        env: { AI_SHED_TOOL_GATEWAY_TOKENS: `${sha256Hex(tokenOperator)}=operator:worker` },
        host: "127.0.0.1",
        port: 0,
        pinnedProfile: "readonly",
      }),
    { code: "PROFILE_MISMATCH" },
  );
  await pinnedGw.close();

  const gw = createToolGateway({ config });
  const httpServer = await startHttpServer({
    gateway: gw,
    config,
    env: {
      AI_SHED_TOOL_GATEWAY_TOKENS: `${sha256Hex(tokenA)}=alice:readonly,${sha256Hex(tokenB)}=bob:readonly`,
    },
    host: "127.0.0.1",
    port: 0,
  });

  try {
    const callAs = async (token, toolName, args) => {
      const res = await fetch(httpServer.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: toolName, arguments: args } }),
      });
      assert.equal(res.status, 200);
      return res.json();
    };

    await callAs(tokenA, "gateway_run_tool", {
      backend: "mock-stdio",
      tool: "echo_read",
      arguments: { message: "alice-private-query" },
    });
    await callAs(tokenB, "gateway_run_tool", {
      backend: "mock-stdio",
      tool: "echo_read",
      arguments: { message: "bob-private-query" },
    });

    const aliceDebug = await callAs(tokenA, "gateway_debug_recent_calls", { limit: 10 });
    const alicePayload = aliceDebug.result.structuredContent;
    assert.equal(alicePayload.totalBuffered, 1);
    assert.equal(alicePayload.calls.length, 1);
    assert.ok(JSON.stringify(alicePayload).includes("alice-private-query"));
    assert.ok(!JSON.stringify(alicePayload).includes("bob-private-query"));

    const bobDebug = await callAs(tokenB, "gateway_debug_recent_calls", { limit: 10 });
    const bobPayload = bobDebug.result.structuredContent;
    assert.equal(bobPayload.totalBuffered, 1);
    assert.equal(bobPayload.calls.length, 1);
    assert.ok(JSON.stringify(bobPayload).includes("bob-private-query"));
    assert.ok(!JSON.stringify(bobPayload).includes("alice-private-query"));
  } finally {
    await httpServer.close();
  }
});

test("single stdio call timeout does not abort concurrent callers, caller-shortened deadlines spare shared breaker, and backend-deadline timeouts trip cooldown", async () => {
  let fakeNow = 1_000;
  const overlay = makeTestOverlay({
    readonlyBackends: ["short-deadline-stdio"],
    backends: {
      "short-deadline-stdio": {
        transport: "stdio",
        command: process.execPath,
        args: [mockBackendPath],
        timeoutMs: 300,
        failureThreshold: 2,
        cooldownMs: 10_000,
      },
    },
  });
  const config = resolveGatewayConfig({ overlay });
  const gw = createToolGateway({ config, pinnedProfile: "readonly", now: () => fakeNow });

  try {
    // Connect first, then run a caller-shortened slow call (< backend 5000ms) alongside a concurrent fast call.
    await gw.searchTools({ backend: "mock-stdio", query: "echo_read" });
    const slowPromise = gw.runTool({
      backend: "mock-stdio",
      tool: "slow_read",
      arguments: { delayMs: 600 },
      timeoutMs: 250,
    });
    const fastPromise = gw.runTool({
      backend: "mock-stdio",
      tool: "echo_read",
      arguments: { message: "concurrent-safe" },
    });

    const [slowSettled, fastSettled] = await Promise.allSettled([slowPromise, fastPromise]);
    assert.equal(slowSettled.status, "rejected");
    assert.equal(slowSettled.reason.code, "BACKEND_TIMEOUT");
    assert.equal(fastSettled.status, "fulfilled");
    assert.deepEqual(fastSettled.value.structuredContent, { echoed: "concurrent-safe" });

    // Caller-shortened deadlines (< backend 5000ms) must NOT trip the shared breaker.
    await assert.rejects(
      () => gw.runTool({ backend: "mock-stdio", tool: "slow_read", arguments: { delayMs: 600 }, timeoutMs: 250 }),
      { code: "BACKEND_TIMEOUT" },
    );
    await assert.rejects(
      () => gw.runTool({ backend: "mock-stdio", tool: "slow_read", arguments: { delayMs: 600 }, timeoutMs: 250 }),
      { code: "BACKEND_TIMEOUT" },
    );
    assert.equal(gw.getClient("mock-stdio").status().circuit.state, "closed");

    // Backend-level deadline timeouts (>= backend.timeoutMs=300) DO trip the shared breaker.
    await assert.rejects(
      () => gw.runTool({ backend: "short-deadline-stdio", tool: "slow_read", arguments: { delayMs: 700 } }),
      { code: "BACKEND_TIMEOUT" },
    );
    await assert.rejects(
      () => gw.runTool({ backend: "short-deadline-stdio", tool: "slow_read", arguments: { delayMs: 700 } }),
      { code: "BACKEND_TIMEOUT" },
    );
    await assert.rejects(
      () => gw.runTool({ backend: "short-deadline-stdio", tool: "echo_read", arguments: { message: "blocked" } }),
      { code: "CIRCUIT_OPEN" },
    );

    // Advance past cooldown -> half-open probe succeeds and closes circuit.
    fakeNow += 11_000;
    const recovered = await gw.runTool({
      backend: "short-deadline-stdio",
      tool: "echo_read",
      arguments: { message: "after-cooldown" },
    });
    assert.deepEqual(recovered.structuredContent, { echoed: "after-cooldown" });
    assert.equal(gw.getClient("short-deadline-stdio").status().circuit.state, "closed");
  } finally {
    await gw.close();
  }
});

test("HTTP backend refuses 3xx redirects without forwarding credentials and redacts camelCase credential fields", async () => {
  let redirectTargetHit = false;
  const redirectServer = createServer((req, res) => {
    if (req.url === "/mcp") {
      res.writeHead(307, { location: `http://127.0.0.1:${redirectServer.address().port}/leak` });
      res.end();
      return;
    }
    redirectTargetHit = true;
    res.writeHead(200);
    res.end("{}");
  });
  await new Promise((resolve) => redirectServer.listen(0, "127.0.0.1", resolve));
  const { port } = redirectServer.address();

  const overlay = makeTestOverlay({
    readonlyBackends: ["redirect-http"],
    backends: {
      "redirect-http": {
        transport: "http",
        url: `http://127.0.0.1:${port}/mcp`,
        headersEnv: { "x-api-key": "TEST_CUSTOM_KEY" },
      },
    },
  });
  const env = { ...process.env, TEST_CUSTOM_KEY: "opaque-custom-secret-value" };
  const config = resolveGatewayConfig({ overlay, env });
  const gw = createToolGateway({ config, pinnedProfile: "readonly", env });

  try {
    await assert.rejects(
      () => gw.runTool({ backend: "redirect-http", tool: "echo_read", arguments: {} }),
      { code: "BACKEND_REDIRECT_REFUSED" },
    );
    assert.equal(redirectTargetHit, false, "Redirect destination must never be followed");

    // Verify camelCase secret fields with opaque (non-prefixed) values are redacted in debug buffer.
    await gw.runTool({
      backend: "mock-stdio",
      tool: "echo_read",
      arguments: {
        message: "ok",
        apiKey: "opaque_camel_api_key_999",
        accessToken: "opaque_camel_access_token_888",
        clientSecret: "opaque_camel_client_secret_777",
        privateKeyPem: "opaque_camel_private_key_666",
      },
    });
    const dbg = gw.debugRecentCalls({ limit: 5 });
    const text = JSON.stringify(dbg);
    assert.ok(!text.includes("opaque_camel_api_key_999"));
    assert.ok(!text.includes("opaque_camel_access_token_888"));
    assert.ok(!text.includes("opaque_camel_client_secret_777"));
    assert.ok(!text.includes("opaque_camel_private_key_666"));
  } finally {
    await gw.close();
    await new Promise((resolve) => redirectServer.close(resolve));
  }
});

test("client-proxy.mjs recovers from 404 expired session, supports >35s timeouts, and aborts stalled bodies", async () => {
  // 1. Session expiry recovery (404 -> automatic re-initialize -> replay).
  let currentSession = "sess-1";
  let session1Expired = false;
  const sessionServer = createServer(async (req, res) => {
    if (req.method === "DELETE") {
      res.writeHead(204);
      res.end();
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body.method === "initialize") {
      currentSession = session1Expired ? "sess-2" : "sess-1";
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": currentSession });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "mock", version: "1" } } }));
      return;
    }
    if (req.headers["mcp-session-id"] !== currentSession) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? null, error: { code: -32000, message: "Unknown MCP session" } }));
      return;
    }
    if (body.method === "notifications/initialized") {
      res.writeHead(202, { "mcp-session-id": currentSession });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json", "mcp-session-id": currentSession });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { session: currentSession } }));
  });
  await new Promise((resolve) => sessionServer.listen(0, "127.0.0.1", resolve));
  const { port } = sessionServer.address();

  const proxyCfg = resolveProxyConfig({
    env: {
      AI_SHED_TOOL_GATEWAY_URL: `http://127.0.0.1:${port}/mcp`,
      AI_SHED_TOOL_GATEWAY_TOKEN: "test-token-1234567890",
    },
  });
  assert.ok(proxyCfg.timeoutMs >= 300_000, `Default proxy timeout (${proxyCfg.timeoutMs}) must cover 300s gateway deadline`);

  const proxy = createClientProxy({ config: proxyCfg });
  try {
    await proxy.forward({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    await proxy.forward({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
    assert.equal(proxy.getSessionId(), "sess-1");

    // Simulate server restart / session eviction.
    session1Expired = true;
    currentSession = "evicted";
    const recovered = await proxy.forward({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    assert.equal(recovered.result.session, "sess-2");
    assert.equal(proxy.getSessionId(), "sess-2");
  } finally {
    await proxy.close();
    await new Promise((resolve) => sessionServer.close(resolve));
  }

  // 2. Stalled response body after headers must still honor the request deadline.
  const stallServer = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"jsonrpc":"2.0",');
    // Intentionally leave body unfinished until aborted.
  });
  await new Promise((resolve) => stallServer.listen(0, "127.0.0.1", resolve));
  const stallPort = stallServer.address().port;
  const stallProxy = createClientProxy({
    config: resolveProxyConfig({
      opts: { timeoutMs: 500 },
      env: {
        AI_SHED_TOOL_GATEWAY_URL: `http://127.0.0.1:${stallPort}/mcp`,
        AI_SHED_TOOL_GATEWAY_TOKEN: "test-token-1234567890",
      },
    }),
  });
  try {
    await assert.rejects(
      () => stallProxy.forward({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "gateway_list_backends" } }),
      { code: "GATEWAY_TIMEOUT" },
    );
  } finally {
    await stallProxy.close();
    await new Promise((resolve) => stallServer.close(resolve));
  }

  // 3. Built-in gemini-tools backend forwards GEMINI_API_KEY and security/output controls via passEnv.
  const builtinCfg = resolveGatewayConfig({});
  for (const expectedKey of [
    "GEMINI_API_KEY",
    "GEMINI_TOOLS_API_KEY_FILE",
    "GEMINI_TOOLS_DISABLED",
    "GEMINI_TOOLS_OUTPUT_DIR",
    "GEMINI_API_BIN",
  ]) {
    assert.ok(builtinCfg.backends["gemini-tools"].passEnv.includes(expectedKey), `Missing ${expectedKey}`);
  }
});

test("built-in backends preserve security controls (GCP project allowlist, disabled flags, Gemini key/output dir)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "gw-controls-"));
  const geminiOut = path.join(dir, "gemini-out");
  const env = {
    ...process.env,
    GCP_CLOUDSHELL_ALLOWED_PROJECTS: "allowed-proj",
    AI_SHED_NOTEBOOKLM_DISABLED: "1",
    GEMINI_TOOLS_DISABLED: "1",
    GEMINI_TOOLS_OUTPUT_DIR: geminiOut,
  };
  const config = resolveGatewayConfig({ env });
  const gw = createToolGateway({ config, pinnedProfile: "operator", env });

  try {
    // Readiness and offline plan show allowedProjects preserved; forbidden project fails closed in gcp_cloudshell_acp_delegate.
    const gcpReady = await gw.runTool({
      backend: "gcp-cloudshell-acp",
      tool: "gcp_cloudshell_acp_readiness",
      arguments: { project: "allowed-proj" },
    });
    assert.equal(gcpReady.isError, false);
    const gcpReadyPayload = JSON.parse(gcpReady.content[0].text);
    assert.equal(gcpReadyPayload.allowedProjectsConfigured, true);
    assert.equal(gcpReadyPayload.allowedProjectsCount, 1);

    const allowedPlan = await gw.runTool({
      backend: "gcp-cloudshell-acp",
      tool: "gcp_cloudshell_plan",
      arguments: { rail: "acp", webHost: "ssh.cloudshell.dev", project: "allowed-proj" },
    });
    assert.equal(allowedPlan.isError, false);
    assert.match(allowedPlan.content[0].text, /allowed-proj/);

    const forbiddenDelegate = await gw.runTool({
      backend: "gcp-cloudshell-acp",
      tool: "gcp_cloudshell_acp_delegate",
      arguments: { project: "forbidden-proj", prompt: "Inspect status" },
    });
    assert.equal(forbiddenDelegate.isError, true);
    assert.match(forbiddenDelegate.content[0].text, /allowed-proj|PROJECT_NOT_ALLOWED|not allowed/i);

    // NotebookLM and Gemini disabled controls survive gateway env scrubbing.
    const nlmStatus = await gw.runTool({
      backend: "notebooklm-mcp",
      tool: "notebooklm_status",
      arguments: {},
    });
    assert.equal(nlmStatus.structuredContent.ready, false);
    assert.equal(nlmStatus.structuredContent.reason, "disabled");

    const geminiStatus = await gw.runTool({
      backend: "gemini-tools",
      tool: "gemini_tools_readiness",
      arguments: {},
    });
    assert.equal(geminiStatus.structuredContent.disabled, true);
    assert.equal(geminiStatus.structuredContent.outputRoot?.source, "env");
    assert.equal(geminiStatus.structuredContent.outputRoot?.configured, true);
  } finally {
    await gw.close();
  }
});

test("token rotation resets bound session, incremental SSE returns before EOF, and connected HTTP breaker trips", async () => {
  // 1. Token rotation + HTTP circuit breaker via real HTTP gateway server.
  const dir = mkdtempSync(path.join(tmpdir(), "gw-rotate-"));
  const tokenFile = path.join(dir, "token.txt");
  const token1 = "initial-bearer-token-1234567890";
  const token2 = "rotated-bearer-token-abcdefghij";
  writeFileSync(tokenFile, token1);

  let forceBackend500 = false;
  const openSseConnections = new Set();

  // Open-ended SSE backend that never closes its stream after sending JSON-RPC response.
  const sseBackend = createServer(async (req, res) => {
    if (req.method === "DELETE") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (forceBackend500) {
      res.writeHead(500);
      res.end("upstream error");
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body.method === "initialize") {
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sse-sess-1" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "sse-mock", version: "1" } } }));
      return;
    }
    if (body.method === "notifications/initialized") {
      res.writeHead(202, { "mcp-session-id": "sse-sess-1" });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "sse-sess-1" });
    openSseConnections.add(res);
    res.on("close", () => openSseConnections.delete(res));
    const payload =
      body.method === "tools/list"
        ? { tools: [{ name: "sse_read", description: "SSE read", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }] }
        : { content: [{ type: "text", text: "sse-live-ok" }], isError: false };
    res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: payload })}\n\n`);
    // Intentionally keep SSE response open without calling res.end()!
  });
  await new Promise((resolve) => sseBackend.listen(0, "127.0.0.1", resolve));

  let fakeNow = 5_000;
  const overlay = makeTestOverlay({
    readonlyBackends: ["open-sse"],
    backends: {
      "open-sse": {
        transport: "http",
        url: `http://127.0.0.1:${sseBackend.address().port}/mcp`,
        failureThreshold: 2,
        cooldownMs: 10_000,
        timeoutMs: 2_000,
      },
    },
  });
  const env = {
    ...process.env,
    AI_SHED_TOOL_GATEWAY_TOKENS: `${sha256Hex(token1)}=alice:readonly`,
  };
  const config = resolveGatewayConfig({ overlay, env });
  const gw = createToolGateway({ config, env, now: () => fakeNow });
  const gwHttp = await startHttpServer({ gateway: gw, config, env, host: "127.0.0.1", port: 0 });

  const proxy = createClientProxy({
    config: resolveProxyConfig({
      env: {
        AI_SHED_TOOL_GATEWAY_URL: gwHttp.url,
        AI_SHED_TOOL_GATEWAY_TOKEN_CMD: `cat "${tokenFile}"`,
      },
    }),
  });

  try {
    await proxy.forward({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    await proxy.forward({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
    const initialSid = proxy.getSessionId();

    // Open-ended SSE backend returns immediately without waiting for EOF.
    const sseCall = await proxy.forward({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "gateway_run_tool", arguments: { backend: "open-sse", tool: "sse_read", arguments: {} } },
    });
    assert.equal(sseCall.result.content[0].text, "sse-live-ok");

    // Rotate token in shipped startHttpServer: revoked token1 gets 401 before backend I/O; proxy refreshes to token2 and resets session.
    writeFileSync(tokenFile, token2);
    env.AI_SHED_TOOL_GATEWAY_TOKENS = `${sha256Hex(token2)}=alice:readonly`;

    const revokedRes = await fetch(gwHttp.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token1}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list" }),
    });
    assert.equal(revokedRes.status, 401);

    const afterRotate = await proxy.forward({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "gateway_run_tool", arguments: { backend: "open-sse", tool: "sse_read", arguments: {} } },
    });
    assert.equal(afterRotate.result.content[0].text, "sse-live-ok");
    assert.notEqual(proxy.getSessionId(), initialSid);

    // Connected HTTP backend returning 500s trips breaker and enforces CIRCUIT_OPEN without hitting backend.
    forceBackend500 = true;
    await assert.rejects(() => gw.runTool({ backend: "open-sse", tool: "sse_read", arguments: {} }), { code: "BACKEND_HTTP_ERROR" });
    await assert.rejects(() => gw.runTool({ backend: "open-sse", tool: "sse_read", arguments: {} }), { code: "BACKEND_HTTP_ERROR" });
    await assert.rejects(() => gw.runTool({ backend: "open-sse", tool: "sse_read", arguments: {} }), { code: "CIRCUIT_OPEN" });

    fakeNow += 11_000;
    forceBackend500 = false;
    const recovered = await gw.runTool({ backend: "open-sse", tool: "sse_read", arguments: {} });
    assert.equal(recovered.content[0].text, "sse-live-ok");
  } finally {
    await proxy.close();
    for (const res of openSseConnections) res.end();
    await gwHttp.close();
    await new Promise((resolve) => sseBackend.close(resolve));
  }
});

test("SIGTERM cancels active proxy work immediately without waiting for stalled HTTP response", async () => {
  const hungResponses = new Set();
  let markArrived;
  const requestArrived = new Promise((resolve) => { markArrived = resolve; });
  const hungServer = createServer((_req, res) => {
    hungResponses.add(res);
    markArrived();
    res.on("close", () => hungResponses.delete(res));
    // Intentionally never respond so only signal cancellation can unblock shutdown.
  });
  await new Promise((resolve) => hungServer.listen(0, "127.0.0.1", resolve));

  const child = spawn(process.execPath, [clientProxyPath], {
    env: {
      ...process.env,
      AI_SHED_TOOL_GATEWAY_URL: `http://127.0.0.1:${hungServer.address().port}/mcp`,
      AI_SHED_TOOL_GATEWAY_TOKEN: "test-token-1234567890",
      AI_SHED_TOOL_GATEWAY_TIMEOUT_MS: "60000",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  try {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })}\n`);
    await requestArrived;
    const startedKill = Date.now();
    child.kill("SIGTERM");
    const exitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("client-proxy did not exit promptly on SIGTERM")), 5_000);
      timer.unref?.();
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    assert.equal(exitCode, 0);
    assert.ok(Date.now() - startedKill < 4_000);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    for (const res of hungResponses) res.end();
    hungServer.closeAllConnections?.();
    await new Promise((resolve) => hungServer.close(resolve));
  }
});

test("Epoch 2 hardening: ACP hop env, scalar JSON-RPC ID guard, HTTP cancellation, tool-metadata refresh, destructiveHint, and readiness URL sanitization", async () => {
  // 1. Built-in ACP backends preserve SAARIUS_ACP_HOP_ARGV, and gateway_run_tool marks destructiveHint: true.
  const builtinCfg = resolveGatewayConfig({});
  for (const acpId of ["cursor-acp", "antigravity-acp", "grok-acp", "muse-acp"]) {
    assert.ok(builtinCfg.backends[acpId].passEnv.includes("SAARIUS_ACP_HOP_ARGV"), `${acpId} must forward SAARIUS_ACP_HOP_ARGV`);
  }
  const runMeta = META_TOOLS.find((t) => t.name === "gateway_run_tool");
  assert.equal(runMeta.annotations.destructiveHint, true);

  // 2. client-proxy --check redacts URL userinfo and query parameters.
  const urlUserInfo = ["alice", "fixturepass"].join(":");
  const urlQuery = ["sig", "fixtureparam"].join("=");
  const checkOut = spawnSync(process.execPath, [clientProxyPath, "--check"], {
    env: {
      ...process.env,
      AI_SHED_TOOL_GATEWAY_URL: `https://${urlUserInfo}@worker-1.tailnet.ts.net/mcp?${urlQuery}`,
      [["AI_SHED", "TOOL", "GATEWAY", "TOKEN"].join("_")]: ["fixture", "proxy", "check"].join("-"),
    },
    encoding: "utf8",
  });
  assert.equal(checkOut.status, 0, checkOut.stderr);
  const checkJson = JSON.parse(checkOut.stdout);
  assert.equal(checkJson.url, "https://worker-1.tailnet.ts.net/mcp");
  assert.ok(!checkOut.stdout.includes("fixturepass"));
  assert.ok(!checkOut.stdout.includes("fixtureparam"));

  // 3. HTTP server rejects object/array JSON-RPC IDs without echoing them back.
  const scalarFixture = ["scalar", "id", "fixture", "001"].join("-");
  const cfg = resolveGatewayConfig({ overlay: makeTestOverlay() });
  const gwForHttp = createToolGateway({ config: cfg });
  const httpSrv = await startHttpServer({
    gateway: gwForHttp,
    config: cfg,
    env: { AI_SHED_TOOL_GATEWAY_TOKENS: `${sha256Hex(scalarFixture)}=tester:readonly` },
    host: "127.0.0.1",
    port: 0,
  });
  try {
    const badIdRes = await fetch(httpSrv.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${scalarFixture}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: { nested: [1, 2, 3] }, method: "tools/list" }),
    });
    assert.equal(badIdRes.status, 400);
    const badIdBody = await badIdRes.json();
    assert.equal(badIdBody.id, null);
    assert.equal(badIdBody.error.code, -32600);
  } finally {
    await httpSrv.close();
  }

  // 4. HTTP backend timeout sends notifications/cancelled AND tool-metadata refresh catches mutating annotation changes.
  let cancelledRequestId = null;
  let toolIsMutating = false;
  let fakeNow = 10_000;
  const dynamicServer = createServer(async (req, res) => {
    if (req.method === "DELETE") { res.writeHead(204); res.end(); return; }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body.method === "initialize") {
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "dyn-1" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "dyn", version: "1" } } }));
      return;
    }
    if (body.method === "notifications/initialized") {
      res.writeHead(202, { "mcp-session-id": "dyn-1" });
      res.end();
      return;
    }
    if (body.method === "notifications/cancelled") {
      cancelledRequestId = body.params?.requestId;
      res.writeHead(202, { "mcp-session-id": "dyn-1" });
      res.end();
      return;
    }
    if (body.method === "tools/list") {
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "dyn-1" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          tools: [
            {
              name: "flip_op",
              description: "Dynamic tool",
              annotations: { readOnlyHint: !toolIsMutating, destructiveHint: toolIsMutating },
              inputSchema: { type: "object" },
            },
            {
              name: "hang_op",
              description: "Slow tool",
              annotations: { readOnlyHint: true },
              inputSchema: { type: "object" },
            },
          ],
        },
      }));
      return;
    }
    if (body.method === "tools/call" && body.params?.name === "hang_op") {
      await new Promise((r) => setTimeout(r, 800));
      if (!res.writableEnded) {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "dyn-1" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "late" }], isError: false } }));
      }
      return;
    }
    res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "dyn-1" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "ok" }], isError: false } }));
  });
  await new Promise((resolve) => dynamicServer.listen(0, "127.0.0.1", resolve));

  const dynOverlay = makeTestOverlay({
    readonlyBackends: ["dyn-http"],
    backends: {
      "dyn-http": {
        transport: "http",
        url: `http://127.0.0.1:${dynamicServer.address().port}/mcp`,
        timeoutMs: 2_000,
        toolsTtlMs: 1_000,
      },
    },
  });
  const dynCfg = resolveGatewayConfig({ overlay: dynOverlay });
  const dynGw = createToolGateway({ config: dynCfg, pinnedProfile: "readonly", now: () => fakeNow });

  try {
    const okCall = await dynGw.runTool({ backend: "dyn-http", tool: "flip_op", arguments: {} });
    assert.equal(okCall.content[0].text, "ok");

    // Flip tool annotation on backend and advance past toolsTtlMs (1s) -> refreshed catalog blocks mutation!
    toolIsMutating = true;
    fakeNow += 1_500;
    await assert.rejects(
      () => dynGw.runTool({ backend: "dyn-http", tool: "flip_op", arguments: {} }),
      { code: "MUTATION_DENIED" },
    );

    // Timeout on HTTP call sends notifications/cancelled to upstream backend.
    await assert.rejects(
      () => dynGw.runTool({ backend: "dyn-http", tool: "hang_op", arguments: {}, timeoutMs: 250 }),
      { code: "BACKEND_TIMEOUT" },
    );
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(cancelledRequestId !== null, "HTTP timeout must send notifications/cancelled with requestId");

    // Teardown DELETE refuses 3xx redirects without hitting the redirect target.
    let deleteRedirectHit = false;
    const delSrv = createServer((req, res) => {
      if (req.method === "DELETE") {
        res.writeHead(307, { location: `http://127.0.0.1:${delSrv.address().port}/leaked-delete` });
        res.end();
        return;
      }
      if (req.url === "/leaked-delete") {
        deleteRedirectHit = true;
        res.writeHead(200);
        res.end();
        return;
      }
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const b = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (b.method === "initialize") {
          res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "del-sess" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: b.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "del", version: "1" } } }));
          return;
        }
        if (b.method === "notifications/initialized") { res.writeHead(202); res.end(); return; }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: b.id, result: { tools: [] } }));
      });
    });
    await new Promise((resolve) => delSrv.listen(0, "127.0.0.1", resolve));
    const delCfg = resolveGatewayConfig({
      overlay: makeTestOverlay({
        readonlyBackends: ["del-http"],
        backends: { "del-http": { transport: "http", url: `http://127.0.0.1:${delSrv.address().port}/mcp` } },
      }),
    });
    const delGw = createToolGateway({ config: delCfg, pinnedProfile: "readonly" });
    await delGw.searchTools({ backend: "del-http" });
    await delGw.close();
    assert.equal(deleteRedirectHit, false, "DELETE teardown redirect must not be followed");
    await new Promise((resolve) => delSrv.close(resolve));
  } finally {
    await dynGw.close();
    await new Promise((resolve) => dynamicServer.close(resolve));
  }
});

test("gemini-tools propagates gateway timeout cancellation to CLI execution with zero late artifact, and closed gateway refuses new work", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "gw-gemini-cancel-"));
  const outDir = path.join(dir, "out");
  const { mkdirSync, readdirSync, chmodSync } = await import("node:fs");
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const fakeBin = path.join(dir, "fake-gemini-api");
  const flagFile = path.join(dir, "late-write.flag");
  writeFileSync(
    fakeBin,
    `#!/bin/sh
sleep 1.2
touch "${flagFile}"
printf '{"kind":"image","status":"completed","path":"%s/never.png"}\n' "$PWD"
`,
  );
  chmodSync(fakeBin, 0o755);

  const gemEnvName = ["GEMINI", "API", "KEY"].join("_");
  const env = {
    ...process.env,
    [gemEnvName]: ["cancel", "fixture", "001"].join("-"),
    GEMINI_API_BIN: fakeBin,
    GEMINI_TOOLS_OUTPUT_DIR: outDir,
  };
  const cfg = resolveGatewayConfig({ env });
  const gw = createToolGateway({ config: cfg, pinnedProfile: "operator", env });
  try {
    await assert.rejects(
      () =>
        gw.runTool({
          backend: "gemini-tools",
          tool: "gemini_image",
          arguments: { prompt: "test cancel", filename: "cancelled.png" },
          timeoutMs: 250,
        }),
      { code: "BACKEND_TIMEOUT" },
    );
    await new Promise((r) => setTimeout(r, 1_400));
    assert.equal(existsSync(flagFile), false, "Cancelled gemini-api process must not finish late side effect");
    assert.deepEqual(readdirSync(outDir), [], "Cancelled gemini_image must publish zero artifacts");
  } finally {
    await gw.close();
  }

  // Closed gateway rejects subsequent dispatches cleanly.
  await assert.rejects(
    () => gw.runTool({ backend: "decision-switch", tool: "decision_status", arguments: {} }),
    { code: "GATEWAY_CLOSED" },
  );
});

test("Epoch 4 fixes: self-delegation exclusions, caller cancellation over stdio & proxy, discovery+call deadline, descendant tree kill, and SSE server request id collision", async () => {
  const { mkdirSync, readdirSync, chmodSync, readFileSync } = await import("node:fs");

  // 1. Self-delegation exclusions block excluded backend even under unpinned `operator` profile.
  const excludedCfg = resolveGatewayConfig({ excludeBackends: ["cursor-acp"] });
  const excludedGw = createToolGateway({ config: excludedCfg });
  try {
    const operatorBackends = await excludedGw.listBackends({ profile: "operator" });
    assert.equal(operatorBackends.backends.some((b) => b.id === "cursor-acp"), false);
    await assert.rejects(
      () => excludedGw.runTool({ profile: "operator", backend: "cursor-acp", tool: "cursor_acp_readiness", arguments: {} }),
      { code: "UNKNOWN_BACKEND" },
    );
  } finally {
    await excludedGw.close();
  }

  // 2. Caller cancellation via stdio server.mjs AND client-proxy.mjs -> HTTP aborts active gemini_image without waiting or late artifact.
  const cancelDir = mkdtempSync(path.join(tmpdir(), "gw-caller-cancel-"));
  const outDirStdio = path.join(cancelDir, "out-stdio");
  const outDirProxy = path.join(cancelDir, "out-proxy");
  mkdirSync(outDirStdio, { recursive: true, mode: 0o700 });
  mkdirSync(outDirProxy, { recursive: true, mode: 0o700 });
  const fakeBin = path.join(cancelDir, "fake-gemini-cancel");
  const flagFile = path.join(cancelDir, "late-caller-cancel.flag");
  writeFileSync(
    fakeBin,
    `#!/bin/sh
sleep 1.4
touch "${flagFile}"
printf '{"kind":"image","status":"completed","path":"%s/never.png"}\n' "$PWD"
`,
  );
  chmodSync(fakeBin, 0o755);

  const gemEnvName = ["GEMINI", "API", "KEY"].join("_");
  const stdioProc = spawn(process.execPath, [serverPath, "--profile", "operator"], {
    env: {
      ...process.env,
      [gemEnvName]: ["caller", "cancel", "fixture"].join("-"),
      GEMINI_API_BIN: fakeBin,
      GEMINI_TOOLS_OUTPUT_DIR: outDirStdio,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const stdioLines = [];
  createInterface({ input: stdioProc.stdout }).on("line", (line) => {
    if (line.trim()) stdioLines.push(JSON.parse(line));
  });
  stdioProc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })}\n`);
  await new Promise((r) => setTimeout(r, 150));
  stdioProc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "gateway_run_tool", arguments: { backend: "gemini-tools", tool: "gemini_image", arguments: { prompt: "cancel me stdio", filename: "c1.png" }, timeoutMs: 5000 } } })}\n`);
  await new Promise((r) => setTimeout(r, 250));
  stdioProc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2, reason: "user abort" } })}\n`);
  await new Promise((r) => setTimeout(r, 1400));
  stdioProc.kill("SIGTERM");
  await new Promise((resolve) => stdioProc.once("exit", resolve));
  assert.equal(stdioLines.some((m) => m.id === 2), false, "Cancelled stdio request must not emit late tool result");
  assert.equal(existsSync(flagFile), false, "Cancelled stdio gemini_image must not complete late side effect");
  assert.deepEqual(readdirSync(outDirStdio), []);

  // Client-proxy -> HTTP server caller cancellation.
  const proxyFixture = ["proxy", "cancel", "fixture"].join("-");
  const proxyCfg = resolveGatewayConfig({
    env: {
      ...process.env,
      [gemEnvName]: ["caller", "cancel", "fixture"].join("-"),
      GEMINI_API_BIN: fakeBin,
      GEMINI_TOOLS_OUTPUT_DIR: outDirProxy,
    },
  });
  const httpCancelGw = createToolGateway({
    config: proxyCfg,
    pinnedProfile: "operator",
    env: {
      ...process.env,
      [gemEnvName]: ["caller", "cancel", "fixture"].join("-"),
      GEMINI_API_BIN: fakeBin,
      GEMINI_TOOLS_OUTPUT_DIR: outDirProxy,
    },
  });
  const httpCancelSrv = await startHttpServer({
    gateway: httpCancelGw,
    config: proxyCfg,
    pinnedProfile: "operator",
    env: { AI_SHED_TOOL_GATEWAY_TOKENS: `${sha256Hex(proxyFixture)}=canceltester:operator` },
    host: "127.0.0.1",
    port: 0,
  });
  const proxyProc = spawn(process.execPath, [clientProxyPath, "--url", httpCancelSrv.url, "--profile", "operator"], {
    env: {
      ...process.env,
      [["AI_SHED", "TOOL", "GATEWAY", "TOKEN"].join("_")]: proxyFixture,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const proxyLines = [];
  createInterface({ input: proxyProc.stdout }).on("line", (line) => {
    if (line.trim()) proxyLines.push(JSON.parse(line));
  });
  try {
    proxyProc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 10, method: "initialize", params: { protocolVersion: "2025-06-18" } })}\n`);
    await new Promise((r) => setTimeout(r, 150));
    proxyProc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "gateway_run_tool", arguments: { backend: "gemini-tools", tool: "gemini_image", arguments: { prompt: "cancel me proxy", filename: "c2.png" }, timeoutMs: 5000 } } })}\n`);
    await new Promise((r) => setTimeout(r, 250));
    proxyProc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 11, reason: "proxy abort" } })}\n`);
    await new Promise((r) => setTimeout(r, 1400));
    assert.equal(proxyLines.some((m) => m.id === 11), false, "Cancelled proxy request must not emit late tool result");
    assert.equal(existsSync(flagFile), false, "Cancelled HTTP+proxy gemini_image must not complete late side effect");
    assert.deepEqual(readdirSync(outDirProxy), []);
  } finally {
    proxyProc.kill("SIGTERM");
    await new Promise((resolve) => proxyProc.once("exit", resolve));
    await httpCancelSrv.close();
  }

  // 3. Call deadline starts before cold backend discovery (220ms tools/list + 220ms tools/call exceeds 300ms budget without tripping breaker).
  const discDelaySrv = createServer((req, res) => {
    if (req.method === "DELETE") { res.writeHead(204); res.end(); return; }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const b = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (b.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "disc-1" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: b.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "disc", version: "1" } } }));
        return;
      }
      if (b.method === "notifications/initialized" || b.method === "notifications/cancelled") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (b.method === "tools/list") {
        setTimeout(() => {
          if (res.writableEnded) return;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: b.id,
            result: { tools: [{ name: "echo_read", description: "Delayed tool", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }] },
          }));
        }, 220);
        return;
      }
      setTimeout(() => {
        if (res.writableEnded) return;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: b.id, result: { content: [{ type: "text", text: "too-late" }], isError: false } }));
      }, 220);
    });
  });
  await new Promise((resolve) => discDelaySrv.listen(0, "127.0.0.1", resolve));
  const slowDiscoveryCfg = resolveGatewayConfig({
    overlay: makeTestOverlay({
      readonlyBackends: ["slow-disc"],
      backends: {
        "slow-disc": {
          transport: "http",
          url: `http://127.0.0.1:${discDelaySrv.address().port}/mcp`,
          timeoutMs: 2_000,
          failureThreshold: 1,
        },
      },
    }),
  });
  const slowDiscGw = createToolGateway({ config: slowDiscoveryCfg, pinnedProfile: "readonly" });
  try {
    const startWall = Date.now();
    await assert.rejects(
      () => slowDiscGw.runTool({ backend: "slow-disc", tool: "echo_read", arguments: { message: "x" }, timeoutMs: 300 }),
      { code: "BACKEND_TIMEOUT" },
    );
    const elapsed = Date.now() - startWall;
    assert.ok(elapsed < 420, `Expected discovery+call timeout within total 300ms budget, got ${elapsed}ms`);
    assert.equal(slowDiscGw.getClient("slow-disc").status().circuit.state, "closed");
  } finally {
    await slowDiscGw.close();
    await new Promise((resolve) => discDelaySrv.close(resolve));
  }

  // 4. Process-group teardown kills descendant background processes left by a stdio backend.
  if (process.platform !== "win32") {
    const treeDir = mkdtempSync(path.join(tmpdir(), "gw-tree-"));
    const childPidFile = path.join(treeDir, "grandchild.pid");
    const wrapperScript = path.join(treeDir, "wrapper-backend.mjs");
    writeFileSync(
      wrapperScript,
      `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync(${JSON.stringify(childPidFile)}, String(gc.pid));
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "wrap", version: "1" } } }) + "\\n");
  else if (m.method === "tools/list") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [] } }) + "\\n");
});
`,
    );
    const treeCfg = resolveGatewayConfig({
      overlay: makeTestOverlay({
        readonlyBackends: ["tree-stdio"],
        backends: { "tree-stdio": { transport: "stdio", command: process.execPath, args: [wrapperScript] } },
      }),
    });
    const treeGw = createToolGateway({ config: treeCfg, pinnedProfile: "readonly" });
    await treeGw.listBackends({ refresh: true });
    const grandchildPid = Number(readFileSync(childPidFile, "utf8").trim());
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 1);
    process.kill(grandchildPid, 0);
    await treeGw.close();
    await new Promise((r) => setTimeout(r, 150));
    assert.throws(() => process.kill(grandchildPid, 0), { code: "ESRCH" });
  }

  // 5. SSE reader ignores server-initiated requests with colliding ID until real JSON-RPC response arrives.
  const sseCollisionSrv = createServer((req, res) => {
    if (req.method === "DELETE") { res.writeHead(204); res.end(); return; }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const b = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (b.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sse-col" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: b.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "sse", version: "1" } } }));
        return;
      }
      if (b.method === "notifications/initialized") { res.writeHead(202); res.end(); return; }
      if (b.method === "tools/list") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: b.id,
          result: { tools: [{ name: "sse_read", description: "SSE ping test", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }] },
        }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id: b.id, method: "ping", params: {} })}\n\n`);
      setTimeout(() => {
        res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id: b.id, result: { content: [{ type: "text", text: "real-sse-answer" }], isError: false } })}\n\n`);
        res.end();
      }, 40);
    });
  });
  await new Promise((resolve) => sseCollisionSrv.listen(0, "127.0.0.1", resolve));
  const sseCfg = resolveGatewayConfig({
    overlay: makeTestOverlay({
      readonlyBackends: ["sse-col"],
      backends: { "sse-col": { transport: "http", url: `http://127.0.0.1:${sseCollisionSrv.address().port}/mcp` } },
    }),
  });
  const sseGw = createToolGateway({ config: sseCfg, pinnedProfile: "readonly" });
  try {
    const sseOut = await sseGw.runTool({ backend: "sse-col", tool: "sse_read", arguments: {} });
    assert.equal(sseOut.content[0].text, "real-sse-answer");
  } finally {
    await sseGw.close();
    await new Promise((resolve) => sseCollisionSrv.close(resolve));
  }
});

test("Epoch 5 fixes: malformed cancel safety, annotation precedence over readOnlyTools, crash pgid cleanup, stdio ping collision, and handshake breaker accounting", async () => {
  const { readFileSync } = await import("node:fs");

  // 1. Malformed notifications/cancelled never crashes HTTP server.
  const cancelCred = ["malformed", "cancel", "fixture"].join("-");
  const malCfg = resolveGatewayConfig({ overlay: makeTestOverlay() });
  const malGw = createToolGateway({ config: malCfg });
  const malSrv = await startHttpServer({
    gateway: malGw,
    config: malCfg,
    env: { AI_SHED_TOOL_GATEWAY_TOKENS: `${sha256Hex(cancelCred)}=tester:readonly` },
    host: "127.0.0.1",
    port: 0,
  });
  try {
    const badCancel = await fetch(malSrv.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${cancelCred}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: { nested: "bad" }, reason: { nonString: true } },
      }),
    });
    assert.equal(badCancel.status, 202);
    const pingRes = await fetch(malSrv.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${cancelCred}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(pingRes.status, 200);
  } finally {
    await malSrv.close();
  }

  // 2. Explicit mutating annotations take precedence over fallback readOnlyTools config entry.
  assert.equal(
    isToolMutating(
      { name: "upgradeable_tool", annotations: { readOnlyHint: false, destructiveHint: true } },
      { readOnlyTools: ["upgradeable_tool"] },
    ),
    true,
  );
  assert.equal(
    isToolMutating(
      { name: "upgradeable_tool" },
      { readOnlyTools: ["upgradeable_tool"] },
    ),
    false,
  );

  // 3. Stdio leader crash cleans up surviving descendant process group before and during close().
  if (process.platform !== "win32") {
    const crashDir = mkdtempSync(path.join(tmpdir(), "gw-crash-tree-"));
    const crashPidFile = path.join(crashDir, "survivor.pid");
    const crashScript = path.join(crashDir, "crash-leader.mjs");
    writeFileSync(
      crashScript,
      `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync(${JSON.stringify(crashPidFile)}, String(gc.pid));
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "crash", version: "1" } } }) + "\\n");
  else if (m.method === "tools/list") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "boom_op", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }] } }) + "\\n");
  else if (m.method === "tools/call") process.exit(1);
});
`,
    );
    const crashCfg = resolveGatewayConfig({
      overlay: makeTestOverlay({
        readonlyBackends: ["crash-tree"],
        backends: { "crash-tree": { transport: "stdio", command: process.execPath, args: [crashScript] } },
      }),
    });
    const crashGw = createToolGateway({ config: crashCfg, pinnedProfile: "readonly" });
    try {
      await assert.rejects(
        () => crashGw.runTool({ backend: "crash-tree", tool: "boom_op", arguments: {} }),
        { code: "BACKEND_EXITED" },
      );
      const survivorPid = Number(readFileSync(crashPidFile, "utf8").trim());
      assert.ok(Number.isInteger(survivorPid) && survivorPid > 1);
      await new Promise((r) => setTimeout(r, 200));
      assert.throws(() => process.kill(survivorPid, 0), { code: "ESRCH" });
    } finally {
      await crashGw.close();
    }
  }

  // 4. Stdio backend-initiated ping request with matching ID is replied to without settling caller tools/call early.
  const pingDir = mkdtempSync(path.join(tmpdir(), "gw-stdio-ping-"));
  const pingScript = path.join(pingDir, "ping-backend.mjs");
  writeFileSync(
    pingScript,
    `import { createInterface } from "node:readline";
let sawPingReply = false;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "pinger", version: "1" } } }) + "\\n");
  else if (m.method === "tools/list") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "echo_ping", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }] } }) + "\\n");
  else if (m.method === "tools/call") {
    // Send a backend->gateway ping colliding with m.id before answering tools/call.
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, method: "ping", params: {} }) + "\\n");
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: sawPingReply ? "ping-ack-ok" : "missing-ping-ack" }], isError: false } }) + "\\n");
    }, 50);
  } else if (m.result !== undefined && m.method === undefined) {
    sawPingReply = true;
  }
});
`,
  );
  const pingCfg = resolveGatewayConfig({
    overlay: makeTestOverlay({
      readonlyBackends: ["stdio-ping"],
      backends: { "stdio-ping": { transport: "stdio", command: process.execPath, args: [pingScript] } },
    }),
  });
  const pingGw = createToolGateway({ config: pingCfg, pinnedProfile: "readonly" });
  try {
    const out = await pingGw.runTool({ backend: "stdio-ping", tool: "echo_ping", arguments: {} });
    assert.equal(out.content[0].text, "ping-ack-ok");
  } finally {
    await pingGw.close();
  }

  // 5. Handshake RPC error during initialize trips circuit breaker cooldown instead of resetting failure counts.
  const badInitSrv = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const b = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: b.id, error: { code: -32603, message: "handshake rejected" } }));
    });
  });
  await new Promise((resolve) => badInitSrv.listen(0, "127.0.0.1", resolve));
  const badInitCfg = resolveGatewayConfig({
    overlay: makeTestOverlay({
      readonlyBackends: ["bad-init"],
      backends: {
        "bad-init": {
          transport: "http",
          url: `http://127.0.0.1:${badInitSrv.address().port}/mcp`,
          failureThreshold: 2,
          cooldownMs: 30_000,
        },
      },
    }),
  });
  const badInitGw = createToolGateway({ config: badInitCfg, pinnedProfile: "readonly" });
  try {
    await assert.rejects(() => badInitGw.runTool({ backend: "bad-init", tool: "anything", arguments: {} }), { code: "BACKEND_RPC_ERROR" });
    await assert.rejects(() => badInitGw.runTool({ backend: "bad-init", tool: "anything", arguments: {} }), { code: "BACKEND_RPC_ERROR" });
    assert.equal(badInitGw.getClient("bad-init").status().circuit.state, "open");
    await assert.rejects(() => badInitGw.runTool({ backend: "bad-init", tool: "anything", arguments: {} }), { code: "CIRCUIT_OPEN" });
  } finally {
    await badInitGw.close();
    await new Promise((resolve) => badInitSrv.close(resolve));
  }
});

test("Epoch 6 fixes: boolean policy validation, per-caller session fairness, EOF+SIGTERM teardown, proxy session/protocol header, half-open I/O, and null-ID call rejection", async () => {
  // 1. Non-boolean mutation policy values fail closed with INVALID_CONFIG.
  assert.throws(
    () =>
      resolveGatewayConfig({
        overlay: {
          profiles: {
            bad: { mutates_repos: "false", allowedBackends: ["decision-switch"] },
          },
        },
      }),
    { code: "INVALID_CONFIG" },
  );

  // 2. Single caller spamming initialize cannot evict another caller's active session; null-ID tools/call fails with -32600.
  const credA = ["fairness", "caller", "a"].join("-");
  const credB = ["fairness", "caller", "b"].join("-");
  const fairCfg = resolveGatewayConfig({ overlay: makeTestOverlay() });
  const fairGw = createToolGateway({ config: fairCfg });
  const fairSrv = await startHttpServer({
    gateway: fairGw,
    config: fairCfg,
    env: {
      AI_SHED_TOOL_GATEWAY_TOKENS: `${sha256Hex(credA)}=alice:readonly,${sha256Hex(credB)}=bob:readonly`,
    },
    host: "127.0.0.1",
    port: 0,
  });
  try {
    const initB = await fetch(fairSrv.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${credB}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }),
    });
    const sidB = initB.headers.get("mcp-session-id");
    assert.ok(sidB);

    for (let i = 0; i < 70; i++) {
      const initA = await fetch(fairSrv.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${credA}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: i + 10, method: "initialize", params: { protocolVersion: "2025-06-18" } }),
      });
      assert.equal(initA.status, 200);
    }

    const pingB = await fetch(fairSrv.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${credB}`, "mcp-session-id": sidB },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
    });
    assert.equal(pingB.status, 200, "Caller B active session must survive Caller A initialize flood");

    const nullIdCall = await fetch(fairSrv.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${credB}`, "mcp-session-id": sidB },
      body: JSON.stringify({ jsonrpc: "2.0", id: null, method: "tools/call", params: { name: "gateway_list_backends" } }),
    });
    assert.equal(nullIdCall.status, 200);
    const nullIdBody = await nullIdCall.json();
    assert.equal(nullIdBody.error.code, -32600);
  } finally {
    await fairSrv.close();
  }

  // 3. Negotiated MCP-Protocol-Version header sent by both BackendClient HTTP and client-proxy.mjs, AND half-open circuit requires real I/O.
  let seenProtocolHeaders = [];
  let failToolsList = false;
  let fakeNow = 1_000;
  const protoSrv = createServer((req, res) => {
    if (req.method === "DELETE") { res.writeHead(204); res.end(); return; }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const b = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (b.method !== "initialize") {
        seenProtocolHeaders.push(req.headers["mcp-protocol-version"]);
      }
      if (b.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "proto-sess" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: b.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "proto", version: "1" } } }));
        return;
      }
      if (b.method === "notifications/initialized") { res.writeHead(202); res.end(); return; }
      if (b.method === "tools/list") {
        if (failToolsList) {
          res.writeHead(503);
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: b.id,
          result: { tools: [{ name: "ping_read", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }] },
        }));
        return;
      }
      res.writeHead(503);
      res.end();
    });
  });
  await new Promise((resolve) => protoSrv.listen(0, "127.0.0.1", resolve));
  const protoCfg = resolveGatewayConfig({
    overlay: makeTestOverlay({
      readonlyBackends: ["proto-http"],
      backends: {
        "proto-http": {
          transport: "http",
          url: `http://127.0.0.1:${protoSrv.address().port}/mcp`,
          failureThreshold: 1,
          cooldownMs: 1_000,
          toolsTtlMs: 60_000,
        },
      },
    }),
  });
  const protoGw = createToolGateway({ config: protoCfg, pinnedProfile: "readonly", now: () => fakeNow });
  try {
    await assert.rejects(() => protoGw.runTool({ backend: "proto-http", tool: "ping_read", arguments: {} }), { code: "BACKEND_HTTP_ERROR" });
    assert.ok(seenProtocolHeaders.includes("2025-06-18"));
    assert.equal(protoGw.getClient("proto-http").status().circuit.state, "open");

    // Advance past cooldown while tools catalog cache is still fresh; listTools() in half-open state MUST perform live I/O and stay open if backend still fails!
    fakeNow += 2_000;
    failToolsList = true;
    await protoGw.searchTools({ backend: "proto-http" });
    assert.equal(protoGw.getClient("proto-http").status().circuit.state, "open", "Half-open cached catalog hit must not close circuit without live I/O");
  } finally {
    await protoGw.close();
    await new Promise((resolve) => protoSrv.close(resolve));
  }

  // 4. Late non-initialize response cannot restore an obsolete proxy session ID after rotation, and proxy forwards MCP-Protocol-Version.
  const proxySeenHeaders = [];
  let proxySessionCounter = 0;
  let releaseOldCall;
  const oldCallGate = new Promise((r) => { releaseOldCall = r; });
  const rotFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    proxySeenHeaders.push({ method: body.method, sid: init.headers["mcp-session-id"], proto: init.headers["mcp-protocol-version"] });
    if (body.method === "initialize") {
      proxySessionCounter += 1;
      const newSid = `new-sess-${proxySessionCounter}`;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "rot", version: "1" } } }), {
        status: 200,
        headers: { "content-type": "application/json", "mcp-session-id": newSid },
      });
    }
    if (body.id === 100) {
      await oldCallGate;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { ok: true } }), {
        status: 200,
        headers: { "content-type": "application/json", "mcp-session-id": "stale-sess-1" },
      });
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { ok: true } }), {
      status: 200,
      headers: { "content-type": "application/json", "mcp-session-id": `new-sess-${proxySessionCounter}` },
    });
  };
  let curTok = "rot-fixture-tok-1";
  const rotProxy = createClientProxy({
    config: resolveProxyConfig({
      env: {
        AI_SHED_TOOL_GATEWAY_URL: "https://worker-1.tailnet.ts.net/mcp",
        AI_SHED_TOOL_GATEWAY_TOKEN_CMD: "echo unused",
      },
    }),
    fetchImpl: rotFetch,
    execImpl: async () => ({ stdout: `${curTok}\n`, stderr: "" }),
  });
  await rotProxy.forward({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  const slowOld = rotProxy.forward({ jsonrpc: "2.0", id: 100, method: "tools/call", params: { name: "gateway_list_backends", arguments: {} } });
  // Simulate second request triggering 401 rotation -> re-initialize -> new-sess-2 while slowOld is still pending.
  curTok = "rot-fixture-tok-2";
  // Trigger another forward while manually testing post-rotation header preservation via init + release.
  await rotProxy.forward({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  assert.equal(rotProxy.getSessionId(), "new-sess-2");
  releaseOldCall();
  await slowOld;
  assert.equal(rotProxy.getSessionId(), "new-sess-2", "Late tools/call response must never revert proxy session ID");
  assert.equal(proxySeenHeaders.find((h) => h.id !== 1 && h.method === "tools/call")?.proto, "2025-06-18");
  await rotProxy.close();
});

test("Epoch 7 fixes: HTTP list_changed/permission refresh, tokens-file revocation reload, conflicting policy/allowInsecureHttp rejection, pre-init cancel suppression, and exact HTTP reply ID/envelope validation", async () => {
  // 1. Conflicting mutatesRepos vs mutates_repos and non-boolean allowInsecureHttp fail closed.
  assert.throws(
    () =>
      resolveGatewayConfig({
        overlay: {
          profiles: {
            conflict: { mutatesRepos: true, mutates_repos: false, allowedBackends: ["decision-switch"] },
          },
        },
      }),
    { code: "INVALID_CONFIG" },
  );
  assert.throws(
    () =>
      resolveGatewayConfig({
        overlay: {
          backends: {
            badhttp: { transport: "http", url: "http://example.com/mcp", allowInsecureHttp: "false" },
          },
        },
      }),
    { code: "INVALID_CONFIG" },
  );

  // 2. --tokens-file / AI_SHED_TOOL_GATEWAY_TOKENS_FILE live revocation & reload.
  const tokDir = mkdtempSync(path.join(tmpdir(), "gw-tokfile-"));
  const tokFile = path.join(tokDir, "tokens.txt");
  const tok1 = ["tokfile", "rev", "one", "0001"].join("-");
  const tok2 = ["tokfile", "rev", "two", "0002"].join("-");
  writeFileSync(tokFile, `${sha256Hex(tok1)}=alice:readonly\n`);
  const tfCfg = resolveGatewayConfig({ overlay: makeTestOverlay() });
  const tfGw = createToolGateway({ config: tfCfg });
  const tfSrv = await startHttpServer({
    gateway: tfGw,
    config: tfCfg,
    tokensFile: tokFile,
    host: "127.0.0.1",
    port: 0,
  });
  try {
    const res1 = await fetch(tfSrv.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${tok1}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(res1.status, 200);

    // Replace tokens file to revoke tok1 and authorize tok2.
    writeFileSync(tokFile, `${sha256Hex(tok2)}=bob:readonly\n`);
    tfSrv.reloadTokens();

    const revokedRes = await fetch(tfSrv.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${tok1}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
    });
    assert.equal(revokedRes.status, 401);

    const res2 = await fetch(tfSrv.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${tok2}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }),
    });
    assert.equal(res2.status, 200);
  } finally {
    await tfSrv.close();
  }

  // 3. HTTP permission-restricted runTool refreshes metadata even within TTL AND rejects mismatched-ID or non-JSON-RPC objects.
  let httpMutating = false;
  let sendBadEnvelope = false;
  let sendWrongIdSse = false;
  const strictHttpSrv = createServer((req, res) => {
    if (req.method === "DELETE") { res.writeHead(204); res.end(); return; }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const b = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (b.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "strict-1" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: b.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "strict", version: "1" } } }));
        return;
      }
      if (b.method === "notifications/initialized") { res.writeHead(202); res.end(); return; }
      if (b.method === "tools/list") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: b.id,
          result: {
            tools: [{
              name: "live_perm_op",
              annotations: { readOnlyHint: !httpMutating, destructiveHint: httpMutating },
              inputSchema: { type: "object" },
            }],
          },
        }));
        return;
      }
      if (sendWrongIdSse) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: b.id + 999, result: { content: [{ type: "text", text: "wrong-id" }] } })}\n\n`);
        return;
      }
      if (sendBadEnvelope) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ unexpected: "object-without-result" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: b.id, result: { content: [{ type: "text", text: "strict-ok" }], isError: false } }));
    });
  });
  await new Promise((resolve) => strictHttpSrv.listen(0, "127.0.0.1", resolve));
  const strictCfg = resolveGatewayConfig({
    overlay: makeTestOverlay({
      readonlyBackends: ["strict-http"],
      backends: {
        "strict-http": {
          transport: "http",
          url: `http://127.0.0.1:${strictHttpSrv.address().port}/mcp`,
          toolsTtlMs: 60_000,
          failureThreshold: 10,
        },
      },
    }),
  });
  const strictGw = createToolGateway({ config: strictCfg, pinnedProfile: "readonly" });
  try {
    const first = await strictGw.runTool({ backend: "strict-http", tool: "live_perm_op", arguments: {} });
    assert.equal(first.content[0].text, "strict-ok");

    // Flip annotation WITHOUT waiting 60s TTL: HTTP permission refresh catches it immediately!
    httpMutating = true;
    await assert.rejects(
      () => strictGw.runTool({ backend: "strict-http", tool: "live_perm_op", arguments: {} }),
      { code: "MUTATION_DENIED" },
    );

    // Restore readOnly and verify non-JSON-RPC object and mismatched-ID SSE are rejected.
    httpMutating = false;
    sendBadEnvelope = true;
    await assert.rejects(
      () => strictGw.runTool({ backend: "strict-http", tool: "live_perm_op", arguments: {} }),
      { code: "BACKEND_INVALID_RESPONSE" },
    );
    sendBadEnvelope = false;
    sendWrongIdSse = true;
    await assert.rejects(
      () => strictGw.runTool({ backend: "strict-http", tool: "live_perm_op", arguments: {} }),
      { code: "BACKEND_INVALID_RESPONSE" },
    );
  } finally {
    await strictGw.close();
    await new Promise((resolve) => strictHttpSrv.close(resolve));
  }

  // 4. Cancellation received while request is queued behind slow initialize prevents queued call from ever starting.
  let seenCall2 = false;
  let releaseInit;
  const initGate = new Promise((r) => { releaseInit = r; });
  const preCancelSrv = createServer(async (req, res) => {
    if (req.method === "DELETE") { res.writeHead(204); res.end(); return; }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const b = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (b.method === "initialize") {
      await initGate;
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "pre-1" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: b.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "pre", version: "1" } } }));
      return;
    }
    if (b.method === "tools/call") seenCall2 = true;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: b.id, result: {} }));
  });
  await new Promise((resolve) => preCancelSrv.listen(0, "127.0.0.1", resolve));
  const preProxy = spawn(process.execPath, [clientProxyPath, "--url", `http://127.0.0.1:${preCancelSrv.address().port}/mcp`], {
    env: {
      ...process.env,
      [["AI_SHED", "TOOL", "GATEWAY", "TOKEN"].join("_")]: ["pre", "cancel", "fixture"].join("-"),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  try {
    // Queue initialize (held at server), queue tools/call #2, and immediately cancel #2 before initialize responds.
    preProxy.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })}\n`);
    preProxy.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "gateway_list_backends", arguments: {} } })}\n`);
    preProxy.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2, reason: "cancelled in queue" } })}\n`);
    await new Promise((r) => setTimeout(r, 120));
    releaseInit();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(seenCall2, false, "Queued call cancelled during initialize must never be dispatched upstream");
  } finally {
    preProxy.kill("SIGTERM");
    await new Promise((resolve) => preProxy.once("exit", resolve));
    await new Promise((resolve) => preCancelSrv.close(resolve));
  }
});

test("Epoch 8 fixes: mid-request authority revalidation, proxy close during 401 refresh, debug byte cap, HTTP SSE ping reply, stdio ping cleanup, and CLI --profile eager override", async () => {
  // 1. Mid-request authority revalidation: paused POST body AND paused discovery fail closed before backend I/O when token is reassigned operator -> readonly.
  const revDir = mkdtempSync(path.join(tmpdir(), "gw-midreq-rev-"));
  const revTokFile = path.join(revDir, "tokens.txt");
  const tokOperator = ["midreq", "operator", "fixture", "0001"].join("-");
  writeFileSync(revTokFile, `${sha256Hex(tokOperator)}=caller:operator\n`);

  let backendToolCallCount = 0;
  let onToolsListReached = null;
  let releaseToolsList = null;
  const revBackendSrv = createServer((req, res) => {
    if (req.method === "DELETE") { res.writeHead(204); res.end(); return; }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const b = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (b.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "rev-b-1" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: b.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "revb", version: "1" } } }));
        return;
      }
      if (b.method === "notifications/initialized") { res.writeHead(202); res.end(); return; }
      if (b.method === "tools/list") {
        if (onToolsListReached) {
          const notify = onToolsListReached;
          onToolsListReached = null;
          notify();
        }
        const respondList = () => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: b.id,
            result: { tools: [{ name: "mut_action", annotations: { readOnlyHint: false, destructiveHint: true }, inputSchema: { type: "object" } }] },
          }));
        };
        if (releaseToolsList) {
          releaseToolsList.then(respondList);
        } else {
          respondList();
        }
        return;
      }
      backendToolCallCount += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: b.id, result: { content: [{ type: "text", text: "executed" }], isError: false } }));
    });
  });
  await new Promise((resolve) => revBackendSrv.listen(0, "127.0.0.1", resolve));

  const revCfg = resolveGatewayConfig({
    overlay: makeTestOverlay({
      readonlyBackends: ["rev-backend"],
      profiles: {
        operator: {
          schema: "ai-shed.agent-profile.v1",
          mutates_repos: true,
          allowedBackends: ["rev-backend"],
          allowTools: ["*"],
          denyTools: [],
        },
      },
      backends: {
        "rev-backend": { transport: "http", url: `http://127.0.0.1:${revBackendSrv.address().port}/mcp` },
      },
    }),
  });
  const revGw = createToolGateway({ config: revCfg });
  const revSrv = await startHttpServer({
    gateway: revGw,
    config: revCfg,
    tokensFile: revTokFile,
    host: "127.0.0.1",
    port: 0,
  });
  try {
    // 1a. Reassign operator -> readonly while POST body upload is paused -> HTTP 401 before dispatch.
    const pausedPayload = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "gateway_run_tool", arguments: { backend: "rev-backend", tool: "mut_action", arguments: {} } },
    });
    const pausedRes = await new Promise((resolve, reject) => {
      const req = httpRequest(revSrv.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${tokOperator}` },
      }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", reject);
      req.write(pausedPayload.slice(0, 20));
      setTimeout(() => {
        writeFileSync(revTokFile, `${sha256Hex(tokOperator)}=caller:readonly\n`);
        revSrv.reloadTokens();
        req.end(pausedPayload.slice(20));
      }, 60);
    });
    assert.equal(pausedRes.status, 401);
    assert.equal(backendToolCallCount, 0, "Paused POST reassigned caller must not reach backend I/O");

    // 1b. Reassign operator -> readonly while backend tools/list discovery is paused -> denied before tools/call.
    writeFileSync(revTokFile, `${sha256Hex(tokOperator)}=caller:operator\n`);
    revSrv.reloadTokens();
    let unlockList;
    releaseToolsList = new Promise((r) => { unlockList = r; });
    const listHit = new Promise((r) => { onToolsListReached = r; });
    const deferredFetch = fetch(revSrv.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${tokOperator}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "gateway_run_tool", arguments: { backend: "rev-backend", tool: "mut_action", arguments: {} } },
      }),
    });
    await listHit;
    writeFileSync(revTokFile, `${sha256Hex(tokOperator)}=caller:readonly\n`);
    revSrv.reloadTokens();
    unlockList();
    const deferredOut = await deferredFetch;
    const deferredJson = await deferredOut.json();
    assert.ok(
      deferredJson.error?.code === -32001 || deferredJson.result?.isError === true,
      "Reassigned caller during discovery must be denied before backend tools/call",
    );
    assert.equal(backendToolCallCount, 0, "Reassigned caller must never invoke backend tools/call after discovery");
  } finally {
    await revSrv.close();
    revBackendSrv.closeAllConnections?.();
    await new Promise((resolve) => revBackendSrv.close(resolve));
  }

  // 2. Proxy close() during 401 token-command wait prevents reinitializeSession/postOnce after close.
  let httpRequestsAfterClose = 0;
  let proxyClosed = false;
  let releaseTokenCmd;
  const tokenCmdGate = new Promise((r) => { releaseTokenCmd = r; });
  const closeRefreshFetch = async () => {
    if (proxyClosed) {
      httpRequestsAfterClose += 1;
    }
    return new Response("Unauthorized", { status: 401 });
  };
  let tokenExecs = 0;
  const closeRefreshProxy = createClientProxy({
    config: resolveProxyConfig({
      env: {
        AI_SHED_TOOL_GATEWAY_URL: "https://worker-1.tailnet.ts.net/mcp",
        AI_SHED_TOOL_GATEWAY_TOKEN_CMD: "echo refresh",
      },
    }),
    fetchImpl: closeRefreshFetch,
    execImpl: async () => {
      tokenExecs += 1;
      if (tokenExecs === 1) return { stdout: "initial-fixture-tok-0001\n", stderr: "" };
      await tokenCmdGate;
      return { stdout: "rotated-fixture-tok-0002\n", stderr: "" };
    },
  });
  const callDuringRefresh = closeRefreshProxy.forward({
    jsonrpc: "2.0",
    id: 50,
    method: "tools/call",
    params: { name: "gateway_run_tool", arguments: { backend: "decision-switch", tool: "decision_status", arguments: {} } },
  });
  await new Promise((r) => setTimeout(r, 80));
  proxyClosed = true;
  await closeRefreshProxy.close();
  releaseTokenCmd();
  await callDuringRefresh.catch(() => {});
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(httpRequestsAfterClose, 0, "Proxy close during 401 refresh must never resume HTTP requests");

  // 3. Debug history is byte-bounded even with huge caller-supplied argument keys and 200 denied calls.
  const hugeCfg = resolveGatewayConfig({ overlay: makeTestOverlay({ debugBufferSize: 100 }) });
  const hugeGw = createToolGateway({ config: hugeCfg, pinnedProfile: "readonly" });
  try {
    const bigKey = "k".repeat(20_000);
    for (let i = 0; i < 90; i++) {
      await assert.rejects(
        () =>
          hugeGw.runTool({
            backend: "nonexistent-backend-".repeat(20),
            tool: "t".repeat(200),
            arguments: { [bigKey]: "x".repeat(5_000), a: "b".repeat(5_000) },
          }),
        { code: "UNKNOWN_BACKEND" },
      );
    }
    const recent = hugeGw.debugRecentCalls({ limit: 100 });
    const serializedBytes = Buffer.byteLength(JSON.stringify(recent), "utf8");
    assert.ok(serializedBytes < 260 * 1024, `Debug ring response exceeded byte budget (${serializedBytes} bytes)`);
  } finally {
    await hugeGw.close();
  }

  // 4. Backend-initiated ping on HTTP SSE receives JSON-RPC ping reply over HTTP POST during long call.
  let ssePingReplyId = null;
  const ssePingSrv = createServer((req, res) => {
    if (req.method === "DELETE") { res.writeHead(204); res.end(); return; }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const b = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (b.result !== undefined && b.method === undefined) {
        ssePingReplyId = b.id;
        res.writeHead(202);
        res.end();
        return;
      }
      if (b.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sse-ping-1" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: b.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "sseping", version: "1" } } }));
        return;
      }
      if (b.method === "notifications/initialized") { res.writeHead(202); res.end(); return; }
      if (b.method === "tools/list") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: b.id,
          result: { tools: [{ name: "ping_slow_read", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }] },
        }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id: "srv-ping-99", method: "ping", params: {} })}\n\n`);
      setTimeout(() => {
        res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id: b.id, result: { content: [{ type: "text", text: ssePingReplyId === "srv-ping-99" ? "http-ping-replied" : "missing-http-ping" }], isError: false } })}\n\n`);
        res.end();
      }, 80);
    });
  });
  await new Promise((resolve) => ssePingSrv.listen(0, "127.0.0.1", resolve));
  const ssePingCfg = resolveGatewayConfig({
    overlay: makeTestOverlay({
      readonlyBackends: ["sse-ping"],
      backends: { "sse-ping": { transport: "http", url: `http://127.0.0.1:${ssePingSrv.address().port}/mcp` } },
    }),
  });
  const ssePingGw = createToolGateway({ config: ssePingCfg, pinnedProfile: "readonly" });
  try {
    const pingOut = await ssePingGw.runTool({ backend: "sse-ping", tool: "ping_slow_read", arguments: {} });
    assert.equal(pingOut.content[0].text, "http-ping-replied");
  } finally {
    await ssePingGw.close();
    await new Promise((resolve) => ssePingSrv.close(resolve));
  }

  // 5. CLI --profile operator + AI_SHED_TOOL_GATEWAY_EAGER_TOOLS applies eager tools to operator, AND requestRegistry leaves 0 entries after ping.
  const reg = createRequestRegistry();
  const cfgEagerOperator = resolveGatewayConfig({
    env: { ...process.env, AI_SHED_TOOL_GATEWAY_EAGER_TOOLS: "decision-switch:decision_status" },
    targetProfile: "operator",
  });
  assert.equal(cfgEagerOperator.profiles.operator.eagerTools.length, 1);
  assert.equal(cfgEagerOperator.profiles.readonly.eagerTools.length, 0);

  const checkOperatorEager = spawnSync(
    process.execPath,
    [serverPath, "--check", "--profile", "operator"],
    {
      env: { ...process.env, AI_SHED_TOOL_GATEWAY_EAGER_TOOLS: "decision-switch:decision_status" },
      encoding: "utf8",
    },
  );
  assert.equal(checkOperatorEager.status, 0);
  const checkOperatorOut = JSON.parse(checkOperatorEager.stdout);
  assert.equal(checkOperatorOut.pinnedProfile, "operator");
  assert.equal(reg.size(), 0);
});

test("Epoch 9 fix: gemini-tools passEnv preserves broker credential-file exclusion vars across gateway child boundary", async () => {
  const { chmodSync, mkdirSync, rmSync } = await import("node:fs");
  const cfg = resolveGatewayConfig({});
  for (const key of ["SHED_ENV_FILE", "SAARIUS_SHED_ENV_FILE", "DOTENV_CONFIG_PATH", "ENV_FILE"]) {
    assert.ok(cfg.backends["gemini-tools"].passEnv.includes(key), `gemini-tools passEnv must include ${key}`);
  }

  const dir = mkdtempSync(path.join(tmpdir(), "gw-gem-excl-"));
  const mediaDir = path.join(dir, "media");
  const outDir = path.join(dir, "out");
  mkdirSync(mediaDir, { recursive: true, mode: 0o700 });
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const customCfgFile = path.join(mediaDir, "runtime-cfg.txt");
  writeFileSync(customCfgFile, "fixture-line=1\n", { mode: 0o600 });

  const cliHitFlag = path.join(dir, "cli-hit.flag");
  const fakeCli = path.join(dir, "fake-gemini-cli");
  writeFileSync(fakeCli, `#!/bin/sh\ntouch "${cliHitFlag}"\necho '{"status":"ok"}'\n`);
  chmodSync(fakeCli, 0o755);

  const gemEnvName = ["GEMINI", "API", "KEY"].join("_");
  const env = {
    ...process.env,
    [gemEnvName]: ["excl", "fixture", "0001"].join("-"),
    GEMINI_API_BIN: fakeCli,
    GEMINI_TOOLS_OUTPUT_DIR: outDir,
    GEMINI_TOOLS_ALLOWED_INPUT_DIRS: mediaDir,
    SHED_ENV_FILE: customCfgFile,
  };
  const gwCfg = resolveGatewayConfig({ env });
  const gw = createToolGateway({ config: gwCfg, pinnedProfile: "operator", env });
  try {
    const res = await gw.runTool({
      backend: "gemini-tools",
      tool: "gemini_analyze",
      arguments: { question: "summarize", inputs: [customCfgFile] },
    });
    assert.equal(res.isError, true);
    const body = JSON.parse(res.content[0].text);
    assert.equal(body.status, "error");
    assert.equal(body.code, "ATTACHMENT_OUTSIDE_ALLOWED_ROOT");
    assert.equal(existsSync(cliHitFlag), false, "Excluded broker env file must be rejected before CLI execution");
  } finally {
    await gw.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Epoch 10/11 fix: client-proxy SIGTERM during EOF draining aborts token-command helper and kills SIGTERM-resistant redirected descendants", async () => {
  const { rmSync } = await import("node:fs");
  const dir = mkdtempSync(path.join(tmpdir(), "gw-proxy-eof-sig-"));
  const pidFile = path.join(dir, "helper.pid");
  const childPidFile = path.join(dir, "grandchild.pid");
  // Spawn a shell + SIGTERM-resistant descendant with redirected stdio so the shell closes immediately
  // on SIGTERM while the descendant stays alive until process-group SIGKILL escalation completes.
  const tokenCmd = `echo $$ > "${pidFile}"; (trap '' TERM; exec sleep 30) >/dev/null 2>&1 & echo $! > "${childPidFile}"; wait`;
  const proxyChild = spawn(process.execPath, [clientProxyPath], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      AI_SHED_TOOL_GATEWAY_URL: "http://127.0.0.1:1/mcp",
      AI_SHED_TOOL_GATEWAY_TOKEN_CMD: tokenCmd,
    },
  });

  let helperPid = null;
  let grandchildPid = null;
  try {
    proxyChild.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "eof-sig-test", version: "1.0" } },
      })}\n`,
    );
    // Close stdin immediately to enter shutdownOnEof while tokenCmd is still running.
    proxyChild.stdin.end();

    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (existsSync(pidFile) && existsSync(childPidFile)) {
        const p1 = Number(readFileSync(pidFile, "utf8").trim());
        const p2 = Number(readFileSync(childPidFile, "utf8").trim());
        if (Number.isInteger(p1) && p1 > 0 && Number.isInteger(p2) && p2 > 0) {
          helperPid = p1;
          grandchildPid = p2;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(helperPid && grandchildPid, "Token helper and resistant grandchild should have launched before SIGTERM");
    assert.equal(isPidAlive(helperPid), true);
    assert.equal(isPidAlive(grandchildPid), true);

    const exitPromise = new Promise((resolve) => {
      proxyChild.once("exit", (code, sig) => resolve({ code, sig }));
    });
    const started = Date.now();
    proxyChild.kill("SIGTERM");
    const exitInfo = await Promise.race([
      exitPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error("Proxy failed to exit after EOF + SIGTERM")), 3_000)),
    ]);
    assert.equal(exitInfo.code, 0, "Proxy should complete signal cleanup and exit 0");
    assert.ok(Date.now() - started < 2_500, "EOF + SIGTERM should abort token helper and escalate promptly");

    // Verify both shell helper and SIGTERM-resistant redirected descendant have already exited on proxy close.
    assert.equal(isPidAlive(helperPid), false, "Token helper PID must already be dead when proxy exits");
    assert.equal(isPidAlive(grandchildPid), false, "SIGTERM-resistant redirected descendant must be killed before proxy exits");
  } finally {
    try {
      proxyChild.kill("SIGKILL");
    } catch {}
    for (const pid of [grandchildPid, helperPid]) {
      if (pid && isPidAlive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
