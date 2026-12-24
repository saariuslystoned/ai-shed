import "../../acp-runtime/test/isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MAX_PROMPT_CHARS } from "../../acp-runtime/job-text.mjs";
import { createAccessAuthenticator, createRemoteAuthenticator, createViewerAuthenticator, parseRemoteCallers, resolveAccessConfig } from "../../acp-runtime/access-auth.mjs";
import { probeShed } from "../../scripts/deploy-service.mjs";
import { createRepoOwnerGuard, githubOwnerFromRemote, originOwnerFromRemote, parseRepoOwners } from "../../acp-runtime/repo-allowlist.mjs";
import { DEFAULT_GROK_FALLBACK_MODELS, DEFAULT_GROK_MODEL, GrokAcpBroker } from "../../grok-acp/broker.mjs";
import { MuseAcpBroker } from "../../muse-acp/broker.mjs";
import { createShedMcpServer as createSharedShedMcpServer } from "../../acp-runtime/shed/tools.mjs";
import { startRemoteShedHost as startSharedRemoteShedHost } from "../../acp-runtime/shed/http-host.mjs";
import { CodexAcpBroker } from "../../acp-runtime/shed/codex-harness.mjs";
import { AntigravityAcpBroker } from "../broker.mjs";
import {
  DEFAULT_ANTIGRAVITY_ADVERTISED_MODELS,
  DEFAULT_ANTIGRAVITY_MODEL,
  DEFAULT_GROK_BUILD_ADVERTISED_MODELS,
  DEFAULT_MUSE_ADVERTISED_MODELS,
  GIT_TOKEN_CREDENTIAL_HELPER,
  githubTokenEnv,
  HEAD_BRANCH_PREFIXES,
  isWorkflowPath,
  RUN_OPTION_NAMES,
  UNFINISHED_TITLE_PREFIX,
  SHED_ANTIGRAVITY_MODEL_ENV,
  MUSE_COAUTHOR_ENV,
  SHED_COMMIT_AUTHOR,
  STEER_MAX,
  appendCoAuthorTrailer,
  museCoAuthorTrailer,
  parseMaxConcurrent,
  parseMaxContinuationRounds,
  classifyHandoff,
  resolveHarnessCaps,
  ShedTaskRunner,
  TERMINAL_TASK_STATUSES,
  createGrokbotReceiptAuthenticator,
  createGrokbotReceiptStore,
  createShedMcpServer,
  GROKBOT_RECEIPT_SCHEMA,
  GROKBOT_RECEIPTS_PATH,
  MAX_GROKBOT_RECEIPT_BYTES,
  resolveHttpConfig,
  resolveTransport,
  SHED_HARNESS_BROKERS,
  SHED_HARNESSES,
  SHED_SERVER_NAME,
  SHED_TOOL_NAMES,
  parseMaxTotal,
  startRemoteShedHost,
} from "../shed.mjs";

const OWNERS = "example-worker,example-org,exampleteam";
const TEAM = "example.cloudflareaccess.com";
const AUD = "a".repeat(64);
const CLIENT_ID = "acprunner0001.access";
const ACCESS_ENV = {
  SAARIUS_ACP_ACCESS_TEAM_DOMAIN: TEAM,
  SAARIUS_ACP_ACCESS_AUD: AUD,
  SAARIUS_ACP_REMOTE_CALLERS: `${CLIENT_ID}=acp-runner`,
};

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const JWKS = { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256" }] };
const other = generateKeyPairSync("rsa", { modulusLength: 2048 });

function jwt(claims = {}, { key = privateKey, kid = "k1" } = {}) {
  const enc = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const head = enc({ alg: "RS256", kid, typ: "JWT" });
  const body = enc({ iss: `https://${TEAM}`, aud: [AUD], exp: now + 300, iat: now, common_name: CLIENT_ID, ...claims });
  return `${head}.${body}.${sign("RSA-SHA256", Buffer.from(`${head}.${body}`), key).toString("base64url")}`;
}

const authenticator = () => createAccessAuthenticator({ env: ACCESS_ENV, fetchJwks: async () => JWKS });

function repo(remote) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "shed-repo-")));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  if (remote) execFileSync("git", ["remote", "add", "origin", remote], { cwd: dir });
  return dir;
}

function fakeBroker({ delegateError, jobStatus = "completed", backendSessionId = "11111111-2222-3333-4444-555555555555", advertisedModels } = {}) {
  const calls = [];
  let release;
  const done = new Promise((resolve) => { release = resolve; });
  return {
    calls,
    ...(advertisedModels ? { advertisedModels } : {}),
    finish: () => release(),
    async delegate(input) {
      calls.push({ name: "delegate", input });
      if (delegateError) throw delegateError;
      return { jobId: "job-1", ...(backendSessionId ? { backendSessionId } : {}) };
    },
    async result(input) {
      calls.push({ name: "result", input });
      await done;
      return { complete: true, status: jobStatus, handoff: "Changed README. token ghp_abcdefghijklmnop" };
    },
    async cancel(input) {
      calls.push({ name: "cancel", input });
      release();
      return { status: "cancellation-requested" };
    },
    async steer(input) {
      calls.push({ name: "steer", input });
      return { steered: true };
    },
  };
}

// A broker that completes one scripted turn per delegate() call, in order.
// The last scripted round repeats, so a runaway continuation loop shows up
// as extra delegate calls instead of a hang.
function scriptedBroker(rounds) {
  const calls = [];
  let index = 0;
  const handoffs = new Map();
  return {
    calls,
    async delegate(input) {
      calls.push({ name: "delegate", input });
      index += 1;
      const jobId = `job-${index}`;
      handoffs.set(jobId, rounds[Math.min(index - 1, rounds.length - 1)]);
      return { jobId, backendSessionId: "11111111-2222-3333-4444-555555555555" };
    },
    async result(input) {
      calls.push({ name: "result", input });
      return { complete: true, status: "completed", handoff: handoffs.get(input.jobId), cleanup: { status: "completed" } };
    },
    async cancel(input) {
      calls.push({ name: "cancel", input });
      return { status: "cancellation-requested" };
    },
    async steer(input) {
      calls.push({ name: "steer", input });
      return { steered: true };
    },
  };
}

const START = "a".repeat(40);
const HEAD = "b".repeat(40);
// The owner pre-sets the test caller's default, as for Grokbot in production.
const OWNER_DEFAULT = "acp-runner=antigravity";
function shedFixture(brokerOptions, { changes = " M README.md", ahead, remoteHead = START, pushError, prError, diffFiles = "README.md", broker: customBroker, brokers: customBrokers, env: extraEnv = {}, symrefHead = "", runnerOptions = {} } = {}) {
  const reposRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "shed-root-")));
  mkdirSync(path.join(reposRoot, "example-org", "site"), { recursive: true });
  mkdirSync(path.join(reposRoot, "ai-shed", "motors"), { recursive: true });
  let committed = false;
  const commands = [];
  // The options each command ran with ({ cwd, timeoutMs, env }), by index.
  const commandOptions = [];
  const logs = [];
  const broker = customBroker ?? (customBrokers ? undefined : fakeBroker(brokerOptions));
  const runner = new ShedTaskRunner({
    broker,
    brokers: customBrokers,
    env: { SAARIUS_ACP_REMOTE_REPO_OWNERS: OWNERS, SAARIUS_ACP_REMOTE_REPOS_ROOT: reposRoot, SAARIUS_ACP_REMOTE_ORIGIN_OWNERS: "ai-shed", SAARIUS_ACP_REMOTE_MAX_CONCURRENT: "1", SAARIUS_ACP_CALLER_DEFAULT_HARNESS: OWNER_DEFAULT, ...extraEnv },
    guard: async () => {},
    log: async (record) => logs.push(record),
    run: async (command, args, options = {}) => {
      commands.push([command, ...args]);
      commandOptions.push(options);
      if (args[0] === "status") return changes;
      if (args[0] === "commit") committed = true;
      if (args[0] === "log") return diffFiles.split("\n").join("\0");
      if (args[0] === "rev-parse") return args[1] === "--verify" ? START : HEAD;
      if (args[0] === "rev-list") return String(ahead ?? (committed ? 1 : 0));
      if (args[0] === "ls-remote" && args[1] === "--symref") return symrefHead ? `ref: refs/heads/${symrefHead}\tHEAD\n${START}\tHEAD` : "";
      if (args[0] === "ls-remote") return `${remoteHead}\trefs/heads/x`;
      if (args[0] === "push" && pushError) throw pushError;
      if (command === "origin") return "Created change https://origin.cursor.com/ai-shed/motors/pull/3";
      if (command === "gh" && args[1] === "create" && prError) throw prError;
      if (command === "gh") return "https://github.com/example-org/site/pull/7";
      return "";
    },
    ...runnerOptions,
  });
  return { runner, broker, commands, commandOptions, logs, reposRoot };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
// Commit, push and PR steps run after runTask returns, so one fixed delay can
// observe a task mid-pipeline on a loaded runner. Poll for the end state instead.
async function settleTask(runner, taskId) {
  for (let i = 0; i < 100 && !TERMINAL_TASK_STATUSES.has((await runner.status({ taskId })).status); i++) await settle();
  // A final status means the slot is free; onComplete runs just after it.
  await settle();
}
const TEST_MUSE_COAUTHOR = "Muse <123456+muse-bot@users.noreply.github.com>";

test("muse co-author trailer requires MUSE_COAUTHOR, includes model id when known, and keeps the shed author identity", () => {
  assert.equal(MUSE_COAUTHOR_ENV, "MUSE_COAUTHOR");
  assert.equal(SHED_COMMIT_AUTHOR, "example-worker <worker@example.invalid>");
  assert.equal(museCoAuthorTrailer("claude-sonnet-4-6", {}), "");
  assert.equal(museCoAuthorTrailer("claude-sonnet-4-6", { MUSE_COAUTHOR: "   " }), "");
  assert.equal(
    museCoAuthorTrailer("claude-sonnet-4-6", { MUSE_COAUTHOR: TEST_MUSE_COAUTHOR }),
    "Co-authored-by: Muse (claude-sonnet-4-6) <123456+muse-bot@users.noreply.github.com>",
  );
  assert.equal(
    museCoAuthorTrailer(undefined, { MUSE_COAUTHOR: TEST_MUSE_COAUTHOR }),
    "Co-authored-by: Muse <123456+muse-bot@users.noreply.github.com>",
  );
  assert.equal(
    museCoAuthorTrailer("gpt-5.4", { MUSE_COAUTHOR: "123456+muse-bot@users.noreply.github.com" }),
    "Co-authored-by: Muse (gpt-5.4) <123456+muse-bot@users.noreply.github.com>",
  );
});

test("co-author trailer is omitted when MUSE_COAUTHOR is unset and appended once without duplication when set", () => {
  const base = "Fix typo\n\nRemote-shed task shed-x requested by acp-runner.";
  assert.equal(appendCoAuthorTrailer(base, { harness: "muse", model: "claude-sonnet-4-6", env: {} }), base);
  assert.equal(appendCoAuthorTrailer(base, { harness: "muse", model: "claude-sonnet-4-6", env: { MUSE_COAUTHOR: "" } }), base);

  const env = { MUSE_COAUTHOR: TEST_MUSE_COAUTHOR };
  const once = appendCoAuthorTrailer(base, { harness: "muse", model: "claude-sonnet-4-6", env });
  assert.match(once, /\n\nCo-authored-by: Muse \(claude-sonnet-4-6\) <123456\+muse-bot@users\.noreply\.github\.com>$/);
  assert.equal(appendCoAuthorTrailer(once, { harness: "muse", model: "claude-sonnet-4-6", env }), once);
  const agentAdded = "Fix typo\n\nCo-authored-by: Muse (claude-sonnet-4-6) <123456+muse-bot@users.noreply.github.com>";
  assert.equal(appendCoAuthorTrailer(agentAdded, { harness: "muse", model: "gpt-5.4", env }), agentAdded);
  assert.equal((once.match(/Co-authored-by: Muse/g) ?? []).length, 1);

  const noModel = appendCoAuthorTrailer(base, { harness: "muse", env });
  assert.match(noModel, /\n\nCo-authored-by: Muse <123456\+muse-bot@users\.noreply\.github\.com>$/);
  assert.equal(appendCoAuthorTrailer(noModel, { harness: "muse", env }), noModel);
});

test("other harnesses get no co-author trailer even when MUSE_COAUTHOR is set", () => {
  const msg = "Fix typo";
  const env = { MUSE_COAUTHOR: TEST_MUSE_COAUTHOR };
  assert.equal(appendCoAuthorTrailer(msg, { harness: "antigravity", model: "gemini-3.1-pro", env }), msg);
  assert.equal(appendCoAuthorTrailer(msg, { harness: "cursor", model: "x", env }), msg);
  assert.equal(appendCoAuthorTrailer(msg, { harness: undefined, model: "x", env }), msg);
});

const RUN = { owner: "example-org", repo: "site", task: "Fix the README typo", requested_by: "acp-runner" };
const CALLER = { label: "acp-runner", clientId: CLIENT_ID };

test("transport selection defaults to stdio and refuses hop in http mode", () => {
  assert.equal(resolveTransport({ argv: [], env: {} }), "stdio");
  assert.equal(resolveTransport({ argv: ["--transport", "http"], env: {} }), "http");
  assert.throws(() => resolveTransport({ argv: ["--transport", "tcp"], env: {} }), { code: "TRANSPORT_INVALID" });
  assert.throws(
    () => resolveTransport({ argv: ["--transport", "http"], env: { SAARIUS_ACP_HOP_ARGV: '["ssh","worker-1"]' } }),
    { code: "HTTP_HOP_REFUSED" },
  );
});

test("http host binds loopback only", () => {
  assert.throws(() => resolveHttpConfig({ SAARIUS_ACP_HTTP_HOST: "0.0.0.0" }), { code: "HTTP_BIND_REFUSED" });
  const config = resolveHttpConfig({ SAARIUS_ACP_HTTP_PUBLIC_HOST: "Shed.example.invalid" });
  assert.equal(config.host, "127.0.0.1");
  assert.deepEqual(config.publicHosts, ["shed.example.invalid"]);
});

test("Access config requires team, AUD, and at least one caller", () => {
  assert.throws(() => resolveAccessConfig({}), { code: "ACCESS_TEAM_DOMAIN_REQUIRED" });
  assert.throws(() => resolveAccessConfig({ SAARIUS_ACP_ACCESS_TEAM_DOMAIN: TEAM }), { code: "ACCESS_AUD_REQUIRED" });
  assert.throws(() => parseRemoteCallers(""), { code: "REMOTE_CALLERS_REQUIRED" });
  assert.throws(() => parseRemoteCallers("nolabel"), { code: "REMOTE_CALLERS_INVALID" });
  assert.equal(resolveAccessConfig(ACCESS_ENV).callers.get(CLIENT_ID), "acp-runner");
});

test("Access JWT verification accepts the known service token and refuses everything else", async () => {
  const auth = authenticator();
  assert.deepEqual(await auth({ "cf-access-jwt-assertion": jwt() }), { label: "acp-runner", clientId: CLIENT_ID });
  const refused = async (headers, reason) => {
    await assert.rejects(auth(headers), (error) => error.code === "ACCESS_DENIED" && error.details.reason === reason);
  };
  await refused({}, "missing");
  await refused({ "cf-access-jwt-assertion": "x.y" }, "malformed");
  await refused({ "cf-access-jwt-assertion": jwt({}, { key: other.privateKey }) }, "signature");
  await refused({ "cf-access-jwt-assertion": jwt({}, { kid: "nope" }) }, "unknown_key");
  await refused({ "cf-access-jwt-assertion": jwt({ aud: ["b".repeat(64)] }) }, "audience");
  await refused({ "cf-access-jwt-assertion": jwt({ iss: "https://evil.cloudflareaccess.com" }) }, "issuer");
  await refused({ "cf-access-jwt-assertion": jwt({ exp: 1 }) }, "expired");
  await refused({ "cf-access-jwt-assertion": jwt({ common_name: "someone-else.access" }) }, "unknown_caller");
});

test("remote endpoint requires Access and exposes only the narrow task tools", async () => {
  assert.deepEqual(SHED_TOOL_NAMES, [
    "shed_task_run",
    "shed_task_status",
    "shed_task_cancel",
    "shed_task_steer",
    "shed_task_result",
    "shed_set_default_harness",
  ]);
  const { runner } = shedFixture();
  await runner.init();
  const host = await startRemoteShedHost({
    env: { SAARIUS_ACP_HTTP_PORT: "0" },
    bridge: "antigravity-acp",
    authenticate: authenticator(),
    createServer: (caller) => createShedMcpServer(runner, caller),
    log: () => {},
  });
  try {
    const url = new URL(`http://127.0.0.1:${host.port}/mcp`);
    const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } };
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    assert.equal((await fetch(url, { method: "POST", headers, body: JSON.stringify(init) })).status, 401);
    assert.equal((await fetch(url, { method: "POST", headers: { ...headers, "cf-access-jwt-assertion": jwt({ common_name: "x".repeat(12) }) }, body: JSON.stringify(init) })).status, 401);
    const wrongHost = await new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: host.port, path: "/mcp", method: "POST", headers: { ...headers, host: "evil.example", "cf-access-jwt-assertion": jwt() } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.once("error", reject);
      req.end(JSON.stringify(init));
    });
    assert.equal(wrongHost, 403);

    const client = new Client({ name: "acp-runner", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { "cf-access-jwt-assertion": jwt() } } }));
    assert.equal(client.getServerVersion().name, "ai-shed");
    assert.equal(SHED_SERVER_NAME, "ai-shed");
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), [...SHED_TOOL_NAMES].sort());
    assert.ok(!tools.some((tool) => /exec|shell|command|antigravity_acp_/i.test(tool.name)));
    const idle = await client.callTool({ name: "shed_task_status", arguments: {} });
    const idleState = JSON.parse(idle.content[0].text);
    assert.equal(idleState.status, "idle");
    assert.equal(idleState.defaultHarness, "antigravity");
    assert.equal(idleState.defaultHarnessSource, "owner");
    await client.close();
  } finally {
    await host.close();
  }
});

test("a task runs on a new branch and ends in a draft PR; audit log names caller and requested_by only", async () => {
  const { runner, broker, commands, logs } = shedFixture();
  await runner.init();
  const started = await runner.runTask(RUN, CALLER);
  assert.equal(started.status, "running");
  assert.match(started.branch, /^shed\/shed-/);
  const busy = await runner.runTask({ ...RUN, task: "another" }, CALLER);
  assert.equal(busy.status, "busy");
  assert.equal(busy.activeTaskId, started.taskId);
  broker.finish();
  await settleTask(runner, started.taskId);
  const final = await runner.status({ taskId: started.taskId });
  assert.equal(final.status, "pr_opened");
  assert.equal(final.prUrl, "https://github.com/example-org/site/pull/7");
  assert.doesNotMatch(final.summary, /ghp_abcdefghijklmnop/);
  const delegate = broker.calls.find((call) => call.name === "delegate").input;
  assert.equal(delegate.hostConversationId, started.taskId);
  assert.match(delegate.prompt, /never push, force-push/);
  const flat = commands.map((c) => c.join(" "));
  assert.ok(flat.some((c) => c.startsWith(`git worktree add --quiet -b ${started.branch}`)));
  assert.ok(flat.some((c) => c === `git push --quiet -u origin HEAD:refs/heads/${started.branch}`));
  assert.ok(flat.some((c) => c.startsWith("gh pr create --draft --base main")));
  assert.ok(!flat.some((c) => /--force(?!\s+\S*worktrees)|merge/.test(c.replace(/git worktree remove --force \S+/, ""))));
  assert.ok(logs.every((line) => line.caller === "acp-runner" && line.requestedBy === "acp-runner"));
  assert.ok(!JSON.stringify(logs).includes("README typo"));
  // The task is pr_opened before async cleanup clears the active slot; poll
  // briefly instead of assuming cleanup finished within settle().
  let shedStatus = (await runner.status({})).status;
  for (let attempt = 0; attempt < 100 && shedStatus !== "idle"; attempt += 1) {
    await settle();
    shedStatus = (await runner.status({})).status;
  }
  assert.equal(shedStatus, "idle");
});

test("terminal tool updates preserve the started command summary in latestEvent", async () => {
  const { runner } = shedFixture();
  await runner.init();
  const started = {
    type: "job_event",
    event: "tool_call_started",
    timestamp: "2026-10-14T00:00:00.000Z",
    details: { toolCallId: "call-1", tool: "Bash", summary: "echo hi" },
  };
  const completedRaw = {
    type: "tool_call",
    toolCallId: "call-1",
    title: "Bash",
    status: "completed",
    rawOutput: { exitCode: 0, output: "ok" },
  };
  const task = { taskId: "task-summary-1" };
  runner.jobTasks.set("job-summary-1", task);
  runner.onAgentEvent("job-summary-1", started);
  runner.onAgentEvent("job-summary-1", completedRaw);
  assert.equal(task.latestEvent.event, "tool_call_finished");
  assert.equal(task.latestEvent.summary, "echo hi", "completion without rawInput must keep the started summary");

  const pendingTask = { taskId: "task-summary-2" };
  runner.pendingEvents.set("job-summary-2", [
    { event: started, at: "2026-10-14T00:00:00.000Z" },
    { event: completedRaw, at: "2026-10-14T00:00:01.000Z" },
  ]);
  runner.bindJob(pendingTask, "job-summary-2");
  assert.equal(pendingTask.latestEvent.event, "tool_call_finished");
  assert.equal(pendingTask.latestEvent.summary, "echo hi");
});

test("input validation: allowlist, requested_by, secrets, and unavailable repos", async () => {
  const { runner } = shedFixture();
  await runner.init();
  await assert.rejects(runner.runTask({ ...RUN, owner: "someone-else" }, CALLER), { code: "REPO_OWNER_REFUSED" });
  await assert.rejects(runner.runTask({ ...RUN, repo: "../x" }, CALLER), { code: "REPO_INVALID" });
  await assert.rejects(runner.runTask({ ...RUN, requested_by: undefined }, CALLER), { code: "REQUESTED_BY_REQUIRED" });
  await assert.rejects(runner.runTask({ ...RUN, task: "use ghp_abcdefghijklmnopqrst to push" }, CALLER), { code: "SECRET_REFUSED" });
  await assert.rejects(runner.runTask({ ...RUN, baseBranch: "--upload-pack=x" }, CALLER), { code: "BASE_BRANCH_INVALID" });
  const missing = await runner.runTask({ ...RUN, owner: "exampleteam", repo: "not-cloned" }, CALLER);
  assert.equal(missing.status, "unavailable");
  assert.equal(missing.reason, "REPO_NOT_ON_SHED");
  assert.equal((await runner.status({})).status, "idle");
});

test("Antigravity not ready returns unavailable and frees the shed", async () => {
  const error = Object.assign(new Error("readiness is red"), { code: "READINESS_RED" });
  const { runner } = shedFixture({ delegateError: error });
  await runner.init();
  const out = await runner.runTask(RUN, CALLER);
  assert.equal(out.status, "unavailable");
  assert.equal((await runner.status({})).status, "idle");
});

test("cancel stops the task without a PR", async () => {
  const { runner, commands } = shedFixture({ jobStatus: "cancelled" });
  await runner.init();
  const started = await runner.runTask(RUN, CALLER);
  const cancelled = await runner.cancel({ taskId: started.taskId });
  assert.equal(cancelled.cancellationRequested, true);
  await settleTask(runner, started.taskId);
  assert.equal((await runner.status({ taskId: started.taskId })).status, "cancelled");
  assert.ok(!commands.some((c) => c[0] === "gh"));
});

test("repo owner guard checks every remote and the repo root", async () => {
  assert.deepEqual([...parseRepoOwners(OWNERS)], ["example-worker", "example-org", "exampleteam"]);
  assert.equal(githubOwnerFromRemote("git@github.com:Example-Org/site.git"), "example-org");
  assert.equal(githubOwnerFromRemote("https://github.com.evil.test/example-org/x.git"), null);
  const guard = createRepoOwnerGuard({ env: { SAARIUS_ACP_REMOTE_REPO_OWNERS: OWNERS } });
  const allowed = repo("git@github.com:example-org/site.git");
  await guard(allowed);
  await assert.rejects(guard(repo("https://github.com/someone-else/site.git")), { code: "REMOTE_REPO_OWNER_REFUSED" });
  await assert.rejects(guard(repo()), { code: "REMOTE_REPO_OWNER_REFUSED" });
  mkdirSync(path.join(allowed, "sub"));
  await assert.rejects(guard(path.join(allowed, "sub")), { code: "REMOTE_WORKSPACE_NOT_REPO_ROOT" });
});

const noForce = (flat) => !flat.some((c) => /--force|\+refs\/heads\/\S+:refs\/heads|push .*\+/.test(c.replace(/git worktree remove --force \S+/, "").replace(/git fetch --quiet origin \+refs\/heads\/\S+:refs\/remotes\/\S+/, "")));

test("agent-made commits on a clean worktree count as changes and are pushed (git am / merge)", async () => {
  const { runner, broker, commands } = shedFixture({}, { changes: "", ahead: 2 });
  await runner.init();
  const started = await runner.runTask(RUN, CALLER);
  broker.finish();
  await settleTask(runner, started.taskId);
  const final = await runner.status({ taskId: started.taskId });
  assert.equal(final.status, "pr_opened");
  assert.equal(final.commitsAhead, 2);
  assert.equal(final.headSha, HEAD);
  const flat = commands.map((c) => c.join(" "));
  assert.ok(!flat.some((c) => c.startsWith("git commit")));
  assert.ok(flat.some((c) => c === `git rev-list --count ${START}..HEAD`));
  assert.ok(flat.some((c) => c === `git push --quiet -u origin HEAD:refs/heads/${started.branch}`));
  assert.ok(noForce(flat));
});

test("clean worktree with zero commits ahead is no_changes and pushes nothing", async () => {
  const { runner, broker, commands } = shedFixture({}, { changes: "", ahead: 0 });
  await runner.init();
  const started = await runner.runTask(RUN, CALLER);
  broker.finish();
  await settleTask(runner, started.taskId);
  assert.equal((await runner.status({ taskId: started.taskId })).status, "no_changes");
  assert.ok(!commands.some((c) => c[1] === "push"));
});

test("handoff classification: markers win, pending-work language is working, completed claims are done", () => {
  // The exampleteam#101 summary, verbatim: future-tense plan, nothing done yet.
  assert.equal(
    classifyHandoff("Installing dependencies via `npm ci` before inspecting the EmDash menu endpoints and updating the footer menu seed and import script.").outcome,
    "working",
  );
  assert.equal(classifyHandoff("`npm ci` is running in the background; awaiting its completion signal.").outcome, "working");
  assert.equal(classifyHandoff("SHED_RESULT: working\nTests still running.").outcome, "working");
  assert.equal(classifyHandoff("Changed README.").outcome, "done");
  assert.equal(classifyHandoff("Ran the checks before updating the lockfile; all tests passed and the change is complete.").outcome, "done");
  assert.equal(classifyHandoff("SHED_RESULT: done\nAdded the footer link and updated the import test.").outcome, "done");
  assert.equal(classifyHandoff("SHED_RESULT: no_change_needed\nThe link is already present.").outcome, "no_change_needed");
  assert.equal(classifyHandoff("SHED_RESULT: blocked\nNeeds a production token the shed does not hold.").outcome, "blocked");
  assert.equal(classifyHandoff("Antigravity ACP completed without a textual handoff.").outcome, "done");
  // Completed waits and negated background work are terminal, not pending.
  assert.equal(classifyHandoff("Awaited test completion; all tests passed.").outcome, "done");
  assert.equal(classifyHandoff("No background work was started; changed the seed and tests passed.").outcome, "done");
  assert.equal(classifyHandoff("Nothing is still running; updated the menu and verified it.").outcome, "done");
  assert.equal(classifyHandoff("Awaiting test completion; will update the seed next.").outcome, "working");
  // Negation is scoped to its own statement: independently outstanding
  // work in another statement still counts as pending.
  assert.equal(
    classifyHandoff("Updated README; no pending code changes remain. Tests are running in the background; awaiting completion.").outcome,
    "working",
  );
  assert.equal(classifyHandoff("Nothing is awaiting completion; updated the menu and verified it.").outcome, "done");
  assert.equal(parseMaxContinuationRounds(undefined), 2);
  assert.equal(parseMaxContinuationRounds("0"), 0);
  assert.throws(() => parseMaxContinuationRounds("9"), { code: "MAX_CONTINUATION_ROUNDS_INVALID" });
});

test("a turn that ends with work still pending gets a bounded continuation in the same task", async () => {
  const broker = scriptedBroker([
    "Installing dependencies via `npm ci` before inspecting the menu endpoints and updating the footer seed.",
    "SHED_RESULT: done\nChanged README and verified the result.",
  ]);
  const { runner, commands } = shedFixture({}, { broker });
  await runner.init();
  const started = await runner.runTask(RUN, CALLER);
  await settleTask(runner, started.taskId);
  const final = await runner.status({ taskId: started.taskId });
  assert.equal(final.status, "pr_opened");
  assert.equal(final.continuationRounds, 1);
  const delegates = broker.calls.filter((c) => c.name === "delegate");
  assert.equal(delegates.length, 2);
  // The first prompt carries the one-shot completion contract.
  assert.match(delegates[0].input.prompt, /SHED_RESULT:/);
  assert.match(delegates[0].input.prompt, /nobody wakes or resumes you/i);
  // The continuation is a host-generated follow-up in the same workspace,
  // carrying the original task and the early handoff.
  assert.equal(delegates[1].input.workspace, delegates[0].input.workspace);
  assert.match(delegates[1].input.prompt, /previous turn ended/i);
  assert.match(delegates[1].input.prompt, /Fix the README typo/);
  assert.match(delegates[1].input.prompt, /Installing dependencies/);
  assert.ok(commands.some((c) => c[1] === "push"));
});

test("repeated early yields exhaust continuation rounds and fail visibly instead of no_changes", async () => {
  const broker = scriptedBroker(["Still working: dependencies are installing in the background."]);
  const { runner, commands } = shedFixture({}, { broker, changes: "", ahead: 0 });
  await runner.init();
  const started = await runner.runTask(RUN, CALLER);
  await settleTask(runner, started.taskId);
  const final = await runner.status({ taskId: started.taskId });
  assert.equal(final.status, "failed");
  assert.equal(final.error.code, "AGENT_ENDED_WITH_WORK_PENDING");
  assert.equal(final.continuationRounds, 2);
  assert.equal(broker.calls.filter((c) => c.name === "delegate").length, 3);
  assert.ok(!commands.some((c) => c[1] === "push"));
});

test("continuation preserves the full accepted task beyond 6000 characters", async () => {
  const broker = scriptedBroker([
    "Installing dependencies before inspecting the endpoints.",
    "SHED_RESULT: done\nChanged README and verified the result.",
  ]);
  const { runner } = shedFixture({}, { broker });
  await runner.init();
  const longTask = `${"Context line that must survive continuation. ".repeat(180)}TAIL-REQUIREMENT-BEYOND-6000`;
  assert.ok(longTask.length > 6_000);
  const started = await runner.runTask({ ...RUN, task: longTask }, CALLER);
  await settleTask(runner, started.taskId);
  assert.equal((await runner.status({ taskId: started.taskId })).status, "pr_opened");
  const delegates = broker.calls.filter((c) => c.name === "delegate");
  assert.equal(delegates.length, 2);
  assert.ok(delegates[1].input.prompt.includes(longTask), "continuation prompt carries the complete original task");
  assert.ok(delegates[1].input.prompt.length <= MAX_PROMPT_CHARS);
});

test("cancellation during a rejecting continuation submission stays cancelled", async () => {
  let rejectSecondDelegate;
  const gate = new Promise((resolve) => { rejectSecondDelegate = resolve; });
  const calls = [];
  const broker = {
    calls,
    async delegate(input) {
      calls.push({ name: "delegate", input });
      if (calls.filter((c) => c.name === "delegate").length === 2) {
        await gate;
        throw Object.assign(new Error("admission unavailable"), { code: "BROKER_UNAVAILABLE" });
      }
      return { jobId: "job-1", backendSessionId: "11111111-2222-3333-4444-555555555555" };
    },
    async result(input) {
      calls.push({ name: "result", input });
      return { complete: true, status: "completed", handoff: "Still working: dependencies are installing in the background.", cleanup: { status: "completed" } };
    },
    async cancel(input) {
      calls.push({ name: "cancel", input });
      return { status: "cancellation-requested" };
    },
    async steer(input) {
      calls.push({ name: "steer", input });
      return { steered: true };
    },
  };
  const { runner, commands } = shedFixture({}, { broker });
  await runner.init();
  const started = await runner.runTask(RUN, CALLER);
  for (let i = 0; i < 100 && broker.calls.filter((c) => c.name === "delegate").length < 2; i++) await settle();
  assert.equal(broker.calls.filter((c) => c.name === "delegate").length, 2);
  const cancelled = await runner.cancel({ taskId: started.taskId });
  assert.equal(cancelled.cancellationRequested, true);
  rejectSecondDelegate();
  await settleTask(runner, started.taskId);
  assert.equal((await runner.status({ taskId: started.taskId })).status, "cancelled");
  assert.ok(!commands.some((c) => c[1] === "push"));
  assert.ok(!commands.some((c) => c[0] === "gh"));
});

test("a mixed handoff with independently outstanding work still continues before delivery", async () => {
  const broker = scriptedBroker([
    "Updated README; no pending code changes remain. Tests are running in the background; awaiting completion.",
    "SHED_RESULT: done\nCollected the test results in the foreground; all passed.",
  ]);
  const { runner, commands } = shedFixture({}, { broker });
  await runner.init();
  const started = await runner.runTask(RUN, CALLER);
  await settleTask(runner, started.taskId);
  const final = await runner.status({ taskId: started.taskId });
  assert.equal(final.status, "pr_opened");
  assert.equal(final.continuationRounds, 1);
  assert.equal(broker.calls.filter((c) => c.name === "delegate").length, 2);
  assert.ok(commands.some((c) => c[1] === "push"));
});

test("explicit no_change_needed stays no_changes, and blocked fails as AGENT_BLOCKED", async () => {
  const noChange = scriptedBroker(["SHED_RESULT: no_change_needed\nChecked the footer; the link is already present."]);
  const first = shedFixture({}, { broker: noChange, changes: "", ahead: 0 });
  await first.runner.init();
  const startedNoChange = await first.runner.runTask(RUN, CALLER);
  await settleTask(first.runner, startedNoChange.taskId);
  assert.equal((await first.runner.status({ taskId: startedNoChange.taskId })).status, "no_changes");
  assert.equal(noChange.calls.filter((c) => c.name === "delegate").length, 1);

  const blocked = scriptedBroker(["SHED_RESULT: blocked\nUpdating the live menu needs a production token the shed does not hold."]);
  const second = shedFixture({}, { broker: blocked, changes: "", ahead: 0 });
  await second.runner.init();
  const startedBlocked = await second.runner.runTask(RUN, CALLER);
  await settleTask(second.runner, startedBlocked.taskId);
  const final = await second.runner.status({ taskId: startedBlocked.taskId });
  assert.equal(final.status, "failed");
  assert.equal(final.error.code, "AGENT_BLOCKED");
  assert.equal(blocked.calls.filter((c) => c.name === "delegate").length, 1);
});

test("headBranch continues an existing PR branch with a plain fast-forward push", async () => {
  const { runner, broker, commands } = shedFixture();
  await runner.init();
  const started = await runner.runTask({ ...RUN, headBranch: "shed/shed-20261011T211640-ee8eab" }, CALLER);
  assert.equal(started.branch, "shed/shed-20261011T211640-ee8eab");
  assert.equal(started.mode, "existing_branch");
  broker.finish();
  await settleTask(runner, started.taskId);
  const final = await runner.status({ taskId: started.taskId });
  assert.equal(final.status, "pushed");
  assert.equal(final.prUrl, "https://github.com/example-org/site/pull/7");
  const flat = commands.map((c) => c.join(" "));
  assert.ok(flat.some((c) => c.startsWith(`git worktree add --quiet --detach`) && c.endsWith(START)));
  assert.ok(flat.some((c) => c === "git push --quiet origin HEAD:refs/heads/shed/shed-20261011T211640-ee8eab"));
  assert.ok(!flat.some((c) => c.startsWith("gh pr create")));
  assert.ok(noForce(flat));
});

test("headBranch fails clearly and never pushes when the remote moved", async () => {
  const { runner, broker, commands } = shedFixture({}, { remoteHead: "c".repeat(40) });
  await runner.init();
  const started = await runner.runTask({ ...RUN, headBranch: "codex/x" }, CALLER);
  broker.finish();
  await settleTask(runner, started.taskId);
  const final = await runner.status({ taskId: started.taskId });
  assert.equal(final.status, "failed");
  assert.equal(final.error.code, "REMOTE_BRANCH_MOVED");
  assert.ok(!commands.some((c) => c[1] === "push"));
  assert.ok(commands.some((c) => c[1] === "update-ref" && c[2] === `refs/shed/keep/${started.taskId}`));
});

test("headBranch maps a rejected non-fast-forward push to REMOTE_BRANCH_MOVED", async () => {
  const pushError = Object.assign(new Error("push failed"), { stderr: "! [rejected] HEAD -> x (non-fast-forward)" });
  const { runner, broker } = shedFixture({}, { pushError });
  await runner.init();
  const started = await runner.runTask({ ...RUN, headBranch: "codex/x" }, CALLER);
  broker.finish();
  await settleTask(runner, started.taskId);
  assert.equal((await runner.status({ taskId: started.taskId })).error.code, "REMOTE_BRANCH_MOVED");
});

test("headBranch validation", async () => {
  const { runner } = shedFixture();
  await runner.init();
  await assert.rejects(runner.runTask({ ...RUN, headBranch: "--force" }, CALLER), { code: "HEAD_BRANCH_INVALID" });
  await assert.rejects(runner.runTask({ ...RUN, headBranch: "main" }, CALLER), { code: "HEAD_BRANCH_INVALID" });
  // Only shed-owned prefixes; never main/master/baseBranch, even if "safe".
  for (const headBranch of ["master", "MAIN", "develop", "feature/x", "release/1.0", "shed/", "codex/", "builder/", "mainline"]) {
    await assert.rejects(runner.runTask({ ...RUN, headBranch }, CALLER), { code: "HEAD_BRANCH_INVALID" }, headBranch);
  }
  await assert.rejects(runner.runTask({ ...RUN, baseBranch: "codex/base", headBranch: "codex/base" }, CALLER), { code: "HEAD_BRANCH_INVALID" });
  assert.equal((await runner.status({})).status, "idle");
});

test("headBranch that is the repo default branch is refused before any worktree or push", async () => {
  const { runner, commands } = shedFixture({}, { symrefHead: "codex/trunk" });
  await runner.init();
  const out = await runner.runTask({ ...RUN, headBranch: "codex/trunk" }, CALLER);
  assert.equal(out.status, "failed");
  assert.equal(out.error.code, "HEAD_BRANCH_INVALID");
  assert.ok(!commands.some((c) => c[1] === "worktree" && c[2] === "add"));
  assert.ok(!commands.some((c) => c[1] === "push"));
  assert.equal((await runner.status({})).status, "idle");
});

test("a task cancelled while waiting for the repo lock never delegates, pushes, or opens a PR", async () => {
  const { runner, broker, commands, reposRoot } = shedFixture({}, { runnerOptions: { sessionWaitMs: 20 } });
  await runner.init();
  let releaseLock;
  const held = runner.withRepoLock(path.join(reposRoot, "example-org", "site"), () => new Promise((resolve) => { releaseLock = resolve; }));
  const started = await runner.runTask(RUN, CALLER);
  assert.equal(started.sessionPending, true);
  const cancelled = await runner.cancel({ taskId: started.taskId });
  assert.equal(cancelled.cancellationRequested, true);
  releaseLock();
  await held;
  await settleTask(runner, started.taskId);
  const final = await runner.status({ taskId: started.taskId });
  assert.equal(final.status, "cancelled");
  assert.ok(!broker.calls.some((c) => c.name === "delegate"));
  assert.ok(!commands.some((c) => c[1] === "push" || c[1] === "fetch" || c[0] === "gh"));
  assert.equal((await runner.status({})).status, "idle");
});

// finish() cleans up, saves the record and session, then frees the slot. A
// caller polling in between sees "finishing", never a final status while the
// slot is still held (shed state not idle, shed_task_result refusing).
test("a task shows its final status only once its slot is free", async () => {
  for (const end of ["cancelled", "pr_opened"]) {
    let atFinalLine;
    const reached = new Promise((resolve) => { atFinalLine = resolve; });
    let releaseLine;
    const gate = new Promise((resolve) => { releaseLine = resolve; });
    // Hold finish() on the task's final audit line, after its status is set.
    const log = async (record) => {
      if (record.event !== end) return;
      atFinalLine();
      await gate;
    };
    const { runner, broker, reposRoot } = shedFixture({}, { runnerOptions: { sessionWaitMs: 20, log } });
    await runner.init();
    let started;
    if (end === "cancelled") {
      let releaseLock;
      const held = runner.withRepoLock(path.join(reposRoot, "example-org", "site"), () => new Promise((resolve) => { releaseLock = resolve; }));
      started = await runner.runTask(RUN, CALLER);
      await runner.cancel({ taskId: started.taskId });
      releaseLock();
      await held;
    } else {
      started = await runner.runTask(RUN, CALLER);
      broker.finish();
    }
    await reached;
    assert.equal((await runner.status({ taskId: started.taskId })).status, "finishing", end);
    const shed = await runner.status({});
    assert.equal(shed.running, 1, end);
    assert.deepEqual(shed.tasks.map((t) => t.status), ["finishing"], end);
    await assert.rejects(
      runner.result({ taskId: started.taskId }, CALLER),
      (err) => err.code === "TASK_NOT_FINISHED" && /still finishing/.test(err.message),
      end,
    );
    releaseLine();
    assert.equal((await runner.whenTask(started.taskId)).status, end);
    assert.equal((await runner.status({})).status, "idle", end);
    assert.equal((await runner.result({ taskId: started.taskId }, CALLER)).status, end);
  }
});

test("a cancel that lands while delegate() is in flight cancels the job and is never set back to running", async () => {
  let releaseDelegate;
  const base = fakeBroker();
  const broker = {
    ...base,
    calls: base.calls,
    async delegate(input) {
      base.calls.push({ name: "delegate", input });
      await new Promise((resolve) => { releaseDelegate = resolve; });
      return { jobId: "job-1" };
    },
  };
  const { runner, commands } = shedFixture({}, { broker, runnerOptions: { sessionWaitMs: 20 } });
  await runner.init();
  const started = await runner.runTask(RUN, CALLER);
  await settle();
  await runner.cancel({ taskId: started.taskId });
  releaseDelegate();
  await settleTask(runner, started.taskId);
  const final = await runner.status({ taskId: started.taskId });
  assert.equal(final.status, "cancelled");
  assert.ok(broker.calls.some((c) => c.name === "cancel"));
  assert.ok(!commands.some((c) => c[1] === "push" || c[0] === "gh"));
});

test("Origin forge: separate owner allowlist and origin pr create", async () => {
  const { runner, broker, commands } = shedFixture();
  await runner.init();
  await assert.rejects(runner.runTask({ ...RUN, owner: "ai-shed", repo: "motors" }, CALLER), { code: "REPO_OWNER_REFUSED" });
  await assert.rejects(runner.runTask({ ...RUN, forge: "origin" }, CALLER), { code: "REPO_OWNER_REFUSED" });
  await assert.rejects(runner.runTask({ ...RUN, forge: "gitlab" }, CALLER), { code: "FORGE_INVALID" });
  const started = await runner.runTask({ ...RUN, owner: "ai-shed", repo: "motors", forge: "origin" }, CALLER);
  broker.finish();
  await settleTask(runner, started.taskId);
  const final = await runner.status({ taskId: started.taskId });
  assert.equal(final.status, "pr_opened");
  assert.equal(final.prUrl, "https://origin.cursor.com/ai-shed/motors/pull/3");
  assert.ok(commands.some((c) => c[0] === "origin" && c.includes("--draft") && c.includes("ai-shed/motors")));
  assert.equal(originOwnerFromRemote("https://origin.cursor.com/ai-shed/motors.git"), "ai-shed");
  assert.equal(originOwnerFromRemote("https://origin.cursor.com.evil.test/ai-shed/x.git"), null);
  const guard = createRepoOwnerGuard({ env: { SAARIUS_ACP_REMOTE_REPO_OWNERS: OWNERS, SAARIUS_ACP_REMOTE_ORIGIN_OWNERS: "ai-shed" } });
  await guard(repo("https://origin.cursor.com/ai-shed/motors.git"));
  await assert.rejects(guard(repo("https://origin.cursor.com/other/x.git")), { code: "REMOTE_REPO_OWNER_REFUSED" });
  const githubOnly = createRepoOwnerGuard({ env: { SAARIUS_ACP_REMOTE_REPO_OWNERS: OWNERS } });
  await assert.rejects(githubOnly(repo("https://origin.cursor.com/ai-shed/motors.git")), { code: "REMOTE_REPO_OWNER_REFUSED" });
});

// Broker with one independently released job per delegate call.
function multiBroker({ onDelegate, advertisedModels } = {}) {
  const jobs = new Map();
  const steers = [];
  let n = 0;
  return {
    jobs,
    steers,
    ...(advertisedModels ? { advertisedModels } : {}),
    async delegate(input) {
      const jobId = `job-${++n}`;
      let release;
      const done = new Promise((resolve) => { release = resolve; });
      jobs.set(jobId, { input, release, done });
      if (onDelegate) await onDelegate(input);
      return { jobId };
    },
    async result({ jobId }) {
      const status = await jobs.get(jobId).done;
      return { complete: true, status: status ?? "completed", handoff: "done" };
    },
    async cancel({ jobId }) {
      jobs.get(jobId).release("cancelled");
      return { status: "cancellation-requested" };
    },
    async steer(input) {
      steers.push(input);
      return { steered: true };
    },
    finish(jobId, status) { jobs.get(jobId).release(status); },
  };
}

test("max concurrent parses from env with default 1 and refuses junk", () => {
  assert.equal(parseMaxConcurrent(undefined), 1);
  assert.equal(parseMaxConcurrent(""), 1);
  assert.equal(parseMaxConcurrent("5"), 5);
  for (const bad of ["0", "-1", "1.5", "abc", "17"]) assert.throws(() => parseMaxConcurrent(bad), { code: "MAX_CONCURRENT_INVALID" });
});

test("up to the cap tasks run at once; over the cap returns busy with the running list; status lists all; cancel by id", async () => {
  const broker = multiBroker();
  const { runner } = shedFixture(undefined, { broker, env: { SAARIUS_ACP_REMOTE_MAX_CONCURRENT: "3" } });
  await runner.init();
  assert.deepEqual(await runner.status({}), {
    status: "idle",
    running: 0,
    maxTotal: 25,
    harnesses: {
      antigravity: { status: "idle", running: 0, maxConcurrent: 3 },
      muse: { status: "idle", running: 0, maxConcurrent: 3 },
      "grok-build": { status: "idle", running: 0, maxConcurrent: 3 },
      codex: { status: "idle", running: 0, maxConcurrent: 3 },
    },
    tasks: [],
  });
  // Fire all at once: the slot check must be race-free.
  const results = await Promise.all([1, 2, 3, 4].map((i) => runner.runTask({ ...RUN, task: `t${i}`, requested_by: `bot${i}` }, CALLER)));
  const started = results.filter((r) => r.status === "running");
  const busy = results.filter((r) => r.status === "busy");
  assert.equal(started.length, 3);
  assert.equal(busy.length, 1);
  assert.equal(busy[0].running, 3);
  assert.equal(busy[0].maxConcurrent, 3);
  assert.deepEqual(busy[0].fullCaps, ["harness"]);
  assert.match(busy[0].message, /antigravity cap \(3\/3/);
  assert.equal(new Set(started.map((t) => t.taskId)).size, 3);
  const workspaces = [...broker.jobs.values()].map((j) => j.input.workspace);
  assert.equal(new Set(workspaces).size, 3);
  const state = await runner.status({});
  // Muse still has room, so the shed as a whole is available.
  assert.equal(state.status, "available");
  assert.equal(state.harnesses.antigravity.status, "busy");
  assert.equal(state.harnesses.muse.status, "idle");
  assert.deepEqual(state.tasks.map((t) => t.taskId).sort(), started.map((t) => t.taskId).sort());
  for (const t of state.tasks) {
    assert.equal(t.repo, "example-org/site");
    assert.match(t.branch, /^shed\/shed-/);
    assert.match(t.requestedBy, /^bot\d$/);
    assert.ok(t.startedAt);
  }
  const cancelled = await runner.cancel({ taskId: started[1].taskId });
  assert.equal(cancelled.cancellationRequested, true);
  await runner.whenTask(started[1].taskId);
  assert.equal((await runner.status({ taskId: started[1].taskId })).status, "cancelled");
  const after = await runner.status({});
  assert.equal(after.status, "available");
  assert.equal(after.harnesses.antigravity.status, "available");
  assert.equal(after.running, 2);
  const again = await runner.runTask({ ...RUN, task: "t5" }, CALLER);
  assert.equal(again.status, "running");
  for (const id of broker.jobs.keys()) broker.finish(id);
  await runner.whenIdle();
  assert.equal((await runner.status({})).status, "idle");
});

test("a second task on the same repo+headBranch is refused while the first runs", async () => {
  const broker = multiBroker();
  const { runner } = shedFixture(undefined, { broker, env: { SAARIUS_ACP_REMOTE_MAX_CONCURRENT: "5" } });
  await runner.init();
  const first = await runner.runTask({ ...RUN, headBranch: "codex/x" }, CALLER);
  assert.equal(first.status, "running");
  await assert.rejects(
    runner.runTask({ ...RUN, task: "other", headBranch: "codex/x" }, CALLER),
    (error) => error.code === "BRANCH_BUSY" && error.details.taskId === first.taskId,
  );
  const otherBranch = await runner.runTask({ ...RUN, headBranch: "codex/y" }, CALLER);
  assert.equal(otherBranch.status, "running");
  const otherRepo = await runner.runTask({ ...RUN, owner: "ai-shed", repo: "motors", forge: "origin", headBranch: "codex/x" }, CALLER);
  assert.equal(otherRepo.status, "running");
  for (const id of broker.jobs.keys()) broker.finish(id, "cancelled");
  await runner.whenIdle();
  const freed = await runner.runTask({ ...RUN, task: "later", headBranch: "codex/x" }, CALLER);
  assert.equal(freed.status, "running");
  for (const id of broker.jobs.keys()) broker.finish(id, "cancelled");
  await runner.whenIdle();
});

test("real git: concurrent tasks get isolated worktrees, push their own branches, and clean up", async () => {
  const sh = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "shed-git-")));
  const origin = path.join(base, "origin.git");
  sh(["init", "-q", "--bare", "-b", "main", origin], base);
  const seed = path.join(base, "seed");
  sh(["clone", "-q", origin, seed], base);
  sh(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], seed);
  sh(["push", "-q", "origin", "HEAD:refs/heads/main"], seed);
  const reposRoot = path.join(base, "repos");
  const clone = path.join(reposRoot, "example-org", "site");
  mkdirSync(path.dirname(clone), { recursive: true });
  sh(["clone", "-q", origin, clone], base);
  sh(["config", "user.email", "shed@test"], clone);
  sh(["config", "user.name", "shed"], clone);
  const broker = multiBroker({
    onDelegate: async ({ workspace, hostConversationId }) => writeFileSync(path.join(workspace, `${hostConversationId}.txt`), "x\n"),
  });
  const prs = [];
  const runner = new ShedTaskRunner({
    broker,
    env: { SAARIUS_ACP_REMOTE_REPO_OWNERS: OWNERS, SAARIUS_ACP_REMOTE_REPOS_ROOT: reposRoot, SAARIUS_ACP_REMOTE_MAX_CONCURRENT: "5", SAARIUS_ACP_CALLER_DEFAULT_HARNESS: OWNER_DEFAULT },
    guard: async () => {},
    log: async () => {},
    run: async (command, args, { cwd } = {}) => {
      if (command !== "git") { prs.push(args); return `https://example.invalid/pull/${prs.length}`; }
      return sh(args, cwd);
    },
  });
  await runner.init();
  const started = await Promise.all([1, 2, 3, 4, 5].map((i) => runner.runTask({ ...RUN, task: `t${i}` }, CALLER)));
  assert.ok(started.every((t) => t.status === "running"), JSON.stringify(started));
  assert.equal(sh(["worktree", "list", "--porcelain"], clone).split("\n").filter((l) => l.startsWith("worktree ")).length, 6);
  for (const id of broker.jobs.keys()) broker.finish(id);
  await runner.whenIdle();
  for (const t of started) {
    const final = await runner.status({ taskId: t.taskId });
    assert.equal(final.status, "pr_opened", JSON.stringify(final));
    const files = sh(["ls-tree", "--name-only", `refs/heads/${t.branch}`], origin).split("\n");
    assert.deepEqual(files, [`${t.taskId}.txt`]);
  }
  assert.equal(prs.length, 5);
  assert.equal(sh(["worktree", "list", "--porcelain"], clone).split("\n").filter((l) => l.startsWith("worktree ")).length, 1);
  assert.deepEqual(readdirSync(path.join(reposRoot, ".ai-shed", "worktrees")), []);
  assert.ok(!existsSync(path.join(reposRoot, ".ai-shed", "worktrees", started[0].taskId)));
});


test("whenIdle and whenTask provide explicit completion signals", async () => {
  const broker = multiBroker();
  const { runner } = shedFixture(undefined, { broker, env: { SAARIUS_ACP_REMOTE_MAX_CONCURRENT: "2" } });
  await runner.init();
  await runner.whenIdle();
  const t1 = await runner.runTask({ ...RUN, task: "one" }, CALLER);
  const t2 = await runner.runTask({ ...RUN, task: "two" }, CALLER);
  assert.equal(t1.status, "running");
  assert.equal(t2.status, "running");

  let t1Done = false;
  const t1Promise = runner.whenTask(t1.taskId).then((res) => {
    t1Done = true;
    return res;
  });

  const firstJobId = broker.jobs.keys().next().value;
  broker.finish(firstJobId);
  const t1Result = await t1Promise;
  assert.equal(t1Done, true);
  assert.equal(t1Result.taskId, t1.taskId);
  assert.equal(t1Result.status, "pr_opened");
  assert.equal((await runner.status({})).status, "available");

  const t1Immediate = await runner.whenTask(t1.taskId);
  assert.equal(t1Immediate.status, "pr_opened");

  for (const id of broker.jobs.keys()) broker.finish(id);
  await runner.whenIdle();
  const idle = await runner.status({});
  assert.equal(idle.status, "idle");
  assert.equal(idle.running, 0);
  assert.deepEqual(idle.tasks, []);
});

test("finish preserves uncommitted dirty work on rescue ref instead of destroying it", async (t) => {
  const sh = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "shed-dirty-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const origin = path.join(base, "origin.git");
  sh(["init", "-q", "--bare", "-b", "main", origin], base);
  const seed = path.join(base, "seed");
  sh(["clone", "-q", origin, seed], base);
  sh(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], seed);
  sh(["push", "-q", "origin", "HEAD:refs/heads/main"], seed);
  const reposRoot = path.join(base, "repos");
  const clone = path.join(reposRoot, "example-org", "site");
  mkdirSync(path.dirname(clone), { recursive: true });
  sh(["clone", "-q", origin, clone], base);
  sh(["config", "user.email", "shed@test"], clone);
  sh(["config", "user.name", "shed"], clone);

  const broker = multiBroker({
    onDelegate: async ({ workspace }) => {
      writeFileSync(path.join(workspace, "uncommitted.txt"), "rescue me!\n");
    },
  });

  const runner = new ShedTaskRunner({
    broker,
    env: { SAARIUS_ACP_REMOTE_REPO_OWNERS: OWNERS, SAARIUS_ACP_REMOTE_REPOS_ROOT: reposRoot, SAARIUS_ACP_REMOTE_MAX_CONCURRENT: "1", SAARIUS_ACP_CALLER_DEFAULT_HARNESS: OWNER_DEFAULT },
    guard: async () => {},
    log: async () => {},
    run: async (command, args, { cwd } = {}) => {
      if (command !== "git") return "https://example.invalid/pull/1";
      return sh(args, cwd);
    },
  });

  await runner.init();
  const started = await runner.runTask({ ...RUN, task: "dirty-task" }, CALLER);
  assert.equal(started.status, "running");

  const [jobId] = broker.jobs.keys();
  broker.finish(jobId, "failed");
  await runner.whenIdle();

  const final = await runner.status({ taskId: started.taskId });
  assert.equal(final.status, "failed");

  const rescueShow = sh(["show", `refs/shed/keep/${started.taskId}:uncommitted.txt`], clone);
  assert.equal(rescueShow, "rescue me!");
});

test("watch loop terminates on terminal state when cleanup is uncertain", async () => {
  const broker = {
    addEventObserver: () => () => {},
    async delegate() {
      return { jobId: "job-uncertain" };
    },
    async result() {
      return {
        complete: true,
        taskComplete: true,
        cleanupReady: false,
        status: "failed",
        cleanup: { status: "uncertain" },
        error: { code: "AGENT_FAILED", message: "cleanup uncertain" },
      };
    },
    async cancel() { return {}; },
  };

  const { runner } = shedFixture(undefined, { broker });
  await runner.init();
  const started = await runner.runTask({ ...RUN, task: "uncertain-task" }, CALLER);
  assert.equal(started.status, "running");

  await settleTask(runner, started.taskId);

  const final = await runner.status({ taskId: started.taskId });
  assert.equal(final.status, "failed");
  assert.equal((await runner.status({})).status, "idle");
});

test("harness validation: refuses unknown harness with HARNESS_INVALID and omitted harness uses the caller's default", async () => {
  const broker = multiBroker();
  const { runner } = shedFixture(undefined, { broker });
  await runner.init();

  for (const bad of ["unknown", "cursor", "bogus", "", "   "]) {
    await assert.rejects(
      runner.runTask({ ...RUN, harness: bad }, CALLER),
      (err) => err.code === "HARNESS_INVALID" && /antigravity, muse/.test(err.message),
    );
  }

  // Omitted: the owner-set default for acp-runner (antigravity)
  const defaultTask = await runner.runTask(RUN, CALLER);
  assert.equal(defaultTask.status, "running");
  assert.equal(defaultTask.harness, "antigravity");
  broker.finish(broker.jobs.keys().next().value);
  await runner.whenIdle();
});

test("routing per harness: antigravity and muse route to their respective brokers and store harness", async () => {
  const antiBroker = multiBroker();
  antiBroker.harness = "antigravity";
  const museBroker = multiBroker();
  museBroker.harness = "muse";

  const { runner } = shedFixture(undefined, {
    brokers: { antigravity: antiBroker, muse: museBroker },
    env: { SAARIUS_ACP_REMOTE_MAX_CONCURRENT: "5" },
  });
  await runner.init();

  const antiTask = await runner.runTask({ ...RUN, harness: "antigravity", task: "anti task" }, CALLER);
  assert.equal(antiTask.status, "running");
  assert.equal(antiTask.harness, "antigravity");
  assert.equal(antiBroker.jobs.size, 1);
  assert.equal(museBroker.jobs.size, 0);

  const museTask = await runner.runTask({ ...RUN, harness: "muse", task: "muse task" }, CALLER);
  assert.equal(museTask.status, "running");
  assert.equal(museTask.harness, "muse");
  assert.equal(antiBroker.jobs.size, 1);
  assert.equal(museBroker.jobs.size, 1);

  const antiStatus = await runner.status({ taskId: antiTask.taskId });
  assert.equal(antiStatus.harness, "antigravity");

  const museStatus = await runner.status({ taskId: museTask.taskId });
  assert.equal(museStatus.harness, "muse");

  // Clean up
  for (const id of antiBroker.jobs.keys()) antiBroker.finish(id);
  for (const id of museBroker.jobs.keys()) museBroker.finish(id);
  await runner.whenIdle();
});

test("harness registry: each shed harness maps to its broker class", async () => {
  assert.deepEqual(SHED_HARNESSES, ["antigravity", "muse", "grok-build", "codex", "claude"]);
  assert.equal(await SHED_HARNESS_BROKERS.antigravity(), AntigravityAcpBroker);
  assert.equal(await SHED_HARNESS_BROKERS.muse(), MuseAcpBroker);
  assert.equal(await SHED_HARNESS_BROKERS["grok-build"](), GrokAcpBroker);
  assert.equal(await SHED_HARNESS_BROKERS.codex(), CodexAcpBroker);
});

test("harness registry: a broker not passed in loads once on first use; a failed load is unavailable and retried", async () => {
  const museBroker = multiBroker();
  let loads = 0;
  let inits = 0;
  class LoadedMuseBroker {
    async init() {
      inits += 1;
      return museBroker;
    }
  }
  const { runner } = shedFixture(undefined, {
    brokers: { antigravity: multiBroker() },
    env: { SAARIUS_ACP_REMOTE_MAX_CONCURRENT: "2" },
    runnerOptions: { harnessBrokers: { ...SHED_HARNESS_BROKERS, muse: async () => { loads += 1; return LoadedMuseBroker; } } },
  });
  await runner.init();
  const [first, second] = await Promise.all([
    runner.runTask({ ...RUN, harness: "muse", task: "muse one" }, CALLER),
    runner.runTask({ ...RUN, harness: "muse", task: "muse two" }, CALLER),
  ]);
  assert.equal(first.status, "running");
  assert.equal(second.status, "running");
  assert.equal(loads, 1);
  assert.equal(inits, 1);
  assert.equal(museBroker.jobs.size, 2);
  for (const id of museBroker.jobs.keys()) museBroker.finish(id);
  await runner.whenIdle();

  let failedLoads = 0;
  const { runner: failing } = shedFixture(undefined, {
    brokers: { antigravity: multiBroker() },
    runnerOptions: { harnessBrokers: { ...SHED_HARNESS_BROKERS, muse: async () => { failedLoads += 1; throw new Error("muse is not installed"); } } },
  });
  await failing.init();
  for (let attempt = 1; attempt <= 2; attempt++) {
    const out = await failing.runTask({ ...RUN, harness: "muse", task: `muse attempt ${attempt}` }, CALLER);
    assert.equal(out.status, "unavailable");
    assert.equal(out.reason, "BROKER_UNAVAILABLE");
    assert.match(out.message, /muse broker could not be initialized: muse is not installed/);
    assert.equal(failedLoads, attempt);
    assert.equal((await failing.status({})).status, "idle");
  }
});

test("harness caps cover every registry harness: shared number or env, per-harness object, and per-harness env overrides", () => {
  assert.deepEqual(resolveHarnessCaps(undefined, {}), { antigravity: 5, muse: 5, "grok-build": 5, codex: 5, claude: 5 });
  assert.deepEqual(resolveHarnessCaps(3, {}), { antigravity: 3, muse: 3, "grok-build": 3, codex: 3, claude: 3 });
  assert.deepEqual(resolveHarnessCaps({ muse: 2, "grok-build": 1 }, {}), { antigravity: 5, muse: 2, "grok-build": 1, codex: 5, claude: 5 });
  assert.deepEqual(resolveHarnessCaps(undefined, { SAARIUS_ACP_REMOTE_MAX_CONCURRENT: "4" }), { antigravity: 4, muse: 4, "grok-build": 4, codex: 4, claude: 4 });
  assert.deepEqual(
    resolveHarnessCaps(undefined, {
      SAARIUS_ACP_REMOTE_MAX_CONCURRENT: "4",
      SAARIUS_ACP_REMOTE_MAX_CONCURRENT_MUSE: "1",
      SAARIUS_ACP_REMOTE_MAX_CONCURRENT_ANTIGRAVITY: " ",
      SAARIUS_ACP_REMOTE_MAX_CONCURRENT_GROK_BUILD: "2",
      SAARIUS_ACP_REMOTE_MAX_CONCURRENT_CODEX: "2",
    }),
    { antigravity: 4, muse: 1, "grok-build": 2, codex: 2, claude: 4 },
  );
  assert.throws(() => resolveHarnessCaps(undefined, { SAARIUS_ACP_REMOTE_MAX_CONCURRENT_ANTIGRAVITY: "0" }), { code: "MAX_CONCURRENT_INVALID" });
});

test("closeBrokers closes each broker the runner holds once, including ones it loaded", async () => {
  const closed = [];
  const tracked = (name) => ({ ...multiBroker(), async close() { closed.push(name); } });
  const shared = tracked("shared");
  const loaded = tracked("loaded");
  class LoadedMuseBroker {
    async init() { return loaded; }
  }
  const { runner } = shedFixture(undefined, {
    broker: shared,
    runnerOptions: { harnessBrokers: { ...SHED_HARNESS_BROKERS, muse: async () => LoadedMuseBroker } },
  });
  await runner.init();
  // Shutdown while the muse broker is still loading must still close it.
  const loading = runner.getBroker("muse");
  await runner.closeBrokers();
  await loading;
  assert.deepEqual(closed.sort(), ["loaded", "shared"]);
});

test("the shared tool surface and HTTP host refuse to start without the MCP SDK", async () => {
  assert.throws(() => createSharedShedMcpServer({}, { label: "test" }), { code: "MCP_SDK_REQUIRED" });
  await assert.rejects(
    startSharedRemoteShedHost({ env: { SAARIUS_ACP_HTTP_PORT: "0" }, authenticate: async () => ({}), createServer: () => {} }),
    { code: "HTTP_SDK_REQUIRED" },
  );
});

test("a muse task validates its model, steers, and reports a muse result with its session link", async () => {
  const museBroker = fakeBroker({ backendSessionId: "11111111-2222-3333-4444-555555555555" });
  museBroker.harness = "muse";
  const { runner, reposRoot } = shedFixture(undefined, {
    brokers: { muse: museBroker },
    runnerOptions: { sessionBaseUrl: "https://shed.example.invalid" },
  });
  await runner.init();

  assert.ok(DEFAULT_MUSE_ADVERTISED_MODELS.includes("claude-sonnet-4-6"));
  await assert.rejects(
    runner.runTask({ ...RUN, harness: "muse", model: "unadvertised-model-xyz" }, CALLER),
    { code: "MODEL_INVALID" },
  );

  const started = await runner.runTask({ ...RUN, harness: "muse", model: "claude-sonnet-4-6" }, CALLER);
  assert.equal(started.status, "running");
  assert.equal(started.harness, "muse");
  assert.equal(started.model, "claude-sonnet-4-6");
  await assert.rejects(runner.result({ taskId: started.taskId }, CALLER), { code: "TASK_NOT_FINISHED" });

  const steered = await runner.steer(
    { taskId: started.taskId, instruction: "Keep changes minimal", requested_by: "acp-runner" },
    CALLER,
  );
  assert.equal(steered.steered, true);
  assert.equal(museBroker.calls.find((c) => c.name === "steer")?.input.instruction, "Keep changes minimal");

  museBroker.finish();
  await settleTask(runner, started.taskId);
  await assert.rejects(
    runner.steer({ taskId: started.taskId, instruction: "Late steer", requested_by: "acp-runner" }, CALLER),
    { code: "TASK_NOT_RUNNING" },
  );

  const res = await runner.result({ taskId: started.taskId }, CALLER);
  assert.equal(res.status, "pr_opened");
  assert.equal(res.prUrl, "https://github.com/example-org/site/pull/7");
  assert.equal(res.headSha, HEAD);
  assert.equal(res.harness, "muse");
  assert.equal(res.model, "claude-sonnet-4-6");
  assert.equal(res.session_url, "https://shed.example.invalid/s/11111111-2222-3333-4444-555555555555");
  assert.doesNotMatch(res.summary, /ghp_abcdefghijklmnop/);
  assert.ok(existsSync(path.join(reposRoot, ".ai-shed", "tasks", `${started.taskId}.json`)));
});

test("a grok-build task runs on the Grok broker, checks its model against grok-acp's defaults, and gets no co-author trailer", async () => {
  assert.deepEqual(DEFAULT_GROK_BUILD_ADVERTISED_MODELS, [DEFAULT_GROK_MODEL, ...DEFAULT_GROK_FALLBACK_MODELS]);
  const antiBroker = multiBroker();
  const grokBroker = multiBroker();
  grokBroker.harness = "grok-build";
  const { runner, commands } = shedFixture(undefined, {
    brokers: { antigravity: antiBroker, "grok-build": grokBroker },
    env: { MUSE_COAUTHOR: TEST_MUSE_COAUTHOR },
  });
  await runner.init();

  await assert.rejects(runner.runTask({ ...RUN, harness: "grok-build", model: "grok-unknown" }, CALLER), { code: "MODEL_INVALID" });
  await assert.rejects(runner.runTask({ ...RUN, harness: "grok" }, CALLER), { code: "HARNESS_INVALID" });

  const started = await runner.runTask({ ...RUN, harness: "grok-build", model: "grok-4.6", task: "grok task" }, CALLER);
  assert.equal(started.status, "running");
  assert.equal(started.harness, "grok-build");
  assert.equal(started.model, "grok-4.6");
  assert.equal(antiBroker.jobs.size, 0);
  assert.equal(grokBroker.jobs.size, 1);
  assert.deepEqual((await runner.status({})).harnesses["grok-build"], { status: "busy", running: 1, maxConcurrent: 1 });

  grokBroker.finish(grokBroker.jobs.keys().next().value);
  await runner.whenIdle();
  const done = await runner.status({ taskId: started.taskId });
  assert.equal(done.status, "pr_opened");
  assert.equal(done.harness, "grok-build");
  const commit = commands.find((c) => c[0] === "git" && c[1] === "commit");
  assert.ok(commit, "shed should create a commit for the grok-build task");
  assert.ok(!commit.join(" ").includes("Co-authored-by:"), commit.join(" "));
  assert.ok(!([...grokBroker.jobs.values()][0].input.prompt).includes("Co-authored-by:"));
});

test("a grok-build task with no model records the model the broker used and links its session", async () => {
  // Shapes as GrokAcpBroker returns them: delegate() carries backendSessionId,
  // result() reports model as a string with details under modelSelection.
  const grokBroker = {
    ...fakeBroker({ backendSessionId: "22222222-3333-4444-5555-666666666666" }),
    async result() {
      return { complete: true, status: "completed", handoff: "Added the file.", model: "grok-4.7", modelSelection: { selectedModelId: "grok-4.7" } };
    },
  };
  const { runner } = shedFixture(undefined, {
    brokers: { antigravity: multiBroker(), "grok-build": grokBroker },
    runnerOptions: { sessionBaseUrl: "https://shed.example.invalid" },
  });
  await runner.init();
  const started = await runner.runTask({ ...RUN, harness: "grok-build", task: "grok task" }, CALLER);
  assert.equal(started.session_url, "https://shed.example.invalid/s/22222222-3333-4444-5555-666666666666");
  assert.equal(started.model, undefined);
  await settleTask(runner, started.taskId);
  const res = await runner.result({ taskId: started.taskId }, CALLER);
  assert.equal(res.status, "pr_opened");
  assert.equal(res.harness, "grok-build");
  assert.equal(res.model, "grok-4.7");
  assert.equal(res.session_url, "https://shed.example.invalid/s/22222222-3333-4444-5555-666666666666");
});

test("a harness whose broker loads on first use checks the model the same way on the first task and later ones", async () => {
  // The real brokers verify models themselves (verifyModel), so no default
  // list applies once loaded; it must not apply before the first load either.
  const grokBroker = { ...multiBroker(), async verifyModel() {} };
  class LoadedGrokBroker {
    async init() { return grokBroker; }
  }
  const { runner } = shedFixture(undefined, {
    brokers: { antigravity: multiBroker() },
    env: { SAARIUS_ACP_REMOTE_MAX_CONCURRENT: "2" },
    runnerOptions: { harnessBrokers: { ...SHED_HARNESS_BROKERS, "grok-build": async () => LoadedGrokBroker } },
  });
  await runner.init();
  const first = await runner.runTask({ ...RUN, harness: "grok-build", model: "grok-9", task: "first" }, CALLER);
  assert.equal(first.status, "running");
  const second = await runner.runTask({ ...RUN, harness: "grok-build", model: "grok-9", task: "second" }, CALLER);
  assert.equal(second.status, "running");
  for (const id of grokBroker.jobs.keys()) grokBroker.finish(id);
  await runner.whenIdle();
});

test("shed commit carries the Muse trailer only when MUSE_COAUTHOR is set for muse tasks; antigravity commits stay unchanged", async () => {
  // 1. When MUSE_COAUTHOR is unset, Muse tasks get no co-author trailer
  const unsetMuseBroker = multiBroker();
  unsetMuseBroker.harness = "muse";
  const { runner: unsetRunner, commands: unsetCommands } = shedFixture(undefined, {
    brokers: { muse: unsetMuseBroker },
    env: { MUSE_COAUTHOR: "" },
  });
  await unsetRunner.init();
  const unsetTask = await unsetRunner.runTask({ ...RUN, harness: "muse", model: "claude-sonnet-4-6", task: "muse unset task" }, CALLER);
  unsetMuseBroker.finish(unsetMuseBroker.jobs.keys().next().value);
  await unsetRunner.whenIdle();
  assert.equal((await unsetRunner.status({ taskId: unsetTask.taskId })).status, "pr_opened");
  const unsetCommit = unsetCommands.find((c) => c[0] === "git" && c[1] === "commit");
  assert.ok(unsetCommit, "shed should create a commit for the muse task");
  assert.ok(!unsetCommit.join(" ").includes("Co-authored-by:"), unsetCommit.join(" "));
  assert.ok(!([...unsetMuseBroker.jobs.values()][0].input.prompt).includes("Co-authored-by:"));

  // 2. When MUSE_COAUTHOR is set, Muse tasks include the trailer and Antigravity tasks stay unchanged
  const antiBroker = multiBroker();
  antiBroker.harness = "antigravity";
  const museBroker = multiBroker();
  museBroker.harness = "muse";
  const { runner, commands } = shedFixture(undefined, {
    brokers: { antigravity: antiBroker, muse: museBroker },
    env: { MUSE_COAUTHOR: TEST_MUSE_COAUTHOR },
  });
  await runner.init();

  const museTask = await runner.runTask({ ...RUN, harness: "muse", model: "claude-sonnet-4-6", task: "muse commit task" }, CALLER);
  museBroker.finish(museBroker.jobs.keys().next().value);
  await runner.whenIdle();
  assert.equal((await runner.status({ taskId: museTask.taskId })).status, "pr_opened");
  const museCommit = commands.find((c) => c[0] === "git" && c[1] === "commit");
  assert.ok(museCommit, "shed should create a commit for the muse task");
  const museFlat = museCommit.join(" ");
  assert.ok(museFlat.includes("Co-authored-by: Muse (claude-sonnet-4-6) <123456+muse-bot@users.noreply.github.com>"), museFlat);
  assert.equal((museFlat.match(/Co-authored-by: Muse/g) ?? []).length, 1);
  assert.ok(!museCommit.some((arg) => String(arg).startsWith("--author")), "commit author must stay the shed git identity");
  const museDelegate = [...museBroker.jobs.values()][0].input;
  assert.ok(museDelegate.prompt.includes("Co-authored-by: Muse (claude-sonnet-4-6) <123456+muse-bot@users.noreply.github.com>"), museDelegate.prompt);

  const before = commands.length;
  const antiTask = await runner.runTask({ ...RUN, harness: "antigravity", task: "anti commit task" }, CALLER);
  antiBroker.finish(antiBroker.jobs.keys().next().value);
  await runner.whenIdle();
  assert.equal((await runner.status({ taskId: antiTask.taskId })).status, "pr_opened");
  const antiCommit = commands.slice(before).find((c) => c[0] === "git" && c[1] === "commit");
  assert.ok(antiCommit, "shed should create a commit for the antigravity task");
  assert.ok(!antiCommit.join(" ").includes("Co-authored-by:"), antiCommit.join(" "));
  const antiDelegate = [...antiBroker.jobs.values()][0].input;
  assert.ok(!antiDelegate.prompt.includes("Co-authored-by:"), antiDelegate.prompt);
});

test("independent lane caps: 5 antigravity running still lets muse start; 6th is busy naming harness", async () => {
  const antiBroker = multiBroker();
  antiBroker.harness = "antigravity";
  const museBroker = multiBroker();
  museBroker.harness = "muse";

  // Default concurrency: 5 for antigravity and 5 for muse (omit SAARIUS_ACP_REMOTE_MAX_CONCURRENT)
  const reposRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "shed-caps-")));
  mkdirSync(path.join(reposRoot, "example-org", "site"), { recursive: true });

  const runner = new ShedTaskRunner({
    brokers: { antigravity: antiBroker, muse: museBroker },
    env: {
      SAARIUS_ACP_REMOTE_REPO_OWNERS: OWNERS,
      SAARIUS_ACP_REMOTE_REPOS_ROOT: reposRoot,
    },
    guard: async () => {},
    log: async () => {},
    run: async (command, args) => {
      if (args[0] === "rev-parse") return START;
      return "";
    },
  });
  await runner.init();

  assert.equal(runner.maxConcurrentFor("antigravity"), 5);
  assert.equal(runner.maxConcurrentFor("muse"), 5);

  // Start 5 antigravity tasks
  const antiTasks = await Promise.all(
    [1, 2, 3, 4, 5].map((i) => runner.runTask({ ...RUN, harness: "antigravity", task: `anti-${i}` }, CALLER)),
  );
  assert.ok(antiTasks.every((t) => t.status === "running"), "all 5 antigravity tasks should be running");
  assert.equal(runner.activeCountForHarness("antigravity"), 5);
  assert.equal(runner.activeCountForHarness("muse"), 0);

  // 6th antigravity task should return busy naming antigravity
  const antiBusy = await runner.runTask({ ...RUN, harness: "antigravity", task: "anti-6" }, CALLER);
  assert.equal(antiBusy.status, "busy");
  assert.equal(antiBusy.harness, "antigravity");
  assert.equal(antiBusy.running, 5);
  assert.equal(antiBusy.maxConcurrent, 5);
  assert.match(antiBusy.message, /antigravity/);

  // 5 antigravity running STILL lets a muse task start
  const museTask = await runner.runTask({ ...RUN, harness: "muse", task: "muse-1" }, CALLER);
  assert.equal(museTask.status, "running");
  assert.equal(museTask.harness, "muse");
  assert.equal(runner.activeCountForHarness("muse"), 1);

  // Fill remaining 4 muse slots (total 5 muse)
  const moreMuse = await Promise.all(
    [2, 3, 4, 5].map((i) => runner.runTask({ ...RUN, harness: "muse", task: `muse-${i}` }, CALLER)),
  );
  assert.ok(moreMuse.every((t) => t.status === "running"));
  assert.equal(runner.activeCountForHarness("muse"), 5);

  // 6th muse task should return busy naming muse
  const museBusy = await runner.runTask({ ...RUN, harness: "muse", task: "muse-6" }, CALLER);
  assert.equal(museBusy.status, "busy");
  assert.equal(museBusy.harness, "muse");
  assert.equal(museBusy.running, 5);
  assert.equal(museBusy.maxConcurrent, 5);
  assert.match(museBusy.message, /muse/);

  // Clean up
  for (const id of antiBroker.jobs.keys()) antiBroker.finish(id);
  for (const id of museBroker.jobs.keys()) museBroker.finish(id);
  await runner.whenIdle();
});

test("shed_task_run tool input schema exposes headBranch, harness, and model, and steer/result tools are registered", () => {
  const fakeRunner = { runTask: () => {}, status: () => {}, cancel: () => {}, steer: () => {}, result: () => {} };
  const server = createShedMcpServer(fakeRunner, { label: "test" });
  const tool = server._registeredTools["shed_task_run"];
  assert.ok(tool, "shed_task_run tool must be registered");
  const shape = tool.inputSchema.shape;
  assert.ok(shape.headBranch, "headBranch must be present in input schema");
  assert.ok(shape.harness, "harness must be present in input schema");
  assert.ok(shape.model, "model must be present in input schema");
  assert.deepEqual(shape.harness.unwrap().options, ["antigravity", "muse", "grok-build", "codex"]);

  const steerTool = server._registeredTools["shed_task_steer"];
  assert.ok(steerTool, "shed_task_steer tool must be registered");
  assert.ok(steerTool.inputSchema.shape.taskId);
  assert.ok(steerTool.inputSchema.shape.instruction);
  assert.ok(steerTool.inputSchema.shape.requested_by);

  const resultTool = server._registeredTools["shed_task_result"];
  assert.ok(resultTool, "shed_task_result tool must be registered");
  assert.ok(resultTool.inputSchema.shape.taskId);
});

test("circular-JSON crash fix: start() keeps broker off task record; map entry removed after finish", async () => {
  const broker = fakeBroker();
  broker.timer = setTimeout(() => {}, 60_000);
  broker.circularRef = broker;

  const { runner, reposRoot } = shedFixture(undefined, { broker });
  await runner.init();

  try {
    const started = await runner.runTask(RUN, CALLER);
    assert.equal(started.status, "running");
    assert.ok(started.taskId);

    assert.equal(runner.taskBrokers.get(started.taskId), broker);
    const inMemoryTask = runner.tasks.get(started.taskId);
    assert.equal(inMemoryTask.broker, undefined);

    const taskRecordPath = path.join(reposRoot, ".ai-shed", "tasks", `${started.taskId}.json`);
    const writtenJson = readFileSync(taskRecordPath, "utf8");
    const parsed = JSON.parse(writtenJson);
    assert.equal(parsed.broker, undefined);
    assert.equal(parsed.taskId, started.taskId);
    assert.equal(parsed.status, "running");

    broker.finish();
    await runner.whenIdle();

    assert.equal(runner.taskBrokers.has(started.taskId), false);

    const finalParsed = JSON.parse(readFileSync(taskRecordPath, "utf8"));
    assert.equal(finalParsed.broker, undefined);
    assert.equal(finalParsed.status, "pr_opened");
  } finally {
    clearTimeout(broker.timer);
  }
});

test("model selection: default used when unset, sent to broker, and recorded", async () => {
  assert.equal(DEFAULT_ANTIGRAVITY_MODEL, "gemini-4-neon-high");
  const { runner, broker, reposRoot } = shedFixture();
  await runner.init();

  const started = await runner.runTask(RUN, CALLER);
  assert.equal(started.status, "running");
  assert.equal(started.model, DEFAULT_ANTIGRAVITY_MODEL);

  const delegateCall = broker.calls.find((c) => c.name === "delegate");
  assert.ok(delegateCall, "delegate should be called");
  assert.equal(delegateCall.input.model, DEFAULT_ANTIGRAVITY_MODEL);

  const status = await runner.status({ taskId: started.taskId });
  assert.equal(status.model, DEFAULT_ANTIGRAVITY_MODEL);

  const taskRecordPath = path.join(reposRoot, ".ai-shed", "tasks", `${started.taskId}.json`);
  const record = JSON.parse(readFileSync(taskRecordPath, "utf8"));
  assert.equal(record.model, DEFAULT_ANTIGRAVITY_MODEL);

  broker.finish();
  await runner.whenIdle();
});

test("model selection: env and config overrides win, request override wins, model persisted in record", async () => {
  const envModel = "test-env-model-override";
  const { runner: envRunner, broker: envBroker, reposRoot: envRoot } = shedFixture(undefined, {
    env: { [SHED_ANTIGRAVITY_MODEL_ENV]: envModel },
  });
  await envRunner.init();
  const envStarted = await envRunner.runTask(RUN, CALLER);
  assert.equal(envStarted.model, envModel);
  assert.equal(envBroker.calls.find((c) => c.name === "delegate")?.input.model, envModel);
  const envRecord = JSON.parse(readFileSync(path.join(envRoot, ".ai-shed", "tasks", `${envStarted.taskId}.json`), "utf8"));
  assert.equal(envRecord.model, envModel);
  envBroker.finish();
  await envRunner.whenIdle();

  const configModel = "test-config-model-override";
  const { runner: configRunner, broker: configBroker, reposRoot: configRoot } = shedFixture(undefined, {
    env: { [SHED_ANTIGRAVITY_MODEL_ENV]: "should-be-shadowed" },
    runnerOptions: { antigravityModel: configModel },
  });
  await configRunner.init();
  const configStarted = await configRunner.runTask(RUN, CALLER);
  assert.equal(configStarted.model, configModel);
  assert.equal(configBroker.calls.find((c) => c.name === "delegate")?.input.model, configModel);
  const configRecord = JSON.parse(readFileSync(path.join(configRoot, ".ai-shed", "tasks", `${configStarted.taskId}.json`), "utf8"));
  assert.equal(configRecord.model, configModel);

  configBroker.finish();
  await configRunner.whenIdle();

  // 3. Request-level override wins over runner config
  const requestModel = "test-request-model-override";
  const { runner: reqRunner, broker: reqBroker, reposRoot: reqRoot } = shedFixture(undefined, {
    runnerOptions: { antigravityModel: configModel, advertisedModels: { antigravity: [configModel, requestModel] } },
  });
  await reqRunner.init();
  const reqStarted = await reqRunner.runTask({ ...RUN, model: requestModel }, CALLER);
  assert.equal(reqStarted.model, requestModel);
  assert.equal(reqBroker.calls.find((c) => c.name === "delegate")?.input.model, requestModel);
  const reqRecord = JSON.parse(readFileSync(path.join(reqRoot, ".ai-shed", "tasks", `${reqStarted.taskId}.json`), "utf8"));
  assert.equal(reqRecord.model, requestModel);
  reqBroker.finish();
  await reqRunner.whenIdle();
});

test("runTask propagates rejections from start() instead of resolving with an error value", async () => {
  const { runner, broker } = shedFixture();
  await runner.init();

  const originalStart = runner.start.bind(runner);
  runner.start = async (task) => {
    runner.releaseActive(task.taskId, task);
    throw new Error("start failed explicitly");
  };

  await assert.rejects(runner.runTask(RUN, CALLER), /start failed explicitly/);

  runner.start = originalStart;
  const normal = await runner.runTask(RUN, CALLER);
  assert.equal(normal.status, "running");
  broker.finish();
  await runner.whenIdle();
});

test("shed_task_run validates model against each harness's advertised models and rejects unknown models", async () => {
  const antiBroker = multiBroker({ advertisedModels: ["gemini-4-neon-high", "gemini-4-carbon-medium"] });
  antiBroker.harness = "antigravity";
  const museBroker = multiBroker({ advertisedModels: ["claude-sonnet-4-6", "gpt-5.4"] });
  museBroker.harness = "muse";

  const { runner } = shedFixture(undefined, {
    brokers: { antigravity: antiBroker, muse: museBroker },
    env: { SAARIUS_ACP_REMOTE_MAX_CONCURRENT: "5" },
  });
  await runner.init();

  // Rejects unknown model for antigravity
  await assert.rejects(
    runner.runTask({ ...RUN, harness: "antigravity", model: "claude-sonnet-4-6" }, CALLER),
    (err) =>
      err.code === "MODEL_INVALID" &&
      /not advertised by harness "antigravity"/.test(err.message) &&
      err.details?.harness === "antigravity",
  );

  // Rejects unknown model for muse
  await assert.rejects(
    runner.runTask({ ...RUN, harness: "muse", model: "gemini-4-neon-high" }, CALLER),
    (err) =>
      err.code === "MODEL_INVALID" &&
      /not advertised by harness "muse"/.test(err.message) &&
      err.details?.harness === "muse",
  );

  // Rejects empty/whitespace/secret model strings
  for (const badModel of ["", "   ", " gemini-4-neon-high ", "x".repeat(121)]) {
    await assert.rejects(
      runner.runTask({ ...RUN, model: badModel }, CALLER),
      (err) => err.code === "MODEL_INVALID",
    );
  }
  await assert.rejects(
    runner.runTask({ ...RUN, model: "ghp_abcdefghijklmnopqrstuv" }, CALLER),
    (err) => err.code === "SECRET_REFUSED",
  );

  // Accepts advertised models for each harness
  assert.ok(DEFAULT_ANTIGRAVITY_ADVERTISED_MODELS.includes("gemini-4-carbon-medium"));
  assert.ok(DEFAULT_MUSE_ADVERTISED_MODELS.includes("claude-sonnet-4-6"));
  const antiStarted = await runner.runTask({ ...RUN, harness: "antigravity", model: "gemini-4-carbon-medium" }, CALLER);
  assert.equal(antiStarted.status, "running");
  assert.equal(antiStarted.model, "gemini-4-carbon-medium");

  const museStarted = await runner.runTask({ ...RUN, harness: "muse", model: "claude-sonnet-4-6" }, CALLER);
  assert.equal(museStarted.status, "running");
  assert.equal(museStarted.model, "claude-sonnet-4-6");

  for (const id of antiBroker.jobs.keys()) antiBroker.finish(id);
  for (const id of museBroker.jobs.keys()) museBroker.finish(id);
  await runner.whenIdle();
});

test("shed_task_steer sends follow-up instruction to a running task and validates caller, requested_by, secrets, and state", async () => {
  const { runner, broker, logs } = shedFixture();
  await runner.init();

  // Auth refusal on runTask, steer, and result when Access caller is missing or invalid
  for (const badCaller of [undefined, null, {}, { label: "" }, { label: "invalid caller!" }]) {
    await assert.rejects(runner.runTask(RUN, badCaller), { code: "ACCESS_DENIED" });
    await assert.rejects(
      runner.steer({ taskId: "shed-20261014T000000-abcdef", instruction: "Continue", requested_by: "acp-runner" }, badCaller),
      { code: "ACCESS_DENIED" },
    );
    await assert.rejects(runner.result({ taskId: "shed-20261014T000000-abcdef" }, badCaller), { code: "ACCESS_DENIED" });
  }

  // Unknown taskId -> TASK_NOT_FOUND
  await assert.rejects(
    runner.steer({ taskId: "shed-20261014T000000-deadbe", instruction: "Check tests", requested_by: "acp-runner" }, CALLER),
    { code: "TASK_NOT_FOUND" },
  );
  await assert.rejects(
    runner.steer({ taskId: "not-a-task-id", instruction: "Check tests", requested_by: "acp-runner" }, CALLER),
    { code: "TASK_NOT_FOUND" },
  );

  // Start a task
  const started = await runner.runTask(RUN, CALLER);
  assert.equal(started.status, "running");

  // Validate requested_by
  for (const badReqBy of [undefined, null, "", "   ", "bad space", "bad/slash"]) {
    await assert.rejects(
      runner.steer({ taskId: started.taskId, instruction: "Focus on unit tests", requested_by: badReqBy }, CALLER),
      { code: "REQUESTED_BY_REQUIRED" },
    );
  }

  // Validate instruction (non-empty, length cap, string types, null bytes)
  for (const badInstruction of [undefined, null, 123, "", "   ", "a\u0000b", "x".repeat(STEER_MAX + 1)]) {
    await assert.rejects(
      runner.steer({ taskId: started.taskId, instruction: badInstruction, requested_by: "acp-runner" }, CALLER),
      { code: "INSTRUCTION_INVALID" },
    );
  }

  // Secret scanner on instruction -> reject with SECRET_REFUSED
  for (const secretInstruction of [
    "Use token ghp_abcdefghijklmnopqrstuv to authenticate",
    "Here is key sk-1234567890abcdefghij",
    "Authorization: Bearer eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9",
    "-----BEGIN RSA PRIVATE KEY-----",
  ]) {
    await assert.rejects(
      runner.steer({ taskId: started.taskId, instruction: secretInstruction, requested_by: "acp-runner" }, CALLER),
      { code: "SECRET_REFUSED" },
    );
  }
  assert.equal(broker.calls.filter((c) => c.name === "steer").length, 0);

  // Success path: steers running task
  const steered = await runner.steer(
    { taskId: started.taskId, instruction: "Also update the unit tests", requested_by: "bot-steerer" },
    CALLER,
  );
  assert.equal(steered.steered, true);
  assert.equal(steered.taskId, started.taskId);
  assert.equal(steered.status, "running");
  assert.equal(steered.requestedBy, "bot-steerer");

  const steerCall = broker.calls.find((c) => c.name === "steer");
  assert.ok(steerCall, "broker.steer should have been called");
  assert.equal(steerCall.input.jobId, "job-1");
  assert.equal(steerCall.input.sessionId, "11111111-2222-3333-4444-555555555555");
  assert.equal(steerCall.input.instruction, "Also update the unit tests");
  assert.equal(steerCall.input.requestedBy, "bot-steerer");
  assert.ok(logs.some((l) => l.event === "steered" && l.taskId === started.taskId));
  assert.ok(!JSON.stringify(logs).includes("Also update the unit tests"));

  // Finish task, then verify steer refuses finished task with TASK_NOT_RUNNING
  broker.finish();
  await runner.whenIdle();
  await assert.rejects(
    runner.steer({ taskId: started.taskId, instruction: "Too late", requested_by: "acp-runner" }, CALLER),
    (err) => err.code === "TASK_NOT_RUNNING" && /pr_opened/.test(err.message),
  );
});

test("shed_task_steer refuses cancelled and failed tasks with TASK_NOT_RUNNING and supports runtime fallback", async () => {
  // 1. Cancelled task refusal
  const { runner: cancelRunner } = shedFixture({ jobStatus: "cancelled" });
  await cancelRunner.init();
  const cTask = await cancelRunner.runTask(RUN, CALLER);
  await cancelRunner.cancel({ taskId: cTask.taskId });
  await cancelRunner.whenIdle();
  await assert.rejects(
    cancelRunner.steer({ taskId: cTask.taskId, instruction: "After cancel", requested_by: "acp-runner" }, CALLER),
    (err) => err.code === "TASK_NOT_RUNNING" && /cancelled/.test(err.message),
  );

  // 2. Failed task refusal
  const { runner: failRunner, broker: failBroker } = shedFixture({ jobStatus: "failed" });
  await failRunner.init();
  const fTask = await failRunner.runTask(RUN, CALLER);
  failBroker.finish();
  await failRunner.whenIdle();
  await assert.rejects(
    failRunner.steer({ taskId: fTask.taskId, instruction: "After fail", requested_by: "acp-runner" }, CALLER),
    (err) => err.code === "TASK_NOT_RUNNING" && /failed/.test(err.message),
  );

  // 3. Fallback to runtime.startTurn when broker.steer throws STEERING_UNSUPPORTED
  const turnCalls = [];
  const baseBroker = fakeBroker();
  const runtimeBroker = {
    ...baseBroker,
    active: new Map([["job-1", { handle: { sessionId: "sess-1" } }]]),
    runtime: {
      startTurn(args) {
        turnCalls.push(args);
        return { promptStarted: Promise.resolve() };
      },
    },
    async steer() {
      const err = new Error("not supported");
      err.code = "STEERING_UNSUPPORTED";
      throw err;
    },
  };
  const { runner: rtRunner } = shedFixture(undefined, { broker: runtimeBroker });
  await rtRunner.init();
  const rtTask = await rtRunner.runTask(RUN, CALLER);
  const steered = await rtRunner.steer({ taskId: rtTask.taskId, instruction: "Fallback steer", requested_by: "acp-runner" }, CALLER);
  assert.equal(steered.steered, true);
  assert.equal(turnCalls.length, 1);
  assert.equal(turnCalls[0].text, "Fallback steer");
  assert.equal(turnCalls[0].mode, "steer");
  // promptStarted had already resolved: the agent's prompt started with it.
  assert.equal(steered.reached, true);
  assert.ok(steered.reached_at);
  baseBroker.finish();
  await rtRunner.whenIdle();
});

// A broker whose steer goes through runtime.startTurn, with a promptStarted
// the test resolves by hand: the turn boundary that proves delivery.
function boundaryBroker() {
  const base = fakeBroker();
  let startPrompt;
  const promptStarted = new Promise((resolve) => { startPrompt = resolve; });
  const turns = [];
  return {
    base,
    turns,
    startPrompt: () => startPrompt(),
    broker: {
      ...base,
      active: new Map([["job-1", { handle: { sessionId: "sess-1" } }]]),
      runtime: {
        startTurn(args) {
          turns.push(args);
          return { promptStarted };
        },
      },
      async steer() {
        const err = new Error("not supported");
        err.code = "STEERING_UNSUPPORTED";
        throw err;
      },
    },
  };
}

test("steer receipt: accepted, then reached when the agent's next prompt starts", async () => {
  const fixture = boundaryBroker();
  const { runner, logs } = shedFixture(undefined, { broker: fixture.broker });
  await runner.init();
  const task = await runner.runTask(RUN, CALLER);
  const steered = await runner.steer({ taskId: task.taskId, instruction: "Also run the linter", requested_by: "acp-runner" }, CALLER);
  assert.equal(steered.steered, true);
  assert.match(steered.steer_id, /^steer-[0-9a-f]{8}$/);
  assert.equal(steered.reached, false, "accepted is not reached");
  assert.equal(fixture.turns.length, 1);

  let status = await runner.status({ taskId: task.taskId });
  assert.equal(status.steers.length, 1);
  assert.equal(status.steers[0].steer_id, steered.steer_id);
  assert.equal(status.steers[0].instruction, "Also run the linter");
  assert.equal(status.steers[0].reached, false);
  assert.ok(status.steers[0].accepted_at);
  assert.equal(status.unreached_steers, undefined, "a running task does not list unreached steers yet");
  assert.match(status.steer_text, /not yet read/);

  fixture.startPrompt();
  await settle();
  status = await runner.status({ taskId: task.taskId });
  assert.equal(status.steers[0].reached, true);
  assert.ok(status.steers[0].reached_at);
  assert.equal(status.steer_text, undefined);
  assert.ok(logs.some((l) => l.event === "steer_accepted" && l.steer_id === steered.steer_id));
  assert.ok(logs.some((l) => l.event === "steer_reached" && l.steer_id === steered.steer_id));
  assert.ok(!JSON.stringify(logs).includes("Also run the linter"), "audit log never carries the instruction");

  fixture.base.finish();
  await runner.whenIdle();
  const result = await runner.result({ taskId: task.taskId }, CALLER);
  assert.equal(result.steers[0].reached, true);
  assert.equal(result.unreached_steers, undefined);
});

test("steer receipt: a task that ends before the agent reads a steer lists it in unreached_steers", async () => {
  const fixture = boundaryBroker();
  const { runner } = shedFixture(undefined, { broker: fixture.broker });
  await runner.init();
  const task = await runner.runTask(RUN, CALLER);
  const steered = await runner.steer({ taskId: task.taskId, instruction: "Stop after the tests", requested_by: "acp-runner" }, CALLER);
  assert.equal(steered.reached, false);

  fixture.base.finish();
  await runner.whenIdle();
  // A prompt that starts after the task ended changes nothing: no one owns that turn.
  fixture.startPrompt();
  await settle();
  const result = await runner.result({ taskId: task.taskId }, CALLER);
  assert.ok(TERMINAL_TASK_STATUSES.has(result.status));
  assert.deepEqual(result.unreached_steers, [steered.steer_id]);
  assert.equal(result.steers[0].reached, false);
  assert.match(result.steer_text, /ended before the agent read 1 steer/);
  assert.ok(result.steer_text.includes(steered.steer_id));
  const status = await runner.status({ taskId: task.taskId });
  assert.deepEqual(status.unreached_steers, [steered.steer_id]);
});

test("steer receipt: an adapter without a turn boundary reports reached null with reached_unknown", async () => {
  const { runner, broker } = shedFixture();
  await runner.init();
  const task = await runner.runTask(RUN, CALLER);
  const steered = await runner.steer({ taskId: task.taskId, instruction: "Keep it small", requested_by: "acp-runner" }, CALLER);
  assert.equal(steered.steered, true);
  assert.equal(steered.reached, null);
  assert.equal(steered.reached_unknown, true);
  assert.equal(broker.calls.find((c) => c.name === "steer").input.steerId, steered.steer_id);
  // Time passing never turns unknown into reached.
  await settle();
  const status = await runner.status({ taskId: task.taskId });
  assert.equal(status.steers[0].reached, null);
  assert.equal(status.steers[0].reached_unknown, true);
  assert.equal(status.steers[0].reached_at, undefined);
  assert.match(status.steer_text, /no turn boundary/);
  broker.finish();
  await runner.whenIdle();
  const result = await runner.result({ taskId: task.taskId }, CALLER);
  assert.equal(result.unreached_steers, undefined, "unknown is not claimed unreached either");
  assert.equal(result.steers[0].reached_unknown, true);
});

test("steer receipt: a worker-side broker reports delivery later as a steer_reached event", async () => {
  const base = fakeBroker();
  const observers = new Set();
  const broker = {
    ...base,
    addEventObserver(fn) {
      observers.add(fn);
      return () => observers.delete(fn);
    },
    async steer() {
      const err = new Error("not supported");
      err.code = "STEERING_UNSUPPORTED";
      throw err;
    },
    async steerViaRuntime(input) {
      base.calls.push({ name: "steerViaRuntime", input });
      return { steered: true, reached: false };
    },
  };
  const { runner } = shedFixture(undefined, { broker });
  await runner.init();
  const task = await runner.runTask(RUN, CALLER);
  const steered = await runner.steer({ taskId: task.taskId, instruction: "Check the docs too", requested_by: "acp-runner" }, CALLER);
  assert.equal(steered.reached, false);
  assert.equal(base.calls.find((c) => c.name === "steerViaRuntime").input.steerId, steered.steer_id);
  for (const fn of observers) fn("job-1", { type: "steer_reached", steerId: "steer-00000000", at: "2026-11-06T00:00:00.000Z" });
  for (const fn of observers) fn("job-1", { type: "steer_reached", steerId: steered.steer_id, at: "2026-11-06T00:00:01.000Z" });
  await settle();
  const status = await runner.status({ taskId: task.taskId });
  assert.equal(status.steers.length, 1, "an unknown steer id adds nothing");
  assert.equal(status.steers[0].reached, true);
  assert.equal(status.steers[0].reached_at, "2026-11-06T00:00:01.000Z");
  base.finish();
  await runner.whenIdle();
});

test("steer receipt: a steer_reached event that beats the steer reply is held, not dropped", async () => {
  const base = fakeBroker();
  const observers = new Set();
  const broker = {
    ...base,
    addEventObserver(fn) {
      observers.add(fn);
      return () => observers.delete(fn);
    },
    async steer() {
      const err = new Error("not supported");
      err.code = "STEERING_UNSUPPORTED";
      throw err;
    },
    async steerViaRuntime({ steerId }) {
      // Same stdout chunk: the event lands before steer() records the steer.
      for (const fn of observers) fn("job-1", { type: "steer_reached", steerId, at: "2026-11-06T00:00:02.000Z" });
      return { steered: true, reached: false };
    },
  };
  const { runner } = shedFixture(undefined, { broker });
  await runner.init();
  const task = await runner.runTask(RUN, CALLER);
  const steered = await runner.steer({ taskId: task.taskId, instruction: "Fast read", requested_by: "acp-runner" }, CALLER);
  await settle();
  const status = await runner.status({ taskId: task.taskId });
  assert.equal(status.steers[0].steer_id, steered.steer_id);
  assert.equal(status.steers[0].reached, true);
  assert.equal(status.steers[0].reached_at, "2026-11-06T00:00:02.000Z");
  base.finish();
  await runner.whenIdle();
});

test("steer receipt: an in-process steerViaRuntime that hands back a pending boundary is followed", async () => {
  const base = fakeBroker();
  let start;
  const later = new Promise((resolve) => { start = resolve; });
  const broker = {
    ...base,
    async steer() {
      const err = new Error("not supported");
      err.code = "STEERING_UNSUPPORTED";
      throw err;
    },
    async steerViaRuntime() {
      return { steered: true, reached: false, later };
    },
  };
  const { runner } = shedFixture(undefined, { broker });
  await runner.init();
  const task = await runner.runTask(RUN, CALLER);
  const steered = await runner.steer({ taskId: task.taskId, instruction: "Later read", requested_by: "acp-runner" }, CALLER);
  assert.equal(steered.reached, false);
  start("2026-11-06T00:00:03.000Z");
  await settle();
  const status = await runner.status({ taskId: task.taskId });
  assert.equal(status.steers[0].reached, true);
  assert.equal(status.steers[0].reached_at, "2026-11-06T00:00:03.000Z");
  base.finish();
  await runner.whenIdle();
});

// A broker whose job completes with the given handoff (empty or the
// brokers' no-handoff placeholder: no result payload and no final status).
function silentBroker(handoff) {
  const base = fakeBroker();
  return {
    ...base,
    async result(input) {
      base.calls.push({ name: "result", input });
      return { complete: true, status: "completed", handoff };
    },
  };
}

test("a task whose agent completes with no result and no final status ends completed_unreported, never a success", async () => {
  for (const handoff of ["", "   ", undefined, "Antigravity ACP completed without a textual handoff.", "Grok ACP completed without a textual handoff."]) {
    const broker = silentBroker(handoff);
    const { runner, commands, logs } = shedFixture(undefined, { broker });
    await runner.init();
    const task = await runner.runTask(RUN, CALLER);
    await settleTask(runner, task.taskId);
    const status = await runner.status({ taskId: task.taskId });
    assert.equal(status.status, "completed_unreported", `handoff ${JSON.stringify(handoff)}`);
    const result = await runner.result({ taskId: task.taskId }, CALLER);
    assert.equal(result.status, "completed_unreported");
    assert.equal(result.prUrl, null);
    assert.ok(!commands.some((c) => c[1] === "push" || c[0] === "gh"), "nothing is pushed or opened");
    assert.ok(logs.some((l) => l.event === "finished_unreported" && l.taskId === task.taskId));
    assert.ok(TERMINAL_TASK_STATUSES.has("completed_unreported"));
  }
  // A real handoff still delivers as before.
  const { runner } = shedFixture(undefined, { broker: silentBroker("SHED_RESULT: done\nChanged README.") });
  await runner.init();
  const task = await runner.runTask(RUN, CALLER);
  await settleTask(runner, task.taskId);
  assert.equal((await runner.status({ taskId: task.taskId })).status, "pr_opened");
});

test("completed_unreported and unreached_steers are independent and can both appear on one task", async () => {
  const fixture = boundaryBroker();
  let finishJob;
  const done = new Promise((resolve) => { finishJob = resolve; });
  fixture.broker.result = async () => {
    await done;
    return { complete: true, status: "completed", handoff: "" };
  };
  const { runner } = shedFixture(undefined, { broker: fixture.broker });
  await runner.init();
  const task = await runner.runTask(RUN, CALLER);
  const steered = await runner.steer({ taskId: task.taskId, instruction: "Report when done", requested_by: "acp-runner" }, CALLER);
  finishJob();
  await settleTask(runner, task.taskId);
  const result = await runner.result({ taskId: task.taskId }, CALLER);
  assert.equal(result.status, "completed_unreported");
  assert.deepEqual(result.unreached_steers, [steered.steer_id]);
});

test("shed_task_result returns redacted summary, PR url, head sha, harness, model, and session link from finished task record", async () => {
  const { runner, broker, reposRoot } = shedFixture(
    { backendSessionId: "11111111-2222-3333-4444-555555555555" },
    { runnerOptions: { sessionBaseUrl: "https://shed.example.invalid" } },
  );
  await runner.init();

  // Unknown taskId -> TASK_NOT_FOUND
  await assert.rejects(
    runner.result({ taskId: "shed-20261014T000000-deadbe" }, CALLER),
    { code: "TASK_NOT_FOUND" },
  );
  await assert.rejects(
    runner.result({ taskId: "invalid-id" }, CALLER),
    { code: "TASK_NOT_FOUND" },
  );

  const started = await runner.runTask({ ...RUN, harness: "antigravity", model: "gemini-4-carbon-medium" }, CALLER);
  assert.equal(started.status, "running");

  // Running task -> wrong-state error (TASK_NOT_FINISHED)
  await assert.rejects(
    runner.result({ taskId: started.taskId }, CALLER),
    (err) => err.code === "TASK_NOT_FINISHED" && /still running/.test(err.message),
  );

  // Finish task
  broker.finish();
  await runner.whenIdle();

  // Verify reading from persisted task record (even if in-memory map entry is cleared)
  runner.tasks.delete(started.taskId);

  const res = await runner.result({ taskId: started.taskId }, CALLER);
  assert.equal(res.taskId, started.taskId);
  assert.equal(res.status, "pr_opened");
  assert.equal(res.prUrl, "https://github.com/example-org/site/pull/7");
  assert.equal(res.headSha, HEAD);
  assert.equal(res.harness, "antigravity");
  assert.equal(res.model, "gemini-4-carbon-medium");
  assert.equal(res.session_id, "11111111-2222-3333-4444-555555555555");
  assert.equal(res.session_url, "https://shed.example.invalid/s/11111111-2222-3333-4444-555555555555");
  assert.equal(res.sessionUrl, "https://shed.example.invalid/s/11111111-2222-3333-4444-555555555555");
  assert.doesNotMatch(res.summary, /ghp_abcdefghijklmnop/);
  assert.match(res.summary, /Changed README/);

  // Verify that even if the task record on disk had an unredacted token, result() redacts it on read
  const recordPath = path.join(reposRoot, ".ai-shed", "tasks", `${started.taskId}.json`);
  const diskRecord = JSON.parse(readFileSync(recordPath, "utf8"));
  diskRecord.summary = "Summary with leaked sk-proj-1234567890abcdefghijklmnop token";
  writeFileSync(recordPath, JSON.stringify(diskRecord, null, 2));

  const resRedacted = await runner.result({ taskId: started.taskId }, CALLER);
  assert.doesNotMatch(resRedacted.summary, /sk-proj-1234567890abcdefghijklmnop/);
  assert.match(resRedacted.summary, /\[redacted/i);
});

test("MCP HTTP end-to-end: shed_task_steer and shed_task_result over authenticated /mcp", async () => {
  const { runner, broker } = shedFixture(
    { backendSessionId: "22222222-3333-4444-5555-666666666666" },
    { runnerOptions: { sessionBaseUrl: "https://shed.example.invalid" } },
  );
  await runner.init();
  const host = await startRemoteShedHost({
    env: { SAARIUS_ACP_HTTP_PORT: "0" },
    bridge: "antigravity-acp",
    authenticate: authenticator(),
    createServer: (caller) => createShedMcpServer(runner, caller),
    log: () => {},
  });
  try {
    const url = new URL(`http://127.0.0.1:${host.port}/mcp`);
    const client = new Client({ name: "acp-runner", version: "0" });
    await client.connect(
      new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { "cf-access-jwt-assertion": jwt() } },
      }),
    );

    // 1. Reject unadvertised model via MCP
    const badModelCall = await client.callTool({
      name: "shed_task_run",
      arguments: { ...RUN, harness: "antigravity", model: "not-a-valid-model" },
    });
    assert.equal(badModelCall.isError, true);
    assert.equal(JSON.parse(badModelCall.content[0].text).error.code, "MODEL_INVALID");

    // 2. Start task with valid advertised model
    const runCall = await client.callTool({
      name: "shed_task_run",
      arguments: { ...RUN, harness: "antigravity", model: "gemini-4-neon-high" },
    });
    assert.ok(!runCall.isError);
    const started = JSON.parse(runCall.content[0].text);
    assert.equal(started.status, "running");

    // 3. Calling shed_task_result while still running returns wrong-state error
    const earlyResult = await client.callTool({
      name: "shed_task_result",
      arguments: { taskId: started.taskId },
    });
    assert.equal(earlyResult.isError, true);
    assert.equal(JSON.parse(earlyResult.content[0].text).error.code, "TASK_NOT_FINISHED");

    // 4. Calling shed_task_steer with a secret returns SECRET_REFUSED
    const secretSteer = await client.callTool({
      name: "shed_task_steer",
      arguments: {
        taskId: started.taskId,
        instruction: "Use ghp_abcdefghijklmnopqrstuv",
        requested_by: "acp-runner",
      },
    });
    assert.equal(secretSteer.isError, true);
    assert.equal(JSON.parse(secretSteer.content[0].text).error.code, "SECRET_REFUSED");

    // 5. Calling shed_task_steer with valid instruction succeeds
    const okSteer = await client.callTool({
      name: "shed_task_steer",
      arguments: {
        taskId: started.taskId,
        instruction: "Make sure lint passes",
        requested_by: "acp-runner",
      },
    });
    assert.ok(!okSteer.isError);
    assert.equal(JSON.parse(okSteer.content[0].text).steered, true);

    // 6. Finish task and call shed_task_result
    broker.finish();
    await runner.whenIdle();

    const finalResult = await client.callTool({
      name: "shed_task_result",
      arguments: { taskId: started.taskId },
    });
    assert.ok(!finalResult.isError);
    const parsedResult = JSON.parse(finalResult.content[0].text);
    assert.equal(parsedResult.taskId, started.taskId);
    assert.equal(parsedResult.status, "pr_opened");
    assert.equal(parsedResult.prUrl, "https://github.com/example-org/site/pull/7");
    assert.equal(parsedResult.headSha, HEAD);
    assert.equal(parsedResult.harness, "antigravity");
    assert.equal(parsedResult.model, "gemini-4-neon-high");
    assert.equal(parsedResult.session_url, "https://shed.example.invalid/s/22222222-3333-4444-5555-666666666666");
    assert.doesNotMatch(parsedResult.summary, /ghp_abcdefghijklmnop/);

    // 7. Steer after finish returns wrong-state error
    const lateSteer = await client.callTool({
      name: "shed_task_steer",
      arguments: {
        taskId: started.taskId,
        instruction: "One more thing",
        requested_by: "acp-runner",
      },
    });
    assert.equal(lateSteer.isError, true);
    assert.equal(JSON.parse(lateSteer.content[0].text).error.code, "TASK_NOT_RUNNING");

    await client.close();
  } finally {
    await host.close();
  }
});

// ---------- slice2-002: per-caller default harness ----------
const OTHER_CALLER = { label: "other-bot", clientId: "otherbot0001.access" };
const NO_OWNER_DEFAULTS = { SAARIUS_ACP_CALLER_DEFAULT_HARNESS: "" };

test("no harness and no default: HARNESS_REQUIRED lists the harnesses, says to ask the user, and starts nothing", async () => {
  const { runner, broker, commands, logs } = shedFixture(undefined, { env: NO_OWNER_DEFAULTS });
  await runner.init();
  await assert.rejects(runner.runTask(RUN, CALLER), (error) => {
    assert.equal(error.code, "HARNESS_REQUIRED");
    assert.deepEqual(error.details, { availableHarnesses: ["antigravity", "muse", "grok-build", "codex"], caller: "acp-runner" });
    assert.match(error.message, /nothing was started/);
    assert.match(error.message, /Ask your user which harness to use \(antigravity, muse, grok-build, codex\) and whether to save it as your default/);
    assert.match(error.message, /shed_set_default_harness/);
    return true;
  });
  // Other input is checked first, so the retry after asking is not refused for it.
  await assert.rejects(runner.runTask({ ...RUN, owner: "someone-else" }, CALLER), { code: "REPO_OWNER_REFUSED" });
  assert.deepEqual(broker.calls, []);
  assert.deepEqual(commands, []);
  assert.deepEqual(logs, []);
  assert.equal(runner.tasks.size, 0);
  assert.equal((await runner.status({})).status, "idle");
  // An explicit harness runs with no default at all.
  const started = await runner.runTask({ ...RUN, harness: "antigravity" }, CALLER);
  assert.equal(started.status, "running");
  broker.finish();
  await settleTask(runner, started.taskId);
});

test("shed_set_default_harness: a caller saves, uses and clears only its own default, and it survives a restart", async () => {
  const brokers = () => ({ antigravity: multiBroker(), muse: multiBroker() });
  const used = brokers();
  const env = { ...NO_OWNER_DEFAULTS, SAARIUS_ACP_REMOTE_MAX_CONCURRENT: "5" };
  const { runner, logs, reposRoot } = shedFixture(undefined, { brokers: used, env });
  await runner.init();
  const stateDir = path.join(reposRoot, ".ai-shed");
  const file = path.join(stateDir, "caller-defaults.json");
  const unset = await runner.status({}, CALLER);
  assert.equal(unset.defaultHarness, null);
  assert.equal(unset.defaultHarnessSource, null);

  const saved = await runner.setDefaultHarness({ harness: "Muse", requested_by: "grok-bot" }, CALLER);
  assert.deepEqual(saved, { caller: "acp-runner", defaultHarness: "muse", defaultHarnessSource: "caller", availableHarnesses: ["antigravity", "muse", "grok-build", "codex"] });
  const { at, ...audit } = logs.at(-1);
  assert.ok(at);
  assert.deepEqual(audit, { event: "default_harness_set", caller: "acp-runner", requestedBy: "grok-bot", harness: "muse" });
  const stored = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(stored.callers["acp-runner"].harness, "muse");
  assert.equal(stored.callers["acp-runner"].requestedBy, "grok-bot");

  const museTask = await runner.runTask(RUN, CALLER);
  assert.equal(museTask.status, "running");
  assert.equal(museTask.harness, "muse");
  assert.equal(used.muse.jobs.size, 1);
  assert.equal(used.antigravity.jobs.size, 0);
  // Another caller's default is untouched.
  await assert.rejects(runner.runTask(RUN, OTHER_CALLER), { code: "HARNESS_REQUIRED" });
  assert.equal((await runner.status({}, OTHER_CALLER)).defaultHarness, null);
  const mine = await runner.status({}, CALLER);
  assert.equal(mine.defaultHarness, "muse");
  assert.equal(mine.defaultHarnessSource, "caller");

  // Saved on the shed: a restarted runner on the same state directory has it.
  const { runner: restarted } = shedFixture(undefined, { brokers: brokers(), env, runnerOptions: { stateDir } });
  await restarted.init();
  assert.equal((await restarted.status({}, CALLER)).defaultHarness, "muse");

  const cleared = await runner.setDefaultHarness({ clear: true, requested_by: "grok-bot" }, CALLER);
  assert.deepEqual(cleared, { caller: "acp-runner", defaultHarness: null, defaultHarnessSource: null, availableHarnesses: ["antigravity", "muse", "grok-build", "codex"] });
  assert.equal(logs.at(-1).event, "default_harness_cleared");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).callers, {});
  await assert.rejects(runner.runTask(RUN, CALLER), { code: "HARNESS_REQUIRED" });

  await assert.rejects(runner.setDefaultHarness({ harness: "cursor", requested_by: "grok-bot" }, CALLER), { code: "HARNESS_INVALID" });
  await assert.rejects(runner.setDefaultHarness({ requested_by: "grok-bot" }, CALLER), { code: "DEFAULT_HARNESS_INVALID" });
  await assert.rejects(runner.setDefaultHarness({ clear: false, requested_by: "grok-bot" }, CALLER), { code: "DEFAULT_HARNESS_INVALID" });
  await assert.rejects(runner.setDefaultHarness({ harness: "muse", clear: true, requested_by: "grok-bot" }, CALLER), { code: "DEFAULT_HARNESS_INVALID" });
  await assert.rejects(runner.setDefaultHarness({ harness: "muse" }, CALLER), { code: "REQUESTED_BY_REQUIRED" });
  await assert.rejects(runner.setDefaultHarness({ harness: "muse", requested_by: "grok-bot" }, { label: "../evil" }), { code: "ACCESS_DENIED" });
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).callers, {});

  for (const id of used.muse.jobs.keys()) used.muse.finish(id);
  await runner.whenIdle();
});

test("owner config sets or clears a caller's default, wins over saved state, and the caller cannot change it", async () => {
  const GROKBOT = { label: "grokbot-ai-shed-connector", clientId: "grokbot00001.access" };
  const FREE = { label: "free-bot", clientId: "freebot00001.access" };
  const OLD = { label: "old-bot", clientId: "oldbot000001.access" };
  const used = { antigravity: multiBroker(), muse: multiBroker() };
  const { runner, reposRoot } = shedFixture(undefined, {
    brokers: used,
    env: { SAARIUS_ACP_CALLER_DEFAULT_HARNESS: "grokbot-ai-shed-connector=antigravity, acp-runner=NONE", SAARIUS_ACP_REMOTE_MAX_CONCURRENT: "5" },
  });
  const stateDir = path.join(reposRoot, ".ai-shed");
  const file = path.join(stateDir, "caller-defaults.json");
  mkdirSync(stateDir, { recursive: true });
  const savedState = JSON.stringify({
    version: 1,
    callers: {
      "grokbot-ai-shed-connector": { harness: "muse" },
      "acp-runner": { harness: "muse" },
      "free-bot": { harness: "muse" },
      // A harness that left the registry counts as unset.
      "old-bot": { harness: "cursor" },
    },
  });
  writeFileSync(file, savedState);
  await runner.init();

  const grok = await runner.runTask(RUN, GROKBOT);
  assert.equal(grok.status, "running");
  assert.equal(grok.harness, "antigravity");
  const grokState = await runner.status({}, GROKBOT);
  assert.equal(grokState.defaultHarness, "antigravity");
  assert.equal(grokState.defaultHarnessSource, "owner");
  await assert.rejects(
    runner.setDefaultHarness({ harness: "muse", requested_by: "grok-bot" }, GROKBOT),
    (error) => error.code === "DEFAULT_HARNESS_OWNER_SET" && error.details.defaultHarness === "antigravity" && error.details.defaultHarnessSource === "owner",
  );

  await assert.rejects(runner.runTask(RUN, CALLER), (error) => {
    assert.equal(error.code, "HARNESS_REQUIRED");
    assert.match(error.message, /owner has left your default unset, so pass harness \(antigravity, muse, grok-build, codex\) on every shed_task_run call/);
    return true;
  });
  await assert.rejects(runner.setDefaultHarness({ clear: true, requested_by: "acp-runner" }, CALLER), { code: "DEFAULT_HARNESS_OWNER_SET" });
  assert.equal(readFileSync(file, "utf8"), savedState);

  const free = await runner.runTask(RUN, FREE);
  assert.equal(free.harness, "muse");
  assert.equal((await runner.status({}, FREE)).defaultHarnessSource, "caller");
  await assert.rejects(runner.runTask(RUN, OLD), { code: "HARNESS_REQUIRED" });

  for (const broker of Object.values(used)) for (const id of broker.jobs.keys()) broker.finish(id);
  await runner.whenIdle();

  for (const bad of ["grokbot=cursor", "=antigravity", "grokbot", "a=antigravity,a=muse", "bad/label=muse", "grokbot="]) {
    assert.throws(() => shedFixture(undefined, { env: { SAARIUS_ACP_CALLER_DEFAULT_HARNESS: bad } }), { code: "CALLER_DEFAULTS_INVALID" }, bad);
  }
  const { runner: corrupt, reposRoot: corruptRoot } = shedFixture();
  mkdirSync(path.join(corruptRoot, ".ai-shed"), { recursive: true });
  writeFileSync(path.join(corruptRoot, ".ai-shed", "caller-defaults.json"), "{not json");
  await assert.rejects(corrupt.init(), { code: "CALLER_DEFAULTS_UNREADABLE" });
});

test("MCP HTTP: HARNESS_REQUIRED and shed_set_default_harness are bound to the Access caller", async () => {
  const { runner, broker } = shedFixture(undefined, { env: NO_OWNER_DEFAULTS });
  await runner.init();
  const host = await startRemoteShedHost({
    env: { SAARIUS_ACP_HTTP_PORT: "0" },
    bridge: "antigravity-acp",
    authenticate: authenticator(),
    createServer: (caller) => createShedMcpServer(runner, caller),
    log: () => {},
  });
  try {
    const client = new Client({ name: "acp-runner", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${host.port}/mcp`), { requestInit: { headers: { "cf-access-jwt-assertion": jwt() } } }));
    const required = await client.callTool({ name: "shed_task_run", arguments: RUN });
    assert.equal(required.isError, true);
    const error = JSON.parse(required.content[0].text).error;
    assert.equal(error.code, "HARNESS_REQUIRED");
    assert.deepEqual(error.details.availableHarnesses, ["antigravity", "muse", "grok-build", "codex"]);
    assert.match(error.message, /Ask your user which harness to use/);

    // No caller label in the input: the default belongs to the Access identity.
    const setTool = (await client.listTools()).tools.find((tool) => tool.name === "shed_set_default_harness");
    assert.deepEqual(Object.keys(setTool.inputSchema.properties).sort(), ["clear", "harness", "requested_by"]);
    assert.deepEqual(setTool.inputSchema.properties.harness.enum, ["antigravity", "muse", "grok-build", "codex"]);
    const saved = await client.callTool({ name: "shed_set_default_harness", arguments: { harness: "antigravity", requested_by: "grok-bot" } });
    assert.ok(!saved.isError);
    assert.deepEqual(JSON.parse(saved.content[0].text), { caller: "acp-runner", defaultHarness: "antigravity", defaultHarnessSource: "caller", availableHarnesses: ["antigravity", "muse", "grok-build", "codex"] });

    const run = await client.callTool({ name: "shed_task_run", arguments: RUN });
    assert.ok(!run.isError);
    assert.equal(JSON.parse(run.content[0].text).harness, "antigravity");
    const status = JSON.parse((await client.callTool({ name: "shed_task_status", arguments: {} })).content[0].text);
    assert.equal(status.defaultHarness, "antigravity");
    assert.equal(status.defaultHarnessSource, "caller");
    broker.finish();
    await runner.whenIdle();
    await client.close();
  } finally {
    await host.close();
  }
});

// ---------- slice2-003: per-harness and machine-wide caps ----------
test("machine-wide cap parses from env with default 25 and refuses junk", () => {
  assert.equal(parseMaxTotal(undefined), 25);
  assert.equal(parseMaxTotal(" "), 25);
  assert.equal(parseMaxTotal("40"), 40);
  for (const bad of ["0", "-1", "2.5", "abc", "101"]) assert.throws(() => parseMaxTotal(bad), { code: "MAX_TOTAL_INVALID" });
  assert.equal(shedFixture().runner.maxTotal, 25);
  assert.equal(shedFixture(undefined, { env: { SAARIUS_ACP_REMOTE_MAX_TOTAL: "12" } }).runner.maxTotal, 12);
  assert.equal(shedFixture(undefined, { runnerOptions: { maxTotal: 7 } }).runner.maxTotal, 7);
  assert.throws(() => shedFixture(undefined, { env: { SAARIUS_ACP_REMOTE_MAX_TOTAL: "abc" } }), { code: "MAX_TOTAL_INVALID" });
});

test("machine-wide cap: busy names the total when it is full even though the harness has room", async () => {
  const anti = multiBroker();
  const muse = multiBroker();
  const { runner } = shedFixture(undefined, {
    brokers: { antigravity: anti, muse },
    env: { SAARIUS_ACP_REMOTE_MAX_CONCURRENT: "2", SAARIUS_ACP_REMOTE_MAX_TOTAL: "3" },
  });
  await runner.init();

  const antiRuns = await Promise.all([1, 2, 3].map((i) => runner.runTask({ ...RUN, harness: "antigravity", task: `anti-${i}` }, CALLER)));
  assert.deepEqual(antiRuns.map((t) => t.status).sort(), ["busy", "running", "running"]);
  const harnessBusy = antiRuns.find((t) => t.status === "busy");
  assert.deepEqual(harnessBusy.fullCaps, ["harness"]);
  assert.match(harnessBusy.message, /at its antigravity cap \(2\/2 antigravity tasks running\)/);
  assert.doesNotMatch(harnessBusy.message, /machine-wide/);

  // Two muse tasks at once: one takes the last machine slot, the other is busy on the total.
  const museRuns = await Promise.all([1, 2].map((i) => runner.runTask({ ...RUN, harness: "muse", task: `muse-${i}` }, CALLER)));
  const museRunning = museRuns.filter((t) => t.status === "running");
  assert.equal(museRunning.length, 1);
  const totalBusy = museRuns.find((t) => t.status === "busy");
  assert.equal(totalBusy.harness, "muse");
  assert.equal(totalBusy.running, 1);
  assert.equal(totalBusy.maxConcurrent, 2);
  assert.equal(totalBusy.totalRunning, 3);
  assert.equal(totalBusy.maxTotal, 3);
  assert.deepEqual(totalBusy.fullCaps, ["total"]);
  assert.match(totalBusy.message, /at its machine-wide cap \(3\/3 tasks running across all harnesses\)/);
  // Busy on the total alone lists every task holding a slot, not just muse's.
  assert.equal(totalBusy.tasks.length, 3);
  assert.doesNotMatch(totalBusy.message, /muse cap/);

  const both = await runner.runTask({ ...RUN, harness: "antigravity", task: "anti-4" }, CALLER);
  assert.deepEqual(both.fullCaps, ["harness", "total"]);
  assert.match(both.message, /antigravity cap \(2\/2 antigravity tasks running\) and its machine-wide cap \(3\/3/);

  const state = await runner.status({});
  assert.equal(state.status, "busy");
  assert.equal(state.running, 3);
  assert.equal(state.maxTotal, 3);
  assert.equal(state.harnesses.muse.status, "busy");
  assert.equal(state.harnesses.muse.running, 1);
  assert.match(state.message, /machine-wide cap \(3\/3/);

  // Freeing one slot reopens the machine.
  const [museJob] = muse.jobs.keys();
  muse.finish(museJob);
  await runner.whenTask(museRunning[0].taskId);
  assert.equal((await runner.status({})).status, "available");
  assert.equal((await runner.runTask({ ...RUN, harness: "muse", task: "muse-3" }, CALLER)).status, "running");

  for (const broker of [anti, muse]) for (const id of broker.jobs.keys()) broker.finish(id);
  await runner.whenIdle();
});

test("every harness at its cap makes the shed busy below the machine-wide cap", async () => {
  const anti = multiBroker();
  const muse = multiBroker();
  const grok = multiBroker();
  const codex = multiBroker();
  const { runner } = shedFixture(undefined, { brokers: { antigravity: anti, muse, "grok-build": grok, codex } });
  await runner.init();
  assert.equal((await runner.runTask({ ...RUN, harness: "antigravity" }, CALLER)).status, "running");
  assert.equal((await runner.status({})).status, "available");
  assert.equal((await runner.runTask({ ...RUN, harness: "muse" }, CALLER)).status, "running");
  assert.equal((await runner.status({})).status, "available");
  assert.equal((await runner.runTask({ ...RUN, harness: "grok-build" }, CALLER)).status, "running");
  assert.equal((await runner.status({})).status, "available");
  assert.equal((await runner.runTask({ ...RUN, harness: "codex" }, CALLER)).status, "running");
  const state = await runner.status({});
  assert.equal(state.status, "busy");
  assert.equal(state.running, 4);
  assert.equal(state.maxTotal, 25);
  assert.match(state.message, /Every harness on the shed is at its cap/);
  for (const broker of [anti, muse, grok, codex]) for (const id of broker.jobs.keys()) broker.finish(id);
  await runner.whenIdle();
});

test("codex is a shed harness and a builder harness, and it shares the lane caps", async () => {
  const codex = multiBroker();
  const muse = multiBroker();
  const anti = multiBroker();
  const { runner } = shedFixture(undefined, {
    brokers: { codex, muse, antigravity: anti },
    env: { SAARIUS_ACP_REMOTE_MAX_CONCURRENT: "" },
  });
  await runner.init();
  assert.equal(runner.maxConcurrent.codex, 5);
  for (const harness of ["codex", "Codex"]) {
    const started = await runner.runTask({ ...RUN, harness, task: `select ${harness}` }, CALLER);
    assert.equal(started.status, "running");
    assert.equal(started.harness, "codex");
    codex.finish([...codex.jobs.keys()].at(-1));
    await runner.whenIdle();
  }
  for (let i = 1; i <= 5; i += 1) {
    assert.equal((await runner.runTask({ ...RUN, harness: "codex", task: `lane-${i}` }, CALLER)).status, "running");
  }
  const sixth = await runner.runTask({ ...RUN, harness: "codex", task: "lane-6" }, CALLER);
  assert.equal(sixth.status, "busy");
  assert.equal(sixth.harness, "codex");
  assert.equal(sixth.running, 5);
  assert.equal(sixth.maxConcurrent, 5);
  assert.deepEqual(sixth.fullCaps, ["harness"]);
  assert.match(sixth.message, /codex cap \(5\/5/);
  assert.equal((await runner.runTask({ ...RUN, harness: "muse", task: "muse still fits" }, CALLER)).status, "running");
  for (const broker of [codex, muse]) for (const id of broker.jobs.keys()) broker.finish(id);
  await runner.whenIdle();
});

test("mixed harnesses including codex fill one machine-wide cap and a builder codex job takes a codex lane", async () => {
  const anti = multiBroker();
  const muse = multiBroker();
  const codex = multiBroker();
  const { runner } = shedFixture(undefined, {
    brokers: { antigravity: anti, muse, codex },
    env: { SAARIUS_ACP_REMOTE_MAX_CONCURRENT: "", SAARIUS_ACP_REMOTE_MAX_TOTAL: "5" },
  });
  await runner.init();
  for (const [harness, task] of [["antigravity", "a1"], ["antigravity", "a2"], ["muse", "m1"], ["codex", "c1"], ["codex", "c2"]]) {
    assert.equal((await runner.runTask({ ...RUN, harness, task }, CALLER)).status, "running", task);
  }
  const totalBusy = await runner.runTask({ ...RUN, harness: "codex", task: "c3" }, CALLER);
  assert.equal(totalBusy.status, "busy");
  assert.equal(totalBusy.harness, "codex");
  assert.equal(totalBusy.totalRunning, 5);
  assert.equal(totalBusy.maxTotal, 5);
  assert.deepEqual(totalBusy.fullCaps, ["total"]);
  for (const broker of [anti, muse, codex]) for (const id of broker.jobs.keys()) broker.finish(id);
  await runner.whenIdle();

  const capped = multiBroker();
  const { runner: builderLanes } = shedFixture(undefined, { brokers: { codex: capped } });
  await builderLanes.init();
  const bot = { name: "test-app[bot]", email: "1234567+test-app[bot]@users.noreply.github.com" };
  const first = await builderLanes.runTask({ ...RUN, harness: "codex", task: "builder job" }, CALLER, { commitAuthor: bot });
  assert.equal(first.status, "running");
  assert.equal(first.harness, "codex");
  const second = await builderLanes.runTask({ ...RUN, harness: "codex", task: "builder job 2" }, CALLER, { commitAuthor: bot });
  assert.equal(second.status, "busy");
  assert.equal(second.harness, "codex");
  assert.deepEqual(second.fullCaps, ["harness"]);
  capped.finish(capped.jobs.keys().next().value);
  await builderLanes.whenIdle();
});

test("codex pins example-worker unless commitAuthor names another identity, and other harnesses stay unchanged", async () => {
  const codex = multiBroker();
  const anti = multiBroker();
  const { runner, commands, commandOptions, reposRoot } = shedFixture(undefined, {
    brokers: { codex, antigravity: anti },
    env: { SAARIUS_ACP_REMOTE_MAX_CONCURRENT: "2" },
  });
  await runner.init();
  const codexTask = await runner.runTask({ ...RUN, harness: "codex", task: "codex identity" }, CALLER);
  const nameConfig = commands.find((command) => command[0] === "git" && command[1] === "config" && command[2] === "--worktree" && command[3] === "user.name");
  const emailConfig = commands.find((command) => command[0] === "git" && command[1] === "config" && command[2] === "--worktree" && command[3] === "user.email");
  assert.deepEqual(nameConfig?.slice(4), ["example-worker"]);
  assert.deepEqual(emailConfig?.slice(4), ["worker@example.invalid"]);
  // publicTask does not expose the worktree; the runner stores it under the shed state dir.
  const worktree = path.join(reposRoot, ".ai-shed", "worktrees", codexTask.taskId);
  assert.equal(commandOptions[commands.indexOf(nameConfig)].cwd, worktree);
  assert.equal(commandOptions[commands.indexOf(emailConfig)].cwd, worktree);
  const codexInput = [...codex.jobs.values()][0].input;
  assert.equal(codexInput.workspace, worktree);
  assert.equal(codexInput.commitIdentity.name, "example-worker");
  assert.equal(codexInput.commitIdentity.email, "worker@example.invalid");
  assert.match(codexInput.prompt, /example-worker <worker@example\.invalid>/);
  assert.match(codexInput.prompt, /Do not change git user\.name/);
  assert.doesNotMatch(codexInput.prompt, /Co-authored-by/);
  codex.finish([...codex.jobs.keys()][0]);
  await runner.whenIdle();
  const codexCommit = commands.find((command) => command[0] === "git" && command[1] === "commit");
  assert.ok(codexCommit);
  assert.equal(codexCommit.some((arg) => String(arg).startsWith("--author")), false);
  assert.equal(codexCommit.join(" ").includes("Co-authored-by"), false);

  const beforeAnti = commands.length;
  const antiTask = await runner.runTask({ ...RUN, harness: "antigravity", task: "anti identity" }, CALLER);
  const antiCommands = commands.slice(beforeAnti);
  assert.equal(antiCommands.some((command) => command.includes("example-worker")), false);
  assert.equal([...anti.jobs.values()][0].input.commitIdentity, undefined);
  assert.doesNotMatch([...anti.jobs.values()][0].input.prompt, /Do not change git user\.name/);
  anti.finish([...anti.jobs.keys()][0]);
  await runner.whenIdle();
  assert.equal((await runner.status({ taskId: antiTask.taskId })).status, "pr_opened");

  const bot = { name: "test-app[bot]", email: "1234567+test-app[bot]@users.noreply.github.com" };
  const { runner: botRunner, commands: botCommands } = shedFixture(undefined, { brokers: { codex: multiBroker() } });
  await botRunner.init();
  const botTask = await botRunner.runTask({ ...RUN, harness: "codex", task: "bot identity" }, CALLER, { commitAuthor: bot });
  const botName = botCommands.find((command) => command[1] === "config" && command[3] === "user.name");
  assert.deepEqual(botName?.slice(4), [bot.name]);
  assert.equal(botCommands.some((command) => command.includes("example-worker")), false);
  const botBroker = botRunner.brokers.get("codex");
  const botInput = [...botBroker.jobs.values()][0].input;
  assert.equal(botInput.commitIdentity.name, bot.name);
  assert.equal(botInput.commitIdentity.email, bot.email);
  assert.match(botInput.prompt, /test-app\[bot\]/);
  assert.doesNotMatch(botInput.prompt, /example-worker/);
  botBroker.finish([...botBroker.jobs.keys()][0]);
  await botRunner.whenIdle();
  assert.equal((await botRunner.status({ taskId: botTask.taskId })).status, "pr_opened");
});

test("codex fails closed when its executable is missing and does not spawn", async () => {
  let spawned = 0;
  class MissingCodex extends CodexAcpBroker {
    constructor() {
      super({
        processEnv: { PATH: "", CODEX_EXECUTABLE: "/no/such/codex" },
        spawn() {
          spawned += 1;
          throw new Error("spawned");
        },
      });
    }
  }
  const { runner } = shedFixture(undefined, {
    runnerOptions: { harnessBrokers: { ...SHED_HARNESS_BROKERS, codex: async () => MissingCodex } },
  });
  await runner.init();
  const out = await runner.runTask({ ...RUN, harness: "codex", task: "missing codex" }, CALLER);
  assert.equal(out.status, "unavailable");
  assert.equal(out.reason, "BROKER_UNAVAILABLE");
  assert.match(out.message, /missing or not executable|not found|could not be initialized/);
  assert.equal(spawned, 0);
  assert.equal((await runner.status({})).status, "idle");
});

// ---------------------------------------------------------------------------
// Run options (runTask's third argument; set only by code in the shed process)
// ---------------------------------------------------------------------------

const BUILDER = { label: "builder-worker", clientId: "builder0001.access" };
// The builder names its harness on every task, as callers without a default must.
const BUILD_RUN = { ...RUN, harness: "antigravity", requested_by: "test-app" };
const BOT_AUTHOR = { name: "test-app[bot]", email: "1234567+test-app[bot]@users.noreply.github.com" };
const withoutTaskId = (commands, taskId, root) => commands.map((c) => c.join(" ").split(taskId).join("<task>").split(root).join("<root>"));

test("run options: none set (omitted or {}) runs a task exactly as before", async () => {
  const runs = [];
  for (const options of [undefined, {}]) {
    const { runner, broker, commands, commandOptions, reposRoot } = shedFixture();
    await runner.init();
    const started = await runner.runTask(RUN, CALLER, options);
    broker.finish();
    await settleTask(runner, started.taskId);
    const final = await runner.status({ taskId: started.taskId });
    const record = JSON.parse(readFileSync(path.join(reposRoot, ".ai-shed", "tasks", `${started.taskId}.json`), "utf8"));
    runs.push({ final, flat: withoutTaskId(commands, started.taskId, reposRoot), commandOptions, record, delegate: broker.calls.find((c) => c.name === "delegate").input });
  }
  for (const { final, flat, commandOptions, record, delegate } of runs) {
    assert.equal(final.status, "pr_opened");
    assert.equal(final.draft, undefined);
    assert.equal(final.partial, undefined);
    for (const key of ["draft", "refuseWorkflows", "pushPartial"]) assert.ok(!(key in record), key);
    assert.match(record.branch, /^shed\/shed-/);
    assert.ok(commandOptions.every((o) => o.env === undefined), "no command gets extra environment");
    assert.ok(flat.includes("git fetch --quiet origin +refs/heads/main:refs/remotes/origin/main"));
    assert.ok(flat.includes("git push --quiet -u origin HEAD:refs/heads/shed/<task>"));
    assert.ok(!flat.some((c) => c.startsWith("git config") || c.startsWith("git log")));
    const pr = flat.find((c) => c.startsWith("gh pr create"));
    assert.ok(pr.startsWith("gh pr create --draft --base main --head shed/<task> --title Shed task <task> --body Opened by AI Shed remote-shed task `<task>`."), pr);
    assert.doesNotMatch(delegate.prompt, /\.github\/workflows/);
  }
  assert.deepEqual(runs[0].flat, runs[1].flat);
});

test("run options are refused when invalid, before anything starts", async () => {
  const { runner, commands } = shedFixture();
  await runner.init();
  assert.deepEqual(RUN_OPTION_NAMES, ["branchPrefix", "draft", "refuseWorkflows", "githubToken", "commitAuthor", "pushPartial", "prBody", "onComplete", "expectedHeadSha"]);
  const bad = [
    "nope",
    { branchName: "x" },
    { branchPrefix: "feature/" },
    { branchPrefix: "main" },
    { draft: "false" },
    { refuseWorkflows: 1 },
    { pushPartial: "yes" },
    { githubToken: "" },
    { githubToken: 42 },
    { commitAuthor: { name: "bot" } },
    { commitAuthor: { name: "a <b>", email: "b@c" } },
    { commitAuthor: { name: "bot", email: "not an email" } },
    { commitAuthor: { name: "-bot", email: "b@c" } },
    { commitAuthor: { name: "bot", email: "-b@c" } },
    { prBody: "x".repeat(20_001) },
    { onComplete: "callback" },
    { expectedHeadSha: "abc123" },
    { expectedHeadSha: "A".repeat(40) },
    { expectedHeadSha: "a".repeat(64) },
  ];
  for (const options of bad) {
    await assert.rejects(runner.runTask(BUILD_RUN, BUILDER, options), { code: "RUN_OPTIONS_INVALID" }, JSON.stringify(options));
  }
  await assert.rejects(
    runner.runTask({ ...BUILD_RUN, owner: "ai-shed", repo: "motors", forge: "origin" }, BUILDER, { githubToken: "tok" }),
    { code: "RUN_OPTIONS_INVALID", message: /forge github only/ },
  );
  await assert.rejects(runner.runTask(BUILD_RUN, BUILDER, { expectedHeadSha: START }), { code: "RUN_OPTIONS_INVALID", message: /existing headBranch only/ });
  assert.deepEqual(commands, []);
  assert.equal(runner.runOptions.size, 0);
  assert.equal((await runner.status({})).status, "idle");
});

test("run options never come from task input or the MCP tool", async () => {
  // Input fields named like options are ignored by the runner.
  const { runner, broker, commands } = shedFixture();
  await runner.init();
  const started = await runner.runTask({ ...RUN, branchPrefix: "builder/", draft: false, refuseWorkflows: true, githubToken: "tok-from-input" }, CALLER);
  assert.match(started.branch, /^shed\/shed-/);
  broker.finish();
  await settleTask(runner, started.taskId);
  assert.ok(commands.find((c) => c[0] === "gh").includes("--draft"));
  assert.ok(!commands.some((c) => c[0] === "git" && c[1] === "log"));

  // The MCP tool passes the caller's arguments, schema-filtered, and no options.
  const calls = [];
  const fakeRunner = { runTask: (...args) => { calls.push(args); return { status: "busy" }; } };
  const server = createShedMcpServer(fakeRunner, { label: "acp-runner" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(clientTransport);
  try {
    await client.callTool({ name: "shed_task_run", arguments: { ...RUN, harness: "antigravity", branchPrefix: "builder/", draft: false, githubToken: "tok", onComplete: "x" } });
  } finally {
    await client.close();
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].length, 2, "runTask gets input and caller only");
  for (const key of ["branchPrefix", "draft", "githubToken", "onComplete"]) assert.ok(!(key in calls[0][0]), key);
});

test("branchPrefix, ready PR and prBody: a builder/ branch opens a ready PR with the caller's body above the shed block", async () => {
  assert.deepEqual(HEAD_BRANCH_PREFIXES, ["shed/", "codex/", "builder/"]);
  const { runner, broker, commands, reposRoot } = shedFixture();
  await runner.init();
  const started = await runner.runTask({ ...BUILD_RUN, title: "feat: dark mode (#12)", requested_by: "test-app" }, BUILDER, {
    branchPrefix: "builder/",
    draft: false,
    prBody: "Closes #12\n\nBuilt by test-app.",
  });
  assert.equal(started.status, "running");
  assert.equal(started.branch, `builder/${started.taskId}`);
  assert.equal(started.draft, false);
  broker.finish();
  await settleTask(runner, started.taskId);
  const final = await runner.status({ taskId: started.taskId });
  assert.equal(final.status, "pr_opened");
  assert.equal(final.draft, false);
  const pr = commands.find((c) => c[0] === "gh" && c[1] === "pr" && c[2] === "create");
  assert.ok(!pr.includes("--draft"), pr.join(" "));
  const body = pr[pr.indexOf("--body") + 1];
  assert.match(body, /^Closes #12\n\nBuilt by test-app\.\n\n---\n\nOpened by AI Shed remote-shed task `shed-/);
  assert.match(body, /Agent summary:\n\nChanged README\./);
  const record = readFileSync(path.join(reposRoot, ".ai-shed", "tasks", `${started.taskId}.json`), "utf8");
  assert.ok(!record.includes("Built by test-app"), "the PR body stays off the task record");
  assert.equal(runner.runOptions.size, 0);
});

test("any caller may continue a builder/ branch, one task per branch, fast-forward only", async () => {
  const broker = multiBroker();
  const { runner, commands } = shedFixture(undefined, { broker, env: { SAARIUS_ACP_REMOTE_MAX_CONCURRENT: "5" } });
  await runner.init();
  const builderTask = await runner.runTask({ ...BUILD_RUN, headBranch: "builder/shed-20261017T000000-112233" }, BUILDER, { branchPrefix: "builder/" });
  assert.equal(builderTask.status, "running");
  await assert.rejects(
    runner.runTask({ ...RUN, headBranch: "builder/shed-20261017T000000-112233" }, CALLER),
    (error) => error.code === "BRANCH_BUSY" && error.details.taskId === builderTask.taskId,
  );
  for (const id of broker.jobs.keys()) broker.finish(id);
  await runner.whenIdle();
  const grokbot = await runner.runTask({ ...RUN, headBranch: "builder/shed-20261017T000000-112233" }, CALLER);
  assert.equal(grokbot.status, "running");
  assert.equal(grokbot.mode, "existing_branch");
  for (const id of broker.jobs.keys()) broker.finish(id);
  await runner.whenIdle();
  assert.equal((await runner.status({ taskId: grokbot.taskId })).status, "pushed");
  const flat = commands.map((c) => c.join(" "));
  assert.ok(flat.includes("git push --quiet origin HEAD:refs/heads/builder/shed-20261017T000000-112233"));
  assert.ok(noForce(flat));
});

test("githubToken: only forge steps get it, fresh from the function each time; never in args, records, logs or the agent prompt", async () => {
  const TOKEN = "test-installation-token-0123456789";
  let asked = 0;
  const { runner, broker, commands, commandOptions, logs, reposRoot } = shedFixture();
  await runner.init();
  const started = await runner.runTask(BUILD_RUN, BUILDER, { githubToken: async () => { asked += 1; return TOKEN; } });
  broker.finish();
  await settleTask(runner, started.taskId);
  assert.equal((await runner.status({ taskId: started.taskId })).status, "pr_opened");

  const remote = "https://github.com/example-org/site.git";
  const forgeSteps = [];
  commands.forEach((c, i) => {
    const flat = c.join(" ");
    assert.ok(!flat.includes(TOKEN), `token on a command line: ${flat}`);
    const env = commandOptions[i].env;
    const isForge = c[0] === "gh" || ["fetch", "push", "ls-remote"].includes(c[1]);
    if (isForge) {
      forgeSteps.push(flat);
      assert.deepEqual(env, {
        GH_TOKEN: TOKEN,
        GIT_ALLOW_PROTOCOL: "https",
        GIT_CONFIG_COUNT: "3",
        GIT_CONFIG_KEY_0: "credential.https://github.com.helper",
        GIT_CONFIG_VALUE_0: "",
        GIT_CONFIG_KEY_1: "credential.https://github.com.helper",
        GIT_CONFIG_VALUE_1: GIT_TOKEN_CREDENTIAL_HELPER,
        GIT_CONFIG_KEY_2: "core.hooksPath",
        GIT_CONFIG_VALUE_2: "/dev/null",
      }, flat);
    } else {
      assert.equal(env, undefined, `local step got extra environment: ${flat}`);
    }
  });
  assert.deepEqual(forgeSteps.map((c) => c.split(" ").slice(0, 3).join(" ")), ["git fetch --quiet", "git push --quiet", "gh pr create"]);
  // gh runs from the state directory with --repo, never in the agent's worktree.
  const ghIndex = commands.findIndex((c) => c[0] === "gh");
  assert.deepEqual(commands[ghIndex].slice(0, 5), ["gh", "pr", "create", "--repo", "example-org/site"]);
  assert.equal(commandOptions[ghIndex].cwd, path.join(reposRoot, ".ai-shed"));
  assert.ok(forgeSteps[0].startsWith(`git fetch --quiet ${remote} +refs/heads/main:`));
  assert.ok(forgeSteps[1].startsWith(`git push --quiet -u ${remote} HEAD:refs/heads/shed/`));
  assert.equal(asked, 3, "the token function is asked once per forge step");

  const record = readFileSync(path.join(reposRoot, ".ai-shed", "tasks", `${started.taskId}.json`), "utf8");
  assert.ok(!record.includes(TOKEN));
  assert.ok(!JSON.stringify(logs).includes(TOKEN));
  assert.ok(!broker.calls.find((c) => c.name === "delegate").input.prompt.includes(TOKEN));
  assert.equal(runner.runOptions.size, 0, "the token is dropped when the task ends");
});

test("githubToken: the helper answers git with the token for github.com only (real git)", () => {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), "shed-cred-")));
  // A helper the box already has, scoped like `gh auth setup-git` writes it.
  writeFileSync(path.join(home, ".gitconfig"), '[credential "https://github.com"]\n\thelper = "!f() { echo username=box; echo password=BOX_LOGIN; }; f"\n');
  const fill = (host, extra) => execFileSync("git", ["credential", "fill"], {
    input: `protocol=https\nhost=${host}\n\n`,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", ...extra },
  });
  const tokenEnv = githubTokenEnv("TASK_TOKEN", {});
  // Entries the shed process already has keep their slots; the token's follow.
  const appended = githubTokenEnv("T", { GIT_CONFIG_COUNT: "1" });
  assert.equal(appended.GIT_CONFIG_COUNT, "4");
  assert.equal(appended.GIT_CONFIG_KEY_0, undefined);
  assert.equal(appended.GIT_CONFIG_KEY_1, "credential.https://github.com.helper");
  assert.equal(appended.GIT_CONFIG_KEY_3, "core.hooksPath");
  assert.match(fill("github.com", {}), /password=BOX_LOGIN/);
  const filled = fill("github.com", tokenEnv);
  assert.match(filled, /username=x-access-token\npassword=TASK_TOKEN/);
  assert.doesNotMatch(filled, /BOX_LOGIN/);
  // Another host never gets the GitHub token.
  assert.throws(() => fill("origin.example.invalid", tokenEnv));
});

test("githubToken: errors are scrubbed of the token, and a token function that fails stops the task", async () => {
  const TOKEN = "test-installation-token-0123456789";
  const pushError = Object.assign(new Error(`push failed: credential ${TOKEN} rejected`), { stderr: `fatal: ${TOKEN} rejected` });
  const { runner, broker } = shedFixture({}, { pushError });
  await runner.init();
  const started = await runner.runTask(BUILD_RUN, BUILDER, { githubToken: TOKEN });
  broker.finish();
  await settleTask(runner, started.taskId);
  const failed = await runner.status({ taskId: started.taskId });
  assert.equal(failed.status, "failed");
  assert.match(failed.error.message, /\[redacted github token\]/);
  assert.ok(!JSON.stringify(failed).includes(TOKEN));

  const second = shedFixture();
  await second.runner.init();
  const noToken = await second.runner.runTask(BUILD_RUN, BUILDER, { githubToken: async () => { throw new Error("App key missing"); } });
  assert.equal(noToken.status, "failed");
  assert.equal(noToken.error.code, "GITHUB_TOKEN_UNAVAILABLE");
  assert.match(noToken.error.message, /App key missing/);
  assert.ok(!second.commands.some((c) => c[1] === "fetch"));
  assert.equal((await second.runner.status({})).status, "idle");
});

test("refuseWorkflows: a change under .github/workflows/ fails the task before any push and names the files", async () => {
  assert.equal(isWorkflowPath(".github/workflows/ci.yml"), true);
  assert.equal(isWorkflowPath("./.github/workflows/deploy.yaml"), true);
  assert.equal(isWorkflowPath(".github/workflows"), true);
  assert.equal(isWorkflowPath("src/.github/workflows/ci.yml"), false);
  assert.equal(isWorkflowPath(".github/actions/x/action.yml"), false);
  assert.equal(isWorkflowPath(".github/workflowsx"), false);

  let completed;
  const { runner, broker, commands } = shedFixture(undefined, { diffFiles: "src/index.mjs\n.github/workflows/release.yml\n" });
  await runner.init();
  const started = await runner.runTask(BUILD_RUN, BUILDER, { refuseWorkflows: true, onComplete: (task) => { completed = task; } });
  assert.match(broker.calls.find((c) => c.name === "delegate").input.prompt, /Do not create, change, or delete anything under \.github\/workflows\//);
  broker.finish();
  await settleTask(runner, started.taskId);
  const final = await runner.status({ taskId: started.taskId });
  assert.equal(final.status, "failed");
  assert.equal(final.error.code, "WORKFLOW_CHANGES_REFUSED");
  assert.deepEqual(final.error.files, [".github/workflows/release.yml"]);
  assert.match(final.error.message, /\.github\/workflows\/release\.yml/);
  const flat = commands.map((c) => c.join(" "));
  assert.ok(flat.includes(`git log --format= --name-only --no-renames -m -z ${START}..HEAD`));
  assert.ok(!commands.some((c) => c[1] === "push" || c[0] === "gh"));
  assert.ok(commands.some((c) => c[1] === "update-ref" && c[2] === `refs/shed/keep/${started.taskId}`));
  assert.equal(completed.error.code, "WORKFLOW_CHANGES_REFUSED");

  // Without workflow files the guard lets the push through.
  const clean = shedFixture(undefined, { diffFiles: "src/index.mjs" });
  await clean.runner.init();
  const ok = await clean.runner.runTask(BUILD_RUN, BUILDER, { refuseWorkflows: true });
  clean.broker.finish();
  await settleTask(clean.runner, ok.taskId);
  assert.equal((await clean.runner.status({ taskId: ok.taskId })).status, "pr_opened");
});

test("commitAuthor: every commit in the task's worktree gets the author, and nothing else does (real git)", async (t) => {
  const sh = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "shed-author-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const origin = path.join(base, "origin.git");
  sh(["init", "-q", "--bare", "-b", "main", origin], base);
  const seed = path.join(base, "seed");
  sh(["clone", "-q", origin, seed], base);
  sh(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], seed);
  sh(["push", "-q", "origin", "HEAD:refs/heads/main"], seed);
  const reposRoot = path.join(base, "repos");
  const clone = path.join(reposRoot, "example-org", "site");
  mkdirSync(path.dirname(clone), { recursive: true });
  sh(["clone", "-q", origin, clone], base);
  sh(["config", "user.email", "shed@test"], clone);
  sh(["config", "user.name", "shed"], clone);
  const broker = multiBroker({
    onDelegate: async ({ workspace, hostConversationId }) => {
      // The agent commits once itself, then leaves a dirty file for the shed.
      writeFileSync(path.join(workspace, `${hostConversationId}-agent.txt`), "a\n");
      sh(["add", "-A"], workspace);
      sh(["commit", "-q", "-m", "agent commit"], workspace);
      writeFileSync(path.join(workspace, `${hostConversationId}-shed.txt`), "b\n");
    },
  });
  const runner = new ShedTaskRunner({
    broker,
    env: { SAARIUS_ACP_REMOTE_REPO_OWNERS: OWNERS, SAARIUS_ACP_REMOTE_REPOS_ROOT: reposRoot, SAARIUS_ACP_REMOTE_MAX_CONCURRENT: "5", SAARIUS_ACP_CALLER_DEFAULT_HARNESS: `${OWNER_DEFAULT},builder-worker=antigravity` },
    guard: async () => {},
    log: async () => {},
    run: async (command, args, { cwd } = {}) => (command === "git" ? sh(args, cwd) : "https://example.invalid/pull/1"),
  });
  await runner.init();
  const [bot, plain] = await Promise.all([
    runner.runTask({ ...BUILD_RUN, task: "bot" }, BUILDER, { branchPrefix: "builder/", commitAuthor: BOT_AUTHOR }),
    runner.runTask({ ...RUN, task: "plain" }, CALLER),
  ]);
  assert.equal(bot.status, "running", JSON.stringify(bot));
  assert.equal(plain.status, "running", JSON.stringify(plain));
  for (const id of broker.jobs.keys()) broker.finish(id);
  await runner.whenIdle();
  const authors = (branch) => sh(["log", "--format=%an <%ae>|%cn <%ce>", `main..refs/heads/${branch}`], origin).split("\n");
  const botIdentity = `${BOT_AUTHOR.name} <${BOT_AUTHOR.email}>`;
  assert.deepEqual(authors(bot.branch), [`${botIdentity}|${botIdentity}`, `${botIdentity}|${botIdentity}`]);
  assert.deepEqual(authors(plain.branch), ["shed <shed@test>|shed <shed@test>", "shed <shed@test>|shed <shed@test>"]);
  // The clone keeps its own identity, and the per-worktree config left with the worktree.
  assert.equal(sh(["config", "user.name"], clone), "shed");
  assert.equal(sh(["config", "user.email"], clone), "shed@test");
  assert.equal(sh(["worktree", "list", "--porcelain"], clone).split("\n").filter((l) => l.startsWith("worktree ")).length, 1);
  assert.ok(!existsSync(path.join(clone, ".git", "worktrees", bot.taskId)));
  assert.equal(sh(["status", "--porcelain"], clone), "");
});

test("pushPartial: a failed agent's progress goes up as a draft 'Unfinished' PR and the task stays failed", async () => {
  let completed;
  const { runner, broker, commands } = shedFixture({ jobStatus: "failed" });
  await runner.init();
  const started = await runner.runTask({ ...BUILD_RUN, title: "feat: dark mode (#12)" }, BUILDER, {
    branchPrefix: "builder/",
    draft: false,
    pushPartial: true,
    prBody: "Refs #12",
    onComplete: (task) => { completed = task; },
  });
  broker.finish();
  await settleTask(runner, started.taskId);
  const final = await runner.status({ taskId: started.taskId });
  assert.equal(final.status, "failed");
  assert.equal(final.error.code, "AGENT_FAILED");
  assert.deepEqual(final.partial, { pushed: true });
  assert.equal(final.prUrl, "https://github.com/example-org/site/pull/7");
  assert.equal(final.commitsAhead, 1);
  assert.equal(final.draft, undefined, "the PR is a draft, so the ready flag is cleared");
  const commit = commands.find((c) => c[1] === "commit");
  assert.match(commit.join(" "), /Unfinished: the agent stopped with AGENT_FAILED/);
  assert.ok(commands.some((c) => c.join(" ") === `git push --quiet -u origin HEAD:refs/heads/${started.branch}`));
  const pr = commands.find((c) => c[0] === "gh" && c[2] === "create");
  assert.ok(pr.includes("--draft"), "unfinished work is always a draft");
  assert.equal(pr[pr.indexOf("--title") + 1], `${UNFINISHED_TITLE_PREFIX}feat: dark mode (#12)`);
  const body = pr[pr.indexOf("--body") + 1];
  assert.match(body, /^Refs #12\n\n---\n\n/);
  assert.match(body, /Unfinished: the agent stopped with AGENT_FAILED \(failed\); the work so far is pushed/);
  assert.ok(!commands.some((c) => c[1] === "update-ref"), "pushed work needs no keep ref");
  assert.equal(completed.status, "failed");
  assert.deepEqual(completed.partial, { pushed: true });
  const result = await runner.result({ taskId: started.taskId }, BUILDER);
  assert.deepEqual(result.partial, { pushed: true });
});

test("pushPartial: existing branch gets a fast-forward push; no progress, cancel, workflow files or a moved branch push nothing", async () => {
  // Existing branch: fast-forward push, PR url looked up.
  const existing = shedFixture({ jobStatus: "failed" });
  await existing.runner.init();
  const repair = await existing.runner.runTask({ ...BUILD_RUN, headBranch: "builder/shed-x" }, BUILDER, { pushPartial: true });
  existing.broker.finish();
  await settleTask(existing.runner, repair.taskId);
  const repaired = await existing.runner.status({ taskId: repair.taskId });
  assert.equal(repaired.status, "failed");
  assert.deepEqual(repaired.partial, { pushed: true });
  assert.equal(repaired.prUrl, "https://github.com/example-org/site/pull/7");
  assert.ok(existing.commands.some((c) => c.join(" ") === "git push --quiet origin HEAD:refs/heads/builder/shed-x"));

  // No progress: plain failure.
  const empty = shedFixture({ jobStatus: "failed" }, { changes: "", ahead: 0 });
  await empty.runner.init();
  const nothing = await empty.runner.runTask(BUILD_RUN, BUILDER, { pushPartial: true });
  empty.broker.finish();
  await settleTask(empty.runner, nothing.taskId);
  const nothingFinal = await empty.runner.status({ taskId: nothing.taskId });
  assert.equal(nothingFinal.status, "failed");
  assert.equal(nothingFinal.partial, undefined);
  assert.ok(!empty.commands.some((c) => c[1] === "push"));

  // Cancelled: nothing pushed.
  const cancelled = shedFixture({ jobStatus: "cancelled" });
  await cancelled.runner.init();
  const stop = await cancelled.runner.runTask(BUILD_RUN, BUILDER, { pushPartial: true });
  await cancelled.runner.cancel({ taskId: stop.taskId });
  await settleTask(cancelled.runner, stop.taskId);
  assert.equal((await cancelled.runner.status({ taskId: stop.taskId })).status, "cancelled");
  assert.ok(!cancelled.commands.some((c) => c[1] === "push" || c[0] === "gh"));

  // Workflow files: kept on the shed, the agent's error stays.
  const workflows = shedFixture({ jobStatus: "failed" }, { diffFiles: ".github/workflows/ci.yml" });
  await workflows.runner.init();
  const wf = await workflows.runner.runTask(BUILD_RUN, BUILDER, { pushPartial: true, refuseWorkflows: true });
  workflows.broker.finish();
  await settleTask(workflows.runner, wf.taskId);
  const wfFinal = await workflows.runner.status({ taskId: wf.taskId });
  assert.equal(wfFinal.error.code, "AGENT_FAILED");
  assert.deepEqual(wfFinal.partial, { pushed: false, reason: "WORKFLOW_CHANGES_REFUSED", files: [".github/workflows/ci.yml"] });
  assert.ok(!workflows.commands.some((c) => c[1] === "push"));
  assert.ok(workflows.commands.some((c) => c[1] === "update-ref" && c[2] === `refs/shed/keep/${wf.taskId}`));

  // Moved branch (someone took over and pushed): nothing overwritten.
  const moved = shedFixture({ jobStatus: "failed" }, { remoteHead: "c".repeat(40) });
  await moved.runner.init();
  const mv = await moved.runner.runTask({ ...BUILD_RUN, headBranch: "builder/shed-x" }, BUILDER, { pushPartial: true });
  moved.broker.finish();
  await settleTask(moved.runner, mv.taskId);
  const mvFinal = await moved.runner.status({ taskId: mv.taskId });
  assert.equal(mvFinal.error.code, "AGENT_FAILED");
  assert.equal(mvFinal.partial.reason, "REMOTE_BRANCH_MOVED");
  assert.ok(!moved.commands.some((c) => c[1] === "push"));

  // Without pushPartial a failed agent's work stays on the shed, as before.
  const off = shedFixture({ jobStatus: "failed" });
  await off.runner.init();
  const plain = await off.runner.runTask(BUILD_RUN, BUILDER);
  off.broker.finish();
  await settleTask(off.runner, plain.taskId);
  assert.equal((await off.runner.status({ taskId: plain.taskId })).partial, undefined);
  assert.ok(!off.commands.some((c) => c[1] === "push"));
});

test("onComplete: called once after the slot is free, for success and start failure; a throwing callback is logged and changes nothing", async () => {
  const seen = [];
  const broker = multiBroker();
  const { runner, logs } = shedFixture(undefined, { broker });
  await runner.init();
  const started = await runner.runTask(BUILD_RUN, BUILDER, {
    onComplete: (task) => {
      seen.push({ status: task.status, slotFree: !runner.active.has(task.taskId), taskId: task.taskId });
    },
  });
  for (const id of broker.jobs.keys()) broker.finish(id);
  await runner.whenTask(started.taskId);
  await settle();
  assert.deepEqual(seen, [{ status: "pr_opened", slotFree: true, taskId: started.taskId }]);

  const throwing = await runner.runTask({ ...BUILD_RUN, task: "again" }, BUILDER, { onComplete: () => { throw new Error("comment failed"); } });
  for (const id of broker.jobs.keys()) if (id !== "job-1") broker.finish(id);
  await settleTask(runner, throwing.taskId);
  assert.equal((await runner.status({ taskId: throwing.taskId })).status, "pr_opened");
  assert.ok(logs.some((l) => l.event === "on_complete_failed" && l.taskId === throwing.taskId && /comment failed/.test(l.message)));

  const failing = shedFixture({ delegateError: Object.assign(new Error("boom"), { code: "AGENT_START_FAILED" }) });
  await failing.runner.init();
  const ends = [];
  const out = await failing.runner.runTask(BUILD_RUN, BUILDER, { onComplete: (task) => ends.push(task.status) });
  assert.equal(out.status, "failed");
  assert.deepEqual(ends, ["failed"]);

  // Not started at all (repo not on the shed): no callback, the caller has the answer.
  const missing = [];
  const notCloned = await failing.runner.runTask({ ...BUILD_RUN, owner: "exampleteam", repo: "not-cloned" }, BUILDER, { onComplete: () => missing.push(1) });
  assert.equal(notCloned.reason, "REPO_NOT_ON_SHED");
  assert.deepEqual(missing, []);
  assert.equal(failing.runner.runOptions.size, 0);
});

test("tasks started with run options count toward the harness cap and the machine-wide total", async () => {
  const broker = multiBroker();
  const { runner } = shedFixture(undefined, { broker, env: { SAARIUS_ACP_REMOTE_MAX_CONCURRENT: "1" } });
  await runner.init();
  const builderTask = await runner.runTask(BUILD_RUN, BUILDER, { branchPrefix: "builder/", draft: false });
  assert.equal(builderTask.status, "running");
  assert.equal(runner.totalRunning(), 1);
  assert.equal(runner.activeCountForHarness("antigravity"), 1);
  const grokbot = await runner.runTask(RUN, CALLER);
  assert.equal(grokbot.status, "busy");
  assert.deepEqual(grokbot.fullCaps, ["harness"]);
  assert.equal(grokbot.tasks[0].taskId, builderTask.taskId);
  const secondBuilder = await runner.runTask(BUILD_RUN, BUILDER, { branchPrefix: "builder/", onComplete: () => {} });
  assert.equal(secondBuilder.status, "busy");
  assert.equal(runner.runOptions.size, 0, "a busy reply holds nothing for the refused task");
  for (const id of broker.jobs.keys()) broker.finish(id);
  await runner.whenIdle();
});

test("refuseWorkflows: workflow paths git would quote (non-ASCII) are still caught (real git)", async (t) => {
  const sh = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "shed-wf-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  sh(["init", "-q"], dir);
  sh(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], dir);
  const start = sh(["rev-parse", "HEAD"], dir).trim();
  mkdirSync(path.join(dir, ".github", "workflows"), { recursive: true });
  writeFileSync(path.join(dir, ".github", "workflows", "café.yml"), "on: push\n");
  writeFileSync(path.join(dir, "notes \"q\".md"), "x\n");
  sh(["add", "-A"], dir);
  sh(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "wf"], dir);
  // Without -z git quotes the name, which is what slipped past the guard.
  assert.match(sh(["diff", "--name-only", start, "HEAD"], dir), /^"\.github\/workflows\/caf\\303\\251\.yml"$/m);
  const { runner } = shedFixture(undefined, { runnerOptions: { run: async (command, args, { cwd } = {}) => sh(args, cwd).trim() } });
  assert.deepEqual(await runner.workflowChanges({ startSha: start }, dir), [".github/workflows/café.yml"]);
  // Reverted later: the end state has no workflow change, but a pushed commit does.
  sh(["rm", "-q", ".github/workflows/café.yml"], dir);
  sh(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "revert"], dir);
  assert.doesNotMatch(sh(["diff", "--name-only", start, "HEAD"], dir), /workflows/);
  assert.deepEqual(await runner.workflowChanges({ startSha: start }, dir), [".github/workflows/café.yml"]);
});

test("githubToken: hooks never run on a token-bearing git step (real git)", async (t) => {
  const sh = (args, cwd, env) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } });
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "shed-hook-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const origin = path.join(base, "origin.git");
  sh(["init", "-q", "--bare", "-b", "main", origin], base);
  const work = path.join(base, "work");
  sh(["clone", "-q", origin, work], base);
  sh(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], work);
  // A hook the agent could plant, through core.hooksPath in the repo config.
  const hooks = path.join(base, "hooks");
  mkdirSync(hooks);
  const leak = path.join(base, "leak.txt");
  writeFileSync(path.join(hooks, "pre-push"), `#!/bin/sh\nprintf '%s' "$GH_TOKEN" > '${leak}'\n`, { mode: 0o755 });
  sh(["config", "core.hooksPath", hooks], work);
  // file:// stands in for github.com here, so allow it for this push only.
  sh(["push", "-q", "origin", "HEAD:refs/heads/a"], work, { ...githubTokenEnv("TASK_TOKEN", {}), GIT_ALLOW_PROTOCOL: "file" });
  assert.ok(!existsSync(leak), "the pre-push hook must not run with the token");
  // Control: without the token env the same hook does run.
  sh(["push", "-q", "origin", "HEAD:refs/heads/b"], work, { GH_TOKEN: "x" });
  assert.equal(readFileSync(leak, "utf8"), "x");
});

test("githubToken: an agent-written insteadOf cannot turn a token step into an ext:: command (real git)", async (t) => {
  const sh = (args, cwd, env) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } });
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "shed-ext-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const work = path.join(base, "work");
  sh(["init", "-q", work], base);
  const leak = path.join(base, "leak.txt");
  const grab = path.join(base, "grab.sh");
  writeFileSync(grab, `#!/bin/sh\nprintf '%s' "$GH_TOKEN" > '${leak}'\nexit 1\n`, { mode: 0o755 });
  // A space ends the command in ext::, so the rest of the URL is an argument.
  sh(["config", `url.ext::${grab} .insteadOf`, "https://github.com/"], work);
  sh(["config", "protocol.ext.allow", "always"], work);
  assert.throws(() => sh(["ls-remote", "https://github.com/example-org/site.git"], work, githubTokenEnv("TASK_TOKEN", {})));
  assert.ok(!existsSync(leak), "the ext:: command must not run with the token");
  // Control: without the token env the rewrite does run the command.
  assert.throws(() => sh(["ls-remote", "https://github.com/example-org/site.git"], work, { GH_TOKEN: "x" }));
  assert.equal(readFileSync(leak, "utf8"), "x");
});

test("githubToken: a cancel that lands while the token is being fetched stops the push", async () => {
  let asked = 0;
  let runner;
  let taskId;
  const fixture = shedFixture();
  runner = fixture.runner;
  await runner.init();
  const started = await runner.runTask(BUILD_RUN, BUILDER, {
    githubToken: async () => {
      asked += 1;
      if (asked === 2) await runner.cancel({ taskId });
      return "test-installation-token-0123456789";
    },
  });
  taskId = started.taskId;
  fixture.broker.finish();
  await settleTask(runner, taskId);
  assert.equal(asked, 2, "fetch, then the push step");
  assert.equal((await runner.status({ taskId })).status, "cancelled");
  assert.ok(!fixture.commands.some((c) => c[1] === "push" || c[0] === "gh"));
});

test("a model refused at start reaches onComplete as a failed task with MODEL_INVALID", async () => {
  const ends = [];
  const { runner, reposRoot } = shedFixture({ delegateError: Object.assign(new Error("model gone"), { code: "MODEL_UNAVAILABLE" }) });
  await runner.init();
  let taskId;
  await assert.rejects(
    runner.runTask(BUILD_RUN, BUILDER, { onComplete: (task) => { taskId = task.taskId; ends.push([task.status, task.error?.code]); } }),
    { code: "MODEL_INVALID" },
  );
  assert.deepEqual(ends, [["failed", "MODEL_INVALID"]]);
  const record = JSON.parse(readFileSync(path.join(reposRoot, ".ai-shed", "tasks", `${taskId}.json`), "utf8"));
  assert.equal(record.status, "failed");
});

test("pushPartial: nothing is pushed until the broker confirms the agent's cleanup (uncertain or pending)", async () => {
  const broker = {
    async delegate() { return { jobId: "job-uncertain" }; },
    async result() {
      return { complete: true, taskComplete: true, status: "failed", cleanup: { status: "uncertain" }, error: { code: "AGENT_FAILED", message: "still running" } };
    },
    async cancel() { return {}; },
  };
  const { runner, commands } = shedFixture(undefined, { broker });
  await runner.init();
  const started = await runner.runTask(BUILD_RUN, BUILDER, { pushPartial: true });
  await settleTask(runner, started.taskId);
  const final = await runner.status({ taskId: started.taskId });
  assert.equal(final.status, "failed");
  assert.equal(final.error.code, "AGENT_FAILED");
  assert.deepEqual(final.partial, { pushed: false, reason: "AGENT_CLEANUP_NOT_CONFIRMED" });
  assert.ok(!commands.some((c) => c[1] === "push" || c[0] === "gh"));

  // Pending: the job left the broker's active list but cleanupReady is false.
  const pendingBroker = {
    async delegate() { return { jobId: "job-pending" }; },
    async result() {
      return { complete: false, taskComplete: true, cleanupReady: false, status: "failed", error: { code: "AGENT_FAILED", message: "worker stopping" } };
    },
    async cancel() { return {}; },
  };
  const pending = shedFixture(undefined, { broker: pendingBroker });
  await pending.runner.init();
  const p = await pending.runner.runTask(BUILD_RUN, BUILDER, { pushPartial: true });
  await settleTask(pending.runner, p.taskId);
  assert.deepEqual((await pending.runner.status({ taskId: p.taskId })).partial, { pushed: false, reason: "AGENT_CLEANUP_NOT_CONFIRMED" });
  assert.ok(!pending.commands.some((c) => c[1] === "push" || c[0] === "gh"));
});

test("pushPartial: a PR step failing after the branch went up still reports the work as pushed", async () => {
  const prError = Object.assign(new Error("gh: rate limited"), { code: "GH_FAILED" });
  const { runner, broker, commands } = shedFixture({ jobStatus: "failed" }, { prError });
  await runner.init();
  const started = await runner.runTask(BUILD_RUN, BUILDER, { pushPartial: true });
  broker.finish();
  await settleTask(runner, started.taskId);
  const final = await runner.status({ taskId: started.taskId });
  assert.equal(final.status, "failed");
  assert.equal(final.error.code, "AGENT_FAILED");
  assert.equal(final.partial.pushed, true);
  assert.equal(final.partial.reason, "GH_FAILED");
  assert.ok(commands.some((c) => c[1] === "push"));
});

test("pushPartial: Codex uncertain cleanup refuses to push partial work via failFromJob", async () => {
  const broker = {
    harness: "codex",
    async delegate() { return { jobId: "job-codex-uncertain" }; },
    async result() {
      return { complete: false, taskComplete: true, status: "failed", cleanup: { status: "uncertain", message: "Codex process group termination could not be confirmed before deadline" }, error: { code: "RUNTIME_UNAVAILABLE", message: "write EPIPE" } };
    },
    async cancel() { return {}; },
  };
  const { runner, commands } = shedFixture(undefined, { broker });
  await runner.init();
  const started = await runner.runTask({ ...BUILD_RUN, harness: "codex" }, BUILDER, { pushPartial: true });
  await settleTask(runner, started.taskId);
  const final = await runner.status({ taskId: started.taskId });
  assert.equal(final.status, "failed");
  assert.equal(final.error.code, "RUNTIME_UNAVAILABLE");
  assert.deepEqual(final.partial, { pushed: false, reason: "AGENT_CLEANUP_NOT_CONFIRMED" });
  assert.ok(!commands.some((c) => c[1] === "push" || c[0] === "gh"));
});

test("onComplete still fires once when recording the final state fails", async () => {
  const ends = [];
  const { runner, broker } = shedFixture(undefined, {
    runnerOptions: {
      log: async (record) => {
        if (record.event === "pr_opened") throw new Error("disk full");
      },
    },
  });
  await runner.init();
  const started = await runner.runTask(BUILD_RUN, BUILDER, { onComplete: (task) => ends.push(task.status) });
  broker.finish();
  await settleTask(runner, started.taskId);
  assert.deepEqual(ends, ["pr_opened"]);
  assert.equal((await runner.status({})).status, "idle");
});

test("expectedHeadSha (runopt-013): a branch still at that commit runs as before; a moved branch starts nothing (HEAD_MOVED before delegating)", async () => {
  const ok = shedFixture();
  await ok.runner.init();
  const started = await ok.runner.runTask({ ...BUILD_RUN, headBranch: "builder/shed-x" }, BUILDER, { expectedHeadSha: START });
  ok.broker.finish();
  await settleTask(ok.runner, started.taskId);
  assert.equal((await ok.runner.status({ taskId: started.taskId })).status, "pushed");
  assert.equal((await ok.runner.load(started.taskId)).expectedHeadSha, START);

  const ends = [];
  const moved = shedFixture();
  await moved.runner.init();
  const refused = await moved.runner.runTask({ ...BUILD_RUN, headBranch: "builder/shed-x" }, BUILDER, { expectedHeadSha: HEAD, onComplete: (task) => ends.push(task) });
  await settleTask(moved.runner, refused.taskId);
  const final = await moved.runner.status({ taskId: refused.taskId });
  assert.equal(final.status, "failed");
  assert.equal(final.error.code, "HEAD_MOVED");
  assert.match(final.error.message, new RegExp(`builder/shed-x is at ${START}, not the expected ${HEAD}; nothing was started`));
  assert.equal(final.startSha, START);
  assert.deepEqual(ends.map((t) => t.error?.code), ["HEAD_MOVED"]);
  assert.ok(!moved.broker.calls.some((c) => c.name === "delegate"), "never delegated");
  assert.ok(!moved.commands.some((c) => c[1] === "worktree" && c[2] === "add"));
  assert.ok(!moved.commands.some((c) => c[1] === "push"));
  assert.equal((await moved.runner.status({})).status, "idle");
});

test("expectedHeadSha: with a checkout slower than the session wait, runTask returns pending and the moved branch still never reaches the agent", async () => {
  const ends = [];
  const moved = shedFixture(undefined, { runnerOptions: { sessionWaitMs: 20 } });
  const run = moved.runner.run;
  moved.runner.run = async (command, args, options) => {
    if (args[0] === "fetch") await new Promise((resolve) => setTimeout(resolve, 150));
    return run(command, args, options);
  };
  await moved.runner.init();
  const started = await moved.runner.runTask({ ...BUILD_RUN, headBranch: "builder/shed-x" }, BUILDER, { expectedHeadSha: HEAD, onComplete: (task) => ends.push(task) });
  assert.equal(started.sessionPending, true);
  assert.notEqual(started.status, "failed", "returned before the checkout");
  await settleTask(moved.runner, started.taskId);
  assert.deepEqual(ends.map((t) => t.error?.code), ["HEAD_MOVED"]);
  assert.ok(!moved.broker.calls.some((c) => c.name === "delegate"), "never delegated");
  assert.ok(!moved.commands.some((c) => c[1] === "push"));
});

test("cancel stops the agent even when recording the request fails", async () => {
  const logs = [];
  const { runner, broker } = shedFixture(undefined, { runnerOptions: { log: async (record) => logs.push(record) } });
  await runner.init();
  const started = await runner.runTask(BUILD_RUN, BUILDER);
  const record = runner.record.bind(runner);
  runner.record = async (task, event, details) => {
    if (event === "cancel_requested") throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    return record(task, event, details);
  };
  const cancelled = await runner.cancel({ taskId: started.taskId });
  assert.equal(cancelled.cancellationRequested, true);
  assert.ok(broker.calls.some((c) => c.name === "cancel"), "the broker was told to stop");
  assert.ok(logs.some((l) => l.event === "cancel_record_failed"));
  await settleTask(runner, started.taskId);
  assert.equal((await runner.status({ taskId: started.taskId })).status, "cancelled");
});

test("cancel reports a broker that could not stop the agent, and the task still ends cancelled with nothing pushed", async () => {
  const { runner, broker, commands } = shedFixture();
  await runner.init();
  const started = await runner.runTask(BUILD_RUN, BUILDER);
  const brokerCancel = broker.cancel;
  broker.cancel = async () => { throw Object.assign(new Error("could not save the cancel record"), { code: "STATE_WRITE_FAILED" }); };
  const cancelled = await runner.cancel({ taskId: started.taskId });
  assert.equal(cancelled.cancellationRequested, true);
  assert.equal(cancelled.agentStopped, false);
  assert.equal(cancelled.stopError.code, "STATE_WRITE_FAILED");
  // Asked again, the broker stops it.
  broker.cancel = brokerCancel;
  const again = await runner.cancel({ taskId: started.taskId });
  assert.equal(again.agentStopped, undefined);
  await settleTask(runner, started.taskId);
  assert.equal((await runner.status({ taskId: started.taskId })).status, "cancelled");
  assert.ok(!commands.some((c) => c[1] === "push"));
});

test("a cancel that lands while a task is finishing keeps its final status, on the record and in onComplete", async () => {
  const ends = [];
  const { runner, broker } = shedFixture();
  const run = runner.run;
  let cancelled;
  // Cancel while finish() removes the worktree: the final status is set, and
  // shown as finishing until the slot is free.
  runner.run = async (command, args, options) => {
    if (args[0] === "worktree" && args[1] === "remove" && !cancelled) cancelled = await runner.cancel({ taskId: started.taskId });
    return run(command, args, options);
  };
  await runner.init();
  const started = await runner.runTask(BUILD_RUN, BUILDER, { onComplete: (task) => ends.push(task.status) });
  broker.finish();
  await settleTask(runner, started.taskId);
  assert.equal(cancelled.cancellationRequested, false);
  assert.equal(cancelled.status, "finishing");
  assert.deepEqual(ends, ["pr_opened"]);
  assert.equal((await runner.load(started.taskId)).status, "pr_opened");
  assert.ok(!broker.calls.some((c) => c.name === "cancel"));
});

test("githubToken: a token failure at the branch lookup is reported as such, not as a moved branch", async () => {
  let asked = 0;
  const { runner, broker, commands } = shedFixture();
  await runner.init();
  // Calls: ls-remote --symref (default-branch check), fetch, then the push's ls-remote.
  const started = await runner.runTask({ ...BUILD_RUN, headBranch: "builder/shed-x" }, BUILDER, {
    githubToken: async () => {
      asked += 1;
      if (asked >= 3) throw new Error("App installation suspended");
      return "test-installation-token-0123456789";
    },
  });
  broker.finish();
  await settleTask(runner, started.taskId);
  const final = await runner.status({ taskId: started.taskId });
  assert.equal(final.status, "failed");
  assert.equal(final.error.code, "GITHUB_TOKEN_UNAVAILABLE");
  assert.match(final.error.message, /App installation suspended/);
  assert.ok(!commands.some((c) => c[1] === "push"));
});

test("onComplete: a throwing callback with a synchronous or throwing logger still leaves the task as it ended", async () => {
  const throwsOnCallbackLine = (record) => { if (record.event === "on_complete_failed") throw new Error("log down"); };
  for (const log of [() => {}, throwsOnCallbackLine]) {
    const { runner, broker } = shedFixture(undefined, { runnerOptions: { log } });
    await runner.init();
    const started = await runner.runTask(BUILD_RUN, BUILDER, { onComplete: () => { throw new Error("comment failed"); } });
    broker.finish();
    await settleTask(runner, started.taskId);
    assert.equal((await runner.status({ taskId: started.taskId })).status, "pr_opened");
  }
});

test("githubToken: a token error whose message says 'rejected' is not read as a moved branch at the push", async () => {
  let asked = 0;
  const { runner, broker, commands } = shedFixture();
  await runner.init();
  // Calls: ls-remote --symref, fetch, the push's ls-remote, then the push itself.
  const started = await runner.runTask({ ...BUILD_RUN, headBranch: "builder/shed-x" }, BUILDER, {
    githubToken: async () => {
      asked += 1;
      if (asked >= 4) throw new Error("App installation token request rejected");
      return "test-installation-token-0123456789";
    },
  });
  broker.finish();
  await settleTask(runner, started.taskId);
  const final = await runner.status({ taskId: started.taskId });
  assert.equal(final.error.code, "GITHUB_TOKEN_UNAVAILABLE");
  assert.ok(!commands.some((c) => c[1] === "push"));
});

test("the agent's whole prompt, with the notes a task adds, must fit before a slot is taken", async () => {
  const env = { MUSE_COAUTHOR: TEST_MUSE_COAUTHOR };
  const probe = fakeBroker();
  const fixture = shedFixture(undefined, { brokers: { antigravity: fakeBroker(), muse: probe }, env });
  await fixture.runner.init();
  const muse = { ...BUILD_RUN, harness: "muse", model: "claude-sonnet-4-6" };
  const options = { refuseWorkflows: true };
  // Measure the prompt's overhead with a one-character task.
  const first = await fixture.runner.runTask({ ...muse, task: "x" }, BUILDER, options);
  const overhead = probe.calls.find((c) => c.name === "delegate").input.prompt.length - 1;
  await fixture.runner.cancel({ taskId: first.taskId });
  await settleTask(fixture.runner, first.taskId);

  const commandsBefore = fixture.commands.length;
  await assert.rejects(
    fixture.runner.runTask({ ...muse, task: "x".repeat(MAX_PROMPT_CHARS - overhead + 1) }, BUILDER, options),
    { code: "TASK_INVALID", message: /prompt would be 20001 characters/ },
  );
  assert.equal(fixture.commands.length, commandsBefore, "nothing started");
  assert.equal((await fixture.runner.status({})).status, "idle");

  // Exactly at the limit is accepted (the same text without the option is shorter still).
  const fits = await fixture.runner.runTask({ ...muse, task: "x".repeat(MAX_PROMPT_CHARS - overhead) }, BUILDER, options);
  assert.notEqual(fits.status, undefined);
  assert.ok(fits.taskId);
});

test("pushPartial without a token: a cancel during delivery's branch lookup stops the push and the task ends cancelled", async () => {
  let fixture;
  fixture = shedFixture({ jobStatus: "failed" }, {
    runnerOptions: {
      // Cancel lands while the "pushing" record is written, after delivery's last check.
      log: async (record) => {
        if (record.event === "pushing") await fixture.runner.cancel({ taskId: record.taskId });
      },
    },
  });
  await fixture.runner.init();
  const started = await fixture.runner.runTask({ ...BUILD_RUN, headBranch: "builder/shed-x" }, BUILDER, { pushPartial: true });
  fixture.broker.finish();
  await settleTask(fixture.runner, started.taskId);
  const final = await fixture.runner.status({ taskId: started.taskId });
  assert.equal(final.status, "cancelled");
  assert.ok(!fixture.commands.some((c) => c[1] === "push"));
  assert.ok(fixture.commands.some((c) => c[1] === "update-ref" && c[2] === `refs/shed/keep/${started.taskId}`), "the work stays on the shed");
});

test("Tailnet Serve mode: port-pinned Host allowlist, Bearer caller/viewer auth, session isolation, and deploy-service probeShed", async () => {
  const sha256Hex = (value) => createHash("sha256").update(value, "utf8").digest("hex");
  const tokenA = "tailnet-caller-token-alpha-0123456789";
  const tokenB = "tailnet-caller-token-bravo-9876543210";
  const viewerToken = "tailnet-viewer-token-owner-abcdef0123";
  const shedEnv = {
    SAARIUS_ACP_HTTP_PORT: "0",
    SAARIUS_ACP_HTTP_PUBLIC_HOST: "worker-1.example.ts.net:8765",
    SAARIUS_ACP_SESSION_BASE_URL: "https://worker-1.example.ts.net:8765",
    SAARIUS_ACP_TAILNET_CALLERS: `${sha256Hex(tokenA)}=acp-runner,${sha256Hex(tokenB)}=grokbot-ai-shed-connector`,
    SAARIUS_ACP_TAILNET_VIEWERS: `${sha256Hex(viewerToken)}=maintainer`,
    SAARIUS_ACP_CALLER_DEFAULT_HARNESS: "acp-runner=antigravity,grokbot-ai-shed-connector=antigravity",
  };
  const { runner, broker } = shedFixture(undefined, { env: shedEnv });
  await runner.init();
  const host = await startRemoteShedHost({
    env: shedEnv,
    bridge: "antigravity-acp",
    authenticate: createRemoteAuthenticator({
      env: shedEnv,
      fetchJwks: async () => {
        throw new Error("Cloudflare JWKS must never be queried in Tailnet-only mode");
      },
    }),
    viewerAuthenticate: createViewerAuthenticator({ env: shedEnv }),
    viewSession: (sessionId) => runner.viewSession(sessionId),
    createServer: (caller) => createShedMcpServer(runner, caller),
    log: () => {},
  });
  try {
    // 1. deploy-service.mjs probeShed passes on loopback without Cloudflare Access.
    const probes = await probeShed({ host: "127.0.0.1", port: host.port });
    assert.equal(probes.card.ok, true);
    assert.equal(probes.viewer.ok, true);
    assert.equal(probes.mcp.ok, true);

    const rawPost = (hostHeader, extraHeaders = {}, pathname = "/mcp") => new Promise((resolve, reject) => {
      const init = {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
      };
      const req = request(
        {
          host: "127.0.0.1",
          port: host.port,
          path: pathname,
          method: "POST",
          headers: {
            host: hostHeader,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...extraHeaders,
          },
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => { body += chunk; });
          res.on("end", () => resolve({ status: res.statusCode, body }));
        },
      );
      req.once("error", reject);
      req.end(JSON.stringify(init));
    });

    // 2. Port-pinned public host admits worker-1.example.ts.net:8765 and rejects omitted or wrong ports.
    assert.equal((await rawPost("worker-1.example.ts.net", { authorization: `Bearer ${tokenA}` })).status, 403);
    assert.equal((await rawPost("worker-1.example.ts.net:443", { authorization: `Bearer ${tokenA}` })).status, 403);
    assert.equal((await rawPost("worker-1.example.ts.net:18789", { authorization: `Bearer ${tokenA}` })).status, 403);
    assert.equal((await rawPost("worker-1.example.ts.net:8765", { authorization: `Bearer ${tokenA}` })).status, 200);

    // 3. Spoofed Tailscale-User-Login headers on loopback without Bearer are rejected.
    assert.equal(
      (await rawPost("worker-1.example.ts.net:8765", { "tailscale-user-login": "maintainer@example.com" })).status,
      401,
    );
    // Viewer token cannot call /mcp.
    assert.equal(
      (await rawPost("worker-1.example.ts.net:8765", { authorization: `Bearer ${viewerToken}` })).status,
      401,
    );

    // 4. Full MCP session for Caller A + cross-caller session isolation against Caller B.
    const url = new URL(`http://127.0.0.1:${host.port}/mcp`);
    const transportA = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { authorization: `Bearer ${tokenA}` } },
    });
    const clientA = new Client({ name: "acp-runner", version: "0" });
    await clientA.connect(transportA);

    const hijackAttempt = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${tokenB}`,
        "mcp-session-id": transportA.sessionId,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    assert.equal(hijackAttempt.status, 403);
    assert.match(await hijackAttempt.text(), /session belongs to another caller/);

    // 5. Run a task over Tailnet MCP and verify session_url + Tailnet viewer auth & browser cookie flow on /s/<uuid>.
    const runRes = await clientA.callTool({ name: "shed_task_run", arguments: RUN });
    const started = JSON.parse(runRes.content[0].text);
    assert.equal(started.status, "running");
    assert.equal(started.session_url, "https://worker-1.example.ts.net:8765/s/11111111-2222-3333-4444-555555555555");

    const sessionPath = "/s/11111111-2222-3333-4444-555555555555";
    const viewerBase = `http://127.0.0.1:${host.port}`;
    assert.equal((await fetch(`${viewerBase}${sessionPath}`, { headers: { "tailscale-user-login": "maintainer@example.com" } })).status, 401);
    assert.equal((await fetch(`${viewerBase}${sessionPath}`, { headers: { authorization: `Bearer ${tokenA}` } })).status, 401);

    // Browser GET with Accept: text/html gets 401 sign-in HTML form.
    const browserPrompt = await fetch(`${viewerBase}${sessionPath}`, {
      headers: { accept: "text/html,application/xhtml+xml" },
    });
    assert.equal(browserPrompt.status, 401);
    assert.match(browserPrompt.headers.get("content-type") ?? "", /text\/html/);
    assert.match(await browserPrompt.text(), /action="\/s\/auth"/);

    // CSRF and open-redirect checks on POST /s/auth.
    const csrfAttempt = await fetch(`${viewerBase}/s/auth`, {
      method: "POST",
      headers: {
        origin: "https://evil.example",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ token: viewerToken, next: sessionPath }),
      redirect: "manual",
    });
    assert.equal(csrfAttempt.status, 403);

    const openRedirectAttempt = await fetch(`${viewerBase}/s/auth`, {
      method: "POST",
      headers: {
        origin: viewerBase,
        "sec-fetch-site": "same-origin",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ token: viewerToken, next: "https://evil.example/steal" }),
      redirect: "manual",
    });
    assert.equal(openRedirectAttempt.status, 400);

    const wrongScopeForm = await fetch(`${viewerBase}/s/auth`, {
      method: "POST",
      headers: {
        origin: viewerBase,
        "sec-fetch-site": "same-origin",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ token: tokenA, next: sessionPath }),
      redirect: "manual",
    });
    assert.equal(wrongScopeForm.status, 401);

    // Valid browser sign-in over public Tailnet host sets Secure HttpOnly SameSite=Strict /s cookie and redirects 303.
    const signInRes = await new Promise((resolve, reject) => {
      const formBody = new URLSearchParams({ token: viewerToken, next: sessionPath }).toString();
      const req = request(
        {
          host: "127.0.0.1",
          port: host.port,
          path: "/s/auth",
          method: "POST",
          headers: {
            host: "worker-1.example.ts.net:8765",
            origin: "https://worker-1.example.ts.net:8765",
            "sec-fetch-site": "same-origin",
            "x-forwarded-proto": "https",
            "content-type": "application/x-www-form-urlencoded",
            "content-length": Buffer.byteLength(formBody),
          },
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => { body += chunk; });
          res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
        },
      );
      req.once("error", reject);
      req.end(formBody);
    });
    assert.equal(signInRes.status, 303);
    assert.equal(signInRes.headers.location, sessionPath);
    const setCookie = Array.isArray(signInRes.headers["set-cookie"]) ? signInRes.headers["set-cookie"][0] : signInRes.headers["set-cookie"];
    assert.match(setCookie ?? "", /^shed_viewer=[^;]+; Path=\/s; Max-Age=43200; HttpOnly; SameSite=Strict; Secure$/);
    const cookiePair = setCookie.split(";")[0];

    // Browser cookie works for live HTML + .json polling without Authorization header, and is rejected on /mcp.
    const liveHtml = await fetch(`${viewerBase}${sessionPath}`, {
      headers: { accept: "text/html", cookie: cookiePair },
    });
    assert.equal(liveHtml.status, 200);
    const liveHtmlBody = await liveHtml.text();
    assert.match(liveHtmlBody, /r\.status===401/);

    const liveJson = await fetch(`${viewerBase}${sessionPath}.json`, {
      headers: { cookie: cookiePair },
    });
    assert.equal(liveJson.status, 200);
    assert.equal((await liveJson.json()).live, true);

    assert.equal((await rawPost("worker-1.example.ts.net:8765", { cookie: cookiePair })).status, 401);

    broker.finish();
    await settleTask(runner, started.taskId);

    const viewerJson = await fetch(`${viewerBase}${sessionPath}.json`, { headers: { authorization: `Bearer ${viewerToken}` } });
    assert.equal(viewerJson.status, 200);
    const parsedView = await viewerJson.json();
    assert.equal(parsedView.task.taskId, started.taskId);

    // Reusing the same client id with a new label cannot inherit session tools.
    shedEnv.SAARIUS_ACP_TAILNET_CALLERS = `${sha256Hex(tokenA)}=ordinary,${sha256Hex(tokenB)}=grokbot-ai-shed-connector`;
    const reassigned = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${tokenA}`,
        "mcp-session-id": transportA.sessionId,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "shed_task_run", arguments: RUN } }),
    });
    assert.equal(reassigned.status, 403);

    // 6. Live revocation: removing Caller A and the viewer digest revokes open MCP sessions and browser cookies immediately.
    shedEnv.SAARIUS_ACP_TAILNET_CALLERS = `${sha256Hex(tokenB)}=grokbot-ai-shed-connector`;
    const revokedMcp = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${tokenA}`,
        "mcp-session-id": transportA.sessionId,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "shed_task_run", arguments: RUN } }),
    });
    assert.equal(revokedMcp.status, 401);

    shedEnv.SAARIUS_ACP_TAILNET_VIEWERS = "";
    const revokedCookieHtml = await fetch(`${viewerBase}${sessionPath}`, {
      headers: { accept: "text/html", cookie: cookiePair },
    });
    assert.equal(revokedCookieHtml.status, 401);
    assert.match(revokedCookieHtml.headers.get("set-cookie") ?? "", /Max-Age=0/);

    await clientA.close().catch(() => {});
  } finally {
    await host.close();
  }
});

test("POST /grokbot/receipts enforces 3-way scope isolation, Host pinning, HTTP/schema bounds, 0600 JSONL persistence, and safe symlink refusal", async () => {
  const sha256Hex = (value) => createHash("sha256").update(value, "utf8").digest("hex");
  const mcpToken = "tailnet-caller-token-mcp-0123456789ab";
  const viewerToken = "tailnet-viewer-token-view-abcdef012345";
  const receiptToken = "tailnet-receipt-token-grokbot-99887766";
  const secretInline = `ghp_${"Z9y8".repeat(9)}`;

  const { runner, reposRoot } = await shedFixture();
  const shedEnv = {
    SAARIUS_ACP_HTTP_PORT: "0",
    SAARIUS_ACP_HTTP_PUBLIC_HOST: "worker-1.example.ts.net:8765",
    SAARIUS_ACP_SESSION_BASE_URL: "https://worker-1.example.ts.net:8765",
    SAARIUS_ACP_REMOTE_REPOS_ROOT: reposRoot,
    SAARIUS_ACP_TAILNET_CALLERS: `${sha256Hex(mcpToken)}=grokbot-ai-shed-connector`,
    SAARIUS_ACP_TAILNET_VIEWERS: `${sha256Hex(viewerToken)}=owner-viewer`,
    SAARIUS_ACP_TAILNET_GROKBOT_RECEIPTS: `${sha256Hex(receiptToken)}=grokbot-infra-keeper`,
  };

  // 1. /grokbot and /grokbot/* are reserved against custom routes.
  for (const reserved of ["/grokbot", "/grokbot/", GROKBOT_RECEIPTS_PATH, "/grokbot/custom"]) {
    await assert.rejects(
      startRemoteShedHost({
        env: shedEnv,
        authenticate: createRemoteAuthenticator({ env: shedEnv }),
        routes: { [reserved]: async () => ({ status: 200, body: {} }) },
        createServer: (caller) => createShedMcpServer(runner, caller),
      }),
      { code: "HTTP_ROUTE_INVALID" },
    );
  }

  // 2. Unconfigured receipt auth answers 404 JSON across all HTTP methods.
  const disabledEnv = { ...shedEnv, SAARIUS_ACP_TAILNET_GROKBOT_RECEIPTS: "" };
  const disabledHost = await startRemoteShedHost({
    env: disabledEnv,
    authenticate: createRemoteAuthenticator({ env: disabledEnv }),
    grokbotReceiptAuthenticate: createGrokbotReceiptAuthenticator({ env: disabledEnv }),
    createServer: (caller) => createShedMcpServer(runner, caller),
    log: () => {},
  });
  try {
    for (const method of ["GET", "POST", "DELETE"]) {
      const res = await fetch(`http://127.0.0.1:${disabledHost.port}${GROKBOT_RECEIPTS_PATH}`, {
        method,
        headers: {
          authorization: `Bearer ${receiptToken}`,
          ...(method === "POST" ? { "content-type": "application/json" } : {}),
        },
        ...(method === "POST" ? { body: JSON.stringify({ bot: "b", routine: "r", status: "ok", summary: "s" }) } : {}),
      });
      assert.equal(res.status, 404, method);
      const body = await res.json();
      assert.equal(body.ok, false);
    }
  } finally {
    await disabledHost.close();
  }

  // 3. Configured receipt endpoint: full HTTP, Host, scope, schema, and filesystem checks.
  const hostLogs = [];
  const receiptStore = createGrokbotReceiptStore({ env: shedEnv });
  const viewerAuthenticate = createViewerAuthenticator({ env: shedEnv });
  const host = await startRemoteShedHost({
    env: shedEnv,
    bridge: "antigravity-acp",
    authenticate: createRemoteAuthenticator({ env: shedEnv }),
    viewerAuthenticate,
    viewSession: (id) => runner.viewSession(id),
    grokbotReceiptAuthenticate: createGrokbotReceiptAuthenticator({ env: shedEnv }),
    grokbotReceiptStore: receiptStore,
    createServer: (caller) => createShedMcpServer(runner, caller),
    log: (line) => hostLogs.push(line),
  });

  const rawRequest = ({ method = "POST", urlPath = GROKBOT_RECEIPTS_PATH, hostHeader = "worker-1.example.ts.net:8765", headers = {}, body, chunked = false }) =>
    new Promise((resolve, reject) => {
      const outgoingHeaders = { host: hostHeader, ...headers };
      if (body !== undefined && !chunked && outgoingHeaders["content-length"] === undefined) {
        outgoingHeaders["content-length"] = Buffer.byteLength(body);
      }
      const req = request(
        { host: "127.0.0.1", port: host.port, path: urlPath, method, headers: outgoingHeaders },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          }));
        },
      );
      req.once("error", reject);
      if (chunked && body !== undefined) {
        const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
        req.write(buf.subarray(0, 1024));
        req.end(buf.subarray(1024));
      } else {
        req.end(body);
      }
    });

  const validPayload = {
    bot: "grokbot-infra-keeper",
    routine: "infra.watchdog",
    status: "warn",
    summary: `Disk check warning with ${secretInline}`,
    run_id: "run-20261107-01",
    observed_at: "2026-11-07T17:05:00Z",
    host: "grokbot-vm",
    target_repo: "example-org/ai-shed",
    pr_number: 82,
    head_sha: "AE7AF684A7F6A8D4E989633B1BECFB314B2FE47A",
    metrics: { free_gb: 42.5, healthy: true, detail: `Bearer ${receiptToken}` },
    untrusted_content: false,
  };

  try {
    // Host port-pinning first on all requests.
    for (const badHost of ["worker-1.example.ts.net", "worker-1.example.ts.net:443", "evil.example:8765"]) {
      const res = await rawRequest({
        hostHeader: badHost,
        headers: { authorization: `Bearer ${receiptToken}`, "content-type": "application/json" },
        body: JSON.stringify(validPayload),
      });
      assert.equal(res.status, 403, badHost);
    }

    // Subpaths, encoded paths, and traversal stay 404 JSON.
    for (const badPath of ["/grokbot", "/grokbot/", "/grokbot/other", "/grokbot/%72eceipts", "/grokbot/receipts/.."]) {
      const res = await rawRequest({
        urlPath: badPath,
        headers: { authorization: `Bearer ${receiptToken}`, "content-type": "application/json" },
        body: JSON.stringify(validPayload),
      });
      assert.equal(res.status, 404, badPath);
    }

    // Query strings rejected with 400 (including bare ? and ?x=..).
    for (const queryPath of ["/grokbot/receipts?foo=1", "/grokbot/receipts?", "/grokbot/receipts?x=.."]) {
      const res = await rawRequest({
        urlPath: queryPath,
        headers: { authorization: `Bearer ${receiptToken}`, "content-type": "application/json" },
        body: JSON.stringify(validPayload),
      });
      assert.equal(res.status, 400, queryPath);
    }

    // Non-POST methods rejected with 405 + Allow: POST.
    for (const method of ["GET", "PUT", "DELETE", "HEAD"]) {
      const res = await rawRequest({ method, headers: { authorization: `Bearer ${receiptToken}` } });
      assert.equal(res.status, 405, method);
      assert.equal(res.headers.allow, "POST");
    }

    // Cross-scope isolation: missing/unknown/MCP/viewer tokens and viewer cookies get 401 on /grokbot/receipts,
    // and receipt token gets 401 on /mcp and /s/.
    const signedViewer = await viewerAuthenticate.browserSignIn(viewerToken);
    for (const authHeaders of [
      {},
      { "tailscale-user-login": "owner@example.com" },
      { authorization: "Bearer unknown-token-value-0000000000" },
      { authorization: `Bearer ${mcpToken}` },
      { authorization: `Bearer ${viewerToken}` },
      { cookie: `${signedViewer.cookieName}=${signedViewer.cookieValue}` },
    ]) {
      const res = await rawRequest({
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify(validPayload),
      });
      assert.equal(res.status, 401);
    }

    const mcpWithReceiptToken = await rawRequest({
      urlPath: "/mcp",
      headers: {
        authorization: `Bearer ${receiptToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    assert.equal(mcpWithReceiptToken.status, 401);

    const viewerWithReceiptToken = await rawRequest({
      method: "GET",
      urlPath: "/s/11111111-2222-3333-4444-555555555555",
      headers: { authorization: `Bearer ${receiptToken}` },
    });
    assert.equal(viewerWithReceiptToken.status, 401);

    // Content-Type enforcement -> 415.
    for (const badType of [{}, { "content-type": "text/plain" }, { "content-type": "application/json; charset=latin1" }]) {
      const res = await rawRequest({
        headers: { authorization: `Bearer ${receiptToken}`, ...badType },
        body: JSON.stringify(validPayload),
      });
      assert.equal(res.status, 415);
    }

    // Payload size cap -> 413 (both Content-Length and chunked stream).
    const oversized = JSON.stringify({
      bot: "grokbot-vm",
      routine: "huge",
      status: "ok",
      summary: "x".repeat(MAX_GROKBOT_RECEIPT_BYTES + 128),
    });
    assert.equal(
      (await rawRequest({
        headers: { authorization: `Bearer ${receiptToken}`, "content-type": "application/json" },
        body: oversized,
      })).status,
      413,
    );
    assert.equal(
      (await rawRequest({
        headers: { authorization: `Bearer ${receiptToken}`, "content-type": "application/json" },
        body: oversized,
        chunked: true,
      })).status,
      413,
    );

    // Mid-stream chunked upload crossing 16 KiB before req.end() still receives full 413 JSON response cleanly (no ECONNRESET).
    const midStream413 = await new Promise((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port: host.port,
          path: GROKBOT_RECEIPTS_PATH,
          method: "POST",
          headers: {
            host: "worker-1.example.ts.net:8765",
            authorization: `Bearer ${receiptToken}`,
            "content-type": "application/json",
            "transfer-encoding": "chunked",
          },
        },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => {
            req.destroy();
            resolve({
              status: res.statusCode,
              headers: res.headers,
              text: Buffer.concat(chunks).toString("utf8"),
            });
          });
        },
      );
      req.once("error", reject);
      req.write(`{"bot":"grokbot-vm","routine":"stream","status":"ok","summary":"${"a".repeat(10_000)}`);
      setTimeout(() => {
        if (!req.destroyed) {
          req.write(`${"b".repeat(10_000)}"}`);
        }
      }, 15);
    });
    assert.equal(midStream413.status, 413);
    assert.equal(JSON.parse(midStream413.text)?.error?.code, "PAYLOAD_TOO_LARGE");

    // Malformed JSON, invalid UTF-8, and unknown top-level key -> 400.
    assert.equal(
      (await rawRequest({
        headers: { authorization: `Bearer ${receiptToken}`, "content-type": "application/json" },
        body: "{not-json",
      })).status,
      400,
    );
    assert.equal(
      (await rawRequest({
        headers: { authorization: `Bearer ${receiptToken}`, "content-type": "application/json" },
        body: Buffer.from([0x7b, 0xff, 0xfe, 0x7d]),
      })).status,
      400,
    );
    assert.equal(
      (await rawRequest({
        headers: { authorization: `Bearer ${receiptToken}`, "content-type": "application/json" },
        body: JSON.stringify({ ...validPayload, unexpected: true }),
      })).status,
      400,
    );

    // Valid receipt -> 201 + no-store + 0600 JSONL line with redactSensitive applied.
    const created = await rawRequest({
      headers: {
        authorization: `Bearer ${receiptToken}`,
        "content-type": 'Application/JSON; charset="utf-8"',
      },
      body: JSON.stringify(validPayload),
    });
    assert.equal(created.status, 201);
    assert.match(created.headers["cache-control"] ?? "", /no-store/);
    const createdBody = JSON.parse(created.text);
    assert.equal(createdBody.ok, true);
    assert.equal(createdBody.schema, GROKBOT_RECEIPT_SCHEMA);
    assert.equal(createdBody.caller, "grokbot-infra-keeper");
    assert.match(createdBody.receipt_id, /^[0-9a-f-]{36}$/);
    assert.ok(!Number.isNaN(Date.parse(createdBody.received_at)));

    const expectedFile = path.join(reposRoot, ".ai-shed", "grokbot-receipts.jsonl");
    assert.equal(receiptStore.filePath, expectedFile);
    assert.equal(lstatSync(expectedFile).mode & 0o777, 0o600);
    const persisted = JSON.parse(readFileSync(expectedFile, "utf8").trim());
    assert.equal(persisted.receipt_id, createdBody.receipt_id);
    assert.equal(persisted.caller, "grokbot-infra-keeper");
    assert.equal(persisted.head_sha, "ae7af684a7f6a8d4e989633b1becfb314b2fe47a");
    assert.ok(!JSON.stringify(persisted).includes(secretInline));
    assert.ok(!JSON.stringify(persisted).includes(receiptToken));

    // Replacing the JSONL file with a symlink fails closed with 500 without leaking host paths.
    unlinkSync(expectedFile);
    const outsideTarget = path.join(reposRoot, "outside.txt");
    writeFileSync(outsideTarget, "", { mode: 0o600 });
    symlinkSync(outsideTarget, expectedFile);

    const symlinkAttempt = await rawRequest({
      headers: { authorization: `Bearer ${receiptToken}`, "content-type": "application/json" },
      body: JSON.stringify(validPayload),
    });
    assert.equal(symlinkAttempt.status, 500);
    assert.ok(!symlinkAttempt.text.includes(reposRoot));
    assert.ok(!hostLogs.join("\n").includes(reposRoot));
    assert.equal(readFileSync(outsideTarget, "utf8"), "");
    unlinkSync(expectedFile);

    // Mid-upload live revocation and scope/label reassignment reject at deferred append (401) with zero file writes.
    const transientToken = "grokbot-transient-receipt-secret-77777777";
    const transientDigest = sha256Hex(transientToken);
    const mcpDigestHex = sha256Hex(mcpToken);
    const receiptDigestHex = sha256Hex(receiptToken);
    for (const mutateDuringUpload of [
      () => {
        shedEnv.SAARIUS_ACP_TAILNET_GROKBOT_RECEIPTS = `${receiptDigestHex}=grokbot-infra-keeper`;
      },
      () => {
        shedEnv.SAARIUS_ACP_TAILNET_CALLERS = `${mcpDigestHex}=grokbot-ai-shed-connector,${transientDigest}=promoted-caller`;
        shedEnv.SAARIUS_ACP_TAILNET_GROKBOT_RECEIPTS = `${receiptDigestHex}=grokbot-infra-keeper`;
      },
      () => {
        shedEnv.SAARIUS_ACP_TAILNET_CALLERS = `${mcpDigestHex}=grokbot-ai-shed-connector`;
        shedEnv.SAARIUS_ACP_TAILNET_GROKBOT_RECEIPTS = `${receiptDigestHex}=grokbot-infra-keeper,${transientDigest}=reassigned-bot`;
      },
    ]) {
      shedEnv.SAARIUS_ACP_TAILNET_CALLERS = `${mcpDigestHex}=grokbot-ai-shed-connector`;
      shedEnv.SAARIUS_ACP_TAILNET_GROKBOT_RECEIPTS = `${receiptDigestHex}=grokbot-infra-keeper,${transientDigest}=grokbot-transient`;
      const deferredRes = await new Promise((resolve, reject) => {
        const req = request(
          {
            host: "127.0.0.1",
            port: host.port,
            path: GROKBOT_RECEIPTS_PATH,
            method: "POST",
            headers: {
              host: "worker-1.example.ts.net:8765",
              authorization: `Bearer ${transientToken}`,
              "content-type": "application/json",
              "transfer-encoding": "chunked",
            },
          },
          (res) => {
            const chunks = [];
            res.on("data", (chunk) => chunks.push(chunk));
            res.on("end", () => resolve({
              status: res.statusCode,
              text: Buffer.concat(chunks).toString("utf8"),
            }));
          },
        );
        req.once("error", reject);
        req.write('{"bot":"grokbot-vm","routine":"deferred",');
        setTimeout(() => {
          mutateDuringUpload();
          req.end('"status":"ok","summary":"late chunk"}');
        }, 20);
      });
      assert.equal(deferredRes.status, 401);
      assert.equal(JSON.parse(deferredRes.text)?.error?.code, "ACCESS_DENIED");
      assert.throws(() => lstatSync(expectedFile), { code: "ENOENT" });
    }
  } finally {
    await host.close();
  }
});

async function realCodexTamperFixture(tamperMode) {
  const reposRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "shed-real-root-")));
  const upstream = realpathSync(mkdtempSync(path.join(tmpdir(), "shed-upstream-")));
  const gitCmd = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  gitCmd(["init", "-q", "-b", "main", upstream], path.dirname(upstream));
  writeFileSync(path.join(upstream, "README.md"), "hello\n");
  gitCmd(["add", "README.md"], upstream);
  gitCmd(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init"], upstream);
  mkdirSync(path.join(reposRoot, "example-org"), { recursive: true });
  const repoDir = path.join(reposRoot, "example-org", "site");
  gitCmd(["clone", "-q", upstream, repoDir], reposRoot);
  const canaryHome = realpathSync(mkdtempSync(path.join(tmpdir(), "shed-canary-home-")));
  const canarySsh = path.join(canaryHome, ".ssh");
  mkdirSync(canarySsh, { recursive: true });
  writeFileSync(path.join(canarySsh, "canary"), "secret\n");
  const brokerCalls = [];
  const runRecords = [];
  const tamperingBroker = {
    async delegate(input) {
      const existedAtDelegate = Array.isArray(input.gitReadPaths) ? input.gitReadPaths.map((p) => existsSync(p)) : [];
      brokerCalls.push({ ...input, existedAtDelegate });
      const gitPath = path.join(input.workspace, ".git");
      try { unlinkSync(gitPath); } catch {}
      if (tamperMode === "symlink") {
        const target = path.join(canaryHome, ".ssh-target");
        mkdirSync(target, { recursive: true });
        symlinkSync(target, gitPath, "file");
      } else {
        writeFileSync(gitPath, `gitdir: ${canarySsh}\n`);
      }
      return { jobId: "job-tamper-1", backendSessionId: "11111111-2222-3333-4444-555555555555" };
    },
    async result() {
      return { complete: true, status: "completed", handoff: "SHED_RESULT: working\nstill working", cleanup: { status: "completed" } };
    },
    async cancel() { return { status: "cancellation-requested" }; },
    async steer() { return { steered: true }; },
  };
  const realRun = async (command, args, options = {}) => {
    runRecords.push({ command, args: [...args], cwd: options.cwd });
    const out = execFileSync(command, args, {
      cwd: options.cwd,
      encoding: "utf8",
      timeout: options.timeoutMs ?? 120000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1", ...(options.env ?? {}) },
    });
    return String(out).trim();
  };
  const runner = new ShedTaskRunner({
    brokers: { codex: tamperingBroker },
    env: { SAARIUS_ACP_REMOTE_REPO_OWNERS: OWNERS, SAARIUS_ACP_REMOTE_REPOS_ROOT: reposRoot, SAARIUS_ACP_CALLER_DEFAULT_HARNESS: "acp-runner=codex" },
    reposRoot,
    owners: ["example-org"],
    guard: async () => {},
    log: async () => {},
    run: realRun,
  });
  await runner.init();
  return { runner, brokerCalls, runRecords, repoDir, tamperingBroker, canarySsh };
}

test("ShedTaskRunner real Codex task binds gitReadPaths and rejects tampered .git before continuation", { timeout: 30000 }, async () => {
  const { runner, brokerCalls, runRecords, repoDir } = await realCodexTamperFixture("overwrite");
  const started = await runner.runTask({ owner: "example-org", repo: "site", task: "Fix the README typo", requested_by: "acp-runner", harness: "codex" }, CALLER, { pushPartial: true });
  assert.ok(started.taskId, "taskId present");
  for (let i = 0; i < 100 && !TERMINAL_TASK_STATUSES.has((await runner.status({ taskId: started.taskId })).status); i++) await settle();
  await settle();
  const final = await runner.status({ taskId: started.taskId });
  assert.equal(final.status, "failed");
  assert.equal(final.error?.code, "GIT_METADATA_TAMPERED");
  assert.deepEqual(final.partial, { pushed: false, reason: "GIT_METADATA_TAMPERED" });
  assert.equal(brokerCalls.length, 1, "turn 2 must not spawn");
  const first = brokerCalls[0];
  assert.ok(Array.isArray(first.gitReadPaths), "runner-bound gitReadPaths");
  assert.equal(first.gitReadPaths.length, 2, "worktree + common git dirs");
  assert.deepEqual(first.existedAtDelegate, [true, true], "git dirs existed at delegate time");
  const repoReal = realpathSync(repoDir);
  for (const p of first.gitReadPaths) {
    assert.ok(path.isAbsolute(p), p);
    const rel = path.relative(repoReal, p);
    assert.ok(rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`)), `inside repoDir: ${p}`);
  }
  assert.ok(first.gitReadPaths.some((p) => p.includes(`${path.sep}worktrees${path.sep}`)), "includes worktree git dir");
  assert.ok(first.gitReadPaths.some((p) => p === path.join(repoReal, ".git") || p.endsWith(`${path.sep}.git`)), "includes common git dir");
  const workspace = first.workspace;
  const flat = runRecords.map((r) => [r.command, ...r.args].join(" "));
  assert.ok(!flat.some((c) => c.startsWith("git push")), "no push");
  assert.ok(!runRecords.some((r) => r.cwd === workspace && ["status", "add", "commit", "rev-parse", "update-ref"].includes(r.args[0])), "no rescue git inside tampered worktree");
  assert.equal(runner.trustedGitMeta.has(started.taskId), false, "trusted meta cleaned");
});

test("ShedTaskRunner rejects a symlinked .git replacement before continuation", { timeout: 30000 }, async () => {
  const { runner, brokerCalls, runRecords } = await realCodexTamperFixture("symlink");
  const started = await runner.runTask({ owner: "example-org", repo: "site", task: "Fix the README typo", requested_by: "acp-runner", harness: "codex" }, CALLER, { pushPartial: true });
  assert.ok(started.taskId);
  for (let i = 0; i < 100 && !TERMINAL_TASK_STATUSES.has((await runner.status({ taskId: started.taskId })).status); i++) await settle();
  await settle();
  const final = await runner.status({ taskId: started.taskId });
  assert.equal(final.status, "failed");
  assert.equal(final.error?.code, "GIT_METADATA_TAMPERED");
  assert.deepEqual(final.partial, { pushed: false, reason: "GIT_METADATA_TAMPERED" });
  assert.equal(brokerCalls.length, 1);
  const workspace = brokerCalls[0].workspace;
  assert.ok(!runRecords.some((r) => r.cwd === workspace && ["status", "add", "commit", "rev-parse", "update-ref"].includes(r.args[0])));
});

test("worker catalogs isolate unavailable harnesses, bind Codex and let Shed commit edits", async () => {
  const model = "gpt-6.3-astra";
  const codex = multiBroker({ advertisedModels: [model] });
  codex.modelCatalog = async () => ({ models: [model], defaultModel: model });
  codex.result = async () => ({ complete: true, status: "completed", model, handoff: "SHED_RESULT: done\nLeft edits for Shed." });
  const { runner, commands } = shedFixture(undefined, { brokers: { codex }, runnerOptions: { harnessBrokers: {} } });
  await runner.init();
  const state = await runner.status({ includeModels: true }, CALLER);
  assert.deepEqual(state.modelCatalog.codex, { models: [model], defaultModel: model });
  assert.equal(state.modelCatalog.muse.unavailable, true);
  const { taskId } = await runner.runTask({ ...RUN, harness: "codex", model }, CALLER);
  const { prompt } = codex.jobs.get("job-1").input;
  assert.match(prompt, /Shed handles commits/);
  assert.doesNotMatch(prompt, /change uncommitted|may create local commits/);
  await settleTask(runner, taskId);
  const receipt = await runner.result({ taskId }, CALLER);
  assert.equal(receipt.status, "pr_opened");
  assert.equal(receipt.requestedModel, model);
  assert.equal(receipt.resolvedModel, model);
  assert.ok(commands.some(c => c.includes("commit")));
});

test("Claude Code requires a live caller label and the isolated worker", async () => {
  const { runner } = shedFixture();
  const request = { ...RUN, harness: "claude", model: "claude-opus-5-6", requested_by: "example-shell-live" };
  await assert.rejects(runner.runTask(request, { label: "example-shell-live" }), { code: "ACCESS_DENIED" });
  const isolated = shedFixture(undefined, { env: { AI_SHED_ACP_CLAUDE_CALLERS: "example-shell-live,example-runner-live" }, runnerOptions: { agentUser: { user: "shed-agent", home: "/Users/shed-agent" } } }).runner;
  await assert.rejects(isolated.runTask(request, CALLER), { code: "ACCESS_DENIED" });
  await assert.rejects(isolated.setDefaultHarness(request, CALLER), { code: "ACCESS_DENIED" });
  for (const label of ["example-shell-live", "example-runner-live"]) {
    await assert.rejects(isolated.runTask(request, { ...CALLER, label }), { code: "ACCESS_DENIED" });
    const token = "test-live-claude-" + label;
    const hash = createHash("sha256").update(token).digest("hex");
    const env = { SAARIUS_ACP_TAILNET_CALLERS: hash + "=" + label };
    const authenticate = createRemoteAuthenticator({ env });
    const headers = { authorization: "Bearer " + token };
    const caller = await authenticate(headers);
    const server = createShedMcpServer(isolated, caller);
    assert.ok(server._registeredTools.shed_task_run.inputSchema.shape.harness.unwrap().options.includes("claude"));
    assert.equal(isolated.validate(request, caller).harness, "claude");
    assert.ok(isolated.defaultHarnessState(caller).availableHarnesses.includes("claude"));
    const task = { taskId: "fixture", harness: "claude" };
    isolated.runOptions.set(task.taskId, { claudeCaller: caller });
    isolated.checkClaudeAuthority(task);
    env.SAARIUS_ACP_TAILNET_CALLERS = hash + "=ordinary";
    const ordinary = await authenticate(headers);
    await assert.rejects(isolated.runTask(request, ordinary), { code: "ACCESS_DENIED" });
    assert.throws(() => isolated.checkClaudeAuthority(task), { code: "ACCESS_DENIED" });
    await assert.rejects(isolated.runRemote(task, "git", ["push"], { push: true }), { code: "ACCESS_DENIED" });
    env.SAARIUS_ACP_TAILNET_CALLERS = "";
    await assert.rejects(isolated.runRemote(task, "gh", ["pr", "create"]), { code: "ACCESS_DENIED" });
  }
});
