import "../../acp-runtime/test/isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  AGENT_HOME_ENV,
  AGENT_USER_ENV,
  AgentUserBrokerProxy,
  CHMOD_PATH,
  ENV_PATH,
  SUDO_PATH,
  agentTaskPaths,
  buildAgentCommandArgv,
  buildAgentUserEnv,
  buildAgentUserSudoArgs,
  ensureAgentUserRuntimeAccess,
  importAgentBundle,
  resolveAgentExecPath,
  unlockAgentKeychain,
  resolveAgentUser,
  runAsAgentUser,
} from "../../acp-runtime/agent-user.mjs";
import { ShedTaskRunner } from "../../acp-runtime/shed/tasks.mjs";

const CALLER = { clientId: "0123456789abcdef0123456789abcdef.access", label: "builder-worker" };
const BOT_AUTHOR = { name: "test-app[bot]", email: "123456+test-app[bot]@users.noreply.github.com" };

function sh(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  }).trim();
}

function tryGit(args, cwd) {
  try {
    return sh(args, cwd);
  } catch {
    return null;
  }
}

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

// A bare "GitHub" remote with main (and optionally a feature branch), plus the
// shed owner's clone under reposRoot.
function makeRepos(root, { feature = false } = {}) {
  const remote = path.join(root, "remote.git");
  const seed = path.join(root, "seed");
  const reposRoot = path.join(root, "repos");
  const repoDir = path.join(reposRoot, "exampleteam", "review-fixture");
  mkdirSync(remote, { recursive: true });
  sh(["init", "--bare", "-q", "-b", "main", remote], root);
  sh(["clone", "-q", remote, seed], root);
  writeFileSync(path.join(seed, "README.md"), "hello\n");
  sh(["add", "README.md"], seed);
  sh(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init"], seed);
  sh(["push", "-q", "origin", "main"], seed);
  if (feature) {
    sh(["checkout", "-q", "-b", "shed/feature"], seed);
    writeFileSync(path.join(seed, "feature.txt"), "feature\n");
    sh(["add", "feature.txt"], seed);
    sh(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "feature"], seed);
    sh(["push", "-q", "origin", "shed/feature"], seed);
  }
  mkdirSync(path.dirname(repoDir), { recursive: true });
  sh(["clone", "-q", remote, repoDir], root);
  sh(["config", "user.email", "owner@example.com"], repoDir);
  sh(["config", "user.name", "Owner"], repoDir);
  return { remote, reposRoot, repoDir };
}

// ShedTaskRunner in agent-user mode with real git. Agent-side commands run
// through runAsAgentUser without sudo (same uid in tests, scrubbed env, USER
// set to shed-agent); every owner-side command is recorded with its cwd.
function makeAgentRunner(root, { broker, repos, wrapRun, agentRun, agent = true, extraOptions = {}, sessionBaseUrl, brokers } = {}) {
  const stateDir = path.join(root, "state");
  const agentHome = path.join(root, "shed-agent-home");
  const ownerHome = path.join(root, "worker-1-home");
  const calls = [];
  const realRun = async (command, args, options = {}) => {
    calls.push({ command, args: [...args], cwd: options.cwd });
    if (command === SUDO_PATH && args.includes("-un")) return "shed-agent";
    if (command === CHMOD_PATH) return "";
    if (command === "gh") {
      if (args[0] === "pr" && args[1] === "create") return "https://github.com/exampleteam/review-fixture/pull/7";
      return "";
    }
    return execFileSync(command, args, {
      cwd: options.cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...options.env },
    }).trim();
  };
  const run = wrapRun ? (command, args, options = {}) => wrapRun(command, args, options, realRun) : realRun;
  const runner = new ShedTaskRunner({
    ...(brokers === null ? {} : { brokers: brokers ?? { antigravity: broker } }),
    ...(sessionBaseUrl ? { sessionBaseUrl } : {}),
    reposRoot: repos.reposRoot,
    stateDir,
    owners: ["exampleteam"],
    guard: async () => {},
    env: {
      USER: "worker-1",
      HOME: ownerHome,
      ...(agent ? { [AGENT_USER_ENV]: "shed-agent", [AGENT_HOME_ENV]: agentHome } : {}),
    },
    ...(agent ? { agentUserOptions: { useSudo: false, ...(agentRun ? { agentRun } : {}), ...extraOptions } } : {}),
    run,
  });
  return { runner, calls, stateDir, agentHome };
}

function assertOwnerNeverInAgentPaths(calls, agentHome) {
  for (const call of calls) {
    if (call.cwd) assert.ok(!isInside(path.resolve(call.cwd), agentHome), `owner ran ${call.command} ${call.args.join(" ")} inside agent path ${call.cwd}`);
    if (call.command === "git") {
      for (const arg of call.args) {
        if (arg === "-C") assert.fail(`owner git used -C: ${call.args.join(" ")}`);
        if (path.isAbsolute(arg) && isInside(arg, agentHome)) assert.fail(`owner git touched agent path: ${call.args.join(" ")}`);
      }
      assert.ok(!call.args.includes("worktree"), `agent-user mode must not create owner worktrees: ${call.args.join(" ")}`);
    }
  }
}

test("resolveAgentUser: unset returns null; validates non-root distinct user and separate home", () => {
  assert.equal(resolveAgentUser({ USER: "worker-1", HOME: "/Users/worker-1" }), null);
  assert.equal(resolveAgentUser({ USER: "worker-1", HOME: "/Users/worker-1", [AGENT_USER_ENV]: "   " }), null);

  const resolved = resolveAgentUser({
    USER: "worker-1",
    HOME: "/Users/worker-1",
    [AGENT_USER_ENV]: "shed-agent",
  });
  assert.deepEqual(resolved, {
    user: "shed-agent",
    home: "/Users/shed-agent",
    ownerUser: "worker-1",
    ownerHome: "/Users/worker-1",
  });

  for (const badUser of ["root", "ROOT", "0", "worker-1", "the worker", "../evil", "bad user", "-dash"]) {
    assert.throws(
      () => resolveAgentUser({ USER: "worker-1", HOME: "/Users/worker-1", [AGENT_USER_ENV]: badUser }),
      (err) => err?.code === "AGENT_USER_INVALID",
      `expected ${badUser} to be rejected`,
    );
  }

  for (const badHome of ["relative/path", "/", "/Users", "/Users/worker-1", "/Users/worker-1/"]) {
    assert.throws(
      () =>
        resolveAgentUser({
          USER: "worker-1",
          HOME: "/Users/worker-1",
          [AGENT_USER_ENV]: "shed-agent",
          [AGENT_HOME_ENV]: badHome,
        }),
      (err) => err?.code === "AGENT_USER_INVALID",
      `expected home ${badHome} to be rejected`,
    );
  }
});

test("buildAgentUserEnv and buildAgentUserSudoArgs scrub secrets and rewrite owner executable paths", () => {
  const agentUser = resolveAgentUser({
    USER: "worker-1",
    HOME: "/Users/worker-1",
    [AGENT_USER_ENV]: "shed-agent",
  });
  const parentEnv = {
    USER: "worker-1",
    HOME: "/Users/worker-1",
    PATH: "/Users/worker-1/.local/bin:/opt/homebrew/bin:/usr/bin",
    SAARIUS_ACP_PERMISSION_MODE: "approve-all",
    SAARIUS_ACP_PERMISSION_SOURCE: "owner-file",
    SAARIUS_BUILDER_QUEUE_SECRET: "super-secret-queue-hmac-value-1234567890",
    SAARIUS_BUILDER_GITHUB_APP_ID: "123456",
    SAARIUS_BUILDER_GITHUB_APP_PEM_PATH: "/Users/worker-1/Shed/test-app.pem",
    SAARIUS_ACP_ACCESS_AUD: "a".repeat(64),
    SAARIUS_ACP_REMOTE_CALLERS: "client=label",
    GH_TOKEN: "ghs_secretInstallationToken1234567890",
    GITHUB_TOKEN: "ghp_secretPersonalToken1234567890",
    SSH_AUTH_SOCK: "/private/tmp/com.apple.launchd.xyz/Listeners",
    GROK_EXECUTABLE: "/Users/worker-1/.grok/bin/grok",
    MUSE_EXECUTABLE: "/Users/worker-1/.local/bin/muse",
    CODEX_EXECUTABLE: "/Users/worker-1/.local/bin/codex",
  };
  const env = buildAgentUserEnv(agentUser, parentEnv, {
    execPath: "/opt/homebrew/opt/node@24/bin/node",
  });

  assert.equal(env.USER, "shed-agent");
  assert.equal(env.LOGNAME, "shed-agent");
  assert.equal(env.HOME, "/Users/shed-agent");
  assert.equal(env.TMPDIR, "/tmp");
  assert.equal(env.SAARIUS_ACP_PERMISSION_MODE, "approve-all");
  assert.equal(env.SAARIUS_ACP_PERMISSION_SOURCE, "owner-file");
  assert.equal(env.GROK_EXECUTABLE, "/Users/shed-agent/.grok/bin/grok");
  assert.equal(env.MUSE_EXECUTABLE, "/Users/shed-agent/.local/bin/muse");
  assert.equal(env.CODEX_EXECUTABLE, "/Users/shed-agent/.local/bin/codex");
  assert.ok(!env.PATH.includes("/Users/worker-1"), `PATH must not reference owner home: ${env.PATH}`);
  assert.ok(env.PATH.startsWith("/opt/homebrew/opt/node@24/bin:"), env.PATH);

  for (const forbidden of [
    "SAARIUS_BUILDER_QUEUE_SECRET",
    "SAARIUS_BUILDER_GITHUB_APP_ID",
    "SAARIUS_BUILDER_GITHUB_APP_PEM_PATH",
    "SAARIUS_ACP_ACCESS_AUD",
    "SAARIUS_ACP_REMOTE_CALLERS",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "SSH_AUTH_SOCK",
  ]) {
    assert.equal(env[forbidden], undefined, `${forbidden} must not leak to agent user env`);
  }

  const sudoArgs = buildAgentUserSudoArgs(agentUser, "antigravity", {
    env: parentEnv,
    execPath: "/opt/homebrew/opt/node@24/bin/node",
    workerScriptPath: "/opt/shed/acp-runtime/agent-user-worker.mjs",
  });
  assert.deepEqual(sudoArgs.slice(0, 7), [
    "-n",
    "-u",
    "shed-agent",
    "-H",
    "--",
    "/usr/bin/env",
    "-i",
  ]);
  assert.deepEqual(sudoArgs.slice(-3), [
    "/opt/homebrew/opt/node@24/bin/node",
    "/opt/shed/acp-runtime/agent-user-worker.mjs",
    "antigravity",
  ]);
  assert.ok(!sudoArgs.join(" ").includes("super-secret-queue-hmac"));
  assert.ok(!sudoArgs.join(" ").includes("ghs_secretInstallationToken"));
});

test("ShedTaskRunner.init() verifies the agent user via non-interactive sudo and fails closed when unreachable", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "shed-agent-user-init-"));
  const reposRoot = path.join(root, "repos");
  const stateDir = path.join(root, "state");
  mkdirSync(reposRoot, { recursive: true });
  try {
    const FailingRunner = new ShedTaskRunner({
      reposRoot,
      stateDir,
      owners: ["exampleteam"],
      env: {
        USER: "worker-1",
        HOME: "/Users/worker-1",
        [AGENT_USER_ENV]: "shed-agent",
      },
      run: async () => {
        throw new Error("sudo: a password is required");
      },
    });
    await assert.rejects(
      () => FailingRunner.init(),
      (err) => err?.code === "AGENT_USER_UNAVAILABLE" && /shed-agent/.test(err.message),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("AgentUserBrokerProxy + agent-user-worker.mjs run broker in isolated child process with scrubbed env and live event streaming", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "shed-agent-worker-e2e-"));
  const testBrokerPath = path.join(root, "test-broker.mjs");
  writeFileSync(
    testBrokerPath,
    `export class TestBroker {
      constructor({ processEnv }) {
        this.processEnv = processEnv;
        this.observers = new Set();
        this.active = new Map();
        this.jobs = new Map();
      }
      async init() { return this; }
      verifyModel() {}
      addEventObserver(fn) {
        this.observers.add(fn);
        return () => this.observers.delete(fn);
      }
      async delegate(input) {
        const jobId = "job-worker-1";
        this.active.set(jobId, {
          handle: { sessionKey: "sess-1" },
          turn: { cancel: async () => {} },
        });
        this.jobs.set(jobId, {
          input,
          envSnapshot: {
            USER: this.processEnv.USER,
            HOME: this.processEnv.HOME,
            hasQueueSecret: Boolean(this.processEnv.SAARIUS_BUILDER_QUEUE_SECRET),
            hasGhToken: Boolean(this.processEnv.GH_TOKEN),
          },
          steeredWith: null,
        });
        for (const fn of this.observers) {
          fn(jobId, { type: "job_event", event: "started", timestamp: "2026-10-20T20:00:00.000Z", details: {} });
        }
        return { jobId, backendSessionId: "11111111-2222-3333-4444-555555555555", status: "running" };
      }
      ensureRuntime() {
        return {
          startTurn: ({ text }) => {
            const job = this.jobs.get("job-worker-1");
            if (job) job.steeredWith = text;
            return { promptStarted: Promise.resolve() };
          },
        };
      }
      async steer() {
        const err = new Error("Active-turn steering is unproved");
        err.code = "STEERING_UNSUPPORTED";
        throw err;
      }
      async result({ jobId }) {
        const job = this.jobs.get(jobId);
        this.active.delete(jobId);
        return {
          complete: true,
          active: false,
          status: "completed",
          model: "gemini-4-argon-medium",
          handoff: JSON.stringify(job),
        };
      }
      async cancel({ jobId }) {
        this.active.delete(jobId);
        return { jobId, status: "cancellation-requested" };
      }
      async close() {}
    }\n`,
  );

  const agentUser = resolveAgentUser({
    USER: "worker-1",
    HOME: "/Users/worker-1",
    [AGENT_USER_ENV]: "shed-agent",
    [AGENT_HOME_ENV]: path.join(root, "shed-agent-home"),
  });

  const liveProxy = new AgentUserBrokerProxy({
    harness: "antigravity",
    agentUser,
    useSudo: false,
    brokerModule: testBrokerPath,
    env: {
      USER: "worker-1",
      HOME: "/Users/worker-1",
      SAARIUS_ACP_PERMISSION_MODE: "approve-all",
      SAARIUS_BUILDER_QUEUE_SECRET: "top-secret-do-not-leak-to-worker",
      GH_TOKEN: "ghs_doNotLeakToWorker",
    },
  });

  const observedEvents = [];
  liveProxy.addEventObserver((jobId, event) => {
    observedEvents.push({ jobId, event });
  });

  try {
    await liveProxy.init();
    assert.equal(typeof liveProxy.verifyModel, "function");
    assert.deepEqual(liveProxy.keychain, { status: "absent" }, "worker skips keychain unlock when files are absent");

    const delegated = await liveProxy.delegate({
      workspace: root,
      prompt: "test prompt",
      hostConversationId: "shed-test-1",
    });
    assert.equal(delegated.jobId, "job-worker-1");
    assert.equal(liveProxy.active.has("job-worker-1"), true);

    await assert.rejects(
      () => liveProxy.steer({ jobId: "job-worker-1", message: "steer me" }),
      (err) => err?.code === "STEERING_UNSUPPORTED",
    );
    const viaRuntime = await liveProxy.steerViaRuntime({
      jobId: "job-worker-1",
      taskId: "shed-test-1",
      instruction: "steered via runtime inside worker",
      steerId: "steer-0000aaaa",
    });
    // promptStarted had already resolved inside the worker.
    assert.equal(viaRuntime.steered, true);
    assert.equal(viaRuntime.reached, true);
    assert.ok(viaRuntime.reached_at);

    const res = await liveProxy.result({ jobId: "job-worker-1", waitMs: 1_000 });
    assert.equal(res.complete, true);
    assert.equal(liveProxy.active.has("job-worker-1"), false);
    const payload = JSON.parse(res.handoff);
    assert.deepEqual(payload.envSnapshot, {
      USER: "shed-agent",
      HOME: path.join(root, "shed-agent-home"),
      hasQueueSecret: false,
      hasGhToken: false,
    });
    assert.equal(payload.steeredWith, "steered via runtime inside worker");
    assert.equal(observedEvents.length, 1);
    assert.equal(observedEvents[0].jobId, "job-worker-1");
    assert.equal(observedEvents[0].event.event, "started");
  } finally {
    await liveProxy.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("agent-user worker answers a pending steer with reached: false and relays steer_reached when the prompt starts", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "shed-agent-worker-steer-"));
  const testBrokerPath = path.join(root, "test-broker.mjs");
  writeFileSync(
    testBrokerPath,
    `export class TestBroker {
      constructor() { this.active = new Map([["job-steer-1", { handle: { sessionKey: "s" } }]]); }
      async init() { return this; }
      addEventObserver() { return () => {}; }
      ensureRuntime() {
        return { startTurn: () => ({ promptStarted: new Promise((resolve) => setTimeout(resolve, 150)) }) };
      }
      async close() {}
    }\n`,
  );
  const agentUser = resolveAgentUser({
    USER: "worker-1",
    HOME: "/Users/worker-1",
    [AGENT_USER_ENV]: "shed-agent",
    [AGENT_HOME_ENV]: path.join(root, "shed-agent-home"),
  });
  const proxy = new AgentUserBrokerProxy({
    harness: "antigravity",
    agentUser,
    useSudo: false,
    brokerModule: testBrokerPath,
    env: { USER: "worker-1", HOME: "/Users/worker-1" },
  });
  const events = [];
  proxy.addEventObserver((jobId, event) => events.push({ jobId, event }));
  try {
    await proxy.init();
    const reply = await proxy.steerViaRuntime({ jobId: "job-steer-1", taskId: "shed-test-2", instruction: "late read", steerId: "steer-0000bbbb" });
    assert.deepEqual(reply, { steered: true, reached: false });
    for (let i = 0; i < 50 && events.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(events.length, 1);
    assert.equal(events[0].jobId, "job-steer-1");
    assert.equal(events[0].event.type, "steer_reached");
    assert.equal(events[0].event.steerId, "steer-0000bbbb");
    assert.ok(events[0].event.at);
  } finally {
    await proxy.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("ShedTaskRunner with SAARIUS_ACP_AGENT_USER loads AgentUserBrokerProxy automatically and completes a full task", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "shed-runner-agent-user-e2e-"));
  const remote = path.join(root, "remote.git");
  const seed = path.join(root, "seed");
  const reposRoot = path.join(root, "repos");
  const repoDir = path.join(reposRoot, "exampleteam", "review-fixture");
  const stateDir = path.join(root, "state");
  const testBrokerPath = path.join(root, "runner-test-broker.mjs");

  writeFileSync(
    testBrokerPath,
    `import { writeFileSync } from "node:fs";
    import path from "node:path";
    export class TestBroker {
      constructor({ processEnv }) {
        this.processEnv = processEnv;
        this.observers = new Set();
        this.active = new Map();
      }
      async init() { return this; }
      verifyModel() {}
      addEventObserver(fn) {
        this.observers.add(fn);
        return () => this.observers.delete(fn);
      }
      async delegate({ workspace }) {
        writeFileSync(
          path.join(workspace, "agent-env.json"),
          JSON.stringify({
            USER: this.processEnv.USER,
            HOME: this.processEnv.HOME,
            hasQueueSecret: Boolean(this.processEnv.SAARIUS_BUILDER_QUEUE_SECRET),
          }) + "\\n",
        );
        const jobId = "job-runner-e2e-1";
        for (const fn of this.observers) {
          fn(jobId, { type: "job_event", event: "started", timestamp: "2026-10-20T20:05:00.000Z", details: {} });
        }
        return { jobId, backendSessionId: "22222222-3333-4444-5555-666666666666", status: "running" };
      }
      async result() {
        return {
          complete: true,
          active: false,
          status: "completed",
          model: "gemini-4-argon-medium",
          handoff: "Created agent-env.json in worktree.",
        };
      }
      async close() {}
    }\n`,
  );

  let runner;
  try {
    mkdirSync(remote, { recursive: true });
    sh(["init", "--bare", "-q", "-b", "main", remote], root);
    sh(["clone", "-q", remote, seed], root);
    writeFileSync(path.join(seed, "README.md"), "hello\n");
    sh(["add", "README.md"], seed);
    sh(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init"], seed);
    sh(["push", "-q", "origin", "main"], seed);

    mkdirSync(path.dirname(repoDir), { recursive: true });
    sh(["clone", "-q", remote, repoDir], root);
    sh(["config", "user.email", "owner@example.com"], repoDir);
    sh(["config", "user.name", "Owner"], repoDir);

    runner = new ShedTaskRunner({
      reposRoot,
      stateDir,
      owners: ["exampleteam"],
      guard: async () => {},
      sessionBaseUrl: "https://shed.example.invalid",
      env: {
        USER: "worker-1",
        HOME: path.join(root, "worker-1-home"),
        [AGENT_USER_ENV]: "shed-agent",
        [AGENT_HOME_ENV]: path.join(root, "shed-agent-home"),
        SAARIUS_BUILDER_QUEUE_SECRET: "secret-that-must-not-reach-agent",
      },
      agentUserOptions: {
        useSudo: false,
        brokerModule: testBrokerPath,
      },
      run: async (command, args, options = {}) => {
        if (command === SUDO_PATH) {
          if (args.includes("-un")) return "shed-agent";
          throw new Error(`unexpected sudo call: ${args.join(" ")}`);
        }
        if (command === CHMOD_PATH) return "";
        if (command === "gh") return "https://github.com/exampleteam/review-fixture/pull/2";
        return execFileSync(command, args, {
          cwd: options.cwd,
          encoding: "utf8",
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...options.env },
        }).trim();
      },
    });
    await runner.init();

    const started = await runner.runTask(
      {
        owner: "exampleteam",
        repo: "review-fixture",
        task: "Verify isolated worker execution",
        requested_by: "example-worker",
        harness: "antigravity",
      },
      CALLER,
    );
    const done = await runner.whenTask(started.taskId);
    assert.equal(done.status, "pr_opened");
    assert.equal(done.prUrl, "https://github.com/exampleteam/review-fixture/pull/2");
    assert.equal(done.session_url, "https://shed.example.invalid/s/22222222-3333-4444-5555-666666666666");

    const committedEnv = JSON.parse(sh(["show", `refs/heads/${started.branch}:agent-env.json`], remote));
    assert.deepEqual(committedEnv, {
      USER: "shed-agent",
      HOME: path.join(root, "shed-agent-home"),
      hasQueueSecret: false,
    });
  } finally {
    await runner?.closeBrokers();
    rmSync(root, { recursive: true, force: true });
  }
});

test("agent-user mode: agent-owned clone, tampered clone config/hooks never run, owner never touches agent paths, delivery from imported sha", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "shed-agent-clone-"));
  const pwnLog = path.join(root, "pwned.log");
  const hook = path.join(root, "hook.sh");
  writeFileSync(hook, `#!/bin/sh\necho "$USER" >> ${pwnLog}\nexit 0\n`);
  chmodSync(hook, 0o755);
  let runner;
  try {
    const repos = makeRepos(root);
    const seen = {};
    const broker = {
      harness: "antigravity",
      active: new Map(),
      async delegate({ workspace }) {
        seen.workspace = workspace;
        // P2: agent-side git works in its own self-contained clone (no
        // linked worktree, no reference to the owner's .git).
        seen.gitDirIsDirectory = statSync(path.join(workspace, ".git")).isDirectory();
        seen.commonDir = sh(["rev-parse", "--path-format=absolute", "--git-common-dir"], workspace);
        seen.alternates = existsSync(path.join(workspace, ".git", "objects", "info", "alternates"));
        seen.branch = sh(["rev-parse", "--abbrev-ref", "HEAD"], workspace);
        seen.author = sh(["config", "user.email"], workspace);
        seen.remotes = sh(["remote"], workspace);
        writeFileSync(path.join(workspace, "fix.txt"), "fixed by agent\n");
        sh(["add", "fix.txt"], workspace);
        sh(["commit", "-q", "-m", "agent commit"], workspace);
        // Then a compromised agent poisons its own clone for whoever runs git next.
        const cfg = path.join(workspace, ".git", "config");
        writeFileSync(cfg, `${readFileSync(cfg, "utf8")}[core]\n\tfsmonitor = ${hook}\n\tsshCommand = ${hook}\n\thooksPath = ${path.join(workspace, ".git", "evil-hooks")}\n[url "ext::${hook}"]\n\tinsteadOf = https://\n`);
        for (const dir of ["hooks", "evil-hooks"]) {
          mkdirSync(path.join(workspace, ".git", dir), { recursive: true });
          for (const name of ["pre-commit", "post-commit", "reference-transaction", "pre-push", "post-checkout"]) {
            writeFileSync(path.join(workspace, ".git", dir, name), `#!/bin/sh\n${hook}\n`, { mode: 0o755 });
          }
        }
        writeFileSync(path.join(workspace, "leftover.txt"), "uncommitted leftover\n");
        return { jobId: "job-clone-1", status: "running" };
      },
      async result() {
        return { complete: true, status: "completed", handoff: "Done." };
      },
    };
    const h = makeAgentRunner(root, { broker, repos });
    runner = h.runner;
    await runner.init();
    const started = await runner.runTask(
      { owner: "exampleteam", repo: "review-fixture", task: "Fix the bug", requested_by: "example-worker", harness: "antigravity" },
      CALLER,
      { branchPrefix: "builder/", draft: false, commitAuthor: BOT_AUTHOR },
    );
    const final = await runner.whenTask(started.taskId);
    assert.equal(final.status, "pr_opened", JSON.stringify(final));

    const paths = agentTaskPaths(runner.agentUser, started.taskId);
    assert.equal(seen.workspace, paths.work);
    assert.ok(isInside(seen.workspace, h.agentHome));
    assert.equal(seen.gitDirIsDirectory, true);
    assert.equal(seen.commonDir, path.join(realpathSync(root), path.relative(root, paths.work), ".git"));
    assert.equal(seen.alternates, false);
    assert.equal(seen.branch, started.branch);
    assert.equal(seen.author, BOT_AUTHOR.email);
    assert.equal(seen.remotes, "", "agent clone has no remote to the owner or GitHub");

    assert.equal(existsSync(pwnLog), false, "no hook, fsmonitor, sshCommand or insteadOf from the agent clone may run anywhere");
    assertOwnerNeverInAgentPaths(h.calls, h.agentHome);

    const pushed = sh(["rev-parse", `refs/heads/${started.branch}`], repos.remote);
    assert.equal(pushed, final.headSha);
    assert.equal(final.commitsAhead, 2);
    assert.equal(sh(["show", `${pushed}:fix.txt`], repos.remote), "fixed by agent");
    assert.equal(sh(["show", `${pushed}:leftover.txt`], repos.remote), "uncommitted leftover");
    assert.equal(sh(["log", "-1", "--format=%an <%ae>", pushed], repos.remote), `${BOT_AUTHOR.name} <${BOT_AUTHOR.email}>`);

    const push = h.calls.find((c) => c.command === "git" && c.args[0] === "push");
    assert.deepEqual(push.args, ["push", "--quiet", "origin", `${final.headSha}:refs/heads/${started.branch}`], "push names the checked sha, never HEAD, never -f");
    assert.equal(push.cwd, repos.repoDir);
    assert.ok(h.calls.some((c) => c.command === "git" && c.args.includes("verify") && c.args.includes("bundle")), "bundle verified");

    // Cleanup: agent task root gone, owner handoff refs/files gone.
    assert.equal(existsSync(paths.root), false);
    assert.equal(tryGit(["rev-parse", "--verify", `refs/shed/incoming/${started.taskId}`], repos.repoDir), null);
    assert.equal(tryGit(["rev-parse", "--verify", `refs/shed/base/${started.taskId}`], repos.repoDir), null);
    assert.deepEqual(sh(["for-each-ref", "--format=%(refname)", "refs/shed/keep"], repos.repoDir), "");
    assert.equal(tryGit(["rev-parse", "--verify", `refs/heads/${started.branch}`], repos.repoDir), null, "no local branch in the owner's clone");
  } finally {
    await runner?.closeBrokers();
    rmSync(root, { recursive: true, force: true });
  }
});

test("agent-user mode: agent moving its branch after handoff does not change the pushed sha", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "shed-agent-move-"));
  let runner;
  try {
    const repos = makeRepos(root);
    let workspace;
    const broker = {
      harness: "antigravity",
      active: new Map(),
      async delegate(input) {
        workspace = input.workspace;
        writeFileSync(path.join(workspace, "fix.txt"), "checked change\n");
        return { jobId: "job-move-1", status: "running" };
      },
      async result() {
        return { complete: true, status: "completed", handoff: "Done." };
      },
    };
    let moved = false;
    const h = makeAgentRunner(root, {
      broker,
      repos,
      wrapRun: async (command, args, options, next) => {
        if (command === "git" && args[0] === "push" && !moved) {
          // A still-running agent process rewrites its clone between the
          // owner's checks and the push.
          moved = true;
          writeFileSync(path.join(workspace, "fix.txt"), "post-handoff swap\n");
          writeFileSync(path.join(workspace, "evil.txt"), "post-handoff\n");
          sh(["add", "-A"], workspace);
          sh(["-c", "user.email=a@a", "-c", "user.name=a", "commit", "-q", "--amend", "-m", "swapped"], workspace);
        }
        return next(command, args, options);
      },
    });
    runner = h.runner;
    await runner.init();
    const started = await runner.runTask(
      { owner: "exampleteam", repo: "review-fixture", task: "Fix", requested_by: "example-worker", harness: "antigravity" },
      CALLER,
      { refuseWorkflows: true },
    );
    const final = await runner.whenTask(started.taskId);
    assert.equal(moved, true);
    assert.equal(final.status, "pr_opened");
    const pushed = sh(["rev-parse", `refs/heads/${started.branch}`], repos.remote);
    assert.equal(pushed, final.headSha, "pushed sha is the one that was checked");
    assert.equal(sh(["show", `${pushed}:fix.txt`], repos.remote), "checked change");
    assert.equal(tryGit(["show", `${pushed}:evil.txt`], repos.remote), null);
  } finally {
    await runner?.closeBrokers();
    rmSync(root, { recursive: true, force: true });
  }
});

test("agent-user mode: existing headBranch is pushed fast-forward by sha", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "shed-agent-head-"));
  let runner;
  try {
    const repos = makeRepos(root, { feature: true });
    const featureStart = sh(["rev-parse", "refs/heads/shed/feature"], repos.remote);
    const broker = {
      harness: "antigravity",
      active: new Map(),
      async delegate({ workspace }) {
        assert.equal(sh(["rev-parse", "HEAD"], workspace), featureStart);
        writeFileSync(path.join(workspace, "feature.txt"), "feature, improved\n");
        return { jobId: "job-head-1", status: "running" };
      },
      async result() {
        return { complete: true, status: "completed", handoff: "Done." };
      },
    };
    const h = makeAgentRunner(root, { broker, repos });
    runner = h.runner;
    await runner.init();
    const started = await runner.runTask(
      { owner: "exampleteam", repo: "review-fixture", task: "Improve", requested_by: "example-worker", harness: "antigravity", headBranch: "shed/feature" },
      CALLER,
    );
    const final = await runner.whenTask(started.taskId);
    assert.equal(final.status, "pushed", JSON.stringify(final));
    const pushed = sh(["rev-parse", "refs/heads/shed/feature"], repos.remote);
    assert.equal(pushed, final.headSha);
    assert.equal(sh(["rev-parse", `${pushed}^`], repos.remote), featureStart, "fast-forward of the existing branch");
    assertOwnerNeverInAgentPaths(h.calls, h.agentHome);
  } finally {
    await runner?.closeBrokers();
    rmSync(root, { recursive: true, force: true });
  }
});

test("agent-user mode: no_changes, and cancel keeps the agent's work at refs/shed/keep via the verified bundle", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "shed-agent-keep-"));
  let runner;
  try {
    const repos = makeRepos(root);
    let mode = "noop";
    let release;
    const broker = {
      harness: "antigravity",
      active: new Map(),
      async delegate({ workspace }) {
        if (mode === "cancel") writeFileSync(path.join(workspace, "wip.txt"), "work in progress\n");
        return { jobId: `job-${mode}`, status: "running" };
      },
      async result() {
        if (mode === "cancel") {
          await new Promise((resolve) => {
            release = resolve;
          });
          return { complete: true, status: "cancelled", handoff: "" };
        }
        return { complete: true, status: "completed", handoff: "Nothing to do." };
      },
      async cancel() {
        release?.();
        return { status: "cancellation-requested" };
      },
    };
    const h = makeAgentRunner(root, { broker, repos });
    runner = h.runner;
    await runner.init();

    const first = await runner.runTask({ owner: "exampleteam", repo: "review-fixture", task: "Nothing", requested_by: "example-worker", harness: "antigravity" }, CALLER);
    const noop = await runner.whenTask(first.taskId);
    assert.equal(noop.status, "no_changes");
    assert.equal(existsSync(agentTaskPaths(runner.agentUser, first.taskId).root), false);

    mode = "cancel";
    const second = await runner.runTask({ owner: "exampleteam", repo: "review-fixture", task: "Cancel me", requested_by: "example-worker", harness: "antigravity" }, CALLER);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await runner.cancel({ taskId: second.taskId });
    const cancelled = await runner.whenTask(second.taskId);
    assert.equal(cancelled.status, "cancelled");
    const kept = sh(["rev-parse", "--verify", `refs/shed/keep/${second.taskId}`], repos.repoDir);
    assert.equal(sh(["show", `${kept}:wip.txt`], repos.repoDir), "work in progress");
    assert.equal(tryGit(["rev-parse", "--verify", `refs/heads/${second.branch}`], repos.remote), null, "nothing pushed on cancel");
    assert.equal(existsSync(agentTaskPaths(runner.agentUser, second.taskId).root), false);
    assertOwnerNeverInAgentPaths(h.calls, h.agentHome);
  } finally {
    await runner?.closeBrokers();
    rmSync(root, { recursive: true, force: true });
  }
});

test("importAgentBundle rejects malformed and hostile bundles without creating refs", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "shed-agent-bundle-"));
  try {
    const repos = makeRepos(root);
    const run = async (command, args, options = {}) =>
      execFileSync(command, args, { cwd: options.cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();
    const taskId = "shed-20261021T000000Z-abcdef";
    const startSha = sh(["rev-parse", "HEAD"], repos.repoDir);
    const agentRepo = path.join(root, "agent-repo");
    sh(["clone", "-q", repos.remote, agentRepo], root);
    writeFileSync(path.join(agentRepo, "a.txt"), "a\n");
    sh(["add", "a.txt"], agentRepo);
    sh(["-c", "user.email=a@a", "-c", "user.name=a", "commit", "-q", "-m", "a"], agentRepo);

    const cases = {};
    cases.garbage = path.join(root, "garbage.bundle");
    writeFileSync(cases.garbage, "# v2 git bundle\nnot really\n\x00\x01\x02");
    cases.empty = path.join(root, "empty.bundle");
    writeFileSync(cases.empty, "");
    cases.twoHeads = path.join(root, "two-heads.bundle");
    sh(["branch", "evil"], agentRepo);
    sh(["bundle", "create", "-q", cases.twoHeads, "HEAD", "refs/heads/evil", `^${startSha}`], agentRepo);
    cases.notHead = path.join(root, "not-head.bundle");
    sh(["bundle", "create", "-q", cases.notHead, "refs/heads/evil", `^${startSha}`], agentRepo);
    // Prerequisite the owner's clone does not have.
    const orphanRepo = path.join(root, "orphan");
    sh(["init", "-q", "-b", "main", orphanRepo], root);
    writeFileSync(path.join(orphanRepo, "o.txt"), "o\n");
    sh(["add", "o.txt"], orphanRepo);
    sh(["-c", "user.email=a@a", "-c", "user.name=a", "commit", "-q", "-m", "o1"], orphanRepo);
    const orphanBase = sh(["rev-parse", "HEAD"], orphanRepo);
    writeFileSync(path.join(orphanRepo, "o.txt"), "o2\n");
    sh(["-c", "user.email=a@a", "-c", "user.name=a", "commit", "-qam", "o2"], orphanRepo);
    cases.missingPrereq = path.join(root, "missing-prereq.bundle");
    sh(["bundle", "create", "-q", cases.missingPrereq, "HEAD", `^${orphanBase}`], orphanRepo);

    for (const [name, bundlePath] of Object.entries(cases)) {
      await assert.rejects(
        () => importAgentBundle({ repoDir: repos.repoDir, bundlePath, taskId, run }),
        (err) => err?.code === "AGENT_BUNDLE_INVALID",
        `${name} bundle must be rejected`,
      );
      assert.equal(tryGit(["rev-parse", "--verify", `refs/shed/incoming/${taskId}`], repos.repoDir), null, `${name}: no incoming ref`);
    }
    assert.equal(tryGit(["rev-parse", "--verify", "refs/heads/evil"], repos.repoDir), null, "extra bundle refs never land");

    const good = path.join(root, "good.bundle");
    sh(["bundle", "create", "-q", good, "HEAD", `^${startSha}`], agentRepo);
    const sha = await importAgentBundle({ repoDir: repos.repoDir, bundlePath: good, taskId, run });
    assert.equal(sha, sh(["rev-parse", "HEAD"], agentRepo));
    assert.equal(sh(["rev-parse", `refs/shed/incoming/${taskId}`], repos.repoDir), sha);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("agent-user mode: a hostile hand-back bundle fails the task and pushes nothing", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "shed-agent-hostile-"));
  let runner;
  try {
    const repos = makeRepos(root);
    const broker = {
      harness: "antigravity",
      active: new Map(),
      async delegate({ workspace }) {
        writeFileSync(path.join(workspace, "fix.txt"), "x\n");
        return { jobId: "job-hostile-1", status: "running" };
      },
      async result() {
        return { complete: true, status: "completed", handoff: "Done." };
      },
    };
    let agentUser;
    const agentRun = async (command, args, options = {}) => {
      if (command === "git" && args.includes("bundle") && args.includes("create") && options.outputFile) {
        writeFileSync(options.outputFile, "# v2 git bundle\ndeadbeef HEAD\n\nPACKgarbage", { flag: "wx", mode: 0o600 });
        return "";
      }
      return runAsAgentUser(agentUser, command, args, { useSudo: false, ...options });
    };
    const h = makeAgentRunner(root, { broker, repos, agentRun });
    runner = h.runner;
    agentUser = runner.agentUser;
    await runner.init();
    const started = await runner.runTask({ owner: "exampleteam", repo: "review-fixture", task: "Fix", requested_by: "example-worker", harness: "antigravity" }, CALLER);
    const final = await runner.whenTask(started.taskId);
    assert.equal(final.status, "failed");
    assert.equal(final.error?.code, "AGENT_BUNDLE_INVALID");
    assert.equal(tryGit(["rev-parse", "--verify", `refs/heads/${started.branch}`], repos.remote), null);
    assert.ok(!h.calls.some((c) => c.command === "git" && c.args[0] === "push"), "no push after a rejected bundle");
    assert.ok(!h.calls.some((c) => c.command === "gh"), "no PR after a rejected bundle");
  } finally {
    await runner?.closeBrokers();
    rmSync(root, { recursive: true, force: true });
  }
});

test("agent-user mode: a failed isolation step fails the task closed before the agent starts", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "shed-agent-failclosed-"));
  let runner;
  try {
    const repos = makeRepos(root);
    let delegated = false;
    const broker = {
      harness: "antigravity",
      active: new Map(),
      async delegate() {
        delegated = true;
        return { jobId: "job-never", status: "running" };
      },
      async result() {
        return { complete: true, status: "completed" };
      },
    };
    const agentRun = async (command) => {
      if (command === "/bin/mkdir") {
        const error = new Error("sudo: a password is required");
        error.code = "AGENT_COMMAND_FAILED";
        throw error;
      }
      return "";
    };
    const h = makeAgentRunner(root, { broker, repos, agentRun });
    runner = h.runner;
    await runner.init();
    const result = await runner.runTask({ owner: "exampleteam", repo: "review-fixture", task: "Fix", requested_by: "example-worker", harness: "antigravity" }, CALLER);
    const final = result.taskId ? await runner.whenTask(result.taskId) : result;
    assert.equal(final.status, "failed", JSON.stringify(final));
    assert.equal(final.error?.code, "AGENT_CLONE_FAILED");
    assert.equal(delegated, false, "the agent never starts without its isolated clone");
    assert.ok(!h.calls.some((c) => c.command === "git" && c.args[0] === "push"));
    assert.equal(tryGit(["rev-parse", "--verify", `refs/shed/base/${result.taskId}`], repos.repoDir), null, "base ref cleaned up");

    // Runtime read grant failure rejects the broker load (no silent fallback).
    const agentUser = resolveAgentUser({ USER: "worker-1", HOME: root, [AGENT_USER_ENV]: "shed-agent", [AGENT_HOME_ENV]: path.join(root, "agent") });
    const workerScriptPath = path.join(root, "runtime", "acp-runtime", "agent-user-worker.mjs");
    await assert.rejects(
      () => ensureAgentUserRuntimeAccess({ agentUser, workerScriptPath, run: async () => { throw new Error("chmod: Operation not permitted"); } }),
      /Operation not permitted/,
    );
  } finally {
    await runner?.closeBrokers();
    rmSync(root, { recursive: true, force: true });
  }
});

test("runAsAgentUser: sudo argv scrubbed env, cwd /tmp, non-zero exit and oversized output reject", async () => {
  const agentUser = resolveAgentUser({ USER: "worker-1", HOME: "/Users/worker-1", [AGENT_USER_ENV]: "shed-agent" });
  const { file, argv } = buildAgentCommandArgv(agentUser, "git", ["status"], {
    env: { LANG: "en_US.UTF-8", GH_TOKEN: "ghs_nope", SAARIUS_BUILDER_QUEUE_SECRET: "nope", SSH_AUTH_SOCK: "/tmp/sock", SAARIUS_ACP_ACCESS_AUD: "nope" },
    execPath: "/opt/homebrew/opt/node@24/bin/node",
  });
  assert.equal(file, SUDO_PATH);
  assert.deepEqual(argv.slice(0, 7), ["-n", "-u", "shed-agent", "-H", "--", ENV_PATH, "-i"]);
  assert.deepEqual(argv.slice(-2), ["git", "status"]);
  const joined = argv.join(" ");
  for (const leaked of ["ghs_nope", "QUEUE_SECRET", "SSH_AUTH_SOCK", "ACCESS_AUD", "/Users/worker-1"]) assert.ok(!joined.includes(leaked), `${leaked} leaked`);
  assert.ok(argv.includes("GIT_TERMINAL_PROMPT=0"));

  const root = mkdtempSync(path.join(tmpdir(), "shed-agent-run-"));
  try {
    const local = resolveAgentUser({ USER: "worker-1", HOME: "/Users/worker-1", [AGENT_USER_ENV]: "shed-agent", [AGENT_HOME_ENV]: root });
    assert.equal(await runAsAgentUser(local, "/bin/pwd", [], { useSudo: false }), realpathSync("/tmp"));
    assert.equal(await runAsAgentUser(local, "/bin/sh", ["-c", 'printf "%s" "$USER:${GH_TOKEN:-none}"'], { useSudo: false, env: { GH_TOKEN: "x" } }), "shed-agent:none");
    await assert.rejects(() => runAsAgentUser(local, "/bin/sh", ["-c", "exit 3"], { useSudo: false }), (err) => err?.code === "AGENT_COMMAND_FAILED");
    const out = path.join(root, "out.bin");
    await assert.rejects(
      () => runAsAgentUser(local, "/bin/sh", ["-c", "head -c 4096 /dev/zero"], { useSudo: false, outputFile: out, maxOutputBytes: 1024 }),
      (err) => err?.code === "AGENT_OUTPUT_TOO_LARGE",
    );
    writeFileSync(path.join(root, "exists.bin"), "x");
    await assert.rejects(() => runAsAgentUser(local, "/bin/echo", ["hi"], { useSudo: false, outputFile: path.join(root, "exists.bin") }), /EEXIST/);
    const ok = path.join(root, "ok.bin");
    await runAsAgentUser(local, "/bin/echo", ["hi"], { useSudo: false, outputFile: ok });
    assert.equal(readFileSync(ok, "utf8"), "hi\n");
    assert.equal(statSync(ok).mode & 0o777, 0o600);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("SAARIUS_ACP_AGENT_USER unset: runner uses an owner worktree exactly as before (no sudo, no clone, HEAD push)", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "shed-agent-unset-"));
  let runner;
  try {
    const repos = makeRepos(root);
    const seen = {};
    const broker = {
      harness: "antigravity",
      active: new Map(),
      async delegate({ workspace }) {
        seen.workspace = workspace;
        seen.dotGitIsFile = statSync(path.join(workspace, ".git")).isFile();
        writeFileSync(path.join(workspace, "fix.txt"), "x\n");
        return { jobId: "job-unset-1", status: "running" };
      },
      async result() {
        return { complete: true, status: "completed", handoff: "Done." };
      },
    };
    const h = makeAgentRunner(root, { broker, repos, agent: false });
    runner = h.runner;
    assert.equal(runner.agentUser, null);
    assert.equal(runner.agentRun, null);
    assert.equal(runner.handoffDir, null);
    await runner.init();
    const started = await runner.runTask({ owner: "exampleteam", repo: "review-fixture", task: "Fix", requested_by: "example-worker", harness: "antigravity" }, CALLER);
    const final = await runner.whenTask(started.taskId);
    assert.equal(final.status, "pr_opened");
    assert.equal(seen.workspace, path.join(h.stateDir, "worktrees", started.taskId));
    assert.equal(seen.dotGitIsFile, true, "linked owner worktree");
    assert.ok(!h.calls.some((c) => c.command === SUDO_PATH || c.command === CHMOD_PATH));
    assert.ok(!h.calls.some((c) => c.command === "git" && c.args.includes("bundle")));
    assert.ok(h.calls.some((c) => c.command === "git" && c.args[0] === "worktree" && c.args[1] === "add"));
    const push = h.calls.find((c) => c.command === "git" && c.args[0] === "push");
    assert.deepEqual(push.args, ["push", "--quiet", "-u", "origin", `HEAD:refs/heads/${started.branch}`]);
    assert.equal(existsSync(path.join(h.stateDir, "handoff")), false);
  } finally {
    await runner?.closeBrokers();
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveAgentExecPath: an owner-home node is replaced by a system node or fails closed; PATH never lists owner-home dirs", () => {
  const agentUser = resolveAgentUser({ USER: "worker-1", HOME: "/Users/worker-1", [AGENT_USER_ENV]: "shed-agent" });
  assert.equal(resolveAgentExecPath(agentUser, "/opt/homebrew/opt/node@24/bin/node"), "/opt/homebrew/opt/node@24/bin/node");
  const mise = "/Users/worker-1/.local/share/mise/installs/node/24/bin/node";
  assert.equal(resolveAgentExecPath(agentUser, mise, { exists: (p) => p === "/opt/homebrew/bin/node" }), "/opt/homebrew/bin/node");
  assert.throws(() => resolveAgentExecPath(agentUser, mise, { exists: () => false }), (err) => err?.code === "AGENT_NODE_UNAVAILABLE");
  const env = buildAgentUserEnv(agentUser, {}, { execPath: mise });
  assert.ok(!env.PATH.includes("/Users/worker-1"), env.PATH);
  const proxyArgs = buildAgentUserSudoArgs(agentUser, "antigravity", { env: {}, execPath: "/opt/homebrew/opt/node@24/bin/node", workerScriptPath: "/opt/shed/acp-runtime/agent-user-worker.mjs" });
  assert.ok(!proxyArgs.join(" ").includes("/Users/worker-1"));
});

test("unlockAgentKeychain: skips when keychain or password file is absent, unlocks when present, never leaks the password", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "shed-agent-keychain-"));
  try {
    const calls = [];
    const run = async (command, args) => {
      calls.push({ command, args });
      return "";
    };
    assert.deepEqual(await unlockAgentKeychain({ home: root, run }), { status: "absent" });
    assert.deepEqual(await unlockAgentKeychain({ home: undefined, run }), { status: "absent" });
    const kcDir = path.join(root, "Library", "Keychains");
    mkdirSync(kcDir, { recursive: true });
    writeFileSync(path.join(kcDir, "login.keychain-db"), "");
    assert.deepEqual(await unlockAgentKeychain({ home: root, run }), { status: "absent" }, "no password file: skip");
    assert.equal(calls.length, 0);

    const secret = "0123456789abcdef0123456789abcdef";
    mkdirSync(path.join(root, ".config", "ai-shed"), { recursive: true });
    writeFileSync(path.join(root, ".config", "ai-shed", "keychain-pass"), `${secret}\n`, { mode: 0o600 });
    assert.deepEqual(await unlockAgentKeychain({ home: root, run }), { status: "unlocked" });
    assert.deepEqual(calls[0], { command: "/usr/bin/security", args: ["unlock-keychain", "-p", secret, path.join(kcDir, "login.keychain-db")] });

    const failing = async () => {
      throw Object.assign(new Error(`security unlock-keychain -p ${secret} failed`), { stderr: `bad password ${secret}` });
    };
    const failed = await unlockAgentKeychain({ home: root, run: failing });
    assert.equal(failed.status, "failed");
    assert.ok(!JSON.stringify(failed).includes(secret), "password must not appear in the status");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runAsAgentUser: an output write failure while the agent is still streaming rejects promptly without an unhandled rejection", async () => {
  const unhandled = [];
  const spy = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", spy);
  const root = mkdtempSync(path.join(tmpdir(), "shed-agent-enospc-"));
  try {
    const local = resolveAgentUser({ USER: "worker-1", HOME: "/Users/worker-1", [AGENT_USER_ENV]: "shed-agent", [AGENT_HOME_ENV]: root });
    let writes = 0;
    let closed = false;
    const openOutput = async () => ({
      write: async () => {
        writes += 1;
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
      },
      close: async () => {
        closed = true;
      },
    });
    const started = Date.now();
    await assert.rejects(
      () => runAsAgentUser(local, "/bin/sh", ["-c", "head -c 20000000 /dev/zero; sleep 30"], { useSudo: false, outputFile: path.join(root, "out.bundle"), openOutput, timeoutMs: 60_000 }),
      (err) => err?.code === "AGENT_OUTPUT_WRITE_FAILED" && /ENOSPC/.test(err.message),
    );
    assert.ok(Date.now() - started < 15_000, "producer is stopped instead of waiting for it to finish");
    assert.equal(writes, 1, "no further writes after the first failure");
    assert.equal(closed, true, "output handle closed");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", spy);
    rmSync(root, { recursive: true, force: true });
  }
});

test("agent-user mode: a hand-back write failure fails the task closed (no push, no PR, no unhandled rejection)", async () => {
  const unhandled = [];
  const spy = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", spy);
  const root = mkdtempSync(path.join(tmpdir(), "shed-agent-enospc-task-"));
  let runner;
  try {
    const repos = makeRepos(root);
    const broker = {
      harness: "antigravity",
      active: new Map(),
      async delegate({ workspace }) {
        writeFileSync(path.join(workspace, "fix.txt"), "x\n");
        return { jobId: "job-enospc-1", status: "running" };
      },
      async result() {
        return { complete: true, status: "completed", handoff: "Done." };
      },
    };
    let agentUser;
    const failingOpen = async () => ({
      write: async () => {
        throw Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });
      },
      close: async () => {},
    });
    const agentRun = (command, args, options = {}) =>
      runAsAgentUser(agentUser, command, args, { useSudo: false, ...options, ...(options.outputFile ? { openOutput: failingOpen } : {}) });
    const h = makeAgentRunner(root, { broker, repos, agentRun });
    runner = h.runner;
    agentUser = runner.agentUser;
    await runner.init();
    const started = await runner.runTask({ owner: "exampleteam", repo: "review-fixture", task: "Fix", requested_by: "example-worker", harness: "antigravity" }, CALLER);
    const final = await runner.whenTask(started.taskId);
    assert.equal(final.status, "failed", JSON.stringify(final));
    assert.equal(final.error?.code, "AGENT_EXPORT_FAILED");
    assert.match(final.error?.message ?? "", /EIO/);
    assert.ok(!h.calls.some((c) => c.command === "git" && c.args[0] === "push"), "no push");
    assert.ok(!h.calls.some((c) => c.command === "gh"), "no PR");
    assert.equal(tryGit(["rev-parse", "--verify", `refs/heads/${started.branch}`], repos.remote), null);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", spy);
    await runner?.closeBrokers();
    rmSync(root, { recursive: true, force: true });
  }
});

const SESSION_A = "33333333-4444-5555-6666-777777777777";
const SESSION_B = "44444444-5555-6666-7777-888888888888";

function prBodyOf(calls) {
  const create = calls.find((c) => c.command === "gh" && c.args[0] === "pr" && c.args[1] === "create");
  return create ? create.args[create.args.indexOf("--body") + 1] : null;
}

test("agent-user mode records the ACP session id from delegate or only later from result, saves the session, and links it in the PR body", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "shed-agent-session-"));
  const brokerPath = path.join(root, "late-session-broker.mjs");
  writeFileSync(
    brokerPath,
    `import { writeFileSync } from "node:fs";
    import path from "node:path";
    export class TestBroker {
      constructor() { this.observers = new Set(); this.active = new Map(); this.calls = 0; }
      async init() { return this; }
      addEventObserver(fn) { this.observers.add(fn); return () => this.observers.delete(fn); }
      async delegate({ workspace, prompt }) {
        writeFileSync(path.join(workspace, "fix.txt"), "x\\n");
        const late = prompt.includes("LATE");
        const jobId = late ? "job-late" : "job-early";
        this.active.set(jobId, { handle: late ? {} : { backendSessionId: "${SESSION_A}" } });
        for (const fn of this.observers) fn(jobId, { type: "job_event", event: "started", timestamp: "2026-10-21T02:00:00.000Z", details: {} });
        return late ? { jobId, status: "running" } : { jobId, status: "running", backendSessionId: "${SESSION_A}" };
      }
      async result({ jobId }) {
        this.calls += 1;
        const entry = this.active.get(jobId);
        if (jobId === "job-late" && !entry.handle.backendSessionId) {
          // The ACP session id becomes known only after delegate() returned.
          entry.handle.backendSessionId = "${SESSION_B}";
          return { complete: false, active: true, status: "running" };
        }
        this.active.delete(jobId);
        return { complete: true, active: false, status: "completed", handoff: "Done." };
      }
      async close() {}
    }\n`,
  );
  let runner;
  try {
    const repos = makeRepos(root);
    const h = makeAgentRunner(root, {
      repos,
      brokers: null,
      sessionBaseUrl: "https://shed.example.invalid",
      extraOptions: { brokerModule: brokerPath },
    });
    runner = h.runner;
    await runner.init();
    for (const [label, expected] of [["EARLY", SESSION_A], ["LATE", SESSION_B]]) {
      h.calls.length = 0;
      const started = await runner.runTask(
        { owner: "exampleteam", repo: "review-fixture", task: `Fix ${label}`, requested_by: "example-worker", harness: "antigravity" },
        CALLER,
        { prBody: "Caller-supplied body." },
      );
      const done = await runner.whenTask(started.taskId);
      assert.equal(done.status, "pr_opened", `${label}: ${JSON.stringify(done)}`);
      assert.equal(done.session_id, expected, label);
      assert.equal(done.session_url, `https://shed.example.invalid/s/${expected}`, label);
      const saved = JSON.parse(readFileSync(path.join(h.stateDir, "sessions", `${expected}.json`), "utf8"));
      assert.equal(saved.sessionId, expected);
      assert.ok(saved.transcript, `${label}: transcript saved`);
      const body = prBodyOf(h.calls);
      const [callerPart, shedPart] = body.split("\n---\n");
      assert.ok(!callerPart.includes("ACP thread"), "never in the caller's prBody section");
      assert.match(shedPart, new RegExp(`Requested by: [^\\n]+\\nACP thread: https://shed\\.example\\.invalid/s/${expected} \\(Cloudflare Access\\)\\n`));
      assert.ok(!body.includes("/c/"), "viewer URL only");
    }
  } finally {
    await runner?.closeBrokers();
    rmSync(root, { recursive: true, force: true });
  }
});

test("PR body: ACP thread line on the unset-env path too, and omitted without a session or base URL", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "shed-agent-prbody-"));
  let runner;
  try {
    const repos = makeRepos(root);
    let withSession = true;
    const broker = {
      harness: "antigravity",
      active: new Map(),
      async delegate({ workspace }) {
        writeFileSync(path.join(workspace, `f-${Date.now()}.txt`), "x\n");
        return { jobId: `job-${Math.random()}`, status: "running", ...(withSession ? { backendSessionId: SESSION_A } : {}) };
      },
      async result() {
        return { complete: true, status: "completed", handoff: "Done." };
      },
    };
    const h = makeAgentRunner(root, { broker, repos, agent: false, sessionBaseUrl: "https://shed.example.invalid" });
    runner = h.runner;
    await runner.init();
    const first = await runner.runTask({ owner: "exampleteam", repo: "review-fixture", task: "Fix", requested_by: "example-worker", harness: "antigravity" }, CALLER);
    assert.equal((await runner.whenTask(first.taskId)).status, "pr_opened");
    assert.match(prBodyOf(h.calls), new RegExp(`\\nACP thread: https://shed\\.example\\.invalid/s/${SESSION_A} \\(Cloudflare Access\\)\\n`));

    withSession = false;
    h.calls.length = 0;
    const second = await runner.runTask({ owner: "exampleteam", repo: "review-fixture", task: "Fix again", requested_by: "example-worker", harness: "antigravity" }, CALLER);
    assert.equal((await runner.whenTask(second.taskId)).status, "pr_opened");
    assert.ok(!prBodyOf(h.calls).includes("ACP thread"), "no session: no line");
  } finally {
    await runner?.closeBrokers();
    rmSync(root, { recursive: true, force: true });
  }
});

test("agent-user mode: when creating refs/shed/keep/<taskId> fails on an unpushed task, recovery state is retained, the failure is logged, and the slot is released", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "shed-agent-keepfail-"));
  let runner;
  try {
    const repos = makeRepos(root);
    let failKeepRef = true;
    const broker = {
      harness: "antigravity",
      active: new Map(),
      async delegate({ workspace, prompt }) {
        writeFileSync(path.join(workspace, "rescued.txt"), `${prompt}\n`);
        return { jobId: `job-${Date.now()}-${Math.random()}`, status: "running" };
      },
      async result() {
        if (failKeepRef) {
          return { complete: true, status: "failed", handoff: "", error: { code: "AGENT_CRASH", message: "boom" } };
        }
        return { complete: true, status: "completed", handoff: "Done." };
      },
    };
    const wrapRun = async (command, args, options, realRun) => {
      if (failKeepRef && command === "git" && args[0] === "update-ref" && typeof args[1] === "string" && args[1].startsWith("refs/shed/keep/")) {
        throw new Error("fatal: cannot lock ref 'refs/shed/keep/test': Unable to create '.git/refs/shed/keep/test.lock': File exists.");
      }
      return realRun(command, args, options);
    };
    const h = makeAgentRunner(root, { broker, repos, wrapRun });
    runner = h.runner;
    await runner.init();

    const first = await runner.runTask(
      { owner: "exampleteam", repo: "review-fixture", task: "Unpushed work with lock contention", requested_by: "example-worker", harness: "antigravity" },
      CALLER,
    );
    const failed = await runner.whenTask(first.taskId);
    assert.equal(failed.status, "failed");
    assert.equal(tryGit(["rev-parse", "--verify", `refs/shed/keep/${first.taskId}`], repos.repoDir), null, "keep ref creation failed as injected");
    const incoming = sh(["rev-parse", "--verify", `refs/shed/incoming/${first.taskId}`], repos.repoDir);
    assert.match(sh(["show", `${incoming}:rescued.txt`], repos.repoDir), /Unpushed work with lock contention/);
    assert.equal(existsSync(agentTaskPaths(runner.agentUser, first.taskId).work), true, "agent clone retained when keep ref update fails");
    const audit = readFileSync(path.join(h.stateDir, "tasks.jsonl"), "utf8");
    assert.match(audit, /"event":"agent_keep_ref_failed"/);
    assertOwnerNeverInAgentPaths(h.calls, h.agentHome);

    // Slot was released so a follow-up task can still run and succeed.
    failKeepRef = false;
    const second = await runner.runTask(
      { owner: "exampleteam", repo: "review-fixture", task: "Follow-up after failed keep ref", requested_by: "example-worker", harness: "antigravity" },
      CALLER,
    );
    const done = await runner.whenTask(second.taskId);
    assert.equal(done.status, "pr_opened");
  } finally {
    await runner?.closeBrokers();
    rmSync(root, { recursive: true, force: true });
  }
});

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

async function waitForPids(file) {
  for (let i = 0; i < 200; i++) {
    try {
      const lines = readFileSync(file, "utf8").trim().split(/\s+/).map(Number).filter((n) => Number.isInteger(n) && n > 0);
      if (lines.length >= 2) return lines.slice(0, 2);
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for pids file ${file}`);
}

async function assertDead(pids) {
  for (let i = 0; i < 200; i++) {
    if (!isAlive(pids[0]) && !isAlive(pids[1])) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(isAlive(pids[0]), false, `child ${pids[0]} still alive`);
  assert.equal(isAlive(pids[1]), false, `grandchild ${pids[1]} still alive`);
}

const CODEX_DISCOVERY = `if [ "$1" = app-server ]; then
  read -r init
  echo '{"id":1,"result":{}}'
  read -r list
  echo '{"id":2,"result":{"data":[{"model":"gpt-6.3-astra","isDefault":true}]}}'
  exit 0
fi`;

function writeTrapScript(root) {
  const script = path.join(root, "fake-codex.sh");
  const pidfile = path.join(root, "pids.txt");
  const workspace = path.join(root, "work");
  mkdirSync(workspace, { recursive: true });
  writeFileSync(script, `#!/bin/sh\n${CODEX_DISCOVERY}\ntrap '' TERM\nsleep 30 &\ngrandchild=$!\nprintf '%s\\n%s\\n' $$ $grandchild > '${pidfile}'\nwhile :; do sleep 1; done\n`);
  chmodSync(script, 0o755);
  return { script, pidfile, workspace };
}

// The leader exits immediately on SIGTERM while a stdio-redirected grandchild
// ignores SIGTERM and writes a late sentinel; only SIGKILL can stop it.
function writeRedirectedScript(root) {
  const script = path.join(root, "fake-codex-redirected.sh");
  const pidfile = path.join(root, "pids.txt");
  const sentinel = path.join(root, "sentinel.txt");
  const workspace = path.join(root, "work");
  mkdirSync(workspace, { recursive: true });
  writeFileSync(script, `#!/bin/sh\n${CODEX_DISCOVERY}\n( trap '' TERM; sleep 1.6; printf leaked > '${sentinel}' ) </dev/null >/dev/null 2>&1 &\ngrandchild=$!\nprintf '%s\\n%s\\n' $$ $grandchild > '${pidfile}'\nwhile :; do sleep 1; done\n`);
  chmodSync(script, 0o755);
  return { script, pidfile, workspace, sentinel };
}

test("agent-user worker kills codex child and grandchild on proxy.close()", { timeout: 30_000 }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), "shed-codex-tree-close-"));
  const { script, pidfile, workspace } = writeTrapScript(root);
  const agentUser = resolveAgentUser({
    USER: "worker-1",
    HOME: "/Users/worker-1",
    [AGENT_USER_ENV]: "shed-agent",
    [AGENT_HOME_ENV]: path.join(root, "shed-agent-home"),
  });
  const proxy = new AgentUserBrokerProxy({
    harness: "codex",
    agentUser,
    useSudo: false,
    env: { USER: "worker-1", HOME: "/Users/worker-1", CODEX_EXECUTABLE: script, SAARIUS_ACP_PERMISSION_MODE: "approve-all" },
  });
  try {
    await proxy.init();
    await proxy.delegate({ workspace, prompt: "hang" });
    const pids = await waitForPids(pidfile);
    assert.equal(isAlive(pids[0]), true);
    assert.equal(isAlive(pids[1]), true);
    await proxy.close();
    await assertDead(pids);
  } finally {
    try { await proxy.close(); } catch {}
    try { rmSync(root, { recursive: true, force: true }); } catch {}
  }
});

test("agent-user worker kills codex child and grandchild on abrupt stdin EOF", { timeout: 30_000 }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), "shed-codex-tree-eof-"));
  const { script, pidfile, workspace } = writeTrapScript(root);
  const agentUser = resolveAgentUser({
    USER: "worker-1",
    HOME: "/Users/worker-1",
    [AGENT_USER_ENV]: "shed-agent",
    [AGENT_HOME_ENV]: path.join(root, "shed-agent-home"),
  });
  const proxy = new AgentUserBrokerProxy({
    harness: "codex",
    agentUser,
    useSudo: false,
    env: { USER: "worker-1", HOME: "/Users/worker-1", CODEX_EXECUTABLE: script, SAARIUS_ACP_PERMISSION_MODE: "approve-all" },
  });
  try {
    await proxy.init();
    await proxy.delegate({ workspace, prompt: "hang" });
    const pids = await waitForPids(pidfile);
    assert.equal(isAlive(pids[0]), true);
    assert.equal(isAlive(pids[1]), true);
    const child = proxy.child;
    assert.ok(child);
    const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve([code, signal])));
    child.stdin.end();
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 10_000))]);
    await assertDead(pids);
  } finally {
    try { await proxy.close(); } catch {}
    try { rmSync(root, { recursive: true, force: true }); } catch {}
  }
});

test("agent-user worker kills a stdio-redirected SIGTERM-ignoring grandchild on proxy.close() and no late sentinel is written", { timeout: 30_000 }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), "shed-codex-redirected-close-"));
  const { script, pidfile, workspace, sentinel } = writeRedirectedScript(root);
  const agentUser = resolveAgentUser({
    USER: "worker-1",
    HOME: "/Users/worker-1",
    [AGENT_USER_ENV]: "shed-agent",
    [AGENT_HOME_ENV]: path.join(root, "shed-agent-home"),
  });
  const proxy = new AgentUserBrokerProxy({
    harness: "codex",
    agentUser,
    useSudo: false,
    env: { USER: "worker-1", HOME: "/Users/worker-1", CODEX_EXECUTABLE: script, SAARIUS_ACP_PERMISSION_MODE: "approve-all" },
  });
  try {
    await proxy.init();
    await proxy.delegate({ workspace, prompt: "hang" });
    const pids = await waitForPids(pidfile);
    assert.equal(isAlive(pids[0]), true);
    assert.equal(isAlive(pids[1]), true);
    // The leader dies on SIGTERM and closes stdio; close() must still wait
    // for SIGKILL to kill the redirected grandchild in the process group.
    await proxy.close();
    await assertDead(pids);
    assert.equal(isAlive(pids[1]), false, "redirected grandchild is ESRCH");
    // The grandchild would have written at ~1.6s; ensure it never did.
    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.equal(existsSync(sentinel), false, "late sentinel never written");
    assert.equal(isAlive(pids[1]), false);
  } finally {
    try { await proxy.close(); } catch {}
    try { rmSync(root, { recursive: true, force: true }); } catch {}
  }
});
