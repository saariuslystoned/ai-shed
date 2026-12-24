import "./isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmod, mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { parseShedCommitAuthor, SHED_COMMIT_AUTHOR } from "../shed/commit-identity.mjs";
import {
  CODEX_EXECUTABLE_ENV,
  CodexAcpBroker,
  DEFAULT_CODEX_ADVERTISED_MODELS,
  MAX_CODEX_OUTPUT_BYTES,
  codexExecArgv,
  resolveCodexExecutable,
} from "../shed/codex-harness.mjs";
import { appendEvent, buildView, createTranscript, isSessionId } from "../shed/sessions.mjs";
import { ShedTaskRunner } from "../shed/tasks.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const IDENTITY = parseShedCommitAuthor();
const BOT = { name: "test-app[bot]", email: "1234567+test-app[bot]@users.noreply.github.com" };

function fakeSpawn() {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.pid = 4242;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = new EventEmitter();
    child.stdin.chunks = [];
    child.stdin.ended = false;
    child.stdin.write = function write(chunk) {
      this.chunks.push(String(chunk));
      return true;
    };
    child.stdin.end = function end() {
      this.ended = true;
    };
    child.killed = null;
    child.kill = (signal) => {
      child.killed = signal;
      return true;
    };
    calls.push({ cmd, args, opts, child });
    return child;
  };
  return { spawn, calls };
}

async function executableFixture() {
  const root = await mkdtemp(path.join(tmpdir(), "codex-bin-"));
  const bin = path.join(root, "bin");
  await mkdir(bin);
  const exe = path.join(bin, "codex");
  await writeFile(exe, "#!/bin/sh\necho live\n");
  await chmod(exe, 0o755);
  const workspace = path.join(root, "work");
  await mkdir(workspace);
  return { root, bin, exe, workspace };
}

function brokerWith(exe, { spawn, killProcess, env = {}, timeoutMs, ...rest } = {}) {
  return new CodexAcpBroker({
    advertisedModels: DEFAULT_CODEX_ADVERTISED_MODELS,
    processEnv: { PATH: "", HOME: "/tmp/codex-home", USER: "shed", LANG: "en_US.UTF-8", ...env, [CODEX_EXECUTABLE_ENV]: exe },
    spawn: spawn ?? (() => { throw new Error("spawn should not run"); }),
    killProcess: killProcess ?? (() => { throw new Error("kill should not run"); }),
    ...(timeoutMs ? { timeoutMs } : {}),
    ...rest,
  });
}

// A real child ends with `exit` (code known) and then `close` (stdio drained).
function finishChild(child, code, signal = null) {
  child.emit("exit", code, signal);
  child.emit("close", code, signal);
}

function agentLine(text) {
  return `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } })}\n`;
}

test("parseShedCommitAuthor reads the configured example-worker identity", () => {
  assert.equal(SHED_COMMIT_AUTHOR, "example-worker <worker@example.invalid>");
  assert.deepEqual(IDENTITY, {
    name: "example-worker",
    email: "worker@example.invalid",
  });
  assert.equal(parseShedCommitAuthor("not an identity"), null);
});

test("resolveCodexExecutable prefers CODEX_EXECUTABLE and otherwise finds an executable on PATH", async () => {
  const { bin, exe } = await executableFixture();
  const missing = path.join(bin, "missing-codex");
  assert.equal(resolveCodexExecutable({ env: { PATH: bin, [CODEX_EXECUTABLE_ENV]: missing } }), path.resolve(missing));
  assert.equal(resolveCodexExecutable({ env: { PATH: bin } }), exe);
  assert.equal(resolveCodexExecutable({ env: { PATH: "" } }), null);
});

test("init fails closed without spawning when the executable is missing, a directory, or not executable", async () => {
  const { bin, exe } = await executableFixture();
  let spawned = 0;
  const spawn = () => { spawned += 1; throw new Error("spawned"); };
  const missing = brokerWith(path.join(bin, "no-codex"), { spawn });
  await assert.rejects(missing.init(), (error) => error.code === "RUNTIME_UNAVAILABLE" && /missing or not executable/.test(error.message));
  await mkdir(path.join(bin, "codex-dir"));
  const directory = brokerWith(path.join(bin, "codex-dir"), { spawn });
  await assert.rejects(directory.init(), { code: "RUNTIME_UNAVAILABLE" });
  await chmod(exe, 0o644);
  const plain = brokerWith(exe, { spawn });
  await assert.rejects(plain.init(), { code: "RUNTIME_UNAVAILABLE" });
  const unset = new CodexAcpBroker({ processEnv: { PATH: "" }, spawn });
  await assert.rejects(unset.init(), (error) => error.code === "RUNTIME_UNAVAILABLE" && /not found/.test(error.message));
  assert.equal(spawned, 0);
});

test("init stats an executable file and does not spawn", async () => {
  const { exe } = await executableFixture();
  let spawned = 0;
  const broker = brokerWith(exe, { spawn() { spawned += 1; throw new Error("spawned"); } });
  assert.equal(await broker.init(), broker);
  assert.equal(await broker.init(), broker);
  assert.equal(spawned, 0);
  assert.deepEqual(broker.advertisedModels, ["gpt-5.4"]);
  assert.deepEqual(DEFAULT_CODEX_ADVERTISED_MODELS, ["gpt-5.4"]);
});

test("delegate uses a bounded exec argv, stdin for the prompt, and the example-worker git identity", async () => {
  const { exe, workspace } = await executableFixture();
  const { spawn, calls } = fakeSpawn();
  const broker = brokerWith(exe, {
    spawn,
    env: {
      OPENAI_API_KEY: "sk-live-secret-value",
      GH_TOKEN: "ghs_secretInstallationToken1234567890",
      GITHUB_TOKEN: "ghp_secretPersonalToken1234567890",
      SSH_AUTH_SOCK: "/tmp/agent.sock",
      SAARIUS_BUILDER_QUEUE_SECRET: "super-secret-queue-hmac-value-1234567890",
      SAARIUS_ACP_ACCESS_AUD: "a".repeat(64),
      CODEX_HOME: "/tmp/codex-home",
      LC_ALL: "en_US.UTF-8",
      XDG_CONFIG_HOME: "/tmp/xdg",
    },
  });
  await broker.init();
  const prompt = "fix the readme without leaking this prompt";
  const { jobId } = await broker.delegate({ workspace, prompt });
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.cmd, exe);
  assert.deepEqual(call.args, codexExecArgv({ workspace, env: broker.processEnv, executable: broker.executable }));
  assert.equal(call.args.includes(prompt), false);
  assert.equal(call.args.includes("--yolo"), false);
  assert.equal(call.args.includes("--full-auto"), false);
  assert.equal(call.args.includes("danger-full-access"), false);
  assert.equal(call.opts.cwd, workspace);
  assert.equal(call.opts.shell, false);
  assert.equal(call.opts.detached, true);
  assert.equal(call.child.stdin.chunks.join(""), prompt);
  assert.equal(call.child.stdin.ended, true);
  const env = call.opts.env;
  assert.equal(env.GIT_AUTHOR_NAME, "example-worker");
  assert.equal(env.GIT_AUTHOR_EMAIL, IDENTITY.email);
  assert.equal(env.GIT_COMMITTER_NAME, "example-worker");
  assert.equal(env.GIT_COMMITTER_EMAIL, IDENTITY.email);
  assert.equal(env.CODEX_HOME, "/tmp/codex-home");
  assert.equal(env.LC_ALL, "en_US.UTF-8");
  assert.equal(env.XDG_CONFIG_HOME, "/tmp/xdg");
  assert.equal(env.PATH.includes("/usr/bin"), true);
  for (const forbidden of ["OPENAI_API_KEY", "GH_TOKEN", "GITHUB_TOKEN", "SSH_AUTH_SOCK", "SAARIUS_BUILDER_QUEUE_SECRET", "SAARIUS_ACP_ACCESS_AUD", CODEX_EXECUTABLE_ENV]) {
    assert.equal(env[forbidden], undefined, forbidden);
  }
  assert.equal(JSON.stringify(env).includes("sk-live"), false);
  call.child.stdout.emit("data", Buffer.from(`${JSON.stringify({ type: "thread.started", thread_id: "th_1" })}\n${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "SHED_RESULT: done\nupdated the readme" } })}\n`));
  finishChild(call.child, 0);
  const result = await broker.result({ jobId, waitMs: 50 });
  assert.equal(result.complete, true);
  assert.equal(result.status, "completed");
  assert.match(result.handoff, /SHED_RESULT: done/);
  assert.equal(result.cleanup.status, "completed");
});

test("an explicit commitAuthor is preserved and an unknown model or bad identity never spawns", async () => {
  const { exe, workspace } = await executableFixture();
  const { spawn, calls } = fakeSpawn();
  const broker = brokerWith(exe, { spawn });
  await broker.init();
  const { jobId } = await broker.delegate({ workspace, prompt: "bot job", model: "gpt-5.4", commitIdentity: BOT });
  assert.deepEqual(calls[0].args, codexExecArgv({ model: "gpt-5.4", workspace, env: broker.processEnv, executable: broker.executable }));
  assert.equal(calls[0].opts.env.GIT_AUTHOR_NAME, BOT.name);
  assert.equal(calls[0].opts.env.GIT_AUTHOR_EMAIL, BOT.email);
  assert.equal(calls[0].opts.env.GIT_COMMITTER_NAME, BOT.name);
  assert.notEqual(calls[0].opts.env.GIT_AUTHOR_NAME, "example-worker");
  calls[0].child.stdout.emit("data", Buffer.from(""));
  finishChild(calls[0].child, 0);
  const empty = await broker.result({ jobId, waitMs: 50 });
  assert.equal(empty.status, "completed");
  assert.equal(empty.handoff, "");
  assert.equal(empty.handoff.includes("SHED_RESULT"), false);

  await assert.rejects(
    broker.delegate({ workspace, prompt: "nope", model: "gpt-99" }),
    (error) => error.code === "MODEL_UNAVAILABLE" && error.details.availableModelIds.includes("gpt-5.4"),
  );
  await assert.rejects(
    broker.delegate({ workspace, prompt: "nope", commitIdentity: { name: "", email: "bad" } }),
    { code: "RUNTIME_UNAVAILABLE" },
  );
  assert.equal(calls.length, 1);
});

test("a non-zero exit or a spawn error fails closed, and cancel signals the process group", async () => {
  const { exe, workspace } = await executableFixture();
  const { spawn, calls } = fakeSpawn();
  const kills = [];
  const broker = brokerWith(exe, {
    spawn,
    killProcess(pid, signal) { kills.push({ pid, signal }); },
  });
  await broker.init();
  const failed = await broker.delegate({ workspace, prompt: "fail" });
  calls[0].child.stderr.emit("data", Buffer.from("codex exploded ghp_secretPersonalToken1234567890"));
  finishChild(calls[0].child, 2);
  const failure = await broker.result({ jobId: failed.jobId, waitMs: 50 });
  assert.equal(failure.status, "failed");
  assert.equal(failure.error.code, "CODEX_FAILED");
  assert.match(failure.error.message, /codex exploded/);
  assert.equal(failure.error.message.includes("ghp_"), false);

  const throwing = brokerWith(exe, { spawn() { throw new Error("ENOENT codex"); } });
  await throwing.init();
  await assert.rejects(throwing.delegate({ workspace, prompt: "start" }), { code: "RUNTIME_UNAVAILABLE" });

  const running = await broker.delegate({ workspace, prompt: "cancel me" });
  assert.equal((await broker.result({ jobId: running.jobId, waitMs: 0 })).status, "running");
  assert.deepEqual(await broker.cancel({ jobId: running.jobId }), { status: "cancellation-requested" });
  assert.deepEqual(kills, [{ pid: -4242, signal: "SIGTERM" }]);
  finishChild(calls.at(-1).child, null, "SIGTERM");
  const cancelled = await broker.result({ jobId: running.jobId, waitMs: 50 });
  assert.equal(cancelled.status, "cancelled");
  await assert.rejects(broker.steer({ jobId: running.jobId, instruction: "more" }), { code: "STEER_UNAVAILABLE" });
});

function fsTableFromArgv(argv) {
  const cfg = argv.find((a) => String(a).startsWith("permissions.shed.filesystem="));
  assert.ok(cfg, "filesystem -c flag present");
  return String(cfg).slice("permissions.shed.filesystem=".length);
}

function assertArgvShape(argv, { workspacePerm, home, codexHome, workspace }) {
  assert.equal(argv[0], "--ask-for-approval");
  assert.equal(argv[1], "never");
  assert.ok(argv.indexOf("exec") > argv.indexOf("--ask-for-approval"));
  assert.ok(argv.includes("--ignore-user-config"));
  assert.ok(argv.includes('default_permissions="shed"'));
  assert.ok(argv.includes("permissions.shed.network.enabled=false"));
  assert.ok(!argv.includes("--sandbox"));
  const fsTable = fsTableFromArgv(argv);
  assert.ok(fsTable.startsWith("{") && fsTable.endsWith("}"), fsTable);
  assert.ok(fsTable.includes(`":minimal" = "read"`), fsTable);
  assert.ok(!fsTable.includes(`"/" = "read"`), `default-deny root: ${fsTable}`);
  assert.ok(!fsTable.includes(`${JSON.stringify(home)} = "read"`), `HOME not granted read: ${fsTable}`);
  assert.ok(!fsTable.includes(`${JSON.stringify(home)} = "write"`), `HOME not granted write: ${fsTable}`);
  assert.ok(fsTable.includes(`${JSON.stringify(codexHome)} = "none"`), `CODEX_HOME none: ${fsTable}`);
  assert.ok(fsTable.includes(`${JSON.stringify(workspace)} = "${workspacePerm}"`), `workspace ${workspacePerm}: ${fsTable}`);
  return fsTable;
}

test("codexExecArgv puts --ask-for-approval before exec and honors the live permission mode", () => {
  const home = "/tmp/codex-test-home";
  const codexHome = "/tmp/codex-test-home/.codex";
  const workspace = "/tmp/codex-test-work";
  const env = { HOME: home, CODEX_HOME: codexHome };
  const readArgv = codexExecArgv({ workspace, env });
  assert.deepEqual(readArgv.slice(0, 7), ["--ask-for-approval", "never", "exec", "--json", "--ephemeral", "--skip-git-repo-check", "--ignore-user-config"]);
  assertArgvShape(readArgv, { workspacePerm: "read", home, codexHome, workspace });
  const writeArgv = codexExecArgv({ model: "gpt-5.4", permissionMode: "approve-all", workspace, env });
  assert.ok(writeArgv.includes("--model"));
  assert.ok(writeArgv.includes("gpt-5.4"));
  assertArgvShape(writeArgv, { workspacePerm: "write", home, codexHome, workspace });
  assert.equal(readArgv[0], "--ask-for-approval");
  assert.equal(readArgv.indexOf("exec") > readArgv.indexOf("--ask-for-approval"), true);
  // No user-config weakening, no network.
  assert.ok(!readArgv.join(" ").includes("--sandbox"));
  assert.ok(!writeArgv.join(" ").includes("--sandbox"));
  assert.throws(
    () => codexExecArgv({ permissionMode: "bogus", workspace, env }),
    (error) => error.code === "INVALID_PERMISSION_MODE",
  );
  // Missing / relative workspace fails closed.
  assert.throws(() => codexExecArgv({ env }), (error) => error.code === "WORKSPACE_INVALID");
  assert.throws(() => codexExecArgv({ workspace: "relative/path", env }), (error) => error.code === "WORKSPACE_INVALID");
});

test("codexExecArgv blocks HOME/CODEX_HOME and allows workspace strictly inside HOME", () => {
  const home = "/Users/shed-agent";
  const codexHome = "/Users/shed-agent/.codex";
  const workspace = "/Users/shed-agent/shed-tasks/shed-123/work";
  const env = { HOME: home, CODEX_HOME: codexHome };
  assert.doesNotThrow(() => codexExecArgv({ workspace, env }));
  assertArgvShape(codexExecArgv({ workspace, env }), { workspacePerm: "read", home, codexHome, workspace });
  assertArgvShape(codexExecArgv({ workspace, env, permissionMode: "approve-all" }), { workspacePerm: "write", home, codexHome, workspace });
  // Workspace derived CODEX_HOME when CODEX_HOME unset.
  assertArgvShape(codexExecArgv({ workspace, env: { HOME: home } }), { workspacePerm: "read", home, codexHome, workspace });
});

test("codexExecArgv fails closed when workspace equals or contains HOME or CODEX_HOME or sits inside CODEX_HOME", () => {
  const home = "/tmp/fake-home-xyz";
  const codexHome = "/tmp/fake-home-xyz/.codex";
  const env = { HOME: home, CODEX_HOME: codexHome };
  // Equals HOME, contains HOME, equals CODEX_HOME, contains CODEX_HOME, inside CODEX_HOME.
  for (const ws of [home, "/tmp", codexHome, home, `${codexHome}/inner`]) {
    // /tmp contains HOME; home contains itself; codexHome inside home so "/tmp" both.
    assert.throws(
      () => codexExecArgv({ workspace: ws, env }),
      (error) => error.code === "WORKSPACE_INVALID",
      `workspace ${ws}`,
    );
  }
  // Workspace containing CODEX_HOME but not HOME (separate tree).
  assert.throws(
    () => codexExecArgv({ workspace: "/tmp/other", env: { HOME: home, CODEX_HOME: "/tmp/other/.codex" } }),
    (error) => error.code === "WORKSPACE_INVALID",
  );
  // Separate CODEX_HOME outside HOME: workspace equals / contains / inside it.
  const separate = "/tmp/separate-codex-home";
  for (const ws of [separate, "/tmp", `${separate}/subdir`]) {
    assert.throws(
      () => codexExecArgv({ workspace: ws, env: { HOME: home, CODEX_HOME: separate } }),
      (error) => error.code === "WORKSPACE_INVALID",
      `workspace ${ws}`,
    );
  }
});

test("codexExecArgv fails closed with RUNTIME_UNAVAILABLE when HOME and CODEX_HOME are unresolvable", () => {
  const workspace = "/tmp/codex-work-unresolvable";
  assert.throws(
    () => codexExecArgv({ workspace, env: {}, homedir: () => "" }),
    (error) => error.code === "RUNTIME_UNAVAILABLE" && /HOME or CODEX_HOME/.test(error.message),
  );
  assert.throws(
    () => codexExecArgv({ workspace, env: { HOME: "", CODEX_HOME: "" }, homedir: () => "" }),
    (error) => error.code === "RUNTIME_UNAVAILABLE",
  );
  // CODEX_HOME alone suffices (no HOME needed).
  const argv = codexExecArgv({ workspace, env: { CODEX_HOME: "/tmp/only-codex-home" }, homedir: () => "" });
  assert.ok(argv.includes('--ignore-user-config'));
  const fsTable = fsTableFromArgv(argv);
  assert.ok(fsTable.includes(`"/tmp/only-codex-home" = "none"`), fsTable);
});

test("codexExecArgv grants narrow read to executable strictly inside HOME outside CODEX_HOME", () => {
  const home = "/tmp/exe-home";
  const codexHome = "/tmp/exe-home/.codex";
  const workspace = "/tmp/exe-work";
  const executable = "/tmp/exe-home/bin/codex";
  const env = { HOME: home, CODEX_HOME: codexHome };
  const fsTable = fsTableFromArgv(codexExecArgv({ workspace, env, executable }));
  assert.ok(!fsTable.includes(`${JSON.stringify(home)} = "read"`), fsTable);
  assert.ok(fsTable.includes(`${JSON.stringify(codexHome)} = "none"`), fsTable);
  assert.ok(fsTable.includes(`${JSON.stringify(executable)} = "read"`), `exe read: ${fsTable}`);
  // Executable inside CODEX_HOME gets no grant (stays none via codexHome).
  const innerExe = "/tmp/exe-home/.codex/codex";
  const fsTableInner = fsTableFromArgv(codexExecArgv({ workspace, env, executable: innerExe }));
  assert.ok(!fsTableInner.includes(`${JSON.stringify(innerExe)} = "read"`), fsTableInner);
  // Executable under system read roots gets no extra entry.
  const outsideExe = "/opt/homebrew/bin/codex";
  const fsTableOutside = fsTableFromArgv(codexExecArgv({ workspace, env, executable: outsideExe }));
  assert.ok(!fsTableOutside.includes(`${JSON.stringify(outsideExe)} = "read"`), fsTableOutside);
});

test("codexExecArgv includes realpath aliases for symlinked HOME/CODEX_HOME/workspace", async () => {
  const { realpathSync, symlinkSync } = await import("node:fs");
  const root = await mkdtemp(path.join(tmpdir(), "codex-symlink-"));
  const realHome = path.join(root, "real-home");
  await mkdir(realHome);
  const realCodex = path.join(realHome, ".codex");
  await mkdir(realCodex);
  const realWork = path.join(root, "real-work");
  await mkdir(realWork);
  const homeLink = path.join(root, "home-link");
  symlinkSync(realHome, homeLink, "dir");
  const codexLink = path.join(root, "codex-link");
  symlinkSync(realCodex, codexLink, "dir");
  const workLink = path.join(root, "work-link");
  symlinkSync(realWork, workLink, "dir");
  // Resolve to confirm the aliases we expect (handle /var -> /private/var).
  const homeResolved = path.resolve(homeLink);
  const homeReal = realpathSync(homeLink);
  const codexResolved = path.resolve(codexLink);
  const codexReal = realpathSync(codexLink);
  const workResolved = path.resolve(workLink);
  const workReal = realpathSync(workLink);
  const argv = codexExecArgv({ workspace: workLink, env: { HOME: homeLink, CODEX_HOME: codexLink } });
  const fsTable = fsTableFromArgv(argv);
  // HOME is never granted read/write; CODEX_HOME link and realpath are explicitly denied.
  for (const p of new Set([homeResolved, homeReal])) assert.ok(!fsTable.includes(`${JSON.stringify(p)} = "read"`), `home not read ${p}: ${fsTable}`);
  for (const p of new Set([codexResolved, codexReal])) assert.ok(fsTable.includes(`${JSON.stringify(p)} = "none"`), `codex alias ${p}: ${fsTable}`);
  // Workspace read for both aliases (approve-reads default).
  for (const p of new Set([workResolved, workReal])) assert.ok(fsTable.includes(`${JSON.stringify(p)} = "read"`), `work alias ${p}: ${fsTable}`);
  assert.ok(fsTable.includes(`":minimal" = "read"`), fsTable);
  assert.ok(argv.includes("--ignore-user-config"));
  assert.ok(argv.includes('default_permissions="shed"'));
  assert.ok(argv.includes("permissions.shed.network.enabled=false"));
});

test("delegate fails closed with zero spawns when workspace contains HOME or sits inside CODEX_HOME", async () => {
  const { exe } = await executableFixture();
  let spawned = 0;
  const spawn = () => { spawned += 1; throw new Error("spawned"); };
  // Workspace equals HOME (HOME dir itself as workspace).
  const root = await mkdtemp(path.join(tmpdir(), "codex-contained-"));
  const home = path.join(root, "home");
  await mkdir(home);
  const brokerEqHome = brokerWith(exe, { spawn, env: { HOME: home } });
  await brokerEqHome.init();
  await assert.rejects(brokerEqHome.delegate({ workspace: home, prompt: "nope" }), (error) => error.code === "WORKSPACE_INVALID");
  // Workspace contains HOME (wider parent).
  const brokerContains = brokerWith(exe, { spawn, env: { HOME: home } });
  await brokerContains.init();
  await assert.rejects(brokerContains.delegate({ workspace: root, prompt: "nope" }), (error) => error.code === "WORKSPACE_INVALID");
  // Workspace inside CODEX_HOME.
  const codexHome = path.join(home, ".codex");
  await mkdir(codexHome);
  const inside = path.join(codexHome, "work");
  await mkdir(inside);
  const brokerInside = brokerWith(exe, { spawn, env: { HOME: home, CODEX_HOME: codexHome } });
  await brokerInside.init();
  await assert.rejects(brokerInside.delegate({ workspace: inside, prompt: "nope" }), (error) => error.code === "WORKSPACE_INVALID");
  // CODEX_HOME outside HOME: workspace equals it.
  const brokerEqCodex = brokerWith(exe, { spawn, env: { HOME: home, CODEX_HOME: codexHome } });
  await brokerEqCodex.init();
  await assert.rejects(brokerEqCodex.delegate({ workspace: codexHome, prompt: "nope" }), (error) => error.code === "WORKSPACE_INVALID");
  assert.equal(spawned, 0);
});

test("an asynchronous stdin EPIPE does not settle before close and confirms cleanup on close", async () => {
  const { exe, workspace } = await executableFixture();
  const { spawn, calls } = fakeSpawn();
  const kills = [];
  const broker = brokerWith(exe, { spawn, killProcess: (pid, signal) => kills.push({ pid, signal }), killGraceMs: 100, killWaitMs: 500 });
  await broker.init();
  const started = await broker.delegate({ workspace, prompt: "pipe breaks" });
  const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
  calls[0].child.stdin.emit("error", epipe);
  assert.deepEqual(kills, [{ pid: -4242, signal: "SIGTERM" }]);
  assert.equal((await broker.result({ jobId: started.jobId, waitMs: 10 })).status, "running");
  await sleep(120);
  assert.deepEqual(kills.map((k) => k.signal), ["SIGTERM", "SIGKILL"]);
  finishChild(calls[0].child, null, "SIGKILL");
  const result = await broker.result({ jobId: started.jobId, waitMs: 50 });
  assert.equal(result.complete, true);
  assert.equal(result.taskComplete, true);
  assert.equal(result.status, "failed");
  assert.equal(result.handoff, "");
  assert.equal(result.error.code, "RUNTIME_UNAVAILABLE");
  assert.match(result.error.message, /EPIPE/);
  assert.equal(result.cleanup.status, "completed");
});

test("async stdin EPIPE reports uncertain cleanup when the child never exits", async () => {
  const { exe, workspace } = await executableFixture();
  const { spawn, calls } = fakeSpawn();
  const kills = [];
  const broker = brokerWith(exe, { spawn, killProcess: (pid, signal) => kills.push({ pid, signal }), killGraceMs: 10, killWaitMs: 10 });
  await broker.init();
  const started = await broker.delegate({ workspace, prompt: "never closes" });
  calls[0].child.stdin.emit("error", Object.assign(new Error("Cannot call write after a stream was destroyed"), { code: "ERR_STREAM_DESTROYED" }));
  assert.equal((await broker.result({ jobId: started.jobId, waitMs: 5 })).status, "running");
  const result = await broker.result({ jobId: started.jobId, waitMs: 100 });
  assert.equal(result.complete, false);
  assert.equal(result.taskComplete, true);
  assert.equal(result.status, "failed");
  assert.equal(result.error.code, "RUNTIME_UNAVAILABLE");
  assert.equal(result.cleanup.status, "uncertain");
  assert.deepEqual(kills.map((k) => k.signal), ["SIGTERM", "SIGKILL"]);
});

test("a synchronous stdin write error waits for bounded termination before throwing", async () => {
  const { exe, workspace } = await executableFixture();
  const { spawn, calls } = fakeSpawn();
  const kills = [];
  const broker = brokerWith(exe, { spawn, killProcess: (pid, signal) => kills.push({ pid, signal }), killGraceMs: 10, killWaitMs: 10 });
  await broker.init();
  const originalSpawn = broker.spawn;
  broker.spawn = (cmd, args, opts) => {
    const child = originalSpawn(cmd, args, opts);
    child.stdin.write = () => {
      throw Object.assign(new Error("write EPIPE sync"), { code: "EPIPE" });
    };
    return child;
  };
  let settledAtThrow = false;
  let outcomeAtThrow = null;
  const delegating = broker.delegate({ workspace, prompt: "sync break" }).catch((error) => {
    settledAtThrow = broker.jobs.size > 0;
    outcomeAtThrow = [...broker.jobs.values()].at(-1)?.outcome ?? null;
    throw error;
  });
  await assert.rejects(delegating, (error) => error.code === "RUNTIME_UNAVAILABLE" && /EPIPE sync/.test(error.message));
  assert.deepEqual(kills.map((k) => k.signal), ["SIGTERM", "SIGKILL"]);
  assert.equal(outcomeAtThrow?.complete, false);
  assert.equal(outcomeAtThrow?.taskComplete, true);
  assert.equal(outcomeAtThrow?.cleanup?.status, "uncertain");
  assert.equal(settledAtThrow, true);
});

test("an invalid SAARIUS_ACP_PERMISSION_MODE fails closed with zero spawns", async () => {
  const { exe, workspace } = await executableFixture();
  let spawned = 0;
  const spawn = () => {
    spawned += 1;
    throw new Error("spawned");
  };
  const broker = brokerWith(exe, { spawn, env: { SAARIUS_ACP_PERMISSION_MODE: "bogus" } });
  await assert.rejects(broker.init(), (error) => error.code === "INVALID_PERMISSION_MODE");
  assert.equal(spawned, 0);
  const broker2 = brokerWith(exe, { spawn, env: { SAARIUS_ACP_PERMISSION_MODE: "bogus" } });
  broker2.ready = true;
  broker2.executable = exe;
  await assert.rejects(broker2.delegate({ workspace, prompt: "nope" }), (error) => error.code === "INVALID_PERMISSION_MODE");
  assert.equal(spawned, 0);
});

test("the job finalizes on stdio close, not exit, and keeps output drained after exit", async () => {
  const { exe, workspace } = await executableFixture();
  const { spawn, calls } = fakeSpawn();
  const broker = brokerWith(exe, { spawn });
  await broker.init();
  const { jobId } = await broker.delegate({ workspace, prompt: "drain" });
  calls[0].child.emit("exit", 0, null);
  assert.equal((await broker.result({ jobId, waitMs: 20 })).status, "running");
  // Buffered stdout that lands between exit and close is still the result.
  calls[0].child.stdout.emit("data", Buffer.from(agentLine("SHED_RESULT: done\nafter exit")));
  calls[0].child.emit("close", 0, null);
  const result = await broker.result({ jobId, waitMs: 50 });
  assert.equal(result.status, "completed");
  assert.match(result.handoff, /after exit/);
});

test("terminal events after the raw output cap are still parsed and preserved", async () => {
  const { exe, workspace } = await executableFixture();
  const { spawn, calls } = fakeSpawn();
  const broker = brokerWith(exe, { spawn });
  await broker.init();
  const { jobId } = await broker.delegate({ workspace, prompt: "noisy" });
  const noisy = `${JSON.stringify({ type: "item.completed", item: { id: "c1", type: "command_execution", command: "yes", aggregated_output: "x".repeat(64 * 1024) } })}\n`;
  for (let i = 0; i < 6; i += 1) calls[0].child.stdout.emit("data", Buffer.from(noisy));
  const job = broker.jobs.get(jobId);
  assert.ok(job.stdoutBytes.n <= MAX_CODEX_OUTPUT_BYTES, `raw capture capped: ${job.stdoutBytes.n}`);
  calls[0].child.stdout.emit("data", Buffer.from(agentLine("SHED_RESULT: done\nfinal answer past the cap")));
  finishChild(calls[0].child, 0);
  const result = await broker.result({ jobId, waitMs: 50 });
  assert.equal(result.status, "completed");
  assert.match(result.handoff, /final answer past the cap/);

  // A terminal failure past the cap is preserved the same way.
  const failed = await broker.delegate({ workspace, prompt: "noisy failure" });
  for (let i = 0; i < 6; i += 1) calls[1].child.stdout.emit("data", Buffer.from(noisy));
  calls[1].child.stdout.emit("data", Buffer.from(`${JSON.stringify({ type: "turn.failed", error: { message: "late failure past the cap" } })}\n`));
  finishChild(calls[1].child, 1);
  const failure = await broker.result({ jobId: failed.jobId, waitMs: 50 });
  assert.equal(failure.status, "failed");
  assert.match(failure.error.message, /late failure past the cap/);
});

test("retained job buffers are released once the job settles", async () => {
  const { exe, workspace } = await executableFixture();
  const { spawn, calls } = fakeSpawn();
  const broker = brokerWith(exe, { spawn });
  await broker.init();
  const { jobId } = await broker.delegate({ workspace, prompt: "release" });
  calls[0].child.stdout.emit("data", Buffer.from(agentLine("SHED_RESULT: done")));
  calls[0].child.stderr.emit("data", Buffer.from("some stderr"));
  finishChild(calls[0].child, 0);
  const result = await broker.result({ jobId, waitMs: 50 });
  assert.equal(result.status, "completed");
  const job = broker.jobs.get(jobId);
  assert.deepEqual(job.stdout, []);
  assert.deepEqual(job.stderr, []);
  assert.equal(job.lineBuffer, "");
  assert.deepEqual(job.parsed.messages, []);
  // The small outcome stays readable for later result() calls.
  assert.equal((await broker.result({ jobId })).handoff, "SHED_RESULT: done");
});

test("close signals the process group and awaits bounded exit before resolving", async () => {
  const { exe, workspace } = await executableFixture();
  const { spawn, calls } = fakeSpawn();
  const kills = [];
  const broker = brokerWith(exe, {
    spawn,
    killProcess: (pid, signal) => kills.push({ pid, signal }),
    killGraceMs: 25,
    killWaitMs: 250,
  });
  await broker.init();
  const { jobId } = await broker.delegate({ workspace, prompt: "close waits" });
  let closed = false;
  const closing = broker.close().then(() => { closed = true; });
  assert.deepEqual(kills, [{ pid: -4242, signal: "SIGTERM" }]);
  await sleep(10);
  assert.equal(closed, false);
  finishChild(calls[0].child, null, "SIGTERM");
  await closing;
  assert.equal(closed, true);
  assert.equal((await broker.result({ jobId })).status, "cancelled");
});

test("termination escalates SIGTERM to SIGKILL and close stays bounded when the child never exits", async () => {
  const { exe, workspace } = await executableFixture();
  const { spawn } = fakeSpawn();
  const kills = [];
  const broker = brokerWith(exe, {
    spawn,
    killProcess: (pid, signal) => kills.push({ pid, signal }),
    killGraceMs: 15,
    killWaitMs: 20,
  });
  await broker.init();
  await broker.delegate({ workspace, prompt: "never exits" });
  await broker.close();
  assert.deepEqual(kills, [
    { pid: -4242, signal: "SIGTERM" },
    { pid: -4242, signal: "SIGKILL" },
  ]);

  // Cancel uses the same escalation; the job settles when close arrives.
  const second = fakeSpawn();
  const cancelKills = [];
  const cancelling = brokerWith(exe, {
    spawn: second.spawn,
    killProcess: (pid, signal) => cancelKills.push({ pid, signal }),
    killGraceMs: 15,
    killWaitMs: 20,
  });
  await cancelling.init();
  const job = await cancelling.delegate({ workspace, prompt: "cancel escalates" });
  assert.deepEqual(await cancelling.cancel({ jobId: job.jobId }), { status: "cancellation-requested" });
  await sleep(40);
  assert.deepEqual(cancelKills.map((k) => k.signal), ["SIGTERM", "SIGKILL"]);
  finishChild(second.calls[0].child, null, "SIGKILL");
  assert.equal((await cancelling.result({ jobId: job.jobId, waitMs: 50 })).status, "cancelled");
});

test("SAARIUS_ACP_TIMEOUT_MS sets the default, a per-task timeoutMs overrides it, and the timer terminates the group", async () => {
  const { exe, workspace } = await executableFixture();
  const { spawn, calls } = fakeSpawn();
  const broker = brokerWith(exe, { spawn, env: { SAARIUS_ACP_TIMEOUT_MS: "  180000  " } });
  assert.equal(broker.timeoutMs, 180_000);
  await broker.init();
  const envJob = await broker.delegate({ workspace, prompt: "env default" });
  assert.equal(envJob.timeoutMs, 180_000);
  assert.equal(broker.jobs.get(envJob.jobId).timeoutMs, 180_000);
  finishChild(calls[0].child, 0);
  const override = await broker.delegate({ workspace, prompt: "per-task", timeoutMs: 60_000 });
  assert.equal(override.timeoutMs, 60_000);
  assert.equal(broker.jobs.get(override.jobId).timeoutMs, 60_000);
  finishChild(calls[1].child, 0);
  await assert.rejects(broker.delegate({ workspace, prompt: "bad", timeoutMs: 999 }), { code: "INVALID_INPUT" });
  assert.equal(calls.length, 2);

  assert.throws(
    () => brokerWith(exe, { spawn, env: { SAARIUS_ACP_TIMEOUT_MS: "not-an-int" } }),
    (error) => error.code === "INVALID_CONFIG" && /SAARIUS_ACP_TIMEOUT_MS/.test(error.message),
  );

  const timed = fakeSpawn();
  const kills = [];
  const timingOut = brokerWith(exe, {
    spawn: timed.spawn,
    killProcess: (pid, signal) => kills.push({ pid, signal }),
    timeoutMs: 20,
    killGraceMs: 5,
    killWaitMs: 5,
  });
  await timingOut.init();
  const slow = await timingOut.delegate({ workspace, prompt: "slow" });
  await sleep(45);
  assert.deepEqual(kills[0], { pid: -4242, signal: "SIGTERM" });
  finishChild(timed.calls[0].child, null, "SIGTERM");
  const timedOut = await timingOut.result({ jobId: slow.jobId, waitMs: 50 });
  assert.equal(timedOut.status, "failed");
  assert.match(timedOut.error.message, /timed out/);
});

test("Codex jobs feed the session viewer: backendSessionId plus transcript events", async () => {
  const { exe, workspace } = await executableFixture();
  const { spawn, calls } = fakeSpawn();
  const sessionId = "123e4567-e89b-42d3-a456-426614174000";
  const broker = brokerWith(exe, { spawn, sessionIdFactory: () => sessionId });
  await broker.init();
  const seen = [];
  const unsubscribe = broker.addEventObserver((jobId, event) => seen.push({ jobId, event }));
  const started = await broker.delegate({ workspace, prompt: "view me" });
  assert.equal(started.backendSessionId, sessionId);
  assert.equal(isSessionId(started.backendSessionId), true);
  assert.equal(broker.jobs.get(started.jobId).handle.backendSessionId, sessionId);
  assert.equal((await broker.result({ jobId: started.jobId })).backendSessionId, sessionId);

  calls[0].child.stdout.emit("data", Buffer.from(`${JSON.stringify({ type: "item.completed", item: { id: "cmd1", type: "command_execution", command: "ls", aggregated_output: "file.txt", exit_code: 0 } })}\n`));
  calls[0].child.stdout.emit("data", Buffer.from(agentLine("SHED_RESULT: done\nvisible in the viewer")));
  finishChild(calls[0].child, 0);
  const result = await broker.result({ jobId: started.jobId, waitMs: 50 });
  assert.equal(result.backendSessionId, sessionId);

  assert.ok(seen.every((entry) => entry.jobId === started.jobId));
  const tool = seen.find((entry) => entry.event.type === "tool_call");
  assert.equal(tool.event.toolCallId, "cmd1");
  assert.equal(tool.event.title, "ls");
  assert.equal(tool.event.status, "completed");
  const message = seen.find((entry) => entry.event.type === "text_delta");
  assert.match(message.event.text, /visible in the viewer/);
  assert.ok(seen.some((entry) => entry.event.type === "job_event" && entry.event.event === "job_completed"));

  // The exact fold the task runner performs for /s/<id>.
  const transcript = createTranscript({ prompt: "view me" });
  for (const { event } of seen) appendEvent(transcript, event, "2026-01-01T00:00:00.000Z");
  transcript.result = result.handoff;
  const view = buildView({ sessionId, harness: "codex", task: { taskId: "t1", status: "completed", harness: "codex" }, transcript });
  assert.equal(view.harness, "codex");
  assert.ok(view.entries.some((entry) => entry.kind === "tool" && entry.title === "ls"));
  assert.ok(view.entries.some((entry) => entry.kind === "message" && /visible in the viewer/.test(entry.text)));

  unsubscribe();
  const count = seen.length;
  const quiet = await broker.delegate({ workspace, prompt: "unsubscribed" });
  calls[1].child.stdout.emit("data", Buffer.from(agentLine("SHED_RESULT: done")));
  finishChild(calls[1].child, 0);
  await broker.result({ jobId: quiet.jobId, waitMs: 50 });
  assert.equal(seen.length, count);
});

test("ShedTaskRunner.failFromJob with pushPartial refuses to push partial work on Codex uncertain cleanup", async () => {
  const { exe, workspace } = await executableFixture();
  const { spawn, calls } = fakeSpawn();
  const broker = brokerWith(exe, { spawn, killProcess: () => {}, killGraceMs: 10, killWaitMs: 10 });
  await broker.init();
  const started = await broker.delegate({ workspace, prompt: "uncertain cleanup" });
  calls[0].child.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
  const job = await broker.result({ jobId: started.jobId, waitMs: 100 });
  assert.equal(job.complete, false);
  assert.equal(job.taskComplete, true);
  assert.equal(job.cleanup.status, "uncertain");
  const root = await mkdtemp(path.join(tmpdir(), "codex-failfrom-"));
  const runner = new ShedTaskRunner({
    brokers: { codex: broker },
    env: { SAARIUS_ACP_REMOTE_REPO_OWNERS: "example-org", SAARIUS_ACP_REMOTE_REPOS_ROOT: root, SAARIUS_ACP_CALLER_DEFAULT_HARNESS: "x=codex" },
    reposRoot: root,
    stateDir: path.join(root, "state"),
    owners: ["example-org"],
    guard: async () => {},
    log: async () => {},
    run: async () => "",
  });
  await runner.init();
  const task = {
    taskId: "shed-20261129T000000Z-abcdef",
    status: "running",
    harness: "codex",
    pushPartial: true,
    error: { code: job.error?.code ?? "AGENT_FAILED", message: job.error?.message ?? "failed" },
  };
  await runner.failFromJob(task, job);
  assert.equal(task.status, "failed");
  assert.deepEqual(task.partial, { pushed: false, reason: "AGENT_CLEANUP_NOT_CONFIRMED" });
});

test("onClose never settles early while the process group outlives the leader (injected probe)", async () => {
  const { exe, workspace } = await executableFixture();
  const { spawn, calls } = fakeSpawn();
  const kills = [];
  let alive = true;
  const broker = brokerWith(exe, {
    spawn,
    killProcess: (pid, signal) => kills.push({ pid, signal }),
    probeProcessGroup: () => alive,
    killGraceMs: 100,
    killWaitMs: 5000,
  });
  await broker.init();
  const started = await broker.delegate({ workspace, prompt: "leaky leader" });
  assert.deepEqual(await broker.cancel({ jobId: started.jobId }), { status: "cancellation-requested" });
  assert.deepEqual(kills, [{ pid: -4242, signal: "SIGTERM" }]);
  // The leader emits its handoff and closes stdio while a redirected
  // descendant stays alive in the process group.
  calls[0].child.stdout.emit("data", Buffer.from(agentLine("SHED_RESULT: done\nleaked")));
  finishChild(calls[0].child, null, "SIGTERM");
  assert.equal((await broker.result({ jobId: started.jobId, waitMs: 10 })).status, "running");
  // The armed SIGKILL timer still fires during the leak.
  await sleep(150);
  assert.deepEqual(kills.map((k) => k.signal), ["SIGTERM", "SIGKILL"]);
  assert.equal((await broker.result({ jobId: started.jobId, waitMs: 10 })).status, "running");
  // Only once the group is gone does the job settle as completed cleanup.
  alive = false;
  const result = await broker.result({ jobId: started.jobId, waitMs: 500 });
  assert.equal(result.complete, true);
  assert.equal(result.status, "cancelled");
  assert.equal(result.cleanup.status, "completed");
  assert.match(result.handoff, /leaked/);
});

test("a process group that outlives the termination deadline settles with uncertain cleanup (injected probe)", async () => {
  const { exe, workspace } = await executableFixture();
  const { spawn, calls } = fakeSpawn();
  const kills = [];
  const broker = brokerWith(exe, {
    spawn,
    killProcess: (pid, signal) => kills.push({ pid, signal }),
    probeProcessGroup: () => true,
    killGraceMs: 30,
    killWaitMs: 30,
  });
  await broker.init();
  const started = await broker.delegate({ workspace, prompt: "immortal descendant" });
  await broker.cancel({ jobId: started.jobId });
  finishChild(calls[0].child, null, "SIGTERM");
  const result = await broker.result({ jobId: started.jobId, waitMs: 500 });
  assert.equal(result.complete, false);
  assert.equal(result.taskComplete, true);
  assert.equal(result.cleanup.status, "uncertain");
  assert.deepEqual(kills.map((k) => k.signal), ["SIGTERM", "SIGKILL"]);
});

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

test("cancel kills a stdio-redirected SIGTERM-ignoring descendant before it can write late output (real OS)", { timeout: 30_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "codex-redirected-descendant-"));
  const workspace = path.join(root, "work");
  const home = path.join(root, "home");
  await mkdir(workspace, { recursive: true });
  await mkdir(home, { recursive: true });
  const pidfile = path.join(root, "desc.txt");
  const sentinel = path.join(root, "sentinel.txt");
  const script = path.join(root, "fake-codex.sh");
  await writeFile(script, `#!/bin/sh
( trap '' TERM; sleep 1.6; printf leaked > '${sentinel}' ) </dev/null >/dev/null 2>&1 &
printf '%s\\n' $! > '${pidfile}'
while :; do sleep 0.1; done
`);
  await chmod(script, 0o755);
  // Real spawn/kill/probe: no injected fakes.
  const broker = new CodexAcpBroker({
    advertisedModels: DEFAULT_CODEX_ADVERTISED_MODELS,
    processEnv: { PATH: "/usr/bin:/bin", HOME: home, USER: "shed", LANG: "en_US.UTF-8", [CODEX_EXECUTABLE_ENV]: script },
    killGraceMs: 300,
    killWaitMs: 5000,
  });
  await broker.init();
  const started = await broker.delegate({ workspace, prompt: "hang" });
  let descPid = null;
  for (let i = 0; i < 100 && !descPid; i += 1) {
    try {
      const n = Number((await readFile(pidfile, "utf8")).trim());
      if (Number.isInteger(n) && n > 0) descPid = n;
    } catch {
      // Descendant pid not written yet.
    }
    if (!descPid) await sleep(50);
  }
  assert.ok(descPid, "descendant pid recorded");
  assert.equal(isAlive(descPid), true);
  const t0 = Date.now();
  await broker.cancel({ jobId: started.jobId });
  // The leader dies on SIGTERM and closes stdio; the job must stay running
  // until SIGKILL escalates and kills the redirected descendant.
  assert.equal((await broker.result({ jobId: started.jobId, waitMs: 100 })).status, "running");
  assert.equal(isAlive(descPid), true, "descendant survives SIGTERM");
  const result = await broker.result({ jobId: started.jobId, waitMs: 10_000 });
  const elapsed = Date.now() - t0;
  assert.equal(result.status, "cancelled");
  assert.equal(result.cleanup.status, "completed");
  assert.ok(elapsed >= 300, `result waited for SIGKILL escalation: ${elapsed}ms`);
  assert.equal(isAlive(descPid), false, "descendant killed before result completed");
  // Wait past the descendant's late write time and prove it never wrote.
  await sleep(1800);
  await assert.rejects(readFile(sentinel, "utf8"), /ENOENT/, "late sentinel never written");
  assert.equal(isAlive(descPid), false, "descendant pid is ESRCH");
});

test("codexExecArgv grants read (never write) to linked-worktree git dirs beneath HOME", async () => {
  const { execFileSync } = await import("node:child_process");
  const { realpathSync } = await import("node:fs");
  const git = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  const root = await mkdtemp(path.join(tmpdir(), "codex-linked-wt-"));
  const home = path.join(root, "home");
  const repoDir = path.join(home, "repos", "demo");
  const workspace = path.join(home, "worktrees", "shed-task-1");
  await mkdir(path.dirname(repoDir), { recursive: true });
  await mkdir(path.dirname(workspace), { recursive: true });
  git(["init", "-q", "-b", "main", repoDir], root);
  await writeFile(path.join(repoDir, "README.md"), "hello\n");
  git(["add", "README.md"], repoDir);
  git(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init"], repoDir);
  git(["worktree", "add", "--detach", "-q", workspace, "HEAD"], repoDir);
  const worktreeGitDir = path.join(repoDir, ".git", "worktrees", path.basename(workspace));
  const commonGitDir = path.join(repoDir, ".git");
  // git resolves the worktree path to its realpath (/var -> /private/var),
  // so accept either alias form for the granted directories.
  const variants = (p) => [...new Set([p, realpathSync(p)])];
  const env = { HOME: home, CODEX_HOME: path.join(home, ".codex") };
  for (const permissionMode of [undefined, "approve-all"]) {
    const argv = codexExecArgv({ workspace, env, ...(permissionMode ? { permissionMode } : {}) });
    const fsTable = fsTableFromArgv(argv);
    assert.ok(fsTable.includes(`":minimal" = "read"`), fsTable);
    assert.ok(!fsTable.includes(`${JSON.stringify(home)} = "read"`), `HOME not read: ${fsTable}`);
    assert.ok(fsTable.includes(`${JSON.stringify(env.CODEX_HOME)} = "none"`), `CODEX_HOME none: ${fsTable}`);
    assert.ok(variants(worktreeGitDir).some((p) => fsTable.includes(`${JSON.stringify(p)} = "read"`)), `worktree git read: ${fsTable}`);
    assert.ok(variants(commonGitDir).some((p) => fsTable.includes(`${JSON.stringify(p)} = "read"`)), `commondir read: ${fsTable}`);
    for (const p of variants(worktreeGitDir)) assert.ok(!fsTable.includes(`${JSON.stringify(p)} = "write"`), fsTable);
    for (const p of variants(commonGitDir)) assert.ok(!fsTable.includes(`${JSON.stringify(p)} = "write"`), fsTable);
  }
});

test("codexExecArgv never grants read for a symlinked .git file or a .git file pointing at HOME or CODEX_HOME", async () => {
  const { symlinkSync } = await import("node:fs");
  const root = await mkdtemp(path.join(tmpdir(), "codex-linked-negative-"));
  const home = path.join(root, "home");
  const codexHome = path.join(home, ".codex");
  await mkdir(codexHome, { recursive: true });
  const env = { HOME: home, CODEX_HOME: codexHome };
  // A symlinked .git file is never followed.
  const wsSymlink = path.join(root, "ws-symlink");
  await mkdir(wsSymlink);
  const elsewhere = path.join(root, "elsewhere");
  await mkdir(elsewhere);
  symlinkSync(path.join(elsewhere, "gitdir-target"), path.join(wsSymlink, ".git"));
  let fsTable = fsTableFromArgv(codexExecArgv({ workspace: wsSymlink, env }));
  assert.ok(fsTable.includes(`":minimal" = "read"`), fsTable);
  assert.ok(!fsTable.includes("elsewhere"), fsTable);
  // A .git file pointing at CODEX_HOME is never granted.
  const wsCodex = path.join(root, "ws-codex");
  await mkdir(wsCodex);
  await writeFile(path.join(wsCodex, ".git"), `gitdir: ${codexHome}\n`);
  fsTable = fsTableFromArgv(codexExecArgv({ workspace: wsCodex, env }));
  assert.ok(fsTable.includes(`${JSON.stringify(codexHome)} = "none"`), fsTable);
  assert.ok(!fsTable.includes(`${JSON.stringify(codexHome)} = "read"`), fsTable);
  // A .git file pointing at HOME is never granted.
  const wsHome = path.join(root, "ws-home");
  await mkdir(wsHome);
  await writeFile(path.join(wsHome, ".git"), `gitdir: ${home}\n`);
  fsTable = fsTableFromArgv(codexExecArgv({ workspace: wsHome, env }));
  assert.ok(!fsTable.includes(`${JSON.stringify(home)} = "read"`), fsTable);
  assert.ok(!fsTable.includes(`${JSON.stringify(home)} = "write"`), fsTable);
});

test("codexExecArgv with explicit gitReadPaths ignores a tampered workspace/.git", async () => {
  const { realpathSync } = await import("node:fs");
  const root = await mkdtemp(path.join(tmpdir(), "codex-explicit-ignore-"));
  const home = path.join(root, "home");
  const codexHome = path.join(home, ".codex");
  const sshDir = path.join(home, ".ssh");
  await mkdir(sshDir, { recursive: true });
  await mkdir(codexHome, { recursive: true });
  const safeGitDir = path.join(root, "safe-git");
  await mkdir(safeGitDir);
  const workspace = path.join(root, "ws");
  await mkdir(workspace);
  await writeFile(path.join(workspace, ".git"), `gitdir: ${sshDir}\n`);
  const env = { HOME: home, CODEX_HOME: codexHome };
  const fsTable = fsTableFromArgv(codexExecArgv({ workspace, env, gitReadPaths: [safeGitDir] }));
  const variants = (p) => [...new Set([p, realpathSync(p)])];
  assert.ok(variants(safeGitDir).some((p) => fsTable.includes(`${JSON.stringify(p)} = "read"`)), `safe read: ${fsTable}`);
  for (const p of variants(safeGitDir)) assert.ok(!fsTable.includes(`${JSON.stringify(p)} = "write"`), fsTable);
  for (const p of variants(sshDir)) {
    assert.ok(!fsTable.includes(`${JSON.stringify(p)} = "read"`), `ssh ignored: ${fsTable}`);
    assert.ok(!fsTable.includes(`${JSON.stringify(p)} = "write"`), fsTable);
  }
  assert.ok(!fsTable.includes(`${JSON.stringify(home)} = "read"`), fsTable);
  assert.ok(fsTable.includes(`${JSON.stringify(codexHome)} = "none"`), fsTable);
});

test("codexExecArgv with explicit gitReadPaths [] grants zero external git paths even with a real linked-worktree .git file", async () => {
  const { execFileSync } = await import("node:child_process");
  const { realpathSync } = await import("node:fs");
  const git = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  const root = await mkdtemp(path.join(tmpdir(), "codex-explicit-empty-"));
  const home = path.join(root, "home");
  const repoDir = path.join(home, "repos", "demo");
  const workspace = path.join(home, "worktrees", "shed-task-1");
  await mkdir(path.dirname(repoDir), { recursive: true });
  await mkdir(path.dirname(workspace), { recursive: true });
  git(["init", "-q", "-b", "main", repoDir], root);
  await writeFile(path.join(repoDir, "README.md"), "hello\n");
  git(["add", "README.md"], repoDir);
  git(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init"], repoDir);
  git(["worktree", "add", "--detach", "-q", workspace, "HEAD"], repoDir);
  const worktreeGitDir = path.join(repoDir, ".git", "worktrees", path.basename(workspace));
  const commonGitDir = path.join(repoDir, ".git");
  const env = { HOME: home, CODEX_HOME: path.join(home, ".codex") };
  const fsTable = fsTableFromArgv(codexExecArgv({ workspace, env, gitReadPaths: [] }));
  const variants = (p) => [...new Set([p, realpathSync(p)])];
  assert.ok(fsTable.includes(`":minimal" = "read"`), fsTable);
  assert.ok(fsTable.includes(`${JSON.stringify(workspace)} = "read"`), fsTable);
  for (const p of variants(worktreeGitDir)) assert.ok(!fsTable.includes(`${JSON.stringify(p)} = "read"`), `no worktree git: ${fsTable}`);
  for (const p of variants(commonGitDir)) assert.ok(!fsTable.includes(`${JSON.stringify(p)} = "read"`), `no common git: ${fsTable}`);
});

test("codexExecArgv rejects unsafe explicit gitReadPaths", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "codex-explicit-unsafe-"));
  const home = path.join(root, "home");
  const codexHome = path.join(home, ".codex");
  await mkdir(codexHome, { recursive: true });
  await mkdir(path.join(home, ".ssh"), { recursive: true });
  const workspace = path.join(root, "ws");
  await mkdir(workspace);
  const env = { HOME: home, CODEX_HOME: codexHome };
  for (const bad of [home, codexHome, "/", "relative/path", "./relative", "", "not-array", 42]) {
    const paths = bad === "not-array" ? "not-an-array" : bad === 42 ? 42 : [bad];
    assert.throws(
      () => codexExecArgv({ workspace, env, gitReadPaths: paths }),
      (error) => error.code === "WORKSPACE_INVALID",
      `gitReadPaths ${String(bad)}`,
    );
  }
  const file = path.join(root, "not-dir.txt");
  await writeFile(file, "x\n");
  assert.throws(
    () => codexExecArgv({ workspace, env, gitReadPaths: [file] }),
    (error) => error.code === "WORKSPACE_INVALID",
  );
});

test("standalone codexExecArgv rejects .git pointing to ~/.ssh or denied HOME, and a forged fake gitdir+commondir", async () => {
  const { realpathSync } = await import("node:fs");
  const root = await mkdtemp(path.join(tmpdir(), "codex-standalone-reject-"));
  const home = path.join(root, "home");
  const codexHome = path.join(home, ".codex");
  const sshDir = path.join(home, ".ssh");
  await mkdir(sshDir, { recursive: true });
  await mkdir(codexHome, { recursive: true });
  const env = { HOME: home, CODEX_HOME: codexHome };
  const variants = (p) => [...new Set([p, realpathSync(p)])];
  // Pointing to ~/.ssh
  const wsSsh = path.join(root, "ws-ssh");
  await mkdir(wsSsh);
  await writeFile(path.join(wsSsh, ".git"), `gitdir: ${sshDir}\n`);
  let fsTable = fsTableFromArgv(codexExecArgv({ workspace: wsSsh, env }));
  for (const p of variants(sshDir)) {
    assert.ok(!fsTable.includes(`${JSON.stringify(p)} = "read"`), `ssh not granted: ${fsTable}`);
  }
  // Pointing to HOME itself
  const wsHome = path.join(root, "ws-home2");
  await mkdir(wsHome);
  await writeFile(path.join(wsHome, ".git"), `gitdir: ${home}\n`);
  fsTable = fsTableFromArgv(codexExecArgv({ workspace: wsHome, env }));
  for (const p of variants(home)) {
    assert.ok(!fsTable.includes(`${JSON.stringify(p)} = "read"`), fsTable);
  }
  // Forged workspace subdirectory with fake gitdir + commondir pointing to ~/.ssh
  const wsForged = path.join(root, "ws-forged");
  await mkdir(wsForged);
  const fakeGitDir = path.join(wsForged, "fake-wt-git");
  await mkdir(fakeGitDir);
  await writeFile(path.join(fakeGitDir, "HEAD"), "ref: refs/heads/main\n");
  await writeFile(path.join(fakeGitDir, "gitdir"), `${path.join(wsForged, ".git")}\n`);
  await writeFile(path.join(fakeGitDir, "commondir"), `${sshDir}\n`);
  await writeFile(path.join(wsForged, ".git"), `gitdir: ${fakeGitDir}\n`);
  // Plant decoys so an old naive check would grant ssh: HEAD + objects under ssh
  await writeFile(path.join(sshDir, "HEAD"), "ref: refs/heads/main\n");
  await mkdir(path.join(sshDir, "objects"), { recursive: true });
  fsTable = fsTableFromArgv(codexExecArgv({ workspace: wsForged, env }));
  for (const p of variants(sshDir)) {
    assert.ok(!fsTable.includes(`${JSON.stringify(p)} = "read"`), `forged ssh not granted: ${fsTable}`);
  }
});

test("live catalog paginates, shares probes and pins the advertised default in exec and result", async () => {
  const { exe, workspace } = await executableFixture();
  const { spawn, calls } = fakeSpawn();
  const { PassThrough } = await import("node:stream");
  const broker = brokerWith(exe, { advertisedModels: undefined, spawn(cmd, args, opts) {
    if (args[0] !== "app-server") return spawn(cmd, args, opts);
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.kill = () => child.stdout.end();
    child.stdin.on("data", buf => {
      const { id, method, params } = JSON.parse(buf);
      assert.equal(method, id === 1 ? "initialize" : "model/list");
      const result = id === 1 ? {} : params.cursor
        ? { data: [{ model: "gpt-6.3-astra", isDefault: true }] }
        : { data: [{ model: "gpt-6-sol" }, { model: "--option" }], nextCursor: "next" };
      child.stdout.write(JSON.stringify({ id, result }) + "\n");
    });
    return child;
  } });
  await broker.init();
  const one = await Promise.all([broker.getAdvertisedModels(), broker.getAdvertisedModels()]);
  assert.deepEqual(one[0], ["gpt-6-sol", "gpt-6.3-astra"]);
  assert.equal(one[0], one[1]);
  await assert.rejects(broker.delegate({ workspace, prompt: "check", model: "missing" }), { code: "MODEL_UNAVAILABLE" });
  const { jobId } = await broker.delegate({ workspace, prompt: "check" });
  assert.deepEqual(calls[0].args.slice(-2), ["--model", "gpt-6.3-astra"]);
  finishChild(calls[0].child, 0);
  assert.equal((await broker.result({ jobId, waitMs: 50 })).model, "gpt-6.3-astra");
});
