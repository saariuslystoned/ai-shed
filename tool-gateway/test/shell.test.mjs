import "../../acp-runtime/test/isolated-tmpdir.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { shellGateway } from "../shell.mjs";
import { startHttpServer } from "../server.mjs";

test("Shell MCP isolates a caller and allows offline previews only", async t => {
  const root = await mkdtemp(join(tmpdir(), "shell-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "src"));
  await mkdir(join(root, "src/roundtable"));
  await writeFile(join(root, "src/config.mjs"), 'export const loadConfig = () => ({});');
  await writeFile(join(root, "src/roundtable/converge-dispatch.mjs"), `
    export const panelFor = () => [];
    export const budgetPlan = ({facts}) => ({
      ...facts, estimatedTypicalUsd: 5, firstWaveWorstCaseUsd: 3, peakWaveWorstCaseUsd: 7,
      worstCaseUsd: 40, recommendedMaxUsd: 15,
    });
  `);
  const key = randomUUID();
  const other = randomUUID();
  const otherDigest = createHash("sha256").update(other).digest("hex");
  const digest = createHash("sha256").update(key).digest("hex");
  const tokensFile = join(root, "test-bindings");
  await writeFile(tokensFile, digest + "=test:shell," + otherDigest + "=other:shell", {mode:0o600});
  const http = await startHttpServer({gateway:shellGateway(root), port:0, env:{},
    config:{profiles:{shell:{}}}, pinnedProfile:"shell", tokensFile});
  t.after(() => http.close());
  let session;
  async function rpc(method, params = {}, headers = {}) {
    return fetch(http.url, {method:"POST", headers:{
      "content-type":"application/json", authorization:"Bearer " + key,
      ...(session ? {"mcp-session-id":session} : {}), ...headers,
    }, body:JSON.stringify({jsonrpc:"2.0",id:1,method,params})});
  }
  assert.equal((await rpc("tools/list", {}, {authorization:""})).status, 401);
  assert.equal((await rpc("tools/list", {}, {"x-gateway-profile":"operator"})).status, 403);
  const init = await rpc("initialize", {protocolVersion:"2025-03-26"});
  session = init.headers.get("mcp-session-id");
  assert.ok(session);
  assert.equal((await rpc("tools/call", {name:"shed_availability"}, {authorization:"Bearer " + other})).status, 403);
  const catalog = await (await rpc("tools/list")).json();
  assert.deepEqual(catalog.result.tools.map(t => t.name), ["shed_availability","roundtable_converge_preview"]);
  const call = async (name, args = {}) => (await rpc("tools/call", {name, arguments:args})).json();
  const preview = "roundtable_converge_preview";
  assert.deepEqual((await call(preview, {brief:"sample"})).result.structuredContent,
    {dryRun:true, maxRounds:4, estimatedTypicalUsd:5, firstWaveWorstCaseUsd:3,
      peakWaveWorstCaseUsd:7, worstCaseUsd:40, recommendedMaxUsd:15});
  for (const args of [{}, {brief:" "}, {brief:"x".repeat(8193)}, {brief:"x", maxRounds:6},
    {brief:"x", dryRun:false}, {brief:"x", repo:"private"}, {brief:"x", resume:"id"}]) {
    assert.equal((await call(preview, args)).result.isError, true);
  }
  assert.deepEqual(Object.keys((await call("shed_availability")).result.structuredContent),
    ["cursor-acp","antigravity-acp","grok-acp","muse-acp"]);
  for (const name of ["__proto__", "gateway_run_tool", "grok_acp_delegate"]) {
    assert.equal((await call(name)).error.code, -32602);
  }
  assert.equal((await call("shed_availability", {path:"private"})).result.isError, true);
});

test("missing Oracle installation does not disclose paths", async () => {
  const gateway = shellGateway("/nonexistent/private");
  await assert.rejects(gateway.callToolByName("roundtable_converge_preview", {brief:"sample"}, {assertAuthorized() {}}), {message:"Ask the operator to verify the trusted API Oracle installation and configuration, then retry."});
});

for (const change of ["revoked", "reassigned"]) {
  test(`HTTP withholds preview when binding is ${change} during module load`, async t => {
    const root = await mkdtemp(join(tmpdir(), "shell-authority-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const key = randomUUID();
    const digest = value => createHash("sha256").update(value).digest("hex");
    const tokensFile = join(root, "bindings");
    await writeFile(tokensFile, digest(key) + "=test:shell", {mode:0o600});
    const replacement = change === "revoked"
      ? digest(randomUUID()) + "=replacement:shell"
      : digest(key) + "=test:other-profile";
    // Force the authority change inside the awaited import, after admission.
    await mkdir(join(root, "src/roundtable"), {recursive:true});
    await writeFile(join(root, "src/config.mjs"), `
      import { writeFile } from "node:fs/promises";
      await writeFile(${JSON.stringify(tokensFile)}, ${JSON.stringify(replacement)});
      export const loadConfig = () => ({});
    `);
    await writeFile(join(root, "src/roundtable/converge-dispatch.mjs"), `
      export const panelFor = () => [];
      export const budgetPlan = () => ({
        estimatedTypicalUsd:5, firstWaveWorstCaseUsd:3, peakWaveWorstCaseUsd:7,
        worstCaseUsd:40, recommendedMaxUsd:15,
      });
    `);
    const http = await startHttpServer({gateway:shellGateway(root), port:0, env:{},
      config:{profiles:{shell:{}}}, pinnedProfile:"shell", tokensFile});
    t.after(() => http.close());
    const response = await fetch(http.url, {
      method:"POST", headers:{"content-type":"application/json",authorization:"Bearer " + key},
      body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",
        params:{name:"roundtable_converge_preview",arguments:{brief:"sample"}}}),
    });
    const body = await response.json();
    assert.doesNotMatch(JSON.stringify(body), /estimatedTypicalUsd/);
    assert.match(JSON.stringify(body), /ACCESS_DENIED|Unauthorized|revoked|invalidated|authorization|configuration is unavailable/i);
  });
}
