import "../../acp-runtime/test/isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  callUpstreamMcp,
  CANONICAL_1PASS_SELECTOR,
  describeRoute,
  downloadScreenAssets,
  findLoopSolutions,
  getLoopSolution,
  HOSTED_MCP_ENDPOINT,
  HOSTED_MCP_V2_ENDPOINT,
  listLoopGoals,
  listLoopWorkspaces,
  normalizeComparisonData,
  resolveFrom1PasswordDesktop,
  resolveRoute,
  saveLoopPlan,
  uploadFileToStitch,
  writeKeychainSecret,
} from "../client.mjs";

const KEY = "stitch_test_not_a_real_key_0000";
const hosted = {
  kind: "stitch-hosted",
  endpoint: HOSTED_MCP_ENDPOINT,
  restBaseUrl: "https://stitch.googleapis.com",
  apiKey: KEY,
  keySource: "keychain",
  timeoutMs: 2_000,
};

test("resolveRoute resolves disabled, env key, Keychain, and missing credentials", async () => {
  const noKeychain = async () => undefined;
  assert.equal((await resolveRoute({ STITCH_DISABLED: "1", STITCH_API_KEY: KEY }, noKeychain)).reason, "disabled");
  assert.equal((await resolveRoute({ STITCH_BASE_URL: "http://evil.example/mcp", STITCH_API_KEY: KEY }, noKeychain)).reason, "not-configured");

  const envRoute = await resolveRoute({ STITCH_API_KEY: KEY }, noKeychain);
  assert.equal(envRoute.kind, "stitch-hosted");
  assert.equal(envRoute.keySource, "env");
  assert.equal(envRoute.endpoint, HOSTED_MCP_ENDPOINT);
  assert.equal(envRoute.restBaseUrl, "https://stitch.googleapis.com");

  let askedService;
  const kcRoute = await resolveRoute({}, async (s) => ((askedService = s), KEY));
  assert.deepEqual([kcRoute.kind, kcRoute.keySource, askedService], ["stitch-hosted", "keychain", "google-stitch"]);

  const missing = await resolveRoute({}, noKeychain);
  assert.equal(missing.reason, "credentials-unavailable");
  assert.equal(describeRoute(missing).ready, false);

  // STITCH_MCP_VERSION=v2 and explicit /mcp/v2 route selection
  const v2EnvRoute = await resolveRoute({ STITCH_API_KEY: KEY, STITCH_MCP_VERSION: "v2" }, noKeychain);
  assert.equal(v2EnvRoute.kind, "stitch-hosted");
  assert.equal(v2EnvRoute.keySource, "env");
  assert.equal(v2EnvRoute.endpoint, HOSTED_MCP_V2_ENDPOINT);
  assert.equal(v2EnvRoute.mcpVersion, "v2");
  assert.equal(v2EnvRoute.restBaseUrl, "https://stitch.googleapis.com");
  const described = describeRoute(v2EnvRoute);
  assert.equal(described.mcpVersion, "v2");
  assert.ok(!JSON.stringify(described).includes(KEY));

  const explicitV2 = await resolveRoute({ STITCH_BASE_URL: "http://127.0.0.1:4321/mcp/v2", STITCH_API_KEY: KEY }, noKeychain);
  assert.equal(explicitV2.mcpVersion, "v2");
  assert.equal(explicitV2.restBaseUrl, "http://127.0.0.1:4321");

  const badVer = await resolveRoute({ STITCH_MCP_VERSION: "v9", STITCH_API_KEY: KEY }, noKeychain);
  assert.equal(badVer.reason, "not-configured");
});

test("callUpstreamMcp sends X-Goog-Api-Key and parses JSON and SSE responses without leaking key", async () => {
  const calls = [];
  const fetchJson = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: JSON.stringify({ name: "projects/123" }) }] },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };
  const outcome = await callUpstreamMcp("tools/call", { name: "create_project", arguments: { title: "Demo" } }, hosted, fetchJson);
  assert.equal(outcome.status, "ok");
  assert.equal(calls[0].url, HOSTED_MCP_ENDPOINT);
  assert.equal(calls[0].init.headers["X-Goog-Api-Key"], KEY);

  const fetchSse = async () =>
    new Response(
      'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"list_projects"}]}}\n\n',
      { status: 200, headers: { "Content-Type": "text/event-stream" } },
    );
  const sseOutcome = await callUpstreamMcp("tools/list", {}, hosted, fetchSse);
  assert.equal(sseOutcome.status, "ok");
  assert.equal(sseOutcome.result.tools[0].name, "list_projects");

  const leaked = await callUpstreamMcp(
    "tools/list",
    {},
    hosted,
    async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { leaked: KEY } }), { status: 200 }),
  );
  assert.equal(leaked.status, "unavailable");
  assert.equal(leaked.reason, "invalid-response");
  assert.ok(!JSON.stringify(leaked).includes(KEY));
});

test("uploadFileToStitch encodes local HTML in-process and POSTs to batchCreate", async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "stitch-upload-test-"));
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));
  const htmlFile = path.join(tmpDir, "home.html");
  await fs.writeFile(htmlFile, "<!doctype html><html><body>Hello</body></html>", "utf8");

  let seen;
  const fetchImpl = async (url, init) => {
    seen = { url, headers: init.headers, body: JSON.parse(init.body) };
    return new Response(
      JSON.stringify({ results: [{ screen: { name: "projects/123/screens/abc", title: "/" } }] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const res = await uploadFileToStitch({ projectId: "projects/123", filePath: htmlFile, title: "/" }, hosted, fetchImpl);
  assert.equal(res.status, "ok");
  assert.equal(seen.url, "https://stitch.googleapis.com/v1/projects/123/screens:batchCreate");
  assert.equal(seen.headers["X-Goog-Api-Key"], KEY);
  assert.equal(seen.body.requests[0].screen.screenType, "DOCUMENT");
  assert.equal(seen.body.requests[0].screen.deviceType, "DESKTOP");
  assert.equal(seen.body.requests[0].screen.htmlCode.mimeType, "text/html");
  assert.equal(
    Buffer.from(seen.body.requests[0].screen.htmlCode.fileContentBase64, "base64").toString("utf8"),
    "<!doctype html><html><body>Hello</body></html>",
  );

  // Explicit deviceType enum forwarding
  const mobileRes = await uploadFileToStitch(
    { projectId: "123", filePath: htmlFile, deviceType: "MOBILE" },
    hosted,
    fetchImpl,
  );
  assert.equal(mobileRes.status, "ok");
  assert.equal(seen.body.requests[0].screen.deviceType, "MOBILE");

  // Non-HTML omits deviceType unless explicitly provided
  const pngFile = path.join(tmpDir, "preview.png");
  await fs.writeFile(pngFile, Uint8Array.from([137, 80, 78, 71]));
  const pngRes = await uploadFileToStitch({ projectId: "123", filePath: pngFile }, hosted, fetchImpl);
  assert.equal(pngRes.status, "ok");
  assert.equal("deviceType" in seen.body.requests[0].screen, false);

  const tabletPng = await uploadFileToStitch({ projectId: "123", filePath: pngFile, deviceType: "TABLET" }, hosted, fetchImpl);
  assert.equal(tabletPng.status, "ok");
  assert.equal(seen.body.requests[0].screen.deviceType, "TABLET");

  // Invalid deviceType rejected cleanly before network
  const badDevice = await uploadFileToStitch(
    { projectId: "123", filePath: htmlFile, deviceType: "WATCH" },
    hosted,
    async () => assert.fail("Invalid deviceType must be rejected before fetch"),
  );
  assert.equal(badDevice.status, "unavailable");
  assert.equal(badDevice.reason, "unsupported-input");

  if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
    const unreadableFile = path.join(tmpDir, "unreadable.html");
    await fs.writeFile(unreadableFile, "<p>secret</p>", "utf8");
    await fs.chmod(unreadableFile, 0o000);
    t.after(() => fs.chmod(unreadableFile, 0o600).catch(() => {}));
    const unreadableRes = await uploadFileToStitch(
      { projectId: "projects/123", filePath: unreadableFile, title: "/unreadable" },
      hosted,
      fetchImpl,
    );
    assert.equal(unreadableRes.status, "unavailable");
    assert.equal(unreadableRes.reason, "unsupported-input");
  }
});

test("downloadScreenAssets fetches HTML and appends =w2560 to Google CDN screenshot URLs", async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "stitch-dl-test-"));
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

  const requestedUrls = [];
  const seenSignals = [];
  let seenMcpBody;
  const fetchImpl = async (url, init) => {
    requestedUrls.push(url);
    seenSignals.push(Boolean(init?.signal));
    if (url === HOSTED_MCP_ENDPOINT) {
      seenMcpBody = JSON.parse(init.body);
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            structuredContent: {
              name: "projects/123/screens/scr1",
              title: "Home Candidate 1",
              htmlCode: { downloadUrl: "https://storage.googleapis.com/stitch/home.html" },
              screenshot: { downloadUrl: "https://lh3.googleusercontent.com/stitch-thumb=w400" },
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === "https://storage.googleapis.com/stitch/home.html") {
      return new Response("<main>Candidate 1</main>", { status: 200 });
    }
    if (url === "https://lh3.googleusercontent.com/stitch-thumb=w2560") {
      return new Response(Uint8Array.from([137, 80, 78, 71]), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  const dl = await downloadScreenAssets(
    { projectId: "123", screenId: "scr1", outputDir: tmpDir, slug: "candidate-1" },
    hosted,
    fetchImpl,
  );
  assert.equal(dl.status, "ok");
  assert.deepEqual(seenMcpBody.params.arguments, { name: "projects/123/screens/scr1" });
  assert.ok(requestedUrls.includes("https://lh3.googleusercontent.com/stitch-thumb=w2560"));
  assert.ok(seenSignals.every(Boolean));
  assert.equal(await fs.readFile(dl.saved.htmlPath, "utf8"), "<main>Candidate 1</main>");
  assert.equal(dl.saved.screenshotBytes, 4);

  const failedDl = await downloadScreenAssets(
    { projectId: "123", screenId: "scr1", outputDir: tmpDir, slug: "candidate-fail" },
    hosted,
    async (url) => {
      if (url === HOSTED_MCP_ENDPOINT) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              structuredContent: {
                name: "projects/123/screens/scr1",
                htmlCode: { downloadUrl: "https://storage.googleapis.com/stitch/missing.html" },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("missing", { status: 502 });
    },
  );
  assert.equal(failedDl.status, "unavailable");
  assert.equal(failedDl.httpStatus, 502);

  let bodyAborted = false;
  const stalledDl = await downloadScreenAssets(
    { projectId: "123", screenId: "scr1", outputDir: tmpDir, slug: "candidate-stalled" },
    { ...hosted, timeoutMs: 40 },
    async (url, init) => {
      if (url === HOSTED_MCP_ENDPOINT) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              structuredContent: {
                name: "projects/123/screens/scr1",
                htmlCode: { downloadUrl: "https://storage.googleapis.com/stitch/stalled.html" },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      const stalledStream = new ReadableStream({
        start(controller) {
          init?.signal?.addEventListener(
            "abort",
            () => {
              bodyAborted = true;
              controller.error(new Error("aborted"));
            },
            { once: true },
          );
        },
      });
      return new Response(stalledStream, { status: 200 });
    },
  );
  assert.equal(stalledDl.status, "unavailable");
  assert.equal(stalledDl.reason, "transport");
  assert.equal(bodyAborted, true);
});

test("screen downloads follow only https redirects and stop reading oversized bodies", async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "stitch-redirect-"));
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));
  const requested = [];
  const redirected = await downloadScreenAssets(
    { projectId: "123", screenId: "scr1", outputDir: tmpDir, slug: "redirected" },
    hosted,
    async (url, init) => {
      requested.push({ url, redirect: init?.redirect });
      if (url === HOSTED_MCP_ENDPOINT) {
        return new Response(JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { structuredContent: { htmlCode: { downloadUrl: "https://storage.googleapis.com/stitch/home.html" } } },
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url === "https://storage.googleapis.com/stitch/home.html") {
        return new Response(null, { status: 302, headers: { Location: "https://storage.googleapis.com/stitch/real.html" } });
      }
      if (url === "https://storage.googleapis.com/stitch/real.html") {
        return new Response("<main>redirected</main>", { status: 200 });
      }
      return new Response("unexpected", { status: 500 });
    },
  );
  assert.equal(redirected.status, "ok");
  assert.equal(await fs.readFile(redirected.saved.htmlPath, "utf8"), "<main>redirected</main>");
  assert.ok(requested.some((call) => call.url === "https://storage.googleapis.com/stitch/real.html"));
  assert.ok(requested.filter((call) => call.url !== HOSTED_MCP_ENDPOINT).every((call) => call.redirect === "manual"));

  const httpRequested = [];
  const blocked = await downloadScreenAssets(
    { projectId: "123", screenId: "scr1", outputDir: tmpDir, slug: "blocked" },
    hosted,
    async (url) => {
      httpRequested.push(url);
      if (url === HOSTED_MCP_ENDPOINT) {
        return new Response(JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { structuredContent: { htmlCode: { downloadUrl: "https://storage.googleapis.com/stitch/jump.html" } } },
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(null, { status: 302, headers: { Location: "http://127.0.0.1/secret" } });
    },
  );
  assert.equal(blocked.status, "unavailable");
  assert.equal(httpRequested.includes("http://127.0.0.1/secret"), false);

  let closed = false;
  let cancelled = false;
  let pulls = 0;
  const huge = await callUpstreamMcp("tools/list", {}, hosted, async () => new Response(new ReadableStream({
    pull(controller) {
      pulls += 1;
      if (pulls > 20) {
        closed = true;
        controller.close();
        return;
      }
      controller.enqueue(new Uint8Array(1024 * 1024));
    },
    cancel() { cancelled = true; },
  }), { status: 200, headers: { "Content-Type": "application/json" } }));
  assert.equal(huge.status, "unavailable");
  assert.equal(huge.reason, "invalid-response");
  assert.equal(cancelled, true);
  assert.equal(closed, false);
});

test("the Loop solution read validates its inputs and returns only a matching plan", async () => {
  const args = { workspaceId: "ws_demo", solutionId: "option_a" };
  const badId = await getLoopSolution({ ...args, workspaceId: "workspaces/ws_demo" }, hosted, async () => {
    assert.fail("Invalid IDs must be rejected before a request");
  });
  assert.equal(badId.reason, "unsupported-input");

  const name = "workspaces/ws_demo/assessments/option_a";
  const rejectedResponses = [
    { name },
    { name: "workspaces/ws_other/assessments/option_a", spec: { specMarkdown: "# Wrong workspace" } },
    { name: "workspaces/ws_demo/assessments/option_b", spec: { specMarkdown: "# Wrong option" } },
    { name, spec: { specMarkdown: KEY } },
  ];
  for (const payload of rejectedResponses) {
    const result = await getLoopSolution(args, hosted, async () => Response.json(payload));
    assert.equal(result.reason, "invalid-response");
    assert.ok(!JSON.stringify(result).includes(KEY));
  }

  const missing = await getLoopSolution(args, hosted, async (_url, init) => {
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.body, undefined);
    return new Response(null, { status: 404 });
  });
  assert.equal(missing.reason, "not-found");
  assert.equal(missing.httpStatus, 404);
});

test("the Loop solution read cancels the response at the shared size limit", async () => {
  let cancelled = false;
  let pulls = 0;
  const chunk = new Uint8Array(1024 * 1024);
  const result = await getLoopSolution(
    { workspaceId: "ws_demo", solutionId: "option_a" },
    hosted,
    async () => new Response(new ReadableStream({
      pull(controller) {
        if (pulls++ < 18) controller.enqueue(chunk);
        else controller.close();
      },
      cancel() { cancelled = true; },
    })),
  );
  assert.equal(result.reason, "invalid-response");
  assert.equal(cancelled, true);
});

const planTarget = { workspaceId: "ws_demo", solutionId: "option_a" };
const savedPlan = {
  name: "workspaces/ws_demo/assessments/option_a",
  insights: ["workspaces/ws_demo/insights/start"],
  spec: { specMarkdown: "# Current plan\n" },
  updateTime: "2026-01-01T00:01:00Z",
};
const newPlan = { ...planTarget, specMarkdown: "# Revised plan\n" };

test("the Loop saver refuses a stale export or an unconfirmed option identity", async () => {
  const cases = [
    [newPlan, { ...savedPlan, name: "workspaces/ws_other/assessments/option_a" }, "invalid-response"],
    [newPlan, { ...savedPlan, name: "projects/elsewhere/assessments/option_a" }, "invalid-response"],
    [newPlan, { ...savedPlan, name: "workspaces/ws_demo/assessments/option_b" }, "invalid-response"],
    [{ ...newPlan, expectedUpdatedAt: "2026-01-01T00:00:00Z" }, savedPlan, "revision-mismatch"],
  ];
  for (const [args, assessment, reason] of cases) {
    const methods = [];
    const result = await saveLoopPlan(args, hosted, async (_url, { method }) => {
      methods.push(method);
      return Response.json(assessment);
    });
    assert.deepEqual(methods, ["GET"]);
    assert.equal(result.status, "unavailable");
    assert.equal(result.reason, reason);
    assert.equal(result.stage, "pre-read");
  }
});

test("the Loop saver skips an identical update and refuses overlapping saves", async () => {
  const gate = Promise.withResolvers();
  const existingPlan = { ...planTarget, specMarkdown: savedPlan.spec.specMarkdown };
  const methods = [];
  const first = saveLoopPlan(existingPlan, hosted, async (_url, { method }) => {
    methods.push(method);
    return gate.promise;
  });
  const overlapping = await saveLoopPlan(newPlan, hosted, async (_url, { method }) => {
    methods.push(method);
    return Response.json(savedPlan);
  });
  gate.resolve(Response.json(savedPlan));
  const unchanged = await first;
  assert.equal(overlapping.reason, "save-in-progress");
  assert.deepEqual(methods, ["GET"]);
  assert.equal(unchanged.status, "ok");
  assert.equal(unchanged.changed, false);

  const after = await saveLoopPlan(existingPlan, hosted, async () => Response.json(savedPlan));
  assert.equal(after.status, "ok");
});

test("the Loop saver distinguishes a rejected PATCH from an uncertain write", async () => {
  const cases = [
    [() => new Response(KEY, { status: 400 }), "unavailable", "unsupported-input", 400],
    [() => new Response(KEY, { status: 403 }), "unavailable", "authentication", 403],
    [() => new Response(KEY, { status: 500 }), "unverified", "transport", 500],
    [() => { throw new Error(KEY); }, "unverified", "transport", undefined],
  ];
  for (const [patch, status, reason, httpStatus] of cases) {
    const methods = [];
    const result = await saveLoopPlan(newPlan, hosted, async (_url, { method }) => {
      methods.push(method);
      return method === "PATCH" ? patch() : Response.json(savedPlan);
    });
    assert.deepEqual(methods, ["GET", "PATCH"]);
    assert.equal(result.status, status);
    assert.equal(result.reason, reason);
    assert.equal(result.httpStatus, httpStatus);
    assert.equal(result.stage, "patch");
    assert.ok(!JSON.stringify(result).includes(KEY));
  }
});

test("writeKeychainSecret passes secret over security -i stdin and never in argv", async () => {
  if (process.platform !== "darwin") return;
  let seenCmd;
  let seenArgs;
  let seenStdin = "";
  const fakeSpawn = (cmd, args) => {
    seenCmd = cmd;
    seenArgs = args;
    const handlers = {};
    return {
      stdin: {
        on: () => {},
        end: (chunk) => {
          seenStdin += String(chunk);
          setImmediate(() => handlers.close?.(0));
        },
      },
      on: (ev, fn) => {
        handlers[ev] = fn;
      },
      kill: () => {},
    };
  };
  await writeKeychainSecret("google-stitch", "maintainer", "super_secret_val_999", fakeSpawn);
  assert.equal(seenCmd, "/usr/bin/security");
  assert.deepEqual(seenArgs, ["-i"]);
  assert.ok(!seenArgs.join(" ").includes("super_secret_val_999"));
  assert.match(seenStdin, /add-generic-password -U -s "google-stitch" -a "maintainer" -w "super_secret_val_999"/);
});

test("resolveFrom1PasswordDesktop rejects ambient OP_* env and extracts concealed field", async () => {
  await assert.rejects(
    resolveFrom1PasswordDesktop(CANONICAL_1PASS_SELECTOR, { OP_SERVICE_ACCOUNT_TOKEN: "tok" }),
    /AMBIENT_OP_ENV_REFUSED/,
  );

  const val = await resolveFrom1PasswordDesktop(
    { ...CANONICAL_1PASS_SELECTOR, account: "example.invalid", item: "test", vault: "fixture" },
    { HOME: "/Users/test", USER: "test" },
    (_cmd, _args, _opts, cb) => {
      cb(
        null,
        JSON.stringify({
          id: CANONICAL_1PASS_SELECTOR.item,
          fields: [{ id: "credential", label: "credential", type: "CONCEALED", value: "stitch_live_key_123" }],
        }),
      );
    },
  );
  assert.equal(val, "stitch_live_key_123");
});

test("legacy V1 HTTP 400 'requires a Stitch canvas project' classifies as legacy-v1-project without leaking key", async () => {
  const v2Route = { ...hosted, endpoint: HOSTED_MCP_V2_ENDPOINT, mcpVersion: "v2" };
  const legacyText =
    "ListCanvasNodes requires a Stitch canvas project, but this is a legacy project. Upgrade it in Stitch or create a new project.";

  const http400 = await callUpstreamMcp("tools/call", { name: "canvas_list", arguments: {} }, v2Route, async () =>
    new Response(JSON.stringify({ error: { code: 400, message: `${legacyText} ${KEY}` } }), { status: 400 }),
  );
  assert.equal(http400.status, "unavailable");
  assert.equal(http400.reason, "legacy-v1-project");
  assert.equal(http400.httpStatus, 400);
  assert.match(http400.guidance, /legacy V1 project/i);
  assert.ok(!JSON.stringify(http400).includes(KEY));

  const nonLegacy400 = await callUpstreamMcp("tools/call", { name: "canvas_list", arguments: {} }, v2Route, async () =>
    new Response(`Bad request echoing ${KEY}`, { status: 400 }),
  );
  assert.equal(nonLegacy400.status, "unavailable");
  assert.equal(nonLegacy400.reason, "unsupported-input");
  assert.ok(!JSON.stringify(nonLegacy400).includes(KEY));

  const rpcErr = await callUpstreamMcp("tools/call", { name: "file_list", arguments: {} }, v2Route, async () =>
    Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: legacyText } }),
  );
  assert.equal(rpcErr.status, "unavailable");
  assert.equal(rpcErr.reason, "legacy-v1-project");

  const toolErr = await callUpstreamMcp("tools/call", { name: "canvas_list", arguments: {} }, v2Route, async () =>
    Response.json({
      jsonrpc: "2.0",
      id: 1,
      result: { isError: true, content: [{ type: "text", text: legacyText }] },
    }),
  );
  assert.equal(toolErr.status, "unavailable");
  assert.equal(toolErr.reason, "legacy-v1-project");
});

test("Loop discovery tools use strict GET-only requests, compact outputs, filters, and schema-drift normalization", async () => {
  const methods = [];
  const urls = [];
  const fetchWorkspaces = async (url, init) => {
    methods.push(init.method);
    urls.push(url);
    assert.equal(init.redirect, "error");
    assert.equal(init.body, undefined);
    return Response.json({
      workspaces: [
        {
          name: "workspaces/ws_1",
          displayName: "ExampleTeam",
          organization: "organizations/org_1",
          repositories: ["example-org/exampleteam", "example-org/store"],
          users: [{ email: "private@example.com" }, { email: "other@example.com" }],
        },
      ],
      nextPageToken: "tok_2",
    });
  };
  const wsRes = await listLoopWorkspaces({ pageSize: 10, pageToken: "tok_1" }, hosted, fetchWorkspaces);
  assert.equal(wsRes.status, "ok");
  assert.equal(urls[0], "https://stitch.googleapis.com/v2alpha/workspaces?pageSize=10&pageToken=tok_1");
  assert.deepEqual(wsRes.workspaces, [
    {
      name: "workspaces/ws_1",
      displayName: "ExampleTeam",
      organization: "organizations/org_1",
      repositoryCount: 2,
      userCount: 2,
    },
  ]);
  assert.equal(wsRes.nextPageToken, "tok_2");
  assert.ok(!JSON.stringify(wsRes).includes("private@example.com"));

  const goalsRes = await listLoopGoals({ workspaceId: "ws_1" }, hosted, async (url, init) => {
    methods.push(init.method);
    urls.push(url);
    return Response.json({
      goals: [
        {
          name: "workspaces/ws_1/goals/g1",
          title: "Checkout conversion",
          objective: "Reduce cart drop-off",
          health: -1,
          healthReason: "Missing telemetry",
          autonomyLevel: "CREATE_SUGGESTIONS",
          states: ["ACTIVE"],
        },
        {
          name: "workspaces/ws_1/goals/g2",
          objective: "Untracked title goal",
          health: -2,
          healthReason: "No recent runs",
          autonomyLevel: "CREATE_SUGGESTIONS",
        },
      ],
    });
  });
  assert.equal(goalsRes.status, "ok");
  assert.equal(urls[1], "https://stitch.googleapis.com/v2alpha/workspaces/ws_1/goals?pageSize=50");
  assert.equal(goalsRes.goals.length, 2);
  assert.equal(goalsRes.goals[0].health, -1);
  assert.equal(goalsRes.goals[0].healthReason, "Missing telemetry");
  assert.deepEqual(goalsRes.goals[0].states, ["ACTIVE"]);
  assert.equal(goalsRes.goals[1].title, null);
  assert.equal(goalsRes.goals[1].health, -2);
  assert.equal(goalsRes.goals[1].states, null);

  // normalizeComparisonData handles both flat {value,scope,risk} and live {axes:[...]}
  const flat = normalizeComparisonData({
    value: { level: "HIGH", justification: "Big lift" },
    scope: { level: "SMALL", justification: "2 files" },
    risk: { level: "LOW", justification: "Isolated" },
  });
  const liveAxes = normalizeComparisonData({
    axes: [
      { value: { level: "HIGH", justification: "Big lift" } },
      { scope: { level: "SMALL", justification: "2 files" } },
      { risk: { level: "LOW", justification: "Isolated" } },
    ],
  });
  assert.deepEqual(liveAxes, flat);

  const assessmentsPayload = {
    assessments: [
      {
        name: "workspaces/ws_1/assessments/sol_1",
        title: "Option 1",
        spec: { summary: "Fastest path", specMarkdown: "# Plan 1\nBody text" },
        insights: [{ name: "workspaces/ws_1/insights/ins_a", etag: 'W/"e1"' }],
        solutionSetInfo: { recommendedRank: 1, generationId: "gen_1" },
        comparisonData: {
          axes: [
            { value: { level: "HIGH", justification: "Strong ROI" } },
            { risk: { level: "LOW", justification: "Safe" } },
          ],
        },
        taskCreated: false,
        artifacts: [{ pullRequest: { url: "https://github.com/org/repo/pull/1", title: "PR 1" } }],
      },
      {
        name: "workspaces/ws_1/assessments/sol_2",
        title: "Option 2",
        spec: { summary: "Broader refactor", specMarkdown: "# Plan 2" },
        insights: ["workspaces/ws_1/insights/ins_b"],
        solutionSetInfo: { recommendedRank: 2 },
        comparisonData: { value: { level: "MEDIUM", justification: "Moderate" } },
        taskCreated: true,
      },
    ],
    nextPageToken: "next_sol",
  };
  const findAll = await findLoopSolutions({ workspaceId: "ws_1" }, hosted, async (url, init) => {
    methods.push(init.method);
    urls.push(url);
    return Response.json(assessmentsPayload);
  });
  assert.equal(findAll.status, "ok");
  assert.equal(urls[2], "https://stitch.googleapis.com/v2alpha/workspaces/ws_1/assessments?pageSize=50");
  assert.equal(findAll.solutions.length, 2);
  assert.equal(findAll.solutions[0].spec.summary, "Fastest path");
  assert.equal(findAll.solutions[0].specMarkdownBytes, Buffer.byteLength("# Plan 1\nBody text", "utf8"));
  assert.equal("specMarkdown" in findAll.solutions[0].spec, false);
  assert.deepEqual(findAll.solutions[0].insightEtags, { ins_a: 'W/"e1"' });
  assert.equal(findAll.solutions[0].comparisonData.value.level, "HIGH");
  assert.equal(findAll.solutions[0].artifacts[0].pullRequest.url, "https://github.com/org/repo/pull/1");
  assert.equal(findAll.solutions[1].comparisonData.value.level, "MEDIUM");
  assert.equal(findAll.solutions[1].taskCreated, true);

  const byInsight = await findLoopSolutions(
    { workspaceId: "ws_1", insightId: "workspaces/ws_1/insights/ins_a" },
    hosted,
    async () => Response.json(assessmentsPayload),
  );
  assert.deepEqual(byInsight.solutions.map((s) => s.title), ["Option 1"]);

  const byRank = await findLoopSolutions(
    { workspaceId: "ws_1", recommendedRank: 2 },
    hosted,
    async () => Response.json(assessmentsPayload),
  );
  assert.deepEqual(byRank.solutions.map((s) => s.title), ["Option 2"]);

  // getLoopSolution also normalizes live schema drifts
  const detail = await getLoopSolution({ workspaceId: "ws_1", solutionId: "sol_1" }, hosted, async () =>
    Response.json(assessmentsPayload.assessments[0]),
  );
  assert.equal(detail.status, "ok");
  assert.equal(detail.specMarkdown, "# Plan 1\nBody text");
  assert.equal(detail.comparisonData.value.level, "HIGH");
  assert.deepEqual(detail.insightEtags, { ins_a: 'W/"e1"' });
  assert.equal(detail.artifacts[0].pullRequest.title, "PR 1");
  assert.equal(detail.taskCreated, false);

  // Strict GET-only invariant
  assert.ok(methods.every((m) => m === "GET"));

  // Input validation rejects bad IDs/params before fetch
  const badWs = await listLoopGoals({ workspaceId: "../bad" }, hosted, async () => assert.fail("Must reject"));
  assert.equal(badWs.reason, "unsupported-input");
  const badPageSize = await listLoopWorkspaces({ pageSize: 500 }, hosted, async () => assert.fail("Must reject"));
  assert.equal(badPageSize.reason, "unsupported-input");
  const badRank = await findLoopSolutions({ workspaceId: "ws_1", recommendedRank: 0 }, hosted, async () => assert.fail("Must reject"));
  assert.equal(badRank.reason, "unsupported-input");
});
