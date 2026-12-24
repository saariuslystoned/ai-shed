import "../../acp-runtime/test/isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { promisify } from "node:util";

import {
  BATCHEXECUTE_PATH,
  STREAMED_QUERY_PATH,
  decodeRelevantPassages,
  decodeStreamedAnswer,
  describeRoute,
  resolveRoute,
} from "../client.mjs";
import { createServerHandler, getToolsForEnv } from "../server.mjs";

const execFileAsync = promisify(execFile);
const FIXTURE = JSON.parse(
  readFileSync(new URL("./fixtures/boq-envelopes.json", import.meta.url), "utf8"),
);
const SERVER_PATH = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../server.mjs");

const CITATION_OBJECT_UUID = "04955273-0cf1-4f27-b4d8-ddc8e46cee42";
const SOURCE_REVISION_UUID = "eb953b72-005c-40ed-a9bc-846c6053265b";
const BODY_PROSE_UUID = "99990000-1111-4222-8333-444444444444";
const FRAGMENT_PROSE_UUID = "77770000-1111-4222-8333-555555555555";

function formatBoqFrame(rpcId, payload) {
  const frame = [["wrb.fr", rpcId, JSON.stringify(payload), null, null, null, "generic"]];
  const chunk = `${JSON.stringify(frame)}\n`;
  return `)]}'\n\n${chunk.length}\n${chunk}`;
}

function formatStreamedAnswer(answerText, citedUuid, turnKey = null, extraCitationEntries = []) {
  const thinkingInner = JSON.stringify([
    ["Drafting grounded response...", null, turnKey, null, [null, null, null, [], 2]],
    null,
    null,
    null,
    false,
  ]);
  const responseBody = [
    [
      [
        0,
        answerText.length,
        [[[0, answerText.length, [`${answerText} (${BODY_PROSE_UUID})`]]]],
      ],
    ],
    [[[CITATION_OBJECT_UUID], [null, 0, Math.min(24, answerText.length)]]],
  ];
  const primaryCitation = [
    [CITATION_OBJECT_UUID],
    [
      null,
      null,
      0.95,
      [[null, 0, 64]],
      [
        [
          [
            0,
            64,
            [[[0, 64, [`Quoted source fragment mentioning ${FRAGMENT_PROSE_UUID}.`]]]],
          ],
        ],
      ],
      [[[citedUuid], SOURCE_REVISION_UUID]],
      [CITATION_OBJECT_UUID],
    ],
  ];
  const finalInner = JSON.stringify([
    [
      answerText,
      null,
      turnKey,
      null,
      [responseBody, null, null, [primaryCitation, ...extraCitationEntries], 1],
    ],
    null,
    null,
    null,
    true,
  ]);
  const f1 = `${JSON.stringify([["wrb.fr", null, thinkingInner]])}\n`;
  const f2 = `${JSON.stringify([["wrb.fr", null, finalInner]])}\n`;
  return `)]}'\n\n${f1.length}\n${f1}${f2.length}\n${f2}`;
}

function createBoqConversationStore({
  initialSessionIds = [FIXTURE.conversationIdExisting],
  initialTurnsBySession = {
    [FIXTURE.conversationIdExisting]: structuredClone(FIXTURE.rpcPayloads.khqZz[0]),
  },
} = {}) {
  const sessionOrder = [...initialSessionIds];
  const turnsBySession = new Map(
    Object.entries(initialTurnsBySession).map(([id, turns]) => [id, [...turns]]),
  );
  let turnSeq = 1;

  return {
    sessionOrder,
    turnsBySession,
    recordTurn(conversationId, questionText, answerText, turnId = `turn-${turnSeq++}`) {
      if (!sessionOrder.includes(conversationId)) {
        sessionOrder.unshift(conversationId);
      }
      const existing = turnsBySession.get(conversationId) || [];
      const answerRow = [
        turnId,
        [1730000100 + turnSeq, 0],
        2,
        null,
        [[answerText, null, [conversationId, turnId, 1]]],
        1,
      ];
      const questionRow = [`q-${turnId}`, [1730000099 + turnSeq, 0], 1, questionText];
      // `khqZz` returns newest-first: [answerRow, questionRow, ...older]
      turnsBySession.set(conversationId, [answerRow, questionRow, ...existing]);
      return turnId;
    },
    buildHptbtcPayload(limit = 200) {
      return [sessionOrder.slice(0, limit).map((id) => [id, "Thread"])];
    },
    buildKhqZzPayload(conversationId, limit = 100) {
      const rows = turnsBySession.get(conversationId) || [];
      return [rows.slice(0, limit)];
    },
  };
}

async function createSecureStorageState(
  dir,
  cookieValue = "SYNTHETIC_SID_COOKIE_VALUE_42",
  fileName = "storage_state.json",
  domain = ".google.com",
  extraCookies = [],
) {
  const filePath = path.join(dir, fileName);
  const content = JSON.stringify({
    cookies: [
      ...extraCookies,
      {
        name: "SID",
        value: cookieValue,
        domain,
        path: "/",
        expires: -1,
      },
      {
        name: "__Secure-1PSID",
        value: "SYNTHETIC_1PSID_VALUE",
        domain,
        path: "/",
        expires: -1,
      },
    ],
  });
  await fs.writeFile(filePath, content, { mode: 0o600 });
  await fs.chmod(filePath, 0o600);
  return filePath;
}

function createMockBoqFetch(recordedRequests = []) {
  const store = createBoqConversationStore();
  return async (url, init = {}) => {
    const parsedUrl = new URL(url);
    const bodyText = init.body ? String(init.body) : "";
    recordedRequests.push({
      url: parsedUrl.toString(),
      pathname: parsedUrl.pathname,
      searchParams: Object.fromEntries(parsedUrl.searchParams.entries()),
      method: init.method || "GET",
      redirect: init.redirect,
      headers: init.headers || {},
      body: bodyText,
    });

    if (parsedUrl.pathname === "/") {
      return new Response(FIXTURE.wizHtml, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }

    if (parsedUrl.pathname === BATCHEXECUTE_PATH) {
      const rpcId = parsedUrl.searchParams.get("rpcids");
      if (rpcId === "hPTbtc") {
        const innerParams = JSON.parse(JSON.parse(new URLSearchParams(bodyText).get("f.req"))[0][0][1]);
        const limit = typeof innerParams[3] === "number" ? innerParams[3] : 200;
        return new Response(formatBoqFrame(rpcId, store.buildHptbtcPayload(limit)), {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8" },
        });
      }
      if (rpcId === "khqZz") {
        const innerParams = JSON.parse(JSON.parse(new URLSearchParams(bodyText).get("f.req"))[0][0][1]);
        const convId = innerParams[3];
        const limit = typeof innerParams[4] === "number" ? innerParams[4] : 100;
        return new Response(formatBoqFrame(rpcId, store.buildKhqZzPayload(convId, limit)), {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8" },
        });
      }
      const payload = FIXTURE.rpcPayloads[rpcId];
      if (!payload) {
        return new Response("Not found", { status: 404 });
      }
      return new Response(formatBoqFrame(rpcId, payload), {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }

    if (parsedUrl.pathname === STREAMED_QUERY_PATH) {
      const outer = JSON.parse(new URLSearchParams(bodyText).get("f.req"));
      const inner = JSON.parse(outer[1]);
      const question = inner[1];
      const targetConvId = inner[4] || FIXTURE.conversationIdExisting;
      const answerText = "Grounded 9-slot answer synthesized from indexed sources.";
      const turnId = store.recordTurn(targetConvId, question, answerText);
      return new Response(
        formatStreamedAnswer(answerText, FIXTURE.sourceIdAlpha, [targetConvId, turnId, 1]),
        {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8" },
        },
      );
    }

    return new Response("Unexpected route", { status: 404 });
  };
}

test("default observe mode registers 7 strictly read-only tools and rejects notebook_ask", async () => {
  const tools = getToolsForEnv({});
  assert.equal(tools.length, 7);
  assert.deepEqual(
    tools.map((t) => t.name),
    [
      "notebooklm_status",
      "notebook_list",
      "notebook_get",
      "source_list",
      "source_read",
      "notebook_search_passages",
      "quota_status",
    ],
  );
  for (const tool of tools) {
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
  }

  const dispatch = createServerHandler({ env: {} });
  const listRes = await dispatch({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(listRes.result.tools.length, 7);

  const askRes = await dispatch({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "notebook_ask",
      arguments: { notebookId: FIXTURE.notebookIdAllowed, question: "Test?" },
    },
  });
  assert.equal(askRes.error.code, -32602);
  assert.match(askRes.error.message, /disabled in default observe mode/);
});

test("opt-in query mode (AI_SHED_NOTEBOOKLM_ENABLE_ASK=1) registers 8 tools with zero structural mutations", () => {
  const tools = getToolsForEnv({ AI_SHED_NOTEBOOKLM_ENABLE_ASK: "1" });
  assert.equal(tools.length, 8);
  const askTool = tools.find((t) => t.name === "notebook_ask");
  assert.ok(askTool);
  assert.equal(askTool.annotations.readOnlyHint, false);
  assert.equal(askTool.annotations.destructiveHint, false);

  const forbiddenPrefixes = ["notebook_create", "notebook_delete", "source_add", "source_delete", "studio_"];
  for (const tool of tools) {
    for (const prefix of forbiddenPrefixes) {
      assert.equal(tool.name.startsWith(prefix), false);
    }
  }
});

test("session resolution enforces 0600 permissions, symlink refusal, master_token refusal, and value-free status", async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "notebooklm-mcp-auth-"));
  t.after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const secretCookie = "SUPER_SECRET_SID_COOKIE_DO_NOT_LEAK";
  const storagePath = await createSecureStorageState(tmpDir, secretCookie);

  // 1. Valid 0600 explicit storage_state.json succeeds and never leaks secret values or host paths
  const validRoute = await resolveRoute({ AI_SHED_NOTEBOOKLM_STORAGE_STATE: storagePath });
  assert.equal(validRoute.kind, "notebooklm-web");
  const summary = describeRoute(validRoute);
  assert.equal(summary.ready, true);
  assert.equal(summary.rawCredentialsExposed, false);
  const serialized = JSON.stringify(summary);
  assert.equal(serialized.includes(secretCookie), false);
  assert.equal(serialized.includes(tmpDir), false);

  // 2. Group/world-readable storage_state.json (0644) fails closed
  if (process.platform !== "win32") {
    await fs.chmod(storagePath, 0o644);
    const insecureRoute = await resolveRoute({ AI_SHED_NOTEBOOKLM_STORAGE_STATE: storagePath });
    assert.equal(insecureRoute.kind, "none");
    assert.equal(insecureRoute.reason, "insecure-permissions");
    await fs.chmod(storagePath, 0o600);
  }

  // 3. Symlinked storage_state.json fails closed
  const symlinkPath = path.join(tmpDir, "linked_storage_state.json");
  await fs.symlink(storagePath, symlinkPath);
  const symlinkRoute = await resolveRoute({ AI_SHED_NOTEBOOKLM_STORAGE_STATE: symlinkPath });
  assert.equal(symlinkRoute.kind, "none");
  assert.equal(symlinkRoute.reason, "insecure-storage-state");

  // 4. master_token.json path, env var, and JSON key are all refused
  const masterPath = path.join(tmpDir, "master_token.json");
  await fs.writeFile(masterPath, JSON.stringify({ master_token: "aas_et/123" }), { mode: 0o600 });
  const byPath = await resolveRoute({ AI_SHED_NOTEBOOKLM_STORAGE_STATE: masterPath });
  assert.equal(byPath.reason, "master-token-refused");

  const byEnv = await resolveRoute({
    AI_SHED_NOTEBOOKLM_STORAGE_STATE: storagePath,
    AI_SHED_NOTEBOOKLM_MASTER_TOKEN: "aas_et/secret",
  });
  assert.equal(byEnv.reason, "master-token-refused");

  const disguisedMaster = path.join(tmpDir, "disguised_state.json");
  await fs.writeFile(disguisedMaster, JSON.stringify({ master_token: "aas_et/secret" }), { mode: 0o600 });
  await fs.chmod(disguisedMaster, 0o600);
  const byJsonKey = await resolveRoute({ AI_SHED_NOTEBOOKLM_STORAGE_STATE: disguisedMaster });
  assert.equal(byJsonKey.reason, "master-token-refused");

  // 5. Named profile fails closed when missing instead of silently falling back to default profile
  const defaultDir = path.join(tmpDir, ".notebooklm");
  await fs.mkdir(defaultDir, { recursive: true });
  await createSecureStorageState(defaultDir, secretCookie);
  const missingNamed = await resolveRoute(
    { AI_SHED_NOTEBOOKLM_PROFILE: "work-profile" },
    { homeDir: tmpDir },
  );
  assert.equal(missingNamed.kind, "none");
  assert.equal(missingNamed.reason, "credentials-unavailable");
  assert.equal(missingNamed.profile, "work-profile");
});

test("end-to-end Boq wire contract replay covers all 8 tools, TailwindDoc & ASU5Oe schemas, allowlist gating, and 9-slot ask", async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "notebooklm-mcp-wire-"));
  t.after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const secretCookie = "CANARY_COOKIE_998877";
  const storagePath = await createSecureStorageState(tmpDir, secretCookie);
  const requests = [];
  const mockFetch = createMockBoqFetch(requests);

  const env = {
    AI_SHED_NOTEBOOKLM_STORAGE_STATE: storagePath,
    AI_SHED_NOTEBOOKLM_ALLOWED_IDS: FIXTURE.notebookIdAllowed,
    AI_SHED_NOTEBOOKLM_ENABLE_ASK: "1",
  };
  const dispatch = createServerHandler({ env, fetchImpl: mockFetch });

  async function callTool(name, args = {}) {
    const response = await dispatch({
      jsonrpc: "2.0",
      id: name,
      method: "tools/call",
      params: { name, arguments: args },
    });
    assert.equal(response.error, undefined);
    const text = response.result.content[0].text;
    assert.equal(text.includes(secretCookie), false);
    assert.equal(text.includes("SYNTHETIC_CSRF_TOKEN_99"), false);
    return response.result.structuredContent;
  }

  // 1. notebook_list filters out non-allowlisted notebooks
  const listed = await callTool("notebook_list");
  assert.equal(listed.status, "ok");
  assert.equal(listed.untrusted_content, true);
  assert.equal(listed.count, 1);
  assert.equal(listed.notebooks[0].notebookId, FIXTURE.notebookIdAllowed);

  // 2. Disallowed notebookId is rejected locally BEFORE any additional RPC
  const reqCountBeforeBlocked = requests.length;
  const blocked = await callTool("notebook_get", { notebookId: FIXTURE.notebookIdBlocked });
  assert.equal(blocked.status, "unavailable");
  assert.equal(blocked.reason, "notebook-not-allowed");
  assert.equal(requests.length, reqCountBeforeBlocked);

  // 3. notebook_get fetches both rLM1Ne and EEr8Nb (Connected Apps preferences)
  const got = await callTool("notebook_get", { notebookId: FIXTURE.notebookIdAllowed });
  assert.equal(got.status, "ok");
  assert.equal(got.untrusted_content, true);
  assert.equal(got.notebook.sourceCount, 1);
  assert.deepEqual(got.notebook.connectedApps, [
    {
      toolsetId: "google-drive",
      displayName: "Google Drive",
      enabled: true,
      tools: ["search_drive", "read_drive_file"],
    },
  ]);

  // 4. source_list returns indexed source metadata
  const sources = await callTool("source_list", { notebookId: FIXTURE.notebookIdAllowed });
  assert.equal(sources.status, "ok");
  assert.equal(sources.count, 1);
  assert.equal(sources.sources[0].sourceId, FIXTURE.sourceIdAlpha);
  assert.equal(sources.sources[0].wordCount, 1420);

  // 5. source_read verifies membership via rLM1Ne, then decodes TailwindDoc paragraphs + tables + tr032e guide
  const sourceRead = await callTool("source_read", {
    notebookId: FIXTURE.notebookIdAllowed,
    sourceId: FIXTURE.sourceIdAlpha,
  });
  assert.equal(sourceRead.status, "ok");
  assert.equal(sourceRead.untrusted_content, true);
  assert.equal(
    sourceRead.source.content,
    "First indexed paragraph from NotebookLM.\n\nSecond indexed paragraph with grounded details.\n\nRPC ID | ASU5Oe",
  );
  assert.equal(sourceRead.source.guide.summary, "Concise architecture summary.");
  assert.deepEqual(sourceRead.source.guide.keywords, ["boq", "rpc", "read-only"]);

  // 6. notebook_search_passages sends live [notebookId, query, null, [1], [[[sourceId]]]] and decodes nested parts/rank/span
  const passagesFiltered = await callTool("notebook_search_passages", {
    notebookId: FIXTURE.notebookIdAllowed,
    query: "grounded passage",
    limit: 5,
    sourceIds: [FIXTURE.sourceIdAlpha],
  });
  assert.equal(passagesFiltered.status, "ok");
  assert.equal(passagesFiltered.untrusted_content, true);
  assert.equal(passagesFiltered.count, 2);
  assert.deepEqual(passagesFiltered.passages[0], {
    sourceId: FIXTURE.sourceIdAlpha,
    passage: "Grounded passage alpha matching query.",
    rank: 1,
    span: { start: 0, end: 39 },
  });
  assert.deepEqual(passagesFiltered.passages[1], {
    sourceId: FIXTURE.sourceIdAlpha,
    passage: "Grounded passage beta matching query.",
    rank: 2,
    span: { start: 40, end: 77 },
  });

  // Also verify unfiltered ASU5Oe sends 4-slot [notebookId, query, null, [1]] and applies client-side limit
  const passagesLimited = await callTool("notebook_search_passages", {
    notebookId: FIXTURE.notebookIdAllowed,
    query: "grounded passage",
    limit: 1,
  });
  assert.equal(passagesLimited.status, "ok");
  assert.equal(passagesLimited.count, 1);

  const asuRequests = requests.filter((r) => r.searchParams.rpcids === "ASU5Oe");
  assert.equal(asuRequests.length, 2);
  const asuFilteredParams = JSON.parse(JSON.parse(new URLSearchParams(asuRequests[0].body).get("f.req"))[0][0][1]);
  assert.deepEqual(asuFilteredParams, [
    FIXTURE.notebookIdAllowed,
    "grounded passage",
    null,
    [1],
    [[[FIXTURE.sourceIdAlpha]]],
  ]);
  const asuUnfilteredParams = JSON.parse(JSON.parse(new URLSearchParams(asuRequests[1].body).get("f.req"))[0][0][1]);
  assert.deepEqual(asuUnfilteredParams, [
    FIXTURE.notebookIdAllowed,
    "grounded passage",
    null,
    [1],
  ]);

  // 7. quota_status calls EylDcb
  const quota = await callTool("quota_status");
  assert.equal(quota.status, "ok");
  assert.equal(quota.quota.available, true);
  assert.equal(quota.quota.summarySlots, 2);

  // 8. Default notebook_ask sends slot[4] === null in GenerateFreeFormStreamed and resolves persisted conversationId via hPTbtc
  const askedNew = await callTool("notebook_ask", {
    notebookId: FIXTURE.notebookIdAllowed,
    question: "Start a persisted notebook thread.",
  });
  assert.equal(askedNew.status, "ok");
  assert.equal(askedNew.untrusted_content, true);
  assert.equal(askedNew.conversationId, FIXTURE.conversationIdExisting);
  assert.equal(askedNew.answer, "Grounded 9-slot answer synthesized from indexed sources.");
  assert.deepEqual(askedNew.citedSourceIds, [FIXTURE.sourceIdAlpha]);

  // Passing citedSourceIds directly into source_read and source-filtered notebook_search_passages succeeds
  const citedRead = await callTool("source_read", {
    notebookId: FIXTURE.notebookIdAllowed,
    sourceId: askedNew.citedSourceIds[0],
  });
  assert.equal(citedRead.status, "ok");
  const citedSearch = await callTool("notebook_search_passages", {
    notebookId: FIXTURE.notebookIdAllowed,
    query: "grounded passage",
    sourceIds: askedNew.citedSourceIds,
  });
  assert.equal(citedSearch.status, "ok");

  // 9. Explicit allowed conversationId verifies hPTbtc membership first and sends slot[4] === conversationIdExisting
  const askedExplicit = await callTool("notebook_ask", {
    notebookId: FIXTURE.notebookIdAllowed,
    question: "Summarize the architecture.",
    conversationId: FIXTURE.conversationIdExisting,
  });
  assert.equal(askedExplicit.status, "ok");
  assert.equal(askedExplicit.conversationId, FIXTURE.conversationIdExisting);

  const streamReqs = requests.filter((r) => r.pathname === STREAMED_QUERY_PATH);
  assert.equal(streamReqs.length, 2);
  const firstStreamInner = JSON.parse(JSON.parse(new URLSearchParams(streamReqs[0].body).get("f.req"))[1]);
  assert.equal(firstStreamInner.length, 9);
  assert.equal(firstStreamInner[4], null);
  assert.equal(firstStreamInner[7], FIXTURE.notebookIdAllowed);

  const streamReq = streamReqs[1];
  assert.equal(streamReq.redirect, "manual");
  const streamForm = new URLSearchParams(streamReq.body);
  assert.equal(streamForm.get("at"), "SYNTHETIC_CSRF_TOKEN_99");
  const streamOuter = JSON.parse(streamForm.get("f.req"));
  assert.equal(streamOuter[0], null);
  const streamInner = JSON.parse(streamOuter[1]);
  assert.equal(streamInner.length, 9);
  assert.deepEqual(streamInner[0], [[[FIXTURE.sourceIdAlpha]]]);
  assert.equal(streamInner[1], "Summarize the architecture.");
  assert.equal(streamInner[2], null);
  assert.equal(streamInner[4], FIXTURE.conversationIdExisting);
  assert.equal(streamInner[5], null);
  assert.equal(streamInner[6], null);
  assert.equal(streamInner[7], FIXTURE.notebookIdAllowed);
  assert.equal(streamInner[8], 1);
});

test("cross-notebook sourceId is rejected before hizoJc, tr032e, ASU5Oe, or GenerateFreeFormStreamed", async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "notebooklm-mcp-membership-"));
  t.after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const storagePath = await createSecureStorageState(tmpDir, "MEMBERSHIP_COOKIE");
  const requests = [];
  const dispatch = createServerHandler({
    env: {
      AI_SHED_NOTEBOOKLM_STORAGE_STATE: storagePath,
      AI_SHED_NOTEBOOKLM_ALLOWED_IDS: FIXTURE.notebookIdAllowed,
      AI_SHED_NOTEBOOKLM_ENABLE_ASK: "1",
    },
    fetchImpl: createMockBoqFetch(requests),
  });

  async function callTool(name, args) {
    const res = await dispatch({
      jsonrpc: "2.0",
      id: name,
      method: "tools/call",
      params: { name, arguments: args },
    });
    return res.result.structuredContent;
  }

  // 1. source_read with foreign sourceId fails closed before hizoJc or tr032e
  const readForeign = await callTool("source_read", {
    notebookId: FIXTURE.notebookIdAllowed,
    sourceId: FIXTURE.sourceIdForeign,
  });
  assert.equal(readForeign.status, "unavailable");
  assert.equal(readForeign.reason, "source-not-in-notebook");
  assert.equal(requests.some((r) => r.searchParams.rpcids === "hizoJc"), false);
  assert.equal(requests.some((r) => r.searchParams.rpcids === "tr032e"), false);

  // 2. notebook_search_passages with foreign sourceIds fails closed before ASU5Oe
  const searchForeign = await callTool("notebook_search_passages", {
    notebookId: FIXTURE.notebookIdAllowed,
    query: "secret",
    sourceIds: [FIXTURE.sourceIdForeign],
  });
  assert.equal(searchForeign.status, "unavailable");
  assert.equal(searchForeign.reason, "source-not-in-notebook");
  assert.equal(requests.some((r) => r.searchParams.rpcids === "ASU5Oe"), false);

  // 3. Sync notebook_ask with foreign sourceIds fails closed before hPTbtc or GenerateFreeFormStreamed
  const askForeignSync = await callTool("notebook_ask", {
    notebookId: FIXTURE.notebookIdAllowed,
    question: "Summarize foreign source",
    sourceIds: [FIXTURE.sourceIdForeign],
    reuseLatestThread: true,
  });
  assert.equal(askForeignSync.status, "unavailable");
  assert.equal(askForeignSync.reason, "source-not-in-notebook");
  assert.equal(requests.some((r) => r.searchParams.rpcids === "hPTbtc"), false);
  assert.equal(requests.some((r) => r.pathname === STREAMED_QUERY_PATH), false);

  // 4. Detached notebook_ask with foreign sourceIds fails closed on poll without calling GenerateFreeFormStreamed
  const askForeignDetached = await callTool("notebook_ask", {
    notebookId: FIXTURE.notebookIdAllowed,
    question: "Detached foreign source",
    sourceIds: [FIXTURE.sourceIdForeign],
    detach: true,
  });
  assert.equal(askForeignDetached.status, "ok");
  let polled;
  for (let i = 0; i < 20; i++) {
    polled = await callTool("notebook_ask", { taskId: askForeignDetached.task.taskId });
    if (polled.task?.state !== "running") break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(polled.status, "unavailable");
  assert.equal(polled.reason, "source-not-in-notebook");
  assert.equal(requests.some((r) => r.pathname === STREAMED_QUERY_PATH), false);

  // 5. Explicit foreign conversationId (sync & detached) fails closed via hPTbtc before GenerateFreeFormStreamed
  const askForeignConvSync = await callTool("notebook_ask", {
    notebookId: FIXTURE.notebookIdAllowed,
    question: "Continue foreign conversation",
    conversationId: FIXTURE.conversationIdForeign,
  });
  assert.equal(askForeignConvSync.status, "unavailable");
  assert.equal(askForeignConvSync.reason, "conversation-not-in-notebook");
  assert.equal(requests.some((r) => r.pathname === STREAMED_QUERY_PATH), false);

  const askBlankConv = await callTool("notebook_ask", {
    notebookId: FIXTURE.notebookIdAllowed,
    question: "Blank conversationId",
    conversationId: "   ",
    detach: true,
  });
  assert.equal(askBlankConv.status, "unavailable");
  assert.equal(askBlankConv.reason, "unsupported-input");

  const askForeignConvDetached = await callTool("notebook_ask", {
    notebookId: FIXTURE.notebookIdAllowed,
    question: "Detached foreign conversation",
    conversationId: FIXTURE.conversationIdForeign,
    detach: true,
  });
  assert.equal(askForeignConvDetached.status, "ok");
  let polledConv;
  for (let i = 0; i < 20; i++) {
    polledConv = await callTool("notebook_ask", { taskId: askForeignConvDetached.task.taskId });
    if (polledConv.task?.state !== "running") break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(polledConv.status, "unavailable");
  assert.equal(polledConv.reason, "conversation-not-in-notebook");
  assert.equal(requests.some((r) => r.pathname === STREAMED_QUERY_PATH), false);
});

test("detached taskId polling reauthorizes credentials, session identity, and allowlist, and preserves all 32 live tasks", async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "notebooklm-mcp-tasks-"));
  t.after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const storageA = await createSecureStorageState(tmpDir, "SESSION_COOKIE_PROFILE_A", "state_a.json");
  const storageB = await createSecureStorageState(tmpDir, "SESSION_COOKIE_PROFILE_B", "state_b.json");
  const mutableEnv = {
    AI_SHED_NOTEBOOKLM_STORAGE_STATE: storageA,
    AI_SHED_NOTEBOOKLM_ALLOWED_IDS: FIXTURE.notebookIdAllowed,
    AI_SHED_NOTEBOOKLM_ENABLE_ASK: "1",
  };
  const dispatch = createServerHandler({
    env: mutableEnv,
    fetchImpl: createMockBoqFetch(),
  });

  async function callAsk(args) {
    const res = await dispatch({
      jsonrpc: "2.0",
      id: "ask",
      method: "tools/call",
      params: { name: "notebook_ask", arguments: args },
    });
    return res.result.structuredContent;
  }

  // Fill all 32 MAX_RETAINED_TASKS slots and verify polling never evicts live tasks
  const taskIds = [];
  for (let i = 0; i < 32; i++) {
    const started = await callAsk({
      notebookId: FIXTURE.notebookIdAllowed,
      question: `Question #${i}`,
      detach: true,
    });
    assert.equal(started.status, "ok");
    taskIds.push(started.task.taskId);
  }

  // Wait for completion and poll oldest + newest repeatedly at full capacity (size === 32)
  let oldestResult;
  for (let i = 0; i < 20; i++) {
    oldestResult = await callAsk({ taskId: taskIds[0] });
    if (oldestResult.task?.state !== "running") break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(oldestResult.status, "ok");
  assert.equal(oldestResult.task.state, "completed");

  const newestResult = await callAsk({ taskId: taskIds[31] });
  assert.equal(newestResult.status, "ok");
  // Re-poll taskIds[0] after polling taskIds[31] at capacity -> still present!
  const oldestAgain = await callAsk({ taskId: taskIds[0] });
  assert.equal(oldestAgain.status, "ok");
  assert.equal(oldestAgain.task.taskId, taskIds[0]);

  // 1. Swapping to a different browser session cookie refuses taskId poll with authentication
  mutableEnv.AI_SHED_NOTEBOOKLM_STORAGE_STATE = storageB;
  const wrongSession = await callAsk({ taskId: taskIds[0] });
  assert.equal(wrongSession.status, "unavailable");
  assert.equal(wrongSession.reason, "authentication");

  // 2. Removing the notebook from AI_SHED_NOTEBOOKLM_ALLOWED_IDS refuses taskId poll with notebook-not-allowed
  mutableEnv.AI_SHED_NOTEBOOKLM_STORAGE_STATE = storageA;
  mutableEnv.AI_SHED_NOTEBOOKLM_ALLOWED_IDS = FIXTURE.notebookIdBlocked;
  const revokedAllowlist = await callAsk({ taskId: taskIds[0] });
  assert.equal(revokedAllowlist.status, "unavailable");
  assert.equal(revokedAllowlist.reason, "notebook-not-allowed");

  // 3. Insecure permissions / removed credentials refuse taskId poll instead of returning cached answer
  mutableEnv.AI_SHED_NOTEBOOKLM_ALLOWED_IDS = FIXTURE.notebookIdAllowed;
  if (process.platform !== "win32") {
    await fs.chmod(storageA, 0o644);
    const insecurePoll = await callAsk({ taskId: taskIds[0] });
    assert.equal(insecurePoll.status, "unavailable");
    assert.equal(insecurePoll.reason, "insecure-permissions");
    await fs.chmod(storageA, 0o600);
  }
  await fs.rm(storageA);
  const deletedCredsPoll = await callAsk({ taskId: taskIds[0] });
  assert.equal(deletedCredsPoll.status, "unavailable");
  assert.equal(deletedCredsPoll.reason, "credentials-unavailable");
});

test("redirect to Google login and stalled response streams fail closed without leaking cookies", async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "notebooklm-mcp-edge-"));
  t.after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });
  const storagePath = await createSecureStorageState(tmpDir, "REDIRECT_TEST_COOKIE");

  // 1. 302 redirect to ServiceLogin fails with authentication
  const redirectDispatch = createServerHandler({
    env: { AI_SHED_NOTEBOOKLM_STORAGE_STATE: storagePath },
    fetchImpl: async () =>
      new Response("", {
        status: 302,
        headers: { location: "https://accounts.google.com/ServiceLogin" },
      }),
  });
  const redirectRes = await redirectDispatch({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "notebook_list", arguments: {} },
  });
  assert.equal(redirectRes.result.structuredContent.status, "unavailable");
  assert.equal(redirectRes.result.structuredContent.reason, "authentication");

  // 2. Stalled HTTP 200 body stream is aborted by timeoutMs
  let bodyAborted = false;
  const stallDispatch = createServerHandler({
    env: {
      AI_SHED_NOTEBOOKLM_STORAGE_STATE: storagePath,
      AI_SHED_NOTEBOOKLM_TIMEOUT_MS: "1000",
    },
    fetchImpl: async (_url, init) => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("<!doctype html>"));
          init.signal.addEventListener("abort", () => {
            bodyAborted = true;
            controller.error(Object.assign(new Error("Aborted"), { name: "AbortError" }));
          });
        },
      });
      return new Response(stream, { status: 200 });
    },
  });
  const stallRes = await stallDispatch({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "notebook_list", arguments: {} },
  });
  assert.equal(bodyAborted, true);
  assert.equal(stallRes.result.structuredContent.status, "unavailable");
  assert.equal(stallRes.result.structuredContent.reason, "transport");
});

test("overlapping new notebook_ask calls correlate each response to its originating conversationId and fail closed on ambiguity", async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "notebooklm-mcp-overlap-"));
  t.after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });
  const storagePath = await createSecureStorageState(tmpDir, "OVERLAP_COOKIE");

  // 1. Interleaved two-ask race with #659-style ephemeral stream IDs (not in hPTbtc):
  //    Both server-side threads (`convAlpha`, `convBeta`) are created before either post-query
  //    `hPTbtc` lookup runs, and `hPTbtc` returns `convBeta` first (latest) for BOTH lookups.
  const convAlpha = "aaaa1111-2222-4333-8444-000000000001";
  const convBeta = "bbbb2222-3333-4444-8555-000000000002";
  const overlapStore = createBoqConversationStore();
  let inFlightNewStreams = 0;
  let releaseBarrier;
  const bothCreatedBarrier = new Promise((resolve) => {
    releaseBarrier = resolve;
  });
  const followUpTargets = [];

  const overlapFetch = async (url, init = {}) => {
    const parsedUrl = new URL(url);
    const bodyText = init.body ? String(init.body) : "";
    if (parsedUrl.pathname === "/") {
      return new Response(FIXTURE.wizHtml, { status: 200 });
    }
    if (parsedUrl.pathname === BATCHEXECUTE_PATH) {
      const rpcId = parsedUrl.searchParams.get("rpcids");
      if (rpcId === "hPTbtc") {
        const innerParams = JSON.parse(JSON.parse(new URLSearchParams(bodyText).get("f.req"))[0][0][1]);
        return new Response(formatBoqFrame(rpcId, overlapStore.buildHptbtcPayload(innerParams[3] || 200)), {
          status: 200,
        });
      }
      if (rpcId === "khqZz") {
        const innerParams = JSON.parse(JSON.parse(new URLSearchParams(bodyText).get("f.req"))[0][0][1]);
        return new Response(
          formatBoqFrame(rpcId, overlapStore.buildKhqZzPayload(innerParams[3], innerParams[4] || 100)),
          { status: 200 },
        );
      }
      return new Response(formatBoqFrame(rpcId, FIXTURE.rpcPayloads[rpcId]), { status: 200 });
    }
    if (parsedUrl.pathname === STREAMED_QUERY_PATH) {
      const inner = JSON.parse(JSON.parse(new URLSearchParams(bodyText).get("f.req"))[1]);
      const question = inner[1];
      const explicitConvId = inner[4];

      if (explicitConvId === null) {
        const isAlpha = question.includes("Alpha");
        const assignedId = isAlpha ? convAlpha : convBeta;
        const answerText = isAlpha ? "Grounded answer for Alpha." : "Grounded answer for Beta.";
        overlapStore.recordTurn(assignedId, question, answerText, isAlpha ? "srv-turn-a" : "srv-turn-b");
        // Force `convBeta` to sit at index 0 (latest) in `hPTbtc` regardless of arrival micro-order
        if (overlapStore.sessionOrder.includes(convAlpha) && overlapStore.sessionOrder.includes(convBeta)) {
          overlapStore.sessionOrder.splice(
            0,
            overlapStore.sessionOrder.length,
            convBeta,
            convAlpha,
            FIXTURE.conversationIdExisting,
          );
        }
        inFlightNewStreams += 1;
        if (inFlightNewStreams >= 2) {
          releaseBarrier();
        }
        await bothCreatedBarrier;
        // Return #659-style ephemeral per-stream IDs NOT present in `hPTbtc` so correlation
        // MUST prove `khqZz` turn-history matching rather than latest-session selection.
        const ephemeralStreamId = isAlpha
          ? "ephemeral-stream-id-alpha-0001"
          : "ephemeral-stream-id-beta-0002";
        return new Response(
          formatStreamedAnswer(answerText, FIXTURE.sourceIdAlpha, [ephemeralStreamId, "ephemeral-turn", 1]),
          { status: 200 },
        );
      }

      followUpTargets.push({ question, conversationId: explicitConvId });
      const followAnswer = `Follow-up recorded on ${explicitConvId}`;
      const turnId = overlapStore.recordTurn(explicitConvId, question, followAnswer);
      return new Response(
        formatStreamedAnswer(followAnswer, FIXTURE.sourceIdAlpha, [explicitConvId, turnId, 1]),
        { status: 200 },
      );
    }
    return new Response("Not found", { status: 404 });
  };

  const dispatch = createServerHandler({
    env: {
      AI_SHED_NOTEBOOKLM_STORAGE_STATE: storagePath,
      AI_SHED_NOTEBOOKLM_ALLOWED_IDS: FIXTURE.notebookIdAllowed,
      AI_SHED_NOTEBOOKLM_ENABLE_ASK: "1",
    },
    fetchImpl: overlapFetch,
  });

  const callAsk = async (id, args) => {
    const res = await dispatch({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "notebook_ask", arguments: args },
    });
    return res.result.structuredContent;
  };

  // Overlap two detached asks in the same notebook concurrently
  const [detAlpha, detBeta] = await Promise.all([
    callAsk("det-a", {
      notebookId: FIXTURE.notebookIdAllowed,
      question: "Explain Alpha subsystem.",
      detach: true,
    }),
    callAsk("det-b", {
      notebookId: FIXTURE.notebookIdAllowed,
      question: "Explain Beta subsystem.",
      detach: true,
    }),
  ]);

  async function waitTask(taskId) {
    for (let i = 0; i < 40; i++) {
      const polled = await callAsk(`poll-${taskId}-${i}`, { taskId });
      if (polled.task?.state !== "running") return polled;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("Detached ask timed out");
  }

  const [resAlpha, resBeta] = await Promise.all([
    waitTask(detAlpha.task.taskId),
    waitTask(detBeta.task.taskId),
  ]);

  assert.equal(resAlpha.status, "ok");
  assert.equal(resBeta.status, "ok");
  assert.equal(overlapStore.sessionOrder[0], convBeta);
  assert.equal(resAlpha.conversationId, convAlpha);
  assert.equal(resBeta.conversationId, convBeta);
  assert.notEqual(resAlpha.conversationId, resBeta.conversationId);

  // Follow-up using first response's conversationId appends to Alpha's thread, not Beta's!
  const followAlpha = await callAsk("follow-a", {
    notebookId: FIXTURE.notebookIdAllowed,
    question: "Follow up on Alpha.",
    conversationId: resAlpha.conversationId,
  });
  const followBeta = await callAsk("follow-b", {
    notebookId: FIXTURE.notebookIdAllowed,
    question: "Follow up on Beta.",
    conversationId: resBeta.conversationId,
  });
  assert.equal(followAlpha.status, "ok");
  assert.equal(followBeta.status, "ok");
  assert.deepEqual(followUpTargets, [
    { question: "Follow up on Alpha.", conversationId: convAlpha },
    { question: "Follow up on Beta.", conversationId: convBeta },
  ]);

  // 2. Identical Q&A overlapping new asks disambiguate via stream ConversationTurnKey (`first[2][0]`),
  //    while ephemeral stream IDs with ambiguous identical threads fail closed (`invalid-response`).
  const convSame1 = "cccc1111-2222-4333-8444-000000000001";
  const convSame2 = "cccc2222-3333-4444-8555-000000000002";
  const sameStore = createBoqConversationStore({ initialSessionIds: [], initialTurnsBySession: {} });
  sameStore.recordTurn(convSame1, "Identical question?", "Identical answer.", "t-same-1");
  sameStore.recordTurn(convSame2, "Identical question?", "Identical answer.", "t-same-2");

  let seq = 0;
  // File reads can finish in either order. Bind mock stream IDs to the
  // originating RPC, not the order requests happen to reach fetch().
  const streamIds = new AsyncLocalStorage();
  let useEphemeralStreamIds = false;
  const sameDispatch = createServerHandler({
    env: {
      AI_SHED_NOTEBOOKLM_STORAGE_STATE: storagePath,
      AI_SHED_NOTEBOOKLM_ALLOWED_IDS: FIXTURE.notebookIdAllowed,
      AI_SHED_NOTEBOOKLM_ENABLE_ASK: "1",
    },
    fetchImpl: async (url, init = {}) => {
      const parsedUrl = new URL(url);
      const bodyText = init.body ? String(init.body) : "";
      if (parsedUrl.pathname === "/") return new Response(FIXTURE.wizHtml, { status: 200 });
      if (parsedUrl.pathname === BATCHEXECUTE_PATH) {
        const rpcId = parsedUrl.searchParams.get("rpcids");
        if (rpcId === "hPTbtc") {
          // Pretend empty before stream, both `[convSame2, convSame1]` after stream
          const payload = seq === 0 ? [[]] : sameStore.buildHptbtcPayload(200);
          return new Response(formatBoqFrame(rpcId, payload), { status: 200 });
        }
        if (rpcId === "khqZz") {
          const innerParams = JSON.parse(JSON.parse(new URLSearchParams(bodyText).get("f.req"))[0][0][1]);
          return new Response(formatBoqFrame(rpcId, sameStore.buildKhqZzPayload(innerParams[3], 100)), {
            status: 200,
          });
        }
        return new Response(formatBoqFrame(rpcId, FIXTURE.rpcPayloads[rpcId]), { status: 200 });
      }
      if (parsedUrl.pathname === STREAMED_QUERY_PATH) {
        const idx = seq++;
        const streamConv = useEphemeralStreamIds
          ? `ephemeral-ambiguous-${idx}`
          : streamIds.getStore();
        return new Response(
          formatStreamedAnswer("Identical answer.", FIXTURE.sourceIdAlpha, [streamConv, "unmatched-turn", 1]),
          { status: 200 },
        );
      }
      return new Response("Not found", { status: 404 });
    },
  });

  const [sameRes1, sameRes2] = await Promise.all([
    streamIds.run(convSame1, sameDispatch, {
      jsonrpc: "2.0",
      id: "s1",
      method: "tools/call",
      params: {
        name: "notebook_ask",
        arguments: { notebookId: FIXTURE.notebookIdAllowed, question: "Identical question?" },
      },
    }),
    streamIds.run(convSame2, sameDispatch, {
      jsonrpc: "2.0",
      id: "s2",
      method: "tools/call",
      params: {
        name: "notebook_ask",
        arguments: { notebookId: FIXTURE.notebookIdAllowed, question: "Identical question?" },
      },
    }),
  ]);
  assert.equal(sameRes1.result.structuredContent.conversationId, convSame1);
  assert.equal(sameRes2.result.structuredContent.conversationId, convSame2);

  // Ambiguous #659-ephemeral case with 2 identical new threads fails closed (`invalid-response`)
  seq = 0;
  useEphemeralStreamIds = true;
  const ambiguousRes = await sameDispatch({
    jsonrpc: "2.0",
    id: "amb",
    method: "tools/call",
    params: {
      name: "notebook_ask",
      arguments: { notebookId: FIXTURE.notebookIdAllowed, question: "Identical question?" },
    },
  });
  assert.equal(ambiguousRes.result.structuredContent.status, "unavailable");
  assert.equal(ambiguousRes.result.structuredContent.reason, "invalid-response");
});

test("shipped stdio server.mjs subprocess + HTTP transport enforces membership, overlapping ask correlation, and detached session revocation", async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "notebooklm-mcp-stdio-"));
  const httpRequests = [];
  const stdioStore = createBoqConversationStore();
  const convStdioFirst = "dddd1111-2222-4333-8444-000000000001";
  const convStdioSecond = "dddd2222-3333-4444-8555-000000000002";
  let overlapReadyCount = 0;
  let releaseStdioOverlap;
  const stdioOverlapBarrier = new Promise((resolve) => {
    releaseStdioOverlap = resolve;
  });

  const httpServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString("utf8");
    const parsedUrl = new URL(req.url, "http://127.0.0.1");
    httpRequests.push({
      pathname: parsedUrl.pathname,
      rpcids: parsedUrl.searchParams.get("rpcids"),
      cookie: req.headers.cookie || "",
      body,
    });

    if (parsedUrl.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(FIXTURE.wizHtml);
      return;
    }
    if (parsedUrl.pathname === BATCHEXECUTE_PATH) {
      const rpcId = parsedUrl.searchParams.get("rpcids");
      if (rpcId === "hPTbtc") {
        const innerParams = JSON.parse(JSON.parse(new URLSearchParams(body).get("f.req"))[0][0][1]);
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(formatBoqFrame(rpcId, stdioStore.buildHptbtcPayload(innerParams[3] || 200)));
        return;
      }
      if (rpcId === "khqZz") {
        const innerParams = JSON.parse(JSON.parse(new URLSearchParams(body).get("f.req"))[0][0][1]);
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(
          formatBoqFrame(rpcId, stdioStore.buildKhqZzPayload(innerParams[3], innerParams[4] || 100)),
        );
        return;
      }
      const payload = FIXTURE.rpcPayloads[rpcId];
      if (!payload) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(formatBoqFrame(rpcId, payload));
      return;
    }
    if (parsedUrl.pathname === STREAMED_QUERY_PATH) {
      const inner = JSON.parse(JSON.parse(new URLSearchParams(body).get("f.req"))[1]);
      const question = inner[1];
      const explicitConvId = inner[4];

      if (question.startsWith("Concurrent stdio ask #")) {
        const isFirst = question.endsWith("#1");
        const assignedConv = isFirst ? convStdioFirst : convStdioSecond;
        const answerText = isFirst ? "Stdio answer #1." : "Stdio answer #2.";
        stdioStore.recordTurn(assignedConv, question, answerText);
        if (
          stdioStore.sessionOrder.includes(convStdioFirst) &&
          stdioStore.sessionOrder.includes(convStdioSecond)
        ) {
          stdioStore.sessionOrder.splice(
            0,
            stdioStore.sessionOrder.length,
            convStdioSecond,
            convStdioFirst,
            FIXTURE.conversationIdExisting,
          );
        }
        overlapReadyCount += 1;
        if (overlapReadyCount >= 2) releaseStdioOverlap();
        await stdioOverlapBarrier;
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        // Omit stream turnKey (`null`) so shipped stdio subprocess exercises Tier-2 `khqZz` correlation!
        res.end(formatStreamedAnswer(answerText, FIXTURE.sourceIdAlpha, null));
        return;
      }

      const targetConv = explicitConvId || FIXTURE.conversationIdExisting;
      const answerText = "Subprocess grounded answer.";
      const turnId = stdioStore.recordTurn(targetConv, question, answerText);
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(formatStreamedAnswer(answerText, FIXTURE.sourceIdAlpha, [targetConv, turnId, 1]));
      return;
    }
    res.writeHead(404);
    res.end("Unexpected");
  });

  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = httpServer.address();
  const storagePath = await createSecureStorageState(
    tmpDir,
    "STDIO_SESSION_A",
    "storage_state.json",
    "127.0.0.1",
    [
      // Competing sibling-host, non-matching-path, and Secure-over-HTTP cookies placed BEFORE valid cookies
      { name: "OSID", value: "MYACCOUNT_OSID", domain: "myaccount.google.com", path: "/", expires: -1 },
      { name: "OSID", value: "LOCALHOST_OSID", domain: "localhost", path: "/", expires: -1 },
      { name: "OSID", value: "LOOPBACK_ROOT_OSID", domain: "127.0.0.1", path: "/", expires: -1 },
      { name: "PREF", value: "ADMIN_PREF", domain: "127.0.0.1", path: "/admin", expires: -1 },
      { name: "PREF", value: "PREFIX_TRAP_PREF", domain: "127.0.0.1", path: "/_/Labs", expires: -1 },
      { name: "PREF", value: "ROOT_PREF", domain: "127.0.0.1", path: "/", expires: -1 },
      { name: "PREF", value: "RPC_SUBPATH_PREF", domain: "127.0.0.1", path: "/_/LabsTailwindUi", expires: -1 },
      { name: "SEC_ONLY", value: "HTTPS_ONLY_SECRET", domain: "127.0.0.1", path: "/", secure: true, expires: -1 },
    ],
  );

  const child = spawn(process.execPath, [SERVER_PATH], {
    env: {
      ...process.env,
      AI_SHED_NOTEBOOKLM_BASE_URL: `http://127.0.0.1:${port}`,
      AI_SHED_NOTEBOOKLM_STORAGE_STATE: storagePath,
      AI_SHED_NOTEBOOKLM_ALLOWED_IDS: FIXTURE.notebookIdAllowed,
      AI_SHED_NOTEBOOKLM_ENABLE_ASK: "1",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map();
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    const waiter = pending.get(msg.id);
    if (waiter) {
      pending.delete(msg.id);
      waiter(msg);
    }
  });

  let nextId = 1;
  function rpc(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve) => {
      pending.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  t.after(async () => {
    rl.close();
    child.kill("SIGTERM");
    await new Promise((resolve) => httpServer.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const initRes = await rpc("initialize", { protocolVersion: "2025-06-18" });
  assert.equal(initRes.result.serverInfo.name, "notebooklm-mcp");

  // Cross-notebook sourceId over real stdio + HTTP fails before hizoJc/tr032e
  const foreignRead = await rpc("tools/call", {
    name: "source_read",
    arguments: {
      notebookId: FIXTURE.notebookIdAllowed,
      sourceId: FIXTURE.sourceIdForeign,
    },
  });
  assert.equal(foreignRead.result.structuredContent.reason, "source-not-in-notebook");
  assert.equal(httpRequests.some((r) => r.rpcids === "hizoJc"), false);

  // Explicit foreign conversationId over real stdio + HTTP fails closed before GenerateFreeFormStreamed
  const foreignConvAsk = await rpc("tools/call", {
    name: "notebook_ask",
    arguments: {
      notebookId: FIXTURE.notebookIdAllowed,
      question: "Attempt foreign conversation reuse",
      conversationId: FIXTURE.conversationIdForeign,
    },
  });
  assert.equal(foreignConvAsk.result.structuredContent.status, "unavailable");
  assert.equal(foreignConvAsk.result.structuredContent.reason, "conversation-not-in-notebook");
  assert.equal(httpRequests.some((r) => r.pathname === STREAMED_QUERY_PATH), false);

  // Two concurrent stdio `notebook_ask` requests on the same notebook correlate their own threads
  const [stdioAsk1, stdioAsk2] = await Promise.all([
    rpc("tools/call", {
      name: "notebook_ask",
      arguments: {
        notebookId: FIXTURE.notebookIdAllowed,
        question: "Concurrent stdio ask #1",
      },
    }),
    rpc("tools/call", {
      name: "notebook_ask",
      arguments: {
        notebookId: FIXTURE.notebookIdAllowed,
        question: "Concurrent stdio ask #2",
      },
    }),
  ]);
  assert.equal(stdioAsk1.result.structuredContent.status, "ok");
  assert.equal(stdioAsk2.result.structuredContent.status, "ok");
  assert.equal(stdioAsk1.result.structuredContent.conversationId, convStdioFirst);
  assert.equal(stdioAsk2.result.structuredContent.conversationId, convStdioSecond);

  // Verify live wire Cookie headers received by node:http on `/` vs `/_/LabsTailwindUi/...`
  const rootReq = httpRequests.find((r) => r.pathname === "/");
  const batchReq = httpRequests.find((r) => r.pathname === BATCHEXECUTE_PATH);
  const streamReq = httpRequests.find((r) => r.pathname === STREAMED_QUERY_PATH);
  assert.ok(rootReq && batchReq && streamReq);
  for (const reqRecord of [rootReq, batchReq, streamReq]) {
    assert.ok(reqRecord.cookie.includes("OSID=LOOPBACK_ROOT_OSID"));
    assert.equal(reqRecord.cookie.includes("MYACCOUNT_OSID"), false);
    assert.equal(reqRecord.cookie.includes("LOCALHOST_OSID"), false);
    assert.equal(reqRecord.cookie.includes("ADMIN_PREF"), false);
    assert.equal(reqRecord.cookie.includes("PREFIX_TRAP_PREF"), false);
    assert.equal(reqRecord.cookie.includes("HTTPS_ONLY_SECRET"), false);
  }
  assert.ok(rootReq.cookie.includes("PREF=ROOT_PREF"));
  assert.equal(rootReq.cookie.includes("RPC_SUBPATH_PREF"), false);
  assert.ok(batchReq.cookie.includes("PREF=RPC_SUBPATH_PREF"));
  assert.equal(batchReq.cookie.includes("PREF=ROOT_PREF"), false);
  assert.ok(streamReq.cookie.includes("PREF=RPC_SUBPATH_PREF"));
  assert.equal(streamReq.cookie.includes("PREF=ROOT_PREF"), false);

  // Detached query completes over real HTTP, then rejects taskId after profile swap & credential deletion
  const started = await rpc("tools/call", {
    name: "notebook_ask",
    arguments: {
      notebookId: FIXTURE.notebookIdAllowed,
      question: "Subprocess question?",
      detach: true,
    },
  });
  const taskId = started.result.structuredContent.task.taskId;

  let completed;
  for (let i = 0; i < 30; i++) {
    const res = await rpc("tools/call", { name: "notebook_ask", arguments: { taskId } });
    completed = res.result.structuredContent;
    if (completed.task?.state !== "running") break;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(completed.status, "ok");
  assert.equal(completed.answer, "Subprocess grounded answer.");

  // Overwrite storage_state.json with a different session cookie -> authentication refusal
  await createSecureStorageState(tmpDir, "STDIO_SESSION_B", "storage_state.json", "127.0.0.1");
  const swappedPoll = await rpc("tools/call", { name: "notebook_ask", arguments: { taskId } });
  assert.equal(swappedPoll.result.structuredContent.status, "unavailable");
  assert.equal(swappedPoll.result.structuredContent.reason, "authentication");

  // Delete storage_state.json -> credentials-unavailable refusal
  await fs.rm(storagePath);
  const removedPoll = await rpc("tools/call", { name: "notebook_ask", arguments: { taskId } });
  assert.equal(removedPoll.result.structuredContent.status, "unavailable");
  assert.equal(removedPoll.result.structuredContent.reason, "credentials-unavailable");
});

test("--check CLI exits 0 without network access even when unconfigured", async () => {
  const { stdout } = await execFileAsync(process.execPath, [SERVER_PATH, "--check"], {
    env: {
      ...process.env,
      AI_SHED_NOTEBOOKLM_DISABLED: "1",
    },
  });
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.ready, false);
  assert.equal(parsed.reason, "disabled");
  assert.equal(parsed.rawCredentialsExposed, false);
});

test("resolveRoute and request headers scope cookies by RFC 6265 host, path, and Secure flag before deduplicating", async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "notebooklm-mcp-cookies-"));
  t.after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  // 1. Competing sibling Google product cookies (`myaccount.google.com`, `accounts.google.com`,
  //    `mail.google.com`, `notebook.google.com`, `.google.com.sg`) placed BEFORE `notebooklm.google.com`,
  //    plus parent `.google.com` vs `.notebooklm.google.com` vs host-only `notebooklm.google.com`,
  //    plus path-scoped `/` vs `/_/LabsTailwindUi` vs `/admin` vs `/_/Labs` segment-boundary trap.
  const competingPath = path.join(tmpDir, "competing_state.json");
  const writeCompetingState = async (subpathToken = "SUBPATH_V1", reverseOrder = false) => {
    const baseCookies = [
      { name: "OSID", value: "MYACCOUNT_OSID", domain: "myaccount.google.com", path: "/", secure: true, expires: -1 },
      { name: "OSID", value: "ACCOUNTS_OSID", domain: "accounts.google.com", path: "/", secure: true, expires: -1 },
      { name: "OSID", value: "MAIL_OSID", domain: "mail.google.com", path: "/", secure: true, expires: -1 },
      { name: "OSID", value: "LEGACY_NOTEBOOK_OSID", domain: "notebook.google.com", path: "/", secure: true, expires: -1 },
      { name: "OSID", value: "GOOGLE_PARENT_OSID", domain: ".google.com", path: "/", secure: true, expires: -1 },
      { name: "OSID", value: "DOTTED_NLM_OSID", domain: ".notebooklm.google.com", path: "/", secure: true, expires: -1 },
      { name: "OSID", value: "HOST_NLM_OSID", domain: "notebooklm.google.com", path: "/", secure: true, expires: -1 },
      { name: "SID", value: "REGIONAL_SID", domain: ".google.com.sg", path: "/", expires: -1 },
      { name: "SID", value: "GOOGLE_BASE_SID", domain: ".google.com", path: "/", expires: -1 },
      { name: "PREF", value: "ADMIN_PREF", domain: "notebooklm.google.com", path: "/admin", expires: -1 },
      { name: "PREF", value: "SEGMENT_TRAP_PREF", domain: "notebooklm.google.com", path: "/_/Labs", expires: -1 },
      { name: "PREF", value: "ROOT_PREF", domain: ".google.com", path: "/", expires: -1 },
      { name: "PREF", value: subpathToken, domain: "notebooklm.google.com", path: "/_/LabsTailwindUi", expires: -1 },
    ];
    if (reverseOrder) baseCookies.reverse();
    await fs.writeFile(competingPath, JSON.stringify({ cookies: baseCookies }), { mode: 0o600 });
    await fs.chmod(competingPath, 0o600);
  };

  for (const reverseOrder of [false, true]) {
    await writeCompetingState("SUBPATH_V1", reverseOrder);
    const recorded = [];
    const env = {
      AI_SHED_NOTEBOOKLM_STORAGE_STATE: competingPath,
      AI_SHED_NOTEBOOKLM_ENABLE_ASK: "1",
      AI_SHED_NOTEBOOKLM_ALLOWED_IDS: FIXTURE.notebookIdAllowed,
    };
    const dispatch = createServerHandler({
      env,
      fetchImpl: createMockBoqFetch(recorded),
    });

    const askRes = await dispatch({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "notebook_ask",
        arguments: {
          notebookId: FIXTURE.notebookIdAllowed,
          question: "Test cookie scoping?",
        },
      },
    });
    assert.equal(askRes.result.structuredContent.status, "ok");

    const rootCall = recorded.find((r) => r.pathname === "/");
    const batchCall = recorded.find((r) => r.pathname === BATCHEXECUTE_PATH);
    const streamCall = recorded.find((r) => r.pathname === STREAMED_QUERY_PATH);
    assert.ok(rootCall && batchCall && streamCall);

    for (const req of [rootCall, batchCall, streamCall]) {
      const hdr = req.headers.Cookie;
      assert.ok(hdr.includes("OSID=HOST_NLM_OSID"), `Expected HOST_NLM_OSID in ${hdr}`);
      assert.ok(hdr.includes("SID=GOOGLE_BASE_SID"), `Expected GOOGLE_BASE_SID in ${hdr}`);
      assert.equal(hdr.includes("MYACCOUNT_OSID"), false);
      assert.equal(hdr.includes("ACCOUNTS_OSID"), false);
      assert.equal(hdr.includes("MAIL_OSID"), false);
      assert.equal(hdr.includes("LEGACY_NOTEBOOK_OSID"), false);
      assert.equal(hdr.includes("GOOGLE_PARENT_OSID"), false);
      assert.equal(hdr.includes("DOTTED_NLM_OSID"), false);
      assert.equal(hdr.includes("REGIONAL_SID"), false);
      assert.equal(hdr.includes("ADMIN_PREF"), false);
      assert.equal(hdr.includes("SEGMENT_TRAP_PREF"), false);
    }

    // Root `/` bootstrap receives root PREF; `/_/LabsTailwindUi/...` RPC & stream calls receive subpath PREF
    assert.ok(rootCall.headers.Cookie.includes("PREF=ROOT_PREF"));
    assert.equal(rootCall.headers.Cookie.includes("SUBPATH_V1"), false);
    assert.ok(batchCall.headers.Cookie.includes("PREF=SUBPATH_V1"));
    assert.equal(batchCall.headers.Cookie.includes("PREF=ROOT_PREF"), false);
    assert.ok(streamCall.headers.Cookie.includes("PREF=SUBPATH_V1"));
    assert.equal(streamCall.headers.Cookie.includes("PREF=ROOT_PREF"), false);
  }

  // 2. Rotating a `/_/LabsTailwindUi`-scoped cookie invalidates detached taskId session binding
  await writeCompetingState("SUBPATH_V1", false);
  const detachedEnv = {
    AI_SHED_NOTEBOOKLM_STORAGE_STATE: competingPath,
    AI_SHED_NOTEBOOKLM_ENABLE_ASK: "1",
    AI_SHED_NOTEBOOKLM_ALLOWED_IDS: FIXTURE.notebookIdAllowed,
  };
  const detachedDispatch = createServerHandler({
    env: detachedEnv,
    fetchImpl: createMockBoqFetch([]),
  });
  const started = await detachedDispatch({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "notebook_ask",
      arguments: {
        notebookId: FIXTURE.notebookIdAllowed,
        question: "Detached subpath binding check",
        detach: true,
      },
    },
  });
  const taskId = started.result.structuredContent.task.taskId;
  await writeCompetingState("SUBPATH_ROTATED_V2", false);
  const rotatedPoll = await detachedDispatch({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "notebook_ask", arguments: { taskId } },
  });
  assert.equal(rotatedPoll.result.structuredContent.status, "unavailable");
  assert.equal(rotatedPoll.result.structuredContent.reason, "authentication");

  // 3. Anchor cookies scoped only to sibling host (`myaccount.google.com`) or marked `Secure` on `http://` fail closed
  const unroutablePath = path.join(tmpDir, "unroutable.json");
  await fs.writeFile(
    unroutablePath,
    JSON.stringify({
      cookies: [{ name: "SID", value: "MYACCOUNT_ONLY_SID", domain: "myaccount.google.com", path: "/", expires: -1 }],
    }),
    { mode: 0o600 },
  );
  await fs.chmod(unroutablePath, 0o600);
  const unroutableRoute = await resolveRoute({ AI_SHED_NOTEBOOKLM_STORAGE_STATE: unroutablePath });
  assert.equal(unroutableRoute.kind, "none");
  assert.equal(unroutableRoute.reason, "credentials-unavailable");

  const secureLoopbackPath = path.join(tmpDir, "secure_loopback.json");
  await fs.writeFile(
    secureLoopbackPath,
    JSON.stringify({
      cookies: [{ name: "SID", value: "HTTPS_ONLY_SID", domain: "127.0.0.1", path: "/", secure: true, expires: -1 }],
    }),
    { mode: 0o600 },
  );
  await fs.chmod(secureLoopbackPath, 0o600);
  const loopbackHttpRoute = await resolveRoute({
    AI_SHED_NOTEBOOKLM_BASE_URL: "http://127.0.0.1:9999",
    AI_SHED_NOTEBOOKLM_STORAGE_STATE: secureLoopbackPath,
  });
  assert.equal(loopbackHttpRoute.kind, "none");
  assert.equal(loopbackHttpRoute.reason, "credentials-unavailable");
});

test("decodeStreamedAnswer and notebook_ask extract only CitationSource sourceIds and exclude object, revision, and stale UUIDs", async (t) => {
  const secondObjectUuid = "4d45b35e-028b-4b6c-845e-95c093813f20";
  const thirdObjectUuid = "759eb414-db8f-4eed-8ce3-df54c15da872";
  const secondRevisionUuid = "793bffff-8ea5-431a-ae3c-da592e954955";
  const driveSourceId = "drive-source-id-998877";
  const staleDeletedSourceUuid = "dededede-1111-4222-8333-444444444444";

  // 1. Direct decoder verification on captured multi-citation wire layout:
  //    - Duplicate citations to FIXTURE.sourceIdAlpha with distinct object/revision UUIDs deduplicate cleanly
  //    - Drive-backed SourceId envelope `[null, true, [driveSourceId]]` decodes cleanly
  //    - Malformed SourceRevision `[null, secondRevisionUuid]` never leaks revisionId as sourceId
  //    - Object UUIDs (`cite[0][0]`, `cite[1][6][0]`, `Body.inlineObjectLocations`) and prose UUIDs are excluded
  const multiCitationRaw = formatStreamedAnswer("Multi-citation answer.", FIXTURE.sourceIdAlpha, null, [
    [
      [secondObjectUuid],
      [
        null,
        null,
        0.88,
        [[null, 10, 40]],
        [],
        [[[FIXTURE.sourceIdAlpha], secondRevisionUuid]],
        [secondObjectUuid],
      ],
    ],
    [
      [thirdObjectUuid],
      [
        null,
        null,
        0.79,
        [[null, 41, 80]],
        [],
        [[[null, true, [driveSourceId]], secondRevisionUuid]],
        [thirdObjectUuid],
      ],
    ],
    [
      ["88881111-2222-4333-8444-666666666666"],
      [null, null, 0.5, null, [], [[null, secondRevisionUuid]], ["88881111-2222-4333-8444-666666666666"]],
    ],
  ]);
  const decoded = decodeStreamedAnswer(multiCitationRaw);
  assert.equal(decoded.ok, true);
  assert.deepEqual(decoded.citedSourceIds, [FIXTURE.sourceIdAlpha, driveSourceId]);
  for (const excluded of [
    CITATION_OBJECT_UUID,
    SOURCE_REVISION_UUID,
    BODY_PROSE_UUID,
    FRAGMENT_PROSE_UUID,
    secondObjectUuid,
    thirdObjectUuid,
    secondRevisionUuid,
    "88881111-2222-4333-8444-666666666666",
  ]) {
    assert.equal(decoded.citedSourceIds.includes(excluded), false);
  }

  // 2. Thinking-only chunks (`typeInfo[4] === 2`) never leak into `answer`, and `"er"` frames surface RPC errors
  const thoughtOnlyFrame = `${JSON.stringify([
    [
      "wrb.fr",
      null,
      JSON.stringify([["Internal chain of thought...", null, null, null, [null, null, null, [], 2]], null, null, null, true]),
    ],
  ])}\n`;
  const thoughtOnlyRes = decodeStreamedAnswer(`)]}'\n\n${thoughtOnlyFrame.length}\n${thoughtOnlyFrame}`);
  assert.equal(thoughtOnlyRes.ok, false);
  assert.equal(thoughtOnlyRes.error.reason, "invalid-response");

  const erFrame = `${JSON.stringify([["er", null, 8]])}\n`;
  const erRes = decodeStreamedAnswer(`)]}'\n\n${erFrame.length}\n${erFrame}`);
  assert.equal(erRes.ok, false);
  assert.equal(erRes.error.reason, "rate-limited");

  // 3. Runtime `notebook_ask` also intersects `citedSourceIds` with verified `rLM1Ne` notebook sources,
  //    so even a stale/unindexed citation UUID never breaks follow-up `source_read` or `notebook_search_passages`.
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "notebooklm-mcp-citations-"));
  t.after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });
  const storagePath = await createSecureStorageState(tmpDir, "CITATION_FILTER_COOKIE");
  const store = createBoqConversationStore();
  const dispatch = createServerHandler({
    env: {
      AI_SHED_NOTEBOOKLM_STORAGE_STATE: storagePath,
      AI_SHED_NOTEBOOKLM_ALLOWED_IDS: FIXTURE.notebookIdAllowed,
      AI_SHED_NOTEBOOKLM_ENABLE_ASK: "1",
    },
    fetchImpl: async (url, init = {}) => {
      const parsedUrl = new URL(url);
      const bodyText = init.body ? String(init.body) : "";
      if (parsedUrl.pathname === "/") return new Response(FIXTURE.wizHtml, { status: 200 });
      if (parsedUrl.pathname === BATCHEXECUTE_PATH) {
        const rpcId = parsedUrl.searchParams.get("rpcids");
        if (rpcId === "hPTbtc") {
          return new Response(formatBoqFrame(rpcId, store.buildHptbtcPayload(200)), { status: 200 });
        }
        if (rpcId === "khqZz") {
          const innerParams = JSON.parse(JSON.parse(new URLSearchParams(bodyText).get("f.req"))[0][0][1]);
          return new Response(formatBoqFrame(rpcId, store.buildKhqZzPayload(innerParams[3], 100)), {
            status: 200,
          });
        }
        return new Response(formatBoqFrame(rpcId, FIXTURE.rpcPayloads[rpcId]), { status: 200 });
      }
      if (parsedUrl.pathname === STREAMED_QUERY_PATH) {
        const inner = JSON.parse(JSON.parse(new URLSearchParams(bodyText).get("f.req"))[1]);
        const answerText = "Answer with live + stale citations.";
        const turnId = store.recordTurn(FIXTURE.conversationIdExisting, inner[1], answerText);
        return new Response(
          formatStreamedAnswer(
            answerText,
            FIXTURE.sourceIdAlpha,
            [FIXTURE.conversationIdExisting, turnId, 1],
            [
              [
                [secondObjectUuid],
                [
                  null,
                  null,
                  0.7,
                  null,
                  [],
                  [[[staleDeletedSourceUuid], secondRevisionUuid]],
                  [secondObjectUuid],
                ],
              ],
            ],
          ),
          { status: 200 },
        );
      }
      return new Response("Not found", { status: 404 });
    },
  });

  const askRes = await dispatch({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "notebook_ask",
      arguments: {
        notebookId: FIXTURE.notebookIdAllowed,
        question: "Cite indexed sources.",
      },
    },
  });
  const askPayload = askRes.result.structuredContent;
  assert.equal(askPayload.status, "ok");
  assert.deepEqual(askPayload.citedSourceIds, [FIXTURE.sourceIdAlpha]);
});

test("notebook_search_passages sorts globally by relevance rank across sources before limit, keeps unranked passages stable last, and deduplicates sourceIds", async (t) => {
  const sourceIdBeta = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
  const multiSourceAsuPayload = [
    [
      [
        FIXTURE.sourceIdAlpha,
        [
          [[[["Alpha top hit."]]], 1, [[null, 0, 14]]],
          [[[["Alpha third hit."]]], 3, [[null, 15, 31]]],
          [[[["Alpha unranked trailing chunk."]]], null, null],
        ],
      ],
      [
        sourceIdBeta,
        [
          [[[["Beta second hit."]]], 2, [[null, 0, 16]]],
          [[[["Beta unranked trailing chunk."]]], 0, null],
        ],
      ],
    ],
  ];

  // 1. Direct decoder verification: limit=2 selects [rank 1 (Alpha), rank 2 (Beta)], not [rank 1, rank 3]
  const topTwo = decodeRelevantPassages(multiSourceAsuPayload, 2);
  assert.deepEqual(
    topTwo.map((p) => ({ sourceId: p.sourceId, rank: p.rank, passage: p.passage })),
    [
      { sourceId: FIXTURE.sourceIdAlpha, rank: 1, passage: "Alpha top hit." },
      { sourceId: sourceIdBeta, rank: 2, passage: "Beta second hit." },
    ],
  );

  // Full list keeps positive ranks ascending and unranked (`rank === 0`) entries stable and last
  const fullRanked = decodeRelevantPassages(multiSourceAsuPayload, 10);
  assert.deepEqual(
    fullRanked.map((p) => ({ sourceId: p.sourceId, rank: p.rank, passage: p.passage })),
    [
      { sourceId: FIXTURE.sourceIdAlpha, rank: 1, passage: "Alpha top hit." },
      { sourceId: sourceIdBeta, rank: 2, passage: "Beta second hit." },
      { sourceId: FIXTURE.sourceIdAlpha, rank: 3, passage: "Alpha third hit." },
      { sourceId: FIXTURE.sourceIdAlpha, rank: 0, passage: "Alpha unranked trailing chunk." },
      { sourceId: sourceIdBeta, rank: 0, passage: "Beta unranked trailing chunk." },
    ],
  );

  // 2. End-to-end runtime verification for global passage limit + sourceIds deduplication
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "notebooklm-mcp-ranking-"));
  t.after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });
  const storagePath = await createSecureStorageState(tmpDir, "RANKING_COOKIE");
  const store = createBoqConversationStore();
  const recorded = [];
  const multiSourceNotebookPayload = [
    [
      "Multi-Source Research Notebook",
      [
        [[FIXTURE.sourceIdAlpha], "Architecture Doc", [null, 1420], [null, 2]],
        [[sourceIdBeta], "Operations Doc", [null, 980], [null, 2]],
      ],
      FIXTURE.notebookIdAllowed,
      "📘",
      null,
      [1, false],
    ],
  ];

  const dispatch = createServerHandler({
    env: {
      AI_SHED_NOTEBOOKLM_STORAGE_STATE: storagePath,
      AI_SHED_NOTEBOOKLM_ALLOWED_IDS: FIXTURE.notebookIdAllowed,
      AI_SHED_NOTEBOOKLM_ENABLE_ASK: "1",
    },
    fetchImpl: async (url, init = {}) => {
      const parsedUrl = new URL(url);
      const bodyText = init.body ? String(init.body) : "";
      recorded.push({
        pathname: parsedUrl.pathname,
        rpcId: parsedUrl.searchParams.get("rpcids"),
        body: bodyText,
      });
      if (parsedUrl.pathname === "/") return new Response(FIXTURE.wizHtml, { status: 200 });
      if (parsedUrl.pathname === BATCHEXECUTE_PATH) {
        const rpcId = parsedUrl.searchParams.get("rpcids");
        if (rpcId === "rLM1Ne") {
          return new Response(formatBoqFrame(rpcId, multiSourceNotebookPayload), { status: 200 });
        }
        if (rpcId === "ASU5Oe") {
          return new Response(formatBoqFrame(rpcId, multiSourceAsuPayload), { status: 200 });
        }
        if (rpcId === "hPTbtc") {
          return new Response(formatBoqFrame(rpcId, store.buildHptbtcPayload(200)), { status: 200 });
        }
        if (rpcId === "khqZz") {
          const innerParams = JSON.parse(JSON.parse(new URLSearchParams(bodyText).get("f.req"))[0][0][1]);
          return new Response(formatBoqFrame(rpcId, store.buildKhqZzPayload(innerParams[3], 100)), {
            status: 200,
          });
        }
        return new Response(formatBoqFrame(rpcId, FIXTURE.rpcPayloads[rpcId]), { status: 200 });
      }
      if (parsedUrl.pathname === STREAMED_QUERY_PATH) {
        const inner = JSON.parse(JSON.parse(new URLSearchParams(bodyText).get("f.req"))[1]);
        const answerText = "Deduplicated multi-source answer.";
        const turnId = store.recordTurn(FIXTURE.conversationIdExisting, inner[1], answerText);
        return new Response(
          formatStreamedAnswer(answerText, FIXTURE.sourceIdAlpha, [
            FIXTURE.conversationIdExisting,
            turnId,
            1,
          ]),
          { status: 200 },
        );
      }
      return new Response("Not found", { status: 404 });
    },
  });

  const searchRes = await dispatch({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "notebook_search_passages",
      arguments: {
        notebookId: FIXTURE.notebookIdAllowed,
        query: "global relevance",
        sourceIds: [FIXTURE.sourceIdAlpha, sourceIdBeta, FIXTURE.sourceIdAlpha],
        limit: 2,
      },
    },
  });
  const searchPayload = searchRes.result.structuredContent;
  assert.equal(searchPayload.status, "ok");
  assert.equal(searchPayload.count, 2);
  assert.deepEqual(
    searchPayload.passages.map((p) => ({ sourceId: p.sourceId, rank: p.rank })),
    [
      { sourceId: FIXTURE.sourceIdAlpha, rank: 1 },
      { sourceId: sourceIdBeta, rank: 2 },
    ],
  );

  const asuReq = recorded.find((r) => r.rpcId === "ASU5Oe");
  const asuInner = JSON.parse(JSON.parse(new URLSearchParams(asuReq.body).get("f.req"))[0][0][1]);
  assert.deepEqual(asuInner[4], [[[FIXTURE.sourceIdAlpha], [sourceIdBeta]]]);

  const askRes = await dispatch({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "notebook_ask",
      arguments: {
        notebookId: FIXTURE.notebookIdAllowed,
        question: "Deduplicate explicit sourceIds.",
        sourceIds: [FIXTURE.sourceIdAlpha, FIXTURE.sourceIdAlpha],
      },
    },
  });
  const askPayload = askRes.result.structuredContent;
  assert.equal(askPayload.status, "ok");
  assert.equal(askPayload.sourceCountUsed, 1);
  const streamReq = recorded.find((r) => r.pathname === STREAMED_QUERY_PATH);
  const streamInner = JSON.parse(JSON.parse(new URLSearchParams(streamReq.body).get("f.req"))[1]);
  assert.deepEqual(streamInner[0], [[[FIXTURE.sourceIdAlpha]]]);
});
