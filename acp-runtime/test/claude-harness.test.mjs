import "./isolated-tmpdir.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeCodeBroker } from "../shed/claude-harness.mjs";
import { workerCatalog } from "../shed/model-catalog.mjs";

async function fixture(t, extra = {}) {
  const home = await mkdtemp(join(tmpdir(), "claude-shed-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, ".local/bin"), { recursive: true });
  await writeFile(join(home, ".local/bin/claude"), `#!${process.execPath}
const args = process.argv.slice(2);
const value = flag => args[args.indexOf(flag)+1];
const stdin = require("fs").readFileSync(0,"utf8");
if (process.env.ANTHROPIC_API_KEY || !["--restricted","--safe-mode","--strict-mcp-config","--no-session-persistence"].every(x=>args.includes(x))) process.exit(1);
const opus = "claude-opus-5-6";
if (value("--input-format") === "stream-json") {
  const req = JSON.parse(stdin);
  if (req.request.subtype !== "initialize" || process.cwd() === process.env.HOME) process.exit(2);
  console.log(JSON.stringify({type:"control_response",response:{request_id:req.request_id,subtype:"success",response:{
    account: {apiProvider:"firstParty", subscriptionType:process.env.USER === "signed-out" ? null : "max"},
    models:[{value:"default",resolvedModel:opus},{value:"opus",resolvedModel:opus},{resolvedModel:"claude-sonnet-5-6"},{value:"haiku"}]
  }}}));
} else {
  if (args.includes(stdin) || value("--model") !== opus || value("--tools") !== (stdin === "edit" ? "Read,Glob,Grep,Edit,Write" : "Read,Glob,Grep")) process.exit(3);
  if (stdin === "hang") setInterval(()=>{},1000);
  else if (stdin === "bad") console.log("private diagnostic");
  else console.log(JSON.stringify({type:"result",subtype:"success",is_error:false,result:"SHED_RESULT: done",modelUsage:{[stdin==="fallback" ? "claude-opus-5-5":opus]:{inputTokens:10}}}));
}`, {mode:0o700});
  const broker = await new ClaudeCodeBroker({ processEnv: { HOME:home, PATH:process.env.PATH, ANTHROPIC_API_KEY:"must-not-inherit", ...extra } }).init();
  t.after(() => broker.close());
  return { broker, workspace:home };
}

test("Claude resolves exact SDK models, pins the default and refuses alias or unverified results", async t => {
  const { broker, workspace } = await fixture(t);
  const catalog = await workerCatalog(broker);
  assert.deepEqual(catalog, { models:["claude-opus-5-6", "claude-sonnet-5-6"], defaultModel:"claude-opus-5-6" });
  await assert.rejects(broker.delegate({ workspace, model:"opus" }), {code:"MODEL_INVALID"});
  for (const prompt of ["read", "fallback", "bad"]) {
    const { jobId } = await broker.delegate({ workspace, prompt });
    const job = await broker.result({ jobId, waitMs:5000 });
    assert.equal(job.status, prompt === "read" ? "completed" : "failed");
    assert.equal(job.model, prompt === "read" ? catalog.defaultModel : undefined);
    if (prompt !== "read") assert.equal(job.error.code, "CLAUDE_UNVERIFIED");
    assert.doesNotMatch(JSON.stringify(job), /private diagnostic/);
  }
});

test("Claude subscription required, including for discovery", async t => {
  const { broker } = await fixture(t, {USER:"signed-out"});
  await assert.rejects(workerCatalog(broker), {code:"MODEL_UNAVAILABLE"});
});

test("Claude restricts edits to host approval and supports cancellation", async t => {
  const { broker, workspace } = await fixture(t, { SAARIUS_ACP_PERMISSION_MODE:"approve-all" });
  const { jobId } = await broker.delegate({ workspace, prompt:"edit", model:"claude-opus-5-6" });
  assert.equal((await broker.result({jobId,waitMs:5000})).status,"completed");
  const other = await fixture(t);
  const job = await other.broker.delegate({workspace:other.workspace,prompt:"hang"});
  assert.equal((await other.broker.result(job)).status,"running");
  await other.broker.cancel(job);
  assert.equal((await other.broker.result(job)).status,"cancelled");
});

test("Claude timeouts are actionable without CLI diagnostics", async t => {
  const { broker, workspace } = await fixture(t);
  const job = await broker.delegate({ workspace, prompt: "hang", timeoutMs: 1000 });
  const done = await broker.result({ ...job, waitMs: 5000 });
  assert.equal(done.status, "failed");
  assert.equal(done.error.code, "CLAUDE_TIMEOUT");
  assert.match(done.handoff, /timed out.*Split the task/);
});
