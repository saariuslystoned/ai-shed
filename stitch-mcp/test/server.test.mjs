import "../../acp-runtime/test/isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  clientSupportsMcpApps,
  handle,
  isAppOnlyTool,
  partitionUpstreamTools,
  TOOLS,
  UPSTREAM_TOOLS,
} from "../server.mjs";

const SERVER = fileURLToPath(new URL("../server.mjs", import.meta.url));
const NO_ROUTE = async () => ({ kind: "none", reason: "disabled" });
const HOSTED = async () => ({
  kind: "stitch-hosted",
  endpoint: "https://stitch.googleapis.com/mcp",
  restBaseUrl: "https://stitch.googleapis.com",
  apiKey: "unit_test_only_value",
  keySource: "env",
  timeoutMs: 180_000,
});

/** A stand-in Stitch endpoint: answers tools/list with `tools` and records forwarded tools/call arguments. */
function standIn(tools) {
  const forwarded = [];
  const fetchImpl = async (_url, options) => {
    const rpc = JSON.parse(options.body);
    if (rpc.method === "tools/call") forwarded.push(rpc.params);
    const result =
      rpc.method === "tools/list" ? { tools } : { content: [{ type: "text", text: "{}" }], structuredContent: { ok: true }, isError: false };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetchImpl, forwarded };
}

test("speaks MCP handshake and lists local + upstream Stitch tools", async () => {
  const init = await handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
  assert.equal(init.result.protocolVersion, "2025-03-26");
  assert.deepEqual(init.result.capabilities, { tools: {}, resources: {} });
  assert.equal(await handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);

  const list = await handle({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { route: NO_ROUTE, toolsCache: {} });
  const names = list.result.tools.map((t) => t.name);
  assert.ok(names.includes("stitch_status"));
  for (const name of ["stitch_loop_list_workspaces", "stitch_loop_list_goals", "stitch_loop_find_solutions"]) {
    const tool = list.result.tools.find((t) => t.name === name);
    assert.ok(tool, `expected ${name} in tools/list`);
    assert.equal(tool.annotations.readOnlyHint, true);
  }
  const exporter = list.result.tools.find((tool) => tool.name === "stitch_loop_get_solution");
  assert.equal(exporter.annotations.readOnlyHint, true);
  assert.deepEqual(exporter.inputSchema.required, ["workspaceId", "solutionId"]);
  const saver = list.result.tools.find((tool) => tool.name === "stitch_loop_save_plan");
  assert.deepEqual(saver.annotations, { readOnlyHint: false, destructiveHint: true });
  assert.deepEqual(saver.inputSchema.required, ["workspaceId", "solutionId", "specMarkdown"]);
  assert.ok(names.includes("stitch_upload_file"));
  assert.ok(names.includes("stitch_download_screen"));
  assert.ok(names.includes("generate_screen_from_text"));
  assert.ok(names.includes("generate_variants"));
  assert.equal(names.length, TOOLS.length);
});

test("stitch_status never returns the API key", async () => {
  const route = async () => ({
    kind: "stitch-hosted",
    endpoint: "https://stitch.googleapis.com/mcp",
    restBaseUrl: "https://stitch.googleapis.com",
    apiKey: "super_secret_stitch_key",
    keySource: "keychain",
    timeoutMs: 180_000,
  });
  const res = await handle(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "stitch_status", arguments: {} } },
    { route },
  );
  assert.equal(res.result.structuredContent.ready, true);
  assert.ok(!JSON.stringify(res).includes("super_secret_stitch_key"));
});

test("over stdio against a loopback Stitch server, export and save one Loop plan", { timeout: 15_000 }, async (t) => {
  let seenHeader;
  const specMarkdown = "# Start page\r\n\r\nPreserve the full plan.\r\n";
  const solutionPath = "/v2alpha/workspaces/ws_demo/assessments/option_a";
  const originalMetadata = {
    title: "Start page",
    summary: "Improve the Start page onboarding flow.",
    insight: "workspaces/ws_demo/insights/start_page",
  };
  const concurrentlyEditedMetadata = {
    title: "Store onboarding",
    summary: "Clarify the steps for a first store.",
    insight: "workspaces/ws_demo/insights/onboarding",
  };
  const initialUpdatedAt = "2026-01-01T00:00:00Z";
  const savedUpdatedAt = "2026-01-01T00:01:00Z";
  const requests = [];
  const metadataReads = [];
  let metadata = originalMetadata;
  let storedMarkdown = specMarkdown;
  let updatedAt = initialUpdatedAt;
  let normalizeOnSave = false;
  const mockStitch = createServer(async (req, res) => {
    seenHeader = req.headers["x-goog-api-key"];
    if (req.method === "GET") {
      requests.push({ method: req.method, url: req.url, key: seenHeader });
      metadataReads.push(metadata);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        name: "workspaces/ws_demo/assessments/option_a",
        title: metadata.title,
        spec: { specMarkdown: storedMarkdown, summary: metadata.summary },
        insights: [{ name: metadata.insight }],
        updateTime: updatedAt,
        artifacts: [{ serverOwned: true }],
      }));
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.method === "PATCH") {
      const payload = JSON.parse(body);
      requests.push({ method: req.method, url: req.url, key: seenHeader, payload });
      // A second writer changed the option metadata after the pre-read.
      metadata = concurrentlyEditedMetadata;
      if (new URL(req.url, "http://localhost").searchParams.get("updateMask") !== "spec.specMarkdown") {
        res.writeHead(400).end();
        return;
      }
      storedMarkdown = normalizeOnSave ? payload.spec.specMarkdown.trimEnd() : payload.spec.specMarkdown;
      updatedAt = savedUpdatedAt;
      res.writeHead(204).end();
      return;
    }
    const rpc = JSON.parse(body);
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: rpc.id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ projects: [{ name: "projects/999", title: "Template Store" }] }) }],
          structuredContent: { projects: [{ name: "projects/999", title: "Template Store" }] },
          isError: false,
        },
      }),
    );
  });
  mockStitch.listen(0, "127.0.0.1");
  await once(mockStitch, "listening");
  t.after(() => mockStitch.close());

  const child = spawn(process.execPath, [SERVER], {
    env: {
      PATH: process.env.PATH,
      STITCH_BASE_URL: `http://127.0.0.1:${mockStitch.address().port}/mcp`,
      STITCH_API_KEY: "loopback_test_key",
    },
  });
  t.after(() => child.kill());

  let buffer = "";
  const waiting = new Map();
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf("\n")) >= 0) {
      const msg = JSON.parse(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
      waiting.get(msg.id)?.(msg);
    }
  });
  let next = 0;
  const call = (method, params) => {
    const id = ++next;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return new Promise((resolve) => waiting.set(id, resolve));
  };

  await call("initialize", {});
  const tools = await call("tools/list", {});
  assert.ok(tools.result.tools.some((tool) => tool.name === "stitch_loop_save_plan"));
  const res = await call("tools/call", { name: "list_projects", arguments: {} });
  assert.equal(seenHeader, "loopback_test_key");
  assert.equal(res.result.structuredContent.projects[0].title, "Template Store");

  const target = { workspaceId: "ws_demo", solutionId: "option_a" };
  const exported = await call("tools/call", {
    name: "stitch_loop_get_solution",
    arguments: target,
  });
  const getRequest = { method: "GET", url: solutionPath, key: "loopback_test_key" };
  assert.deepEqual(requests.splice(0), [getRequest]);
  assert.deepEqual(metadataReads.splice(0), [originalMetadata]);
  const { provenance, ...plan } = exported.result.structuredContent;
  assert.deepEqual(plan, {
    status: "ok",
    ...target,
    title: "Start page",
    specMarkdown,
    insightIds: ["start_page"],
    updatedAt: initialUpdatedAt,
  });
  assert.equal(provenance.service, "google-stitch");
  assert.ok(!JSON.stringify(exported).includes("loopback_test_key"));

  const revised = "# Start page\r\n\r\nDeveloper and solopreneur paths → setup.\r\n";
  const save = (specMarkdown, expectedUpdatedAt) => call("tools/call", {
    name: "stitch_loop_save_plan",
    arguments: { ...target, specMarkdown, expectedUpdatedAt },
  });
  const stored = await save(revised, plan.updatedAt);
  assert.deepEqual(stored.result.structuredContent, {
    status: "ok",
    changed: true,
    updatedAt: savedUpdatedAt,
    ...target,
    provenance,
  });
  const patchRequest = (specMarkdown) => ({
    ...getRequest,
    url: `${solutionPath}?updateMask=spec.specMarkdown`,
    method: "PATCH",
    payload: { spec: { specMarkdown } },
  });
  assert.deepEqual(requests.splice(0), [getRequest, patchRequest(revised), getRequest]);
  assert.deepEqual(metadataReads, [originalMetadata, concurrentlyEditedMetadata]);

  normalizeOnSave = true;
  const unconfirmed = "# Private fixture\r\n\r\nThe last newline matters.\r\n";
  const mismatch = await save(unconfirmed, savedUpdatedAt);
  assert.equal(mismatch.result.structuredContent.status, "unverified");
  assert.equal(mismatch.result.structuredContent.reason, "plan-mismatch");
  assert.equal(mismatch.result.structuredContent.stage, "readback");
  assert.doesNotMatch(JSON.stringify(mismatch), /loopback_test_key|Private fixture/);
  assert.deepEqual(requests, [getRequest, patchRequest(unconfirmed), getRequest]);
});

test("serves Stitch's live tools/list with ai-shed extensions applied", async () => {
  const live = [
    { name: "get_screen", inputSchema: { type: "object", required: ["name"], properties: { name: { type: "string" } } } },
    {
      name: "upload_design_md",
      inputSchema: { type: "object", required: ["projectId", "designMdBase64"], properties: { projectId: {}, designMdBase64: {} } },
    },
    { name: "delete_screen", inputSchema: { type: "object", properties: { name: {} } } },
  ];
  const { fetchImpl, forwarded } = standIn(live);
  const deps = { route: HOSTED, fetchImpl, toolsCache: {} };
  const tools = (await handle({ jsonrpc: "2.0", id: 1, method: "tools/list" }, deps)).result.tools;
  const byName = new Map(tools.map((t) => [t.name, t]));
  assert.ok(byName.has("stitch_status") && byName.has("delete_screen"));
  assert.ok(byName.has("stitch_loop_save_plan"));
  assert.deepEqual(byName.get("upload_design_md").inputSchema.required, ["projectId"]);
  assert.ok(byName.get("upload_design_md").inputSchema.properties.designMd);
  // A tool Stitch adds later is forwarded without an ai-shed release.
  await handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "delete_screen", arguments: { name: "projects/1/screens/2" } } }, deps);
  assert.deepEqual(forwarded.at(-1), { name: "delete_screen", arguments: { name: "projects/1/screens/2" } });
});

test("falls back to the committed snapshot when Stitch cannot be reached", async () => {
  const fetchImpl = async () => {
    throw new Error("offline");
  };
  const tools = (await handle({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { route: HOSTED, fetchImpl, toolsCache: {} })).result.tools;
  assert.deepEqual(tools.map((t) => t.name), TOOLS.map((t) => t.name));
});

test("get_screen forwards only the resource name that live Stitch accepts", async () => {
  const { fetchImpl, forwarded } = standIn([]);
  const deps = { route: HOSTED, fetchImpl, toolsCache: {} };
  const call = (args) => handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_screen", arguments: args } }, deps);
  await call({ projectId: "projects/123", screenId: "abc" });
  assert.deepEqual(forwarded.at(-1).arguments, { name: "projects/123/screens/abc" });
  await call({ name: "projects/123/screens/abc", projectId: "123", screenId: "abc" });
  assert.deepEqual(forwarded.at(-1).arguments, { name: "projects/123/screens/abc" });
});

test("upload_design_md encodes plain DESIGN.md text in-process", async () => {
  const { fetchImpl, forwarded } = standIn([]);
  await handle(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "upload_design_md", arguments: { projectId: "123", designMd: "# Tokens" } } },
    { route: HOSTED, fetchImpl, toolsCache: {} },
  );
  assert.deepEqual(forwarded.at(-1).arguments, { projectId: "123", designMdBase64: Buffer.from("# Tokens").toString("base64") });
});

test("the snapshot carries Stitch's 18 V1 schemas including update_project, update_screen, and list_projects pagination", () => {
  assert.equal(UPSTREAM_TOOLS.length, 18);
  const byName = new Map(UPSTREAM_TOOLS.map((t) => [t.name, t]));
  assert.ok(byName.has("update_project"));
  assert.ok(byName.has("update_screen"));
  const listProps = Object.keys(byName.get("list_projects").inputSchema.properties);
  assert.ok(listProps.includes("pageSize"));
  assert.ok(listProps.includes("pageToken"));
  assert.deepEqual(byName.get("get_screen").inputSchema.required, ["name"]);
  assert.deepEqual(Object.keys(byName.get("get_screen").inputSchema.properties), ["name"]);
  assert.ok(byName.get("upload_design_md").inputSchema.required.includes("designMdBase64"));
});

test("/mcp/v2 partitions _meta.ui.visibility, hides 7 app-only tools from models, and exposes them to MCP App hosts", async () => {
  const modelToolsFixture = [
    { name: "project_create", inputSchema: { type: "object" } },
    { name: "conversation_send_message", _meta: { ui: { visibility: ["model"] } }, inputSchema: { type: "object" } },
    { name: "project_get", _meta: { ui: { visibility: ["model", "app"] } }, inputSchema: { type: "object" } },
    { name: "canvas_list", _meta: { ui: { visibility: ["model", "app"] } }, inputSchema: { type: "object" } },
  ];
  const appOnlyFixture = [
    "canvas_render",
    "canvas_batch_update",
    "canvas_undelete",
    "comment_reposition_thread",
    "comment_delete_thread",
    "comment_update",
    "comment_delete",
  ].map((name) => ({ name, _meta: { ui: { visibility: ["app"] } }, inputSchema: { type: "object" } }));
  const v2Tools = [...modelToolsFixture, ...appOnlyFixture];

  const { modelTools, appOnlyTools } = partitionUpstreamTools(v2Tools);
  assert.equal(modelTools.length, 4);
  assert.equal(appOnlyTools.length, 7);
  assert.equal(isAppOnlyTool(appOnlyFixture[0]), true);
  assert.equal(isAppOnlyTool(modelToolsFixture[2]), false);
  assert.equal(clientSupportsMcpApps({ extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } }), true);
  assert.equal(clientSupportsMcpApps({}), false);

  const v2Route = async () => ({
    kind: "stitch-hosted",
    endpoint: "https://stitch.googleapis.com/mcp/v2",
    mcpVersion: "v2",
    restBaseUrl: "https://stitch.googleapis.com",
    apiKey: "unit_test_v2_key",
    keySource: "env",
    timeoutMs: 10_000,
  });

  const { fetchImpl, forwarded } = standIn(v2Tools);

  // Standard LLM session (no MCP App capability)
  const modelSession = {};
  const modelDeps = { route: v2Route, fetchImpl, toolsCache: {}, session: modelSession };
  await handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { capabilities: {} } }, modelDeps);
  const modelList = await handle({ jsonrpc: "2.0", id: 2, method: "tools/list" }, modelDeps);
  const modelNames = modelList.result.tools.map((t) => t.name);
  assert.ok(modelNames.includes("project_create"));
  assert.ok(modelNames.includes("conversation_send_message"));
  assert.ok(modelNames.includes("project_get"));
  for (const appTool of appOnlyFixture) {
    assert.equal(modelNames.includes(appTool.name), false, `${appTool.name} must be hidden from model callers`);
  }
  const blockedCall = await handle(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "canvas_render", arguments: {} } },
    modelDeps,
  );
  assert.equal(blockedCall.error.code, -32602);
  assert.equal(forwarded.length, 0);

  // MCP App capable session
  const appSession = {};
  const appDeps = { route: v2Route, fetchImpl, toolsCache: {}, session: appSession };
  await handle(
    {
      jsonrpc: "2.0",
      id: 4,
      method: "initialize",
      params: { capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } } },
    },
    appDeps,
  );
  const appList = await handle({ jsonrpc: "2.0", id: 5, method: "tools/list" }, appDeps);
  const appNames = appList.result.tools.map((t) => t.name);
  for (const appTool of appOnlyFixture) {
    assert.equal(appNames.includes(appTool.name), true, `${appTool.name} should be visible when MCP App capability is declared`);
  }
  const allowedCall = await handle(
    { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "canvas_render", arguments: { projectId: "123" } } },
    appDeps,
  );
  assert.equal(allowedCall.result.structuredContent.ok, true);
  assert.equal(forwarded.at(-1).name, "canvas_render");

  // Explicit route opt-in (STITCH_INCLUDE_APP_TOOLS=1) works even when session initialized without MCP App capability
  const optInSession = { appToolsEnabled: false };
  const optInRoute = async () => ({ ...(await v2Route()), includeAppTools: true });
  const optInDeps = { route: optInRoute, fetchImpl, toolsCache: {}, session: optInSession };
  await handle({ jsonrpc: "2.0", id: 7, method: "initialize", params: { capabilities: {} } }, optInDeps);
  const optInList = await handle({ jsonrpc: "2.0", id: 8, method: "tools/list" }, optInDeps);
  assert.equal(optInList.result.tools.some((t) => t.name === "canvas_render"), true);
});

test("failed V2 tools/list discovery is evicted so subsequent requests recover V2 tools in the same process", async () => {
  const v2Route = async () => ({
    kind: "stitch-hosted",
    endpoint: "https://stitch.googleapis.com/mcp/v2",
    mcpVersion: "v2",
    restBaseUrl: "https://stitch.googleapis.com",
    apiKey: "unit_test_v2_key",
    keySource: "env",
    timeoutMs: 10_000,
  });

  let listAttempts = 0;
  const forwarded = [];
  const flakyFetch = async (_url, init) => {
    const rpc = JSON.parse(init.body);
    if (rpc.method === "tools/list") {
      listAttempts += 1;
      if (listAttempts === 1) throw new Error("transient timeout");
      if (listAttempts === 2) return new Response("service unavailable", { status: 503 });
      return Response.json({
        jsonrpc: "2.0",
        id: rpc.id,
        result: {
          tools: [
            { name: "project_get", _meta: { ui: { visibility: ["model", "app"] } }, inputSchema: { type: "object" } },
          ],
        },
      });
    }
    if (rpc.method === "tools/call") {
      forwarded.push(rpc.params);
      return Response.json({
        jsonrpc: "2.0",
        id: rpc.id,
        result: { content: [{ type: "text", text: "{\"name\":\"projects/42\"}" }], structuredContent: { name: "projects/42" }, isError: false },
      });
    }
    return new Response("unexpected", { status: 404 });
  };

  const sharedCache = {};
  const deps = { route: v2Route, fetchImpl: flakyFetch, toolsCache: sharedCache };

  // Attempt 1 (network error) -> returns LOCAL_TOOLS only and evicts failed cache entry
  const first = await handle({ jsonrpc: "2.0", id: 1, method: "tools/list" }, deps);
  assert.equal(first.result.tools.some((t) => t.name === "project_get"), false);

  // Attempt 2 (HTTP 503) -> still evicts failed cache entry
  const second = await handle({ jsonrpc: "2.0", id: 2, method: "tools/list" }, deps);
  assert.equal(second.result.tools.some((t) => t.name === "project_get"), false);

  // Attempt 3 (upstream recovers) -> populates and caches V2 tools in same sharedCache
  const third = await handle({ jsonrpc: "2.0", id: 3, method: "tools/list" }, deps);
  assert.equal(third.result.tools.some((t) => t.name === "project_get"), true);
  assert.equal(listAttempts, 3);

  // Subsequent V2 upstream tools/call uses cached discovery without re-fetching tools/list
  const callRes = await handle(
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "project_get", arguments: { projectId: "42" } } },
    deps,
  );
  assert.equal(callRes.result.structuredContent.name, "projects/42");
  assert.equal(listAttempts, 3);
  assert.deepEqual(forwarded, [{ name: "project_get", arguments: { projectId: "42" } }]);
});

test("forwards resources/list, resources/templates/list, and resources/read with V1 fallback and legacy-v1-project handling", async () => {
  const v2Route = async () => ({
    kind: "stitch-hosted",
    endpoint: "https://stitch.googleapis.com/mcp/v2",
    mcpVersion: "v2",
    restBaseUrl: "https://stitch.googleapis.com",
    apiKey: "unit_test_v2_key",
    keySource: "env",
    timeoutMs: 10_000,
  });

  const seenMethods = [];
  const v2Fetch = async (_url, init) => {
    const rpc = JSON.parse(init.body);
    seenMethods.push(rpc.method);
    if (rpc.method === "resources/list") {
      return Response.json({
        jsonrpc: "2.0",
        id: rpc.id,
        result: { resources: [{ uri: "ui://stitch.googleapis.com/project-viewer", mimeType: "text/html;profile=mcp-app" }] },
      });
    }
    if (rpc.method === "resources/templates/list") {
      return Response.json({
        jsonrpc: "2.0",
        id: rpc.id,
        result: { resourceTemplates: [{ uriTemplate: "stitch://projects/{project_id}/files/{+path}" }] },
      });
    }
    if (rpc.method === "resources/read" && rpc.params.uri === "stitch://projects/999/files/DESIGN.md") {
      return Response.json({
        jsonrpc: "2.0",
        id: rpc.id,
        result: { contents: [{ uri: rpc.params.uri, mimeType: "text/markdown", text: "# Tokens" }] },
      });
    }
    if (rpc.method === "resources/read" && rpc.params.uri === "stitch://projects/legacy1/files/index.html") {
      return new Response("GetFile requires a Stitch canvas project, but this is a legacy project.", { status: 400 });
    }
    if (rpc.method === "tools/list") {
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { tools: [{ name: "canvas_list", inputSchema: { type: "object" } }] } });
    }
    if (rpc.method === "tools/call" && rpc.params.name === "canvas_list") {
      return new Response("ListCanvasNodes requires a Stitch canvas project, but this is a legacy project.", { status: 400 });
    }
    return new Response("not found", { status: 404 });
  };

  const deps = { route: v2Route, fetchImpl: v2Fetch, toolsCache: {} };
  const listed = await handle({ jsonrpc: "2.0", id: 1, method: "resources/list" }, deps);
  assert.equal(listed.result.resources[0].uri, "ui://stitch.googleapis.com/project-viewer");

  const templates = await handle({ jsonrpc: "2.0", id: 2, method: "resources/templates/list" }, deps);
  assert.equal(templates.result.resourceTemplates[0].uriTemplate, "stitch://projects/{project_id}/files/{+path}");

  const readOk = await handle(
    { jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "stitch://projects/999/files/DESIGN.md" } },
    deps,
  );
  assert.equal(readOk.result.contents[0].text, "# Tokens");

  const readLegacy = await handle(
    { jsonrpc: "2.0", id: 4, method: "resources/read", params: { uri: "stitch://projects/legacy1/files/index.html" } },
    deps,
  );
  assert.equal(readLegacy.error.code, -32002);
  assert.equal(readLegacy.error.data.reason, "legacy-v1-project");

  const callLegacy = await handle(
    { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "canvas_list", arguments: { projectId: "legacy1" } } },
    deps,
  );
  assert.equal(callLegacy.result.structuredContent.status, "unavailable");
  assert.equal(callLegacy.result.structuredContent.reason, "legacy-v1-project");
  assert.equal(callLegacy.result.structuredContent.httpStatus, 400);

  // V1 upstream without resources support falls back cleanly to empty arrays
  const unsupportedV1 = async (_url, init) => {
    const rpc = JSON.parse(init.body);
    return Response.json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Method not found" } });
  };
  const v1List = await handle({ jsonrpc: "2.0", id: 6, method: "resources/list" }, { route: HOSTED, fetchImpl: unsupportedV1 });
  assert.deepEqual(v1List.result, { resources: [] });
  const v1Tmpl = await handle(
    { jsonrpc: "2.0", id: 7, method: "resources/templates/list" },
    { route: HOSTED, fetchImpl: unsupportedV1 },
  );
  assert.deepEqual(v1Tmpl.result, { resourceTemplates: [] });
});

test("handle dispatches read-only Loop discovery tools over MCP tools/call", async () => {
  const seenUrls = [];
  const fetchImpl = async (url, init) => {
    assert.equal(init.method, "GET");
    seenUrls.push(url);
    if (url.includes("/v2alpha/workspaces?")) {
      return Response.json({ workspaces: [{ name: "workspaces/ws_demo", displayName: "Demo", repositories: ["r1"], users: ["u1"] }] });
    }
    if (url.includes("/goals?")) {
      return Response.json({ goals: [{ name: "workspaces/ws_demo/goals/g1", title: "G1", health: -1, healthReason: "ok", autonomyLevel: "CREATE_SUGGESTIONS" }] });
    }
    if (url.includes("/assessments?")) {
      return Response.json({
        assessments: [{
          name: "workspaces/ws_demo/assessments/a1",
          title: "Sol 1",
          spec: { summary: "Sum", specMarkdown: "# Body" },
          insights: ["workspaces/ws_demo/insights/i1"],
          solutionSetInfo: { recommendedRank: 1 },
        }],
      });
    }
    return new Response("unexpected", { status: 404 });
  };
  const deps = { route: HOSTED, fetchImpl };
  const ws = await handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "stitch_loop_list_workspaces", arguments: {} } }, deps);
  assert.equal(ws.result.structuredContent.workspaces[0].displayName, "Demo");
  const goals = await handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "stitch_loop_list_goals", arguments: { workspaceId: "ws_demo" } } }, deps);
  assert.equal(goals.result.structuredContent.goals[0].health, -1);
  const sols = await handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "stitch_loop_find_solutions", arguments: { workspaceId: "ws_demo", recommendedRank: 1 } } }, deps);
  assert.equal(sols.result.structuredContent.solutions[0].specMarkdownBytes, 6);
  assert.equal(seenUrls.length, 3);
});
