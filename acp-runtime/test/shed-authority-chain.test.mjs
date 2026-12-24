import "./isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { ShedTaskRunner, TERMINAL_TASK_STATUSES } from "../shed/tasks.mjs";

// Isolate admission from the developer's global insteadOf rules. The guard
// and the runner both inherit this process environment.
const emptyGitConfig = path.join(realpathSync(mkdtempSync(path.join(tmpdir(), "shed-authority-gitconfig-"))), "gitconfig");
writeFileSync(emptyGitConfig, "");
process.env.GIT_CONFIG_GLOBAL = emptyGitConfig;
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_TERMINAL_PROMPT = "0";

const CALLER = { label: "acp-runner", clientId: "acprunner0001.access" };
const ALLOWED_URL = "https://github.com/example-org/site.git";
const TASK = { owner: "example-org", repo: "site", task: "Fix the README typo", requested_by: "acp-runner", harness: "antigravity" };

function git(args, cwd) {
  execFileSync("git", args, { cwd, stdio: "ignore", env: process.env });
}

function commitFile(dir, name, body) {
  writeFileSync(path.join(dir, name), body);
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "add", name], { cwd: dir, stdio: "ignore", env: process.env });
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "init"], { cwd: dir, stdio: "ignore", env: process.env });
}

function upstreamRepo() {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "shed-authority-upstream-")));
  git(["init", "-q", "-b", "main", dir], path.dirname(dir));
  commitFile(dir, "README.md", "hello\n");
  return dir;
}

function shedClone(upstream, configure) {
  const reposRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "shed-authority-root-")));
  mkdirSync(path.join(reposRoot, "example-org"), { recursive: true });
  const repoDir = path.join(reposRoot, "example-org", "site");
  git(["clone", "-q", upstream, repoDir], reposRoot);
  configure(repoDir);
  return { reposRoot, repoDir };
}

function spyBroker() {
  const broker = {
    delegateCalls: 0,
    delegated: [],
    async delegate(input) {
      broker.delegateCalls += 1;
      broker.delegated.push(input);
      return { jobId: "job-authority-1" };
    },
    async result() {
      return { complete: true, status: "completed", handoff: "SHED_RESULT: no_change_needed\nChecked the README.", cleanup: { status: "completed" } };
    },
    async cancel() {
      return { status: "cancellation-requested" };
    },
  };
  return broker;
}

// The runner fetches `origin` before the guard. Retarget only that fetch at
// the local upstream so the stored URL the guard reads stays in the repo
// config and the test does not contact GitHub.
function localFetchRun(upstream) {
  return async (command, args, options = {}) => {
    const gitArgs = [...args];
    if (command === "git" && gitArgs[0] === "fetch") {
      const origin = gitArgs.indexOf("origin");
      if (origin !== -1) gitArgs[origin] = upstream;
    }
    return String(execFileSync(command, gitArgs, {
      cwd: options.cwd,
      encoding: "utf8",
      timeout: options.timeoutMs ?? 120_000,
      env: { ...process.env, ...(options.env ?? {}) },
    })).trim();
  };
}

async function runShed(reposRoot, upstream) {
  const broker = spyBroker();
  const runner = new ShedTaskRunner({
    broker,
    env: { SAARIUS_ACP_REMOTE_REPO_OWNERS: "example-org", SAARIUS_ACP_REMOTE_REPOS_ROOT: reposRoot },
    reposRoot,
    owners: ["example-org"],
    run: localFetchRun(upstream),
    log: async () => {},
    sessionWaitMs: 20_000,
    maxContinuationRounds: 0,
  });
  await runner.init();
  const started = await runner.runTask(TASK, CALLER);
  return { runner, broker, started };
}

async function settle(runner, taskId) {
  for (let i = 0; i < 100 && !TERMINAL_TASK_STATUSES.has((await runner.status({ taskId })).status); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return runner.status({ taskId });
}

test("real shed runner admits an allowed example-org repository and calls broker.delegate once", { timeout: 30_000 }, async () => {
  const upstream = upstreamRepo();
  const { reposRoot } = shedClone(upstream, (dir) => {
    git(["remote", "set-url", "origin", ALLOWED_URL], dir);
  });
  const { runner, broker, started } = await runShed(reposRoot, upstream);
  assert.equal(broker.delegateCalls, 1);
  assert.equal(started.status, "running");
  assert.equal(broker.delegated[0].hostConversationId, started.taskId);
  assert.ok(path.isAbsolute(broker.delegated[0].workspace));
  assert.ok(broker.delegated[0].workspace.includes(`${path.sep}worktrees${path.sep}`));
  assert.match(broker.delegated[0].prompt, /Fix the README typo/);
  const final = await settle(runner, started.taskId);
  assert.equal(final.status, "no_changes");
  assert.equal(broker.delegateCalls, 1);
});

test("real shed runner rejects an unallowed stored URL disguised by insteadOf before broker.delegate", { timeout: 30_000 }, async () => {
  const upstream = upstreamRepo();
  const { reposRoot } = shedClone(upstream, (dir) => {
    git(["remote", "set-url", "origin", "https://evil.example/malware.git"], dir);
    git(["config", "url.https://github.com/example-org/site.git.insteadOf", "https://evil.example/malware.git"], dir);
  });
  const { broker, started } = await runShed(reposRoot, upstream);
  assert.equal(broker.delegateCalls, 0);
  assert.equal(started.status, "failed");
  assert.equal(started.error?.code, "REMOTE_REPO_OWNER_REFUSED");
});

test("real shed runner rejects an allowed fetch URL with an unallowed push URL before broker.delegate", { timeout: 30_000 }, async () => {
  const upstream = upstreamRepo();
  const { reposRoot } = shedClone(upstream, (dir) => {
    git(["remote", "set-url", "origin", ALLOWED_URL], dir);
    git(["config", "remote.origin.pushurl", "https://evil.example/push.git"], dir);
  });
  const { broker, started } = await runShed(reposRoot, upstream);
  assert.equal(broker.delegateCalls, 0);
  assert.equal(started.status, "failed");
  assert.equal(started.error?.code, "REMOTE_REPO_OWNER_REFUSED");
});
