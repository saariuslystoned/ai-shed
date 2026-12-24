import "./isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, chmod, cp, lstat, mkdir, readFile, readdir, readlink, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { findReady, inspectRuntime, prepareRuntime } from "../runtime-store.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const bridges = ["cursor-acp", "antigravity-acp", "grok-acp"];
const expectedTools = {
  "cursor-acp": ["cancel", "delegate", "readiness", "result", "status", "steer"].map((name) => `cursor_acp_${name}`),
  "antigravity-acp": ["cancel", "delegate", "readiness", "result", "status", "steer"].map((name) => `antigravity_acp_${name}`),
  "grok-acp": ["cancel", "delegate", "readiness", "result", "status", "steer"].map((name) => `grok_acp_${name}`),
};
const defaultRuntimeRoot = path.join(homedir(), ".local", "state", "ai-shed", "acp-runtime");

// Every runtime these tests prepare must live in a fresh temp directory, never
// the operator's store (the default root, or wherever it is linked from).
async function isolatedRuntimeEnv(runtimeRoot) {
  // Resolve through the nearest existing ancestor so a link cannot hide the target.
  const requested = path.resolve(runtimeRoot);
  let existing = requested;
  for (;;) {
    try {
      await access(existing);
      break;
    } catch {
      existing = path.dirname(existing);
    }
  }
  const resolved = path.join(await realpath(existing), path.relative(existing, requested));
  assert.ok(resolved.startsWith(`${await realpath(tmpdir())}${path.sep}`), `runtime root must be a temp fixture: ${runtimeRoot}`);
  assert.ok(!resolved.startsWith(defaultRuntimeRoot), `runtime root must not be the default store: ${runtimeRoot}`);
  return { SAARIUS_ACP_RUNTIME_ROOT: runtimeRoot };
}

// Fixture mutations resolve through here: the real target must stay inside the
// fixture, so a linked node_modules can never carry a write into a real store.
async function fixturePath(fixtureRoot, filePath) {
  const target = await realpath(filePath);
  assert.ok(target.startsWith(`${await realpath(fixtureRoot)}${path.sep}`), `fixture write escapes ${fixtureRoot}: ${target}`);
  return target;
}

async function appendInsideFixture(fixtureRoot, filePath, text) {
  await writeFile(await fixturePath(fixtureRoot, filePath), text, { flag: "a" });
}

async function makeRepoSnapshot(bridge, { includeLauncher = false } = {}) {
  const snapshotRoot = await mkdtemp(path.join(tmpdir(), `saarius-${bridge}-snapshot-`));
  const sourceRoot = path.join(repoRoot, bridge);
  const targetRoot = path.join(snapshotRoot, bridge);
  await mkdir(targetRoot, { recursive: true });
  for (const relativePath of ["package.json", "package-lock.json", "server.mjs", ...(bridge === "grok-acp" ? ["server-errors.mjs"] : []), "broker.mjs", ...(bridge === "antigravity-acp" ? ["contract.mjs", "tools.mjs", "shed.mjs"] : [])]) {
    const dst = path.join(targetRoot, relativePath);
    await mkdir(path.dirname(dst), { recursive: true });
    await cp(path.join(sourceRoot, relativePath), dst);
  }
  if (bridge === "antigravity-acp") {
    const museSource = path.join(repoRoot, "muse-acp");
    const museTarget = path.join(snapshotRoot, "muse-acp");
    await mkdir(museTarget, { recursive: true });
    for (const relativePath of ["package.json", "package-lock.json", "server.mjs", "tools.mjs", "server-errors.mjs", "broker.mjs", "adapter/server.mjs", "adapter/msp-client.mjs", "adapter/translate.mjs"]) {
      const src = path.join(museSource, relativePath);
      const dst = path.join(museTarget, relativePath);
      await mkdir(path.dirname(dst), { recursive: true });
      await cp(src, dst);
    }
    const grokSource = path.join(repoRoot, "grok-acp");
    const grokTarget = path.join(snapshotRoot, "grok-acp");
    await mkdir(grokTarget, { recursive: true });
    for (const relativePath of ["package.json", "package-lock.json", "server.mjs", "server-errors.mjs", "broker.mjs"]) {
      await cp(path.join(grokSource, relativePath), path.join(grokTarget, relativePath));
    }
  }
  const sharedRoot = path.join(snapshotRoot, "acp-runtime");
  await mkdir(sharedRoot, { recursive: true });
  for (const file of ["lifecycle.mjs", "recovery.mjs", "process-identity.mjs", "timeout.mjs", "host-policy.mjs", "owner-config.mjs", "config-schema.mjs", "redaction.mjs", "job-text.mjs", "final-report.mjs", "conversation-capture.mjs", "owner-records.mjs", "access-auth.mjs", "repo-allowlist.mjs", "agent-user.mjs", "agent-user-worker.mjs", "untrusted-text.mjs", "shed/model-catalog.mjs", "shed/tasks.mjs", "shed/caller-defaults.mjs", "shed/sessions.mjs", "shed/tools.mjs", "shed/viewer-redact.mjs", "shed/http-host.mjs", "shed/card.mjs", "shed/grokbot-receipts.mjs", "shed/commit-identity.mjs", "shed/codex-harness.mjs", "shed/claude-harness.mjs", "shed/card-assets/antigravity.png", "shed/card-assets/muse.png", "shed/card-assets/generic.png"]) {
    await mkdir(path.dirname(path.join(sharedRoot, file)), { recursive: true });
    await cp(path.join(repoRoot, "acp-runtime", file), path.join(sharedRoot, file));
  }
  if (bridge === "antigravity-acp") {
    const builderRoot = path.join(snapshotRoot, "builder");
    await mkdir(builderRoot, { recursive: true });
    for (const file of [
      "builder.mjs", "events.mjs", "github-app.mjs", "store.mjs", "text.mjs",
      "queue/claim-client.mjs", "queue/src/config.mjs", "queue/src/signing.mjs",
    ]) {
      const dst = path.join(builderRoot, file);
      await mkdir(path.dirname(dst), { recursive: true });
      await cp(path.join(repoRoot, "builder", file), dst);
    }
  }
  if (includeLauncher) {
    await mkdir(path.join(targetRoot, "scripts"), { recursive: true });
    await cp(path.join(sourceRoot, "scripts", "setup.mjs"), path.join(targetRoot, "scripts", "setup.mjs"));
    const runtimeTarget = path.join(snapshotRoot, "acp-runtime");
    await mkdir(runtimeTarget, { recursive: true });
    for (const relativePath of ["runtime-store.mjs", "launcher.mjs", "hop.mjs", "owner-config.mjs", "prepare.mjs", "recover.mjs"]) {
      await cp(path.join(repoRoot, "acp-runtime", relativePath), path.join(runtimeTarget, relativePath));
    }
  }
  return snapshotRoot;
}

// "hang" stands in for an install that outlives its timeout: it copies like
// "copy", then only a signal ends it. The bound keeps a fake that never gets
// one from running on for long.
const HANG_SAFETY_MS = 30_000;
// Full setup copies and hashes dependencies before its separate MCP startup
// check. Allow that work to finish on slower ARM64 hosts; runtime bounds stay put.
const SETUP_TEST_TIMEOUT_MS = 90_000;

async function makeFakeNpm({ mode = "copy", delayMs = 0, signalDelayMs = 0 } = {}) {
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), "saarius-acp-fake-npm-"));
  const command = path.join(fixtureRoot, "npm");
  await writeFile(command, `#!/usr/bin/env node
import { appendFile, cp, symlink, writeFile } from "node:fs/promises";
import path from "node:path";

// Hang mode ignores the env overrides and runs on the values its test passed:
// an inherited one could stall it past the timeout or drop its SIGTERM handler.
const hang = ${JSON.stringify(mode)} === "hang";
const delayMs = hang ? ${delayMs} : Number(process.env.SAARIUS_TEST_NPM_DELAY_MS || ${delayMs});
const signalDelayMs = hang ? ${signalDelayMs} : Number(process.env.SAARIUS_TEST_NPM_SIGNAL_DELAY_MS || ${signalDelayMs});
if (signalDelayMs > 0) process.once("SIGTERM", () => {
  setTimeout(async () => {
    if (process.env.SAARIUS_TEST_NPM_EXIT_MARKER) await writeFile(process.env.SAARIUS_TEST_NPM_EXIT_MARKER, "exited\\n");
    process.exit(0);
  }, signalDelayMs);
});
if (process.env.SAARIUS_TEST_NPM_PID_FILE) await writeFile(process.env.SAARIUS_TEST_NPM_PID_FILE, \`\${process.pid}\\n\`);
if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
if (process.env.SAARIUS_TEST_NPM_COUNTER) await appendFile(process.env.SAARIUS_TEST_NPM_COUNTER, "1\\n");
if (${JSON.stringify(mode)} === "fail") {
  process.stderr.write("authorization=Bearer sk-test-token secret=do-not-leak\\n");
  process.exit(7);
}
if (${JSON.stringify(mode)} === "link") {
  await symlink(process.env.SAARIUS_TEST_NODE_MODULES, path.join(process.cwd(), "node_modules"));
} else {
  // Dereference: a checkout whose node_modules links into a prepared store must
  // still yield a private copy, or fixture writes land in that store.
  await cp(process.env.SAARIUS_TEST_NODE_MODULES, path.join(process.cwd(), "node_modules"), { recursive: true, dereference: true });
}
if (hang) {
  await new Promise((resolve) => setTimeout(resolve, ${HANG_SAFETY_MS}));
  process.exit(3);
}
`);
  await chmod(command, 0o755);
  return { command, fixtureRoot };
}

async function waitForFile(filePath, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await access(filePath);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw new Error(`timed out waiting for ${filePath}`);
}

// Waits for a signalled fake's exit marker so its fixtures outlive it. A test
// that failed first may have left the fake running: kill it, but only while
// its pid still runs this fake's unique script, and report that it was left.
async function settleFakeNpm(t, { exitMarker, pidFile, command }) {
  try {
    await waitForFile(exitMarker);
    return;
  } catch {}
  let pid;
  try {
    pid = Number((await readFile(pidFile, "utf8")).trim());
  } catch {
    return;
  }
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  const ps = spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
  if (!ps.stdout?.includes(command)) return;
  try {
    process.kill(pid, "SIGKILL");
    t.diagnostic(`killed fake npm ${pid}: it never wrote its exit marker`);
  } catch {}
}

async function countLines(filePath) {
  try {
    return (await readFile(filePath, "utf8")).trim().split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

function npmEnv(bridge, counterPath, nodeModules = path.join(repoRoot, bridge, "node_modules")) {
  return {
    SAARIUS_TEST_NODE_MODULES: nodeModules,
    SAARIUS_TEST_NPM_COUNTER: counterPath,
  };
}

async function prepareSnapshot({ bridge, snapshotRoot, runtimeRoot, command, counterPath, nodeModules, replaceInvalid, recoveryLockTimeoutMs }) {
  return prepareRuntime({
    repoRoot: snapshotRoot,
    bridge,
    env: await isolatedRuntimeEnv(runtimeRoot),
    npmCommand: command,
    npmEnv: npmEnv(bridge, counterPath, nodeModules),
    replaceInvalid,
    recoveryLockTimeoutMs,
  });
}

test("recovery CLI admits every broker lane, including muse", async () => {
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), "saarius-recover-lanes-"));
  const env = { ...process.env, ...(await isolatedRuntimeEnv(fixtureRoot)) };
  try {
    for (const lane of ["antigravity", "cursor", "grok", "muse"]) {
      const result = spawnSync(process.execPath, [
        path.join(repoRoot, "acp-runtime/recover.mjs"), "--lane", lane, "--state-root", path.join(fixtureRoot, "state"),
        "--job", "11111111-1111-4111-8111-111111111111", "--conversation", "fixture-conversation", "--expected-binder", "fixture-binder",
      ], { env, encoding: "utf8", timeout: 30_000 });
      const line = result.stderr.split("\n").find((entry) => entry.startsWith("{"));
      assert.ok(line, `${lane}: ${result.stderr}`);
      // An empty isolated store means a passed lane check stops at the missing runtime.
      assert.equal(JSON.parse(line).code, "RUNTIME_SETUP_REQUIRED", lane);
    }
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});

test("recovery CLI loads the prepared runtime from a dependency-free repo snapshot", async () => {
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), "saarius-recover-cli-"));
  const fake = await makeFakeNpm();
  const snapshotRoot = await makeRepoSnapshot("cursor-acp", { includeLauncher: true });
  const stateRoot = path.join(fixtureRoot, "state");
  await mkdir(path.join(stateRoot, "bindings"), { recursive: true });
  const args = ["--lane", "cursor", "--state-root", stateRoot, "--job", "11111111-1111-4111-8111-111111111111", "--conversation", "fixture-conversation", "--expected-binder", "fixture-binder"];
  const env = { ...process.env, ...(await isolatedRuntimeEnv(fixtureRoot)) };
  const run = () => spawnSync(process.execPath, [path.join(snapshotRoot, "acp-runtime/recover.mjs"), ...args], { env, encoding: "utf8", timeout: 30_000 });
  // Node 22 may emit module-loader warnings before the structured CLI error.
  const errorRecord = (result) => {
    const line = result.stderr.split("\n").find((line) => line.startsWith("{"));
    assert.ok(line, result.stderr);
    return JSON.parse(line);
  };
  try {
    const missing = run();
    assert.equal(errorRecord(missing).code, "RUNTIME_SETUP_REQUIRED");
    assert.ok(!errorRecord(missing).details.setup.includes("--replace-invalid"));
    const prepared = await prepareSnapshot({ bridge: "cursor-acp", snapshotRoot, runtimeRoot: fixtureRoot, command: fake.command, counterPath: path.join(fixtureRoot, "npm.count") });
    const ready = run();
    assert.equal(ready.status, 1);
    const error = errorRecord(ready);
    assert.equal(error.code, "ACP_RECOVERY_REFUSED", ready.stderr);
    assert.equal(error.details.reason, "binding_changed_or_missing");
    await assert.rejects(access(path.join(snapshotRoot, "cursor-acp/node_modules")), { code: "ENOENT" });
    await assert.rejects(access(path.join(stateRoot, "jobs")), { code: "ENOENT" });

    await appendInsideFixture(fixtureRoot, path.join(prepared.root, "cursor-acp/broker.mjs"), "\n// fixture integrity drift\n");
    const invalid = errorRecord(run());
    assert.equal(invalid.code, "RUNTIME_SETUP_REQUIRED");
    assert.equal(invalid.details.state, "invalid");
    const prepareScript = await realpath(path.join(snapshotRoot, "acp-runtime/prepare.mjs"));
    assert.equal(invalid.details.setup, `${process.execPath} ${prepareScript} --bridge cursor-acp --replace-invalid`);
    // Execute the exact advertised repair in the isolated fixture, including its flag.
    const repaired = spawnSync(process.execPath, [prepareScript, "--bridge", "cursor-acp", "--replace-invalid"], {
      env: { ...env, PATH: `${fake.fixtureRoot}:${env.PATH ?? ""}`, ...npmEnv("cursor-acp", path.join(fixtureRoot, "npm.count")) },
      encoding: "utf8", timeout: 30_000,
    });
    assert.equal(repaired.status, 0, repaired.stdout + repaired.stderr);
    const repairReceipt = JSON.parse(repaired.stdout);
    assert.equal(repairReceipt.code, "RUNTIME_READY");
    assert.match(await readFile(path.join(repairReceipt.quarantined.destination, "cursor-acp/broker.mjs"), "utf8"), /fixture integrity drift/);
    await access(repairReceipt.quarantined.record);
    assert.equal(errorRecord(run()).code, "ACP_RECOVERY_REFUSED");
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
    await rm(fake.fixtureRoot, { recursive: true, force: true });
    await rm(snapshotRoot, { recursive: true, force: true });
  }
});

// Minimal dependency tree with the pinned versions and the imports the store
// requires; integrity tests need its shape, not the real packages.
async function makeSyntheticNodeModules(bridge) {
  const nodeModules = await mkdtemp(path.join(tmpdir(), `saarius-${bridge}-synthetic-modules-`));
  const { dependencies } = JSON.parse(await readFile(path.join(repoRoot, bridge, "package.json"), "utf8"));
  for (const [name, version] of Object.entries(dependencies)) {
    await mkdir(path.join(nodeModules, name), { recursive: true });
    await writeFile(path.join(nodeModules, name, "package.json"), `${JSON.stringify({ name, version })}\n`);
  }
  for (const relativePath of [
    "@modelcontextprotocol/sdk/dist/esm/server/mcp.js",
    "@modelcontextprotocol/sdk/dist/esm/server/stdio.js",
    "@modelcontextprotocol/sdk/dist/esm/client/index.js",
    "@modelcontextprotocol/sdk/dist/esm/client/stdio.js",
    "acpx/dist/runtime.js",
    "acpx/README.md",
    "zod/index.js",
  ]) {
    await mkdir(path.dirname(path.join(nodeModules, relativePath)), { recursive: true });
    await writeFile(path.join(nodeModules, relativePath), "export {};\n");
  }
  return nodeModules;
}

test("clean repo snapshots prepare each bridge and reuse without reinstalling", async () => {
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), "saarius-acp-clean-snapshot-"));
  const counterPath = path.join(fixtureRoot, "npm.count");
  const fake = await makeFakeNpm();
  const moduleTrees = [];
  try {
    for (const bridge of bridges) {
      const snapshotRoot = await makeRepoSnapshot(bridge);
      const nodeModules = await makeSyntheticNodeModules(bridge);
      moduleTrees.push(nodeModules);
      const runtimeRoot = path.join(fixtureRoot, bridge);
      await assert.rejects(() => readFile(path.join(snapshotRoot, bridge, "node_modules")), { code: "ENOENT" });
      const first = await prepareSnapshot({ bridge, snapshotRoot, runtimeRoot, command: fake.command, counterPath, nodeModules });
      const second = await prepareSnapshot({ bridge, snapshotRoot, runtimeRoot, command: fake.command, counterPath, nodeModules });
      assert.equal(first.reused, false);
      assert.equal(second.reused, true);
      await rm(snapshotRoot, { recursive: true, force: true });
    }
    assert.equal(await countLines(counterPath), bridges.length);
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
    await rm(fake.fixtureRoot, { recursive: true, force: true });
    for (const nodeModules of moduleTrees) await rm(nodeModules, { recursive: true, force: true });
  }
});

// The remote shed runs from the antigravity-acp runtime and starts every shed
// harness from there, so each harness bridge must load inside that tree.
test("the antigravity runtime carries each shed harness's broker and shares its dependencies with them", async () => {
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), "saarius-acp-shed-siblings-"));
  const fake = await makeFakeNpm();
  const snapshotRoot = await makeRepoSnapshot("antigravity-acp");
  try {
    const env = await isolatedRuntimeEnv(fixtureRoot);
    const prepared = await prepareSnapshot({ bridge: "antigravity-acp", snapshotRoot, runtimeRoot: fixtureRoot, command: fake.command, counterPath: path.join(fixtureRoot, "npm.count") });
    for (const sibling of ["muse-acp", "grok-acp"]) {
      assert.equal(await readlink(path.join(prepared.root, sibling, "node_modules")), "../antigravity-acp/node_modules");
    }
    for (const file of ["server.mjs", "server-errors.mjs", "broker.mjs"]) await access(path.join(prepared.root, "grok-acp", file));
    const { SHED_HARNESS_BROKERS } = await import(pathToFileURL(path.join(prepared.root, "acp-runtime/shed/tasks.mjs")).href);
    const loaded = {};
    for (const [harness, load] of Object.entries(SHED_HARNESS_BROKERS)) loaded[harness] = (await load()).name;
    assert.deepEqual(loaded, { antigravity: "AntigravityAcpBroker", muse: "MuseAcpBroker", "grok-build": "GrokAcpBroker", codex: "CodexAcpBroker", claude: "ClaudeCodeBroker" });

    // A change to a sibling bridge is a change to this runtime's identity.
    await writeFile(path.join(snapshotRoot, "grok-acp/broker.mjs"), "\n// sibling drift\n", { flag: "a" });
    const drifted = await inspectRuntime({ repoRoot: snapshotRoot, bridge: "antigravity-acp", env });
    assert.equal(drifted.state, "missing");
    assert.notEqual(drifted.descriptor.identity, prepared.descriptor.identity);
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
    await rm(fake.fixtureRoot, { recursive: true, force: true });
    await rm(snapshotRoot, { recursive: true, force: true });
  }
});

test("concurrent preparation converges on one atomic runtime", async () => {
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), "saarius-acp-concurrent-"));
  const counterPath = path.join(fixtureRoot, "npm.count");
  const fake = await makeFakeNpm({ delayMs: 50 });
  const snapshotRoot = await makeRepoSnapshot("cursor-acp");
  try {
    const results = await Promise.all([
      prepareSnapshot({ bridge: "cursor-acp", snapshotRoot, runtimeRoot: fixtureRoot, command: fake.command, counterPath }),
      prepareSnapshot({ bridge: "cursor-acp", snapshotRoot, runtimeRoot: fixtureRoot, command: fake.command, counterPath }),
    ]);
    assert.deepEqual(results.map((result) => result.root), [results[0].root, results[0].root]);
    assert.deepEqual(results.map((result) => result.reused).sort(), [false, true]);
    assert.equal(await countLines(counterPath), 2);
    assert.deepEqual(await readdir(path.join(fixtureRoot, ".staging")), []);
  } finally {
    await rm(snapshotRoot, { recursive: true, force: true });
    await rm(fixtureRoot, { recursive: true, force: true });
    await rm(fake.fixtureRoot, { recursive: true, force: true });
  }
});

test("source identity drift creates a new runtime and failed installs redact diagnostics", async () => {
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), "saarius-acp-integrity-"));
  const counterPath = path.join(fixtureRoot, "npm.count");
  const fake = await makeFakeNpm();
  const snapshotRoot = await makeRepoSnapshot("cursor-acp");
  const nodeModules = await makeSyntheticNodeModules("cursor-acp");
  try {
    const first = await prepareSnapshot({ bridge: "cursor-acp", snapshotRoot, runtimeRoot: fixtureRoot, command: fake.command, counterPath, nodeModules });
    await appendInsideFixture(snapshotRoot, path.join(snapshotRoot, "cursor-acp", "broker.mjs"), "\n// identity drift fixture\n");
    const second = await prepareSnapshot({ bridge: "cursor-acp", snapshotRoot, runtimeRoot: fixtureRoot, command: fake.command, counterPath, nodeModules });
    assert.notEqual(first.root, second.root);
    assert.equal(await countLines(counterPath), 2);

    const failing = await makeFakeNpm({ mode: "fail" });
    await assert.rejects(
      async () => prepareRuntime({
        repoRoot: snapshotRoot,
        bridge: "cursor-acp",
        env: await isolatedRuntimeEnv(path.join(fixtureRoot, "failed")),
        npmCommand: failing.command,
        npmEnv: npmEnv("cursor-acp", path.join(fixtureRoot, "failed.count")),
      }),
      (error) => {
        assert.equal(error.code, "DEPENDENCY_INSTALL_FAILED");
        assert.match(error.details.stderr, /redacted/);
        assert.doesNotMatch(error.details.stderr, /sk-test-token|do-not-leak/);
        return true;
      },
    );
    await rm(failing.fixtureRoot, { recursive: true, force: true });
  } finally {
    await rm(snapshotRoot, { recursive: true, force: true });
    await rm(fixtureRoot, { recursive: true, force: true });
    await rm(fake.fixtureRoot, { recursive: true, force: true });
    await rm(nodeModules, { recursive: true, force: true });
  }
});

test("dependency payload drift invalidates a prepared runtime even when package versions remain pinned", async () => {
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), "saarius-acp-dependency-drift-"));
  const counterPath = path.join(fixtureRoot, "npm.count");
  const fake = await makeFakeNpm();
  const snapshotRoot = await makeRepoSnapshot("cursor-acp");
  const nodeModules = await makeSyntheticNodeModules("cursor-acp");
  try {
    const prepared = await prepareSnapshot({ bridge: "cursor-acp", snapshotRoot, runtimeRoot: fixtureRoot, command: fake.command, counterPath, nodeModules });
    const runtimeFile = path.join(prepared.root, "cursor-acp", "node_modules", "acpx", "dist", "runtime.js");
    await appendInsideFixture(fixtureRoot, runtimeFile, "\n// dependency payload drift fixture\n");
    assert.equal(await findReady({ repoRoot: snapshotRoot, bridge: "cursor-acp", env: await isolatedRuntimeEnv(fixtureRoot) }), null);
  } finally {
    await rm(snapshotRoot, { recursive: true, force: true });
    await rm(fixtureRoot, { recursive: true, force: true });
    await rm(fake.fixtureRoot, { recursive: true, force: true });
    await rm(nodeModules, { recursive: true, force: true });
  }
});

test("dependency timeout waits for owned SIGTERM exit before staging cleanup", async (t) => {
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), "saarius-acp-timeout-"));
  const counterPath = path.join(fixtureRoot, "npm.count");
  const exitMarker = path.join(fixtureRoot, "npm-exited");
  const pidFile = path.join(fixtureRoot, "npm.pid");
  const fake = await makeFakeNpm({ mode: "hang", signalDelayMs: 150 });
  const snapshotRoot = await makeRepoSnapshot("cursor-acp");
  const startedAt = Date.now();
  try {
    await assert.rejects(
      async () => prepareRuntime({
        repoRoot: snapshotRoot,
        bridge: "cursor-acp",
        env: await isolatedRuntimeEnv(fixtureRoot),
        npmCommand: fake.command,
        npmEnv: { ...npmEnv("cursor-acp", counterPath), SAARIUS_TEST_NPM_EXIT_MARKER: exitMarker, SAARIUS_TEST_NPM_PID_FILE: pidFile },
        timeoutMs: 1_000,
        npmTerminationTimeoutMs: 500,
      }),
      (error) => error.code === "DEPENDENCY_INSTALL_TIMEOUT",
    );
    assert.ok(Date.now() - startedAt >= 1_100, "preparation returned before the owned installer exited");
    await waitForFile(exitMarker);
    assert.equal(await countLines(counterPath), 1);
    assert.deepEqual(await readdir(path.join(fixtureRoot, ".staging")), []);
  } finally {
    await settleFakeNpm(t, { exitMarker, pidFile, command: fake.command });
    await rm(snapshotRoot, { recursive: true, force: true });
    await rm(fixtureRoot, { recursive: true, force: true });
    await rm(fake.fixtureRoot, { recursive: true, force: true });
  }
});

test("unconfirmed dependency termination preserves the staging fence until the writer exits", async (t) => {
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), "saarius-acp-timeout-uncertain-"));
  const counterPath = path.join(fixtureRoot, "npm.count");
  const exitMarker = path.join(fixtureRoot, "npm-exited");
  const pidFile = path.join(fixtureRoot, "npm.pid");
  const fake = await makeFakeNpm({ mode: "hang", signalDelayMs: 1_000 });
  const snapshotRoot = await makeRepoSnapshot("cursor-acp");
  let stagingRoot;
  try {
    await assert.rejects(
      async () => prepareRuntime({
        repoRoot: snapshotRoot,
        bridge: "cursor-acp",
        env: await isolatedRuntimeEnv(fixtureRoot),
        npmCommand: fake.command,
        npmEnv: { ...npmEnv("cursor-acp", counterPath), SAARIUS_TEST_NPM_EXIT_MARKER: exitMarker, SAARIUS_TEST_NPM_PID_FILE: pidFile },
        timeoutMs: 1_000,
        npmTerminationTimeoutMs: 50,
      }),
      (error) => {
        assert.equal(error.code, "DEPENDENCY_INSTALL_TERMINATION_UNCERTAIN");
        stagingRoot = error.details.stagingRoot;
        assert.equal(error.details.cleanupSafe, false);
        return true;
      },
    );
    await access(stagingRoot);
    await waitForFile(exitMarker);
    assert.equal(await countLines(counterPath), 1);
    await rm(stagingRoot, { recursive: true, force: true });
  } finally {
    await settleFakeNpm(t, { exitMarker, pidFile, command: fake.command });
    await rm(snapshotRoot, { recursive: true, force: true });
    await rm(fixtureRoot, { recursive: true, force: true });
    await rm(fake.fixtureRoot, { recursive: true, force: true });
  }
});

test("separate dependency-free repo snapshots launch each bridge from an external cwd", async () => {
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), "saarius-acp-mcp-"));
  const externalCwd = await mkdtemp(path.join(tmpdir(), "saarius-acp-external-cwd-"));
  const counterPath = path.join(fixtureRoot, "npm.count");
  const fake = await makeFakeNpm();
  const requireFromBridge = createRequire(path.join(repoRoot, "cursor-acp/package.json"));
  const { Client } = requireFromBridge("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = requireFromBridge("@modelcontextprotocol/sdk/client/stdio.js");
  try {
    const launchCases = [
      { bridge: "cursor-acp", stateEnv: "SAARIUS_CURSOR_ACP_STATE_DIR" },
      { bridge: "antigravity-acp", stateEnv: "SAARIUS_ANTIGRAVITY_ACP_STATE_DIR" },
      { bridge: "grok-acp", stateEnv: "SAARIUS_GROK_ACP_STATE_DIR" },
    ];
    for (const { bridge, stateEnv } of launchCases) {
      const snapshotRoot = await makeRepoSnapshot(bridge, { includeLauncher: true });
      try {
        const setup = spawnSync(process.execPath, [path.join(snapshotRoot, bridge, "scripts", "setup.mjs"), "--install"], {
          cwd: externalCwd,
          encoding: "utf8",
          timeout: SETUP_TEST_TIMEOUT_MS,
          env: {
            ...process.env,
            ...npmEnv(bridge, counterPath),
            PATH: `${fake.fixtureRoot}:${process.env.PATH ?? ""}`,
            ...(await isolatedRuntimeEnv(fixtureRoot)),
          },
        });
        assert.equal(setup.status, 0, setup.error?.message || setup.stderr || setup.stdout);
        assert.equal(JSON.parse(setup.stdout).code, "MCP_READY");
        await assert.rejects(() => readFile(path.join(snapshotRoot, bridge, "node_modules")), { code: "ENOENT" });
        const launcherPath = path.join(snapshotRoot, "acp-runtime", "launcher.mjs");
        const stateRoot = await mkdtemp(path.join(tmpdir(), `${bridge}-mcp-state-`));
        const transport = new StdioClientTransport({
          command: process.execPath,
          args: [launcherPath, bridge],
          cwd: externalCwd,
          env: {
            PATH: process.env.PATH ?? "",
            HOME: process.env.HOME ?? "",
            [stateEnv]: stateRoot,
            // Keep the operator's owner defaults (perm-001) out of the test.
            SAARIUS_ACP_CONFIG_DIR: fixtureRoot,
            ...(await isolatedRuntimeEnv(fixtureRoot)),
          },
          stderr: "pipe",
        });
        transport.stderr?.resume();
        const client = new Client({ name: "acp-runtime-store-test", version: "1.0.0" });
        try {
          await client.connect(transport);
          assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name).sort(), expectedTools[bridge]);
        } finally {
          await client.close();
        }
      } finally {
        await rm(snapshotRoot, { recursive: true, force: true });
      }
    }
    assert.equal(await countLines(counterPath), launchCases.length);
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
    await rm(externalCwd, { recursive: true, force: true });
    await rm(fake.fixtureRoot, { recursive: true, force: true });
  }
});

// perm-001: the launcher hands the broker the machine owner's permission
// default only when the harness passed none (empty, unset, or the unexpanded
// manifest default). The prepared server is a stub that records its env.
test("the launcher applies the owner's permission default only when the harness set none", async () => {
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), "saarius-acp-owner-default-"));
  const fake = await makeFakeNpm();
  const snapshotRoot = await makeRepoSnapshot("cursor-acp", { includeLauncher: true });
  try {
    const seenPath = path.join(fixtureRoot, "seen.json");
    await writeFile(path.join(snapshotRoot, "cursor-acp", "server.mjs"), `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(seenPath)}, JSON.stringify({ mode: process.env.SAARIUS_ACP_PERMISSION_MODE ?? null, source: process.env.SAARIUS_ACP_PERMISSION_SOURCE ?? null }));
`);
    await prepareSnapshot({ bridge: "cursor-acp", snapshotRoot, runtimeRoot: fixtureRoot, command: fake.command, counterPath: path.join(fixtureRoot, "npm.count") });
    const configDir = path.join(fixtureRoot, "config");
    await mkdir(configDir, { recursive: true });
    const launch = async (extraEnv) => {
      await rm(seenPath, { force: true });
      const result = spawnSync(process.execPath, [path.join(snapshotRoot, "acp-runtime", "launcher.mjs"), "cursor-acp"], {
        encoding: "utf8",
        timeout: 30_000,
        env: { PATH: process.env.PATH ?? "", SAARIUS_ACP_CONFIG_DIR: configDir, ...(await isolatedRuntimeEnv(fixtureRoot)), ...extraEnv },
      });
      let seen = null;
      try { seen = JSON.parse(await readFile(seenPath, "utf8")); } catch {}
      return { result, seen };
    };

    // No owner file: nothing is added.
    assert.deepEqual((await launch({})).seen, { mode: null, source: null });

    await writeFile(path.join(configDir, "permission-mode"), "# set by the machine owner\n\napprove-all\n");
    assert.deepEqual((await launch({})).seen, { mode: "approve-all", source: "owner-file" });
    assert.deepEqual((await launch({ SAARIUS_ACP_PERMISSION_MODE: "" })).seen, { mode: "approve-all", source: "owner-file" });
    // A harness that does not expand the Claude manifest's empty default.
    assert.deepEqual((await launch({ SAARIUS_ACP_PERMISSION_MODE: "${SAARIUS_ACP_PERMISSION_MODE:-}" })).seen, { mode: "approve-all", source: "owner-file" });
    // An explicit harness value always wins.
    assert.deepEqual((await launch({ SAARIUS_ACP_PERMISSION_MODE: "approve-reads" })).seen, { mode: "approve-reads", source: null });

    // An owner file that cannot be read stops the launch with a named error.
    await rm(path.join(configDir, "permission-mode"));
    await mkdir(path.join(configDir, "permission-mode"));
    const unreadable = await launch({});
    assert.equal(unreadable.result.status, 2);
    assert.equal(unreadable.seen, null);
    assert.equal(JSON.parse(unreadable.result.stderr.split("\n").find((line) => line.startsWith("{"))).code, "OWNER_CONFIG_UNREADABLE");
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
    await rm(fake.fixtureRoot, { recursive: true, force: true });
    await rm(snapshotRoot, { recursive: true, force: true });
  }
});

test("parent hop argv lists the same six tools through a worker launcher", async () => {
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), "saarius-acp-hop-mcp-"));
  const externalCwd = await mkdtemp(path.join(tmpdir(), "saarius-acp-hop-cwd-"));
  const counterPath = path.join(fixtureRoot, "npm.count");
  const fake = await makeFakeNpm();
  const requireFromBridge = createRequire(path.join(repoRoot, "cursor-acp/package.json"));
  const { Client } = requireFromBridge("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = requireFromBridge("@modelcontextprotocol/sdk/client/stdio.js");
  const snapshotRoot = await makeRepoSnapshot("antigravity-acp", { includeLauncher: true });
  try {
    const setup = spawnSync(process.execPath, [path.join(snapshotRoot, "antigravity-acp", "scripts", "setup.mjs"), "--install"], {
      cwd: externalCwd,
      encoding: "utf8",
      timeout: SETUP_TEST_TIMEOUT_MS,
      env: {
        ...process.env,
        ...npmEnv("antigravity-acp", counterPath),
        PATH: `${fake.fixtureRoot}:${process.env.PATH ?? ""}`,
        ...(await isolatedRuntimeEnv(fixtureRoot)),
      },
    });
    assert.equal(setup.status, 0, setup.error?.message || setup.stderr || setup.stdout);
    const launcherPath = path.join(snapshotRoot, "acp-runtime", "launcher.mjs");
    const stateRoot = await mkdtemp(path.join(tmpdir(), "antigravity-acp-hop-state-"));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [launcherPath, "antigravity-acp"],
      cwd: externalCwd,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        // Keep the operator's owner defaults (perm-001) out of the test.
        SAARIUS_ACP_CONFIG_DIR: fixtureRoot,
        SAARIUS_ANTIGRAVITY_ACP_STATE_DIR: stateRoot,
        ...(await isolatedRuntimeEnv(fixtureRoot)),
        SAARIUS_ACP_HOP_ARGV: JSON.stringify([process.execPath, launcherPath, "antigravity-acp"]),
      },
      stderr: "pipe",
    });
    transport.stderr?.resume();
    const client = new Client({ name: "acp-hop-test", version: "1.0.0" });
    try {
      await client.connect(transport);
      assert.deepEqual(
        (await client.listTools()).tools.map((tool) => tool.name).sort(),
        expectedTools["antigravity-acp"],
      );
    } finally {
      await client.close();
    }
  } finally {
    await rm(snapshotRoot, { recursive: true, force: true });
    await rm(fixtureRoot, { recursive: true, force: true });
    await rm(externalCwd, { recursive: true, force: true });
    await rm(fake.fixtureRoot, { recursive: true, force: true });
  }
});

// Planted in every mutation below; no diagnostic may echo it back.
const CONTENT_MARKER = "saarius-content-marker-7f3a";
const driftedRuntimeFile = "cursor-acp/node_modules/acpx/dist/runtime.js";

async function editJsonInsideFixture(fixtureRoot, filePath, change) {
  const target = await fixturePath(fixtureRoot, filePath);
  const value = JSON.parse(await readFile(target, "utf8"));
  change(value);
  await writeFile(target, JSON.stringify(value));
}

async function replaceTreeWithDanglingLink(fixtureRoot, root) {
  await rm(await fixturePath(fixtureRoot, root), { recursive: true, force: true });
  await symlink(path.join(fixtureRoot, "no-such-runtime"), root);
}

const integrityCases = [
  {
    name: "dangling runtime root link",
    mutate: ({ fixtureRoot, at }) => replaceTreeWithDanglingLink(fixtureRoot, at(".")),
    expected: { check: "runtime_root", path: ".", kind: "symlink" },
  },
  {
    name: "missing bridge source file",
    mutate: async ({ fixtureRoot, at }) => rm(await fixturePath(fixtureRoot, at("cursor-acp/broker.mjs"))),
    expected: { check: "source_file", path: "cursor-acp/broker.mjs", kind: "missing" },
  },
  {
    name: "linked dependency root",
    mutate: async ({ fixtureRoot, at }) => {
      const outside = path.join(fixtureRoot, "linked-node_modules");
      await rename(await fixturePath(fixtureRoot, at("cursor-acp/node_modules")), outside);
      await symlink(outside, at("cursor-acp/node_modules"));
    },
    expected: { check: "dependency_root", path: "cursor-acp/node_modules", kind: "symlink" },
  },
  {
    name: "missing required import",
    mutate: async ({ fixtureRoot, at }) => rm(await fixturePath(fixtureRoot, at("cursor-acp/node_modules/zod/index.js"))),
    expected: { check: "required_import", path: "cursor-acp/node_modules/zod/index.js", kind: "missing" },
  },
  {
    name: "bridge package version",
    mutate: ({ fixtureRoot, at }) => editJsonInsideFixture(fixtureRoot, at("cursor-acp/package.json"), (value) => { value.version = CONTENT_MARKER; }),
    expected: { check: "package_version", path: "cursor-acp/package.json", kind: "mismatch" },
  },
  {
    name: "pinned dependency version",
    mutate: ({ fixtureRoot, at }) => editJsonInsideFixture(fixtureRoot, at("cursor-acp/node_modules/acpx/package.json"), (value) => { value.version = CONTENT_MARKER; }),
    expected: { check: "dependency_version", path: "cursor-acp/node_modules/acpx/package.json", kind: "mismatch" },
  },
  {
    name: "bridge source bytes",
    mutate: ({ fixtureRoot, at }) => appendInsideFixture(fixtureRoot, at("cursor-acp/broker.mjs"), `\n// ${CONTENT_MARKER}\n`),
    expected: { check: "source_integrity", path: "cursor-acp/broker.mjs", kind: "changed" },
  },
  {
    name: "missing dependency record",
    mutate: async ({ fixtureRoot, at }) => rm(await fixturePath(fixtureRoot, at("DEPENDENCIES.json"))),
    expected: { check: "dependency_record", path: "DEPENDENCIES.json", kind: "unreadable" },
  },
  {
    name: "dependency record identity",
    mutate: ({ fixtureRoot, at }) => editJsonInsideFixture(fixtureRoot, at("DEPENDENCIES.json"), (value) => { value.identity = CONTENT_MARKER; }),
    expected: { check: "dependency_record", path: "DEPENDENCIES.json", kind: "identity" },
  },
  {
    name: "dependency record digest",
    mutate: ({ fixtureRoot, at }) => editJsonInsideFixture(fixtureRoot, at("DEPENDENCIES.json"), (value) => { value.files.pop(); }),
    expected: { check: "dependency_record", path: "DEPENDENCIES.json", kind: "digest" },
  },
  {
    name: "garbled dependency record entries",
    mutate: ({ fixtureRoot, at }) => editJsonInsideFixture(fixtureRoot, at("DEPENDENCIES.json"), (value) => {
      value.files = [null];
      value.digest = createHash("sha256").update(JSON.stringify(value.files)).digest("hex");
    }),
    expected: { check: "unexpected", path: ".", kind: "error" },
  },
  {
    name: "changed dependency payload",
    mutate: ({ fixtureRoot, at }) => appendInsideFixture(fixtureRoot, at(driftedRuntimeFile), `\n// ${CONTENT_MARKER}\n`),
    expected: { check: "dependency_inventory", path: driftedRuntimeFile, kind: "changed" },
  },
  {
    name: "added dependency file",
    mutate: async ({ fixtureRoot, at }) => writeFile(
      path.join(await fixturePath(fixtureRoot, at("cursor-acp/node_modules/acpx/dist")), "extra.js"),
      `// ${CONTENT_MARKER}\n`,
    ),
    expected: { check: "dependency_inventory", path: "cursor-acp/node_modules/acpx/dist/extra.js", kind: "added" },
  },
  {
    name: "removed dependency file",
    mutate: async ({ fixtureRoot, at }) => rm(await fixturePath(fixtureRoot, at("cursor-acp/node_modules/acpx/README.md"))),
    expected: { check: "dependency_inventory", path: "cursor-acp/node_modules/acpx/README.md", kind: "removed" },
  },
  {
    name: "missing ready record",
    mutate: async ({ fixtureRoot, at }) => rm(await fixturePath(fixtureRoot, at("READY.json"))),
    expected: { check: "ready_record", path: "READY.json", kind: "unreadable" },
  },
  {
    name: "ready record platform",
    mutate: ({ fixtureRoot, at }) => editJsonInsideFixture(fixtureRoot, at("READY.json"), (value) => { value.platform.nodeVersion = CONTENT_MARKER; }),
    expected: { check: "ready_record", path: "READY.json", kind: "platform" },
  },
];

test("each integrity check names its first failure with a tree-relative path and no contents", async (t) => {
  const fake = await makeFakeNpm();
  const nodeModules = await makeSyntheticNodeModules("cursor-acp");
  const snapshotRoot = await makeRepoSnapshot("cursor-acp");
  try {
    const emptyRoot = await mkdtemp(path.join(tmpdir(), "saarius-acp-integrity-missing-"));
    const missing = await inspectRuntime({ repoRoot: snapshotRoot, bridge: "cursor-acp", env: await isolatedRuntimeEnv(emptyRoot) });
    assert.equal(missing.state, "missing");
    assert.equal(missing.failure, undefined);
    await rm(emptyRoot, { recursive: true, force: true });

    for (const { name, mutate, expected } of integrityCases) {
      await t.test(name, async () => {
        const fixtureRoot = await mkdtemp(path.join(tmpdir(), "saarius-acp-integrity-check-"));
        try {
          const prepared = await prepareSnapshot({ bridge: "cursor-acp", snapshotRoot, runtimeRoot: fixtureRoot, command: fake.command, counterPath: path.join(fixtureRoot, "npm.count"), nodeModules });
          await mutate({ fixtureRoot, at: (relativePath) => path.join(prepared.root, ...relativePath.split("/")) });
          const inspection = await inspectRuntime({ repoRoot: snapshotRoot, bridge: "cursor-acp", env: await isolatedRuntimeEnv(fixtureRoot) });
          assert.equal(inspection.state, "invalid");
          assert.equal(inspection.root, prepared.root);
          assert.deepEqual(inspection.failure, expected);
          assert.equal(await findReady({ repoRoot: snapshotRoot, bridge: "cursor-acp", env: await isolatedRuntimeEnv(fixtureRoot) }), null);
        } finally {
          await rm(fixtureRoot, { recursive: true, force: true });
        }
      });
    }
  } finally {
    await rm(snapshotRoot, { recursive: true, force: true });
    await rm(nodeModules, { recursive: true, force: true });
    await rm(fake.fixtureRoot, { recursive: true, force: true });
  }
});

test("a linked node_modules never becomes a runtime, so test writes cannot reach a real store", async () => {
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), "saarius-acp-linked-modules-"));
  const fake = await makeFakeNpm({ mode: "link" });
  const nodeModules = await makeSyntheticNodeModules("cursor-acp");
  const snapshotRoot = await makeRepoSnapshot("cursor-acp");
  const linkedFile = path.join(nodeModules, "acpx", "dist", "runtime.js");
  try {
    const before = await readFile(linkedFile);
    await assert.rejects(
      () => prepareSnapshot({ bridge: "cursor-acp", snapshotRoot, runtimeRoot: fixtureRoot, command: fake.command, counterPath: path.join(fixtureRoot, "npm.count"), nodeModules }),
      (error) => {
        assert.equal(error.code, "READY_INTEGRITY_MISMATCH");
        assert.deepEqual(error.details, { check: "dependency_root", path: "cursor-acp/node_modules", kind: "symlink" });
        return true;
      },
    );
    assert.equal((await inspectRuntime({ repoRoot: snapshotRoot, bridge: "cursor-acp", env: await isolatedRuntimeEnv(fixtureRoot) })).state, "missing");
    assert.deepEqual(await readdir(path.join(fixtureRoot, ".staging")), []);

    const escape = path.join(fixtureRoot, "escape");
    await symlink(nodeModules, escape);
    await assert.rejects(() => appendInsideFixture(fixtureRoot, path.join(escape, "acpx", "dist", "runtime.js"), CONTENT_MARKER), /fixture write escapes/);
    await assert.rejects(() => isolatedRuntimeEnv(defaultRuntimeRoot), /runtime root must be a temp fixture/);
    assert.deepEqual(await readFile(linkedFile), before);
  } finally {
    await rm(snapshotRoot, { recursive: true, force: true });
    await rm(fixtureRoot, { recursive: true, force: true });
    await rm(nodeModules, { recursive: true, force: true });
    await rm(fake.fixtureRoot, { recursive: true, force: true });
  }
});

test("an invalid same-identity runtime fails closed until --replace-invalid quarantines it", async () => {
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), "saarius-acp-replace-invalid-"));
  const counterPath = path.join(fixtureRoot, "npm.count");
  const fake = await makeFakeNpm();
  const nodeModules = await makeSyntheticNodeModules("cursor-acp");
  const snapshotRoot = await makeRepoSnapshot("cursor-acp");
  const expected = { check: "dependency_inventory", path: driftedRuntimeFile, kind: "changed" };
  const prepare = (options = {}) => prepareSnapshot({ bridge: "cursor-acp", snapshotRoot, runtimeRoot: fixtureRoot, command: fake.command, counterPath, nodeModules, ...options });
  try {
    const prepared = await prepare();
    const runtimeFile = path.join(prepared.root, ...driftedRuntimeFile.split("/"));
    await appendInsideFixture(fixtureRoot, runtimeFile, `\n// ${CONTENT_MARKER}\n`);
    const drifted = await readFile(runtimeFile);

    await assert.rejects(() => prepare(), (error) => {
      assert.equal(error.code, "RUNTIME_IDENTITY_CONFLICT");
      const { recovery, ...details } = error.details;
      assert.deepEqual(details, { root: prepared.root, ...expected });
      assert.match(recovery, /prepare\.mjs --bridge cursor-acp --replace-invalid$/);
      assert.doesNotMatch(JSON.stringify(error.details), new RegExp(CONTENT_MARKER));
      return true;
    });
    assert.deepEqual(await readFile(runtimeFile), drifted, "fail-closed prepare must leave the invalid tree untouched");

    const replaced = await prepare({ replaceInvalid: true });
    assert.equal(replaced.reused, false);
    assert.equal(replaced.root, prepared.root);
    const { destination, record, ...failure } = replaced.quarantined;
    assert.deepEqual(failure, expected);
    assert.equal(path.dirname(destination), path.join(fixtureRoot, ".quarantine", "cursor-acp"));
    assert.equal(record, `${destination}.json`);
    assert.deepEqual(await readFile(path.join(destination, ...driftedRuntimeFile.split("/"))), drifted, "quarantine keeps the evidence byte-for-byte");
    const quarantineRecord = JSON.parse(await readFile(record, "utf8"));
    assert.equal(quarantineRecord.schema, "saarius.acp.quarantine.v1");
    assert.equal(quarantineRecord.from, prepared.root);
    assert.deepEqual(quarantineRecord.failure, expected);
    assert.ok(await findReady({ repoRoot: snapshotRoot, bridge: "cursor-acp", env: await isolatedRuntimeEnv(fixtureRoot) }));

    const reused = await prepare({ replaceInvalid: true });
    assert.equal(reused.reused, true);
    assert.equal(reused.quarantined, undefined);
    assert.equal((await readdir(path.join(fixtureRoot, ".quarantine", "cursor-acp"))).length, 2);
    assert.equal(await countLines(counterPath), 2);
  } finally {
    await rm(snapshotRoot, { recursive: true, force: true });
    await rm(fixtureRoot, { recursive: true, force: true });
    await rm(nodeModules, { recursive: true, force: true });
    await rm(fake.fixtureRoot, { recursive: true, force: true });
  }
});

test("prepare.mjs and the launcher name the failing check for an invalid runtime", async () => {
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), "saarius-acp-cli-invalid-"));
  const fake = await makeFakeNpm();
  const nodeModules = await makeSyntheticNodeModules("cursor-acp");
  const snapshotRoot = await makeRepoSnapshot("cursor-acp", { includeLauncher: true });
  const env = {
    PATH: `${fake.fixtureRoot}:${process.env.PATH ?? ""}`,
    HOME: process.env.HOME ?? "",
    ...npmEnv("cursor-acp", path.join(fixtureRoot, "npm.count"), nodeModules),
    ...(await isolatedRuntimeEnv(fixtureRoot)),
  };
  const run = (script, args) => spawnSync(process.execPath, [path.join(snapshotRoot, "acp-runtime", script), ...args], {
    encoding: "utf8",
    input: "",
    timeout: 30_000,
    env,
  });
  const expected = { check: "dependency_inventory", path: driftedRuntimeFile, kind: "changed" };
  try {
    const missing = run("launcher.mjs", ["cursor-acp"]);
    assert.equal(missing.status, 2, missing.stderr);
    const missingError = JSON.parse(missing.stderr);
    assert.equal(missingError.code, "RUNTIME_SETUP_REQUIRED");
    assert.equal(missingError.details.state, "missing");
    assert.equal(missingError.details.nodeVersion, process.versions.node);
    assert.match(missingError.details.identity, /^[0-9a-f]{64}$/);

    const badArgs = run("prepare.mjs", ["--bridge", "cursor-acp", "--force"]);
    assert.equal(badArgs.status, 2);
    assert.equal(JSON.parse(badArgs.stdout).code, "INVALID_ARGUMENT");
    assert.match(JSON.parse(badArgs.stdout).usage, /\[--replace-invalid\]$/);

    const ready = run("prepare.mjs", ["--bridge", "cursor-acp"]);
    assert.equal(ready.status, 0, ready.stdout);
    const { root } = JSON.parse(ready.stdout);
    await appendInsideFixture(fixtureRoot, path.join(root, ...driftedRuntimeFile.split("/")), `\n// ${CONTENT_MARKER}\n`);

    const invalid = run("launcher.mjs", ["cursor-acp"]);
    assert.equal(invalid.status, 2, invalid.stderr);
    assert.doesNotMatch(invalid.stderr, new RegExp(CONTENT_MARKER));
    const invalidError = JSON.parse(invalid.stderr);
    assert.equal(invalidError.code, "RUNTIME_SETUP_REQUIRED");
    const { recovery: launcherRecovery, ...launcherDetails } = invalidError.details;
    assert.deepEqual(launcherDetails, { state: "invalid", root, ...expected });
    assert.match(launcherRecovery, /prepare\.mjs --bridge cursor-acp --replace-invalid$/);

    const conflict = run("prepare.mjs", ["--bridge", "cursor-acp"]);
    assert.equal(conflict.status, 2, conflict.stdout);
    assert.doesNotMatch(conflict.stdout, new RegExp(CONTENT_MARKER));
    const conflictReport = JSON.parse(conflict.stdout);
    assert.equal(conflictReport.code, "RUNTIME_IDENTITY_CONFLICT");
    const { recovery, ...conflictDetails } = conflictReport.details;
    assert.deepEqual(conflictDetails, { root, ...expected });
    assert.equal(recovery, launcherRecovery);

    const replaced = run("prepare.mjs", ["--bridge", "cursor-acp", "--replace-invalid"]);
    assert.equal(replaced.status, 0, replaced.stdout);
    const replacedReport = JSON.parse(replaced.stdout);
    assert.equal(replacedReport.code, "RUNTIME_READY");
    assert.equal(replacedReport.root, root);
    const { destination, record, ...failure } = replacedReport.quarantined;
    assert.deepEqual(failure, expected);
    await access(path.join(destination, ...driftedRuntimeFile.split("/")));
    await access(record);
    assert.equal((await inspectRuntime({ repoRoot: snapshotRoot, bridge: "cursor-acp", env: await isolatedRuntimeEnv(fixtureRoot) })).state, "ready");
  } finally {
    await rm(snapshotRoot, { recursive: true, force: true });
    await rm(fixtureRoot, { recursive: true, force: true });
    await rm(nodeModules, { recursive: true, force: true });
    await rm(fake.fixtureRoot, { recursive: true, force: true });
  }
});

test("--replace-invalid repairs a dangling runtime root link instead of treating it as missing", async () => {
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), "saarius-acp-dangling-root-"));
  const fake = await makeFakeNpm();
  const nodeModules = await makeSyntheticNodeModules("cursor-acp");
  const snapshotRoot = await makeRepoSnapshot("cursor-acp");
  const expected = { check: "runtime_root", path: ".", kind: "symlink" };
  const prepare = (options = {}) => prepareSnapshot({ bridge: "cursor-acp", snapshotRoot, runtimeRoot: fixtureRoot, command: fake.command, counterPath: path.join(fixtureRoot, "npm.count"), nodeModules, ...options });
  try {
    const prepared = await prepare();
    await replaceTreeWithDanglingLink(fixtureRoot, prepared.root);
    await assert.rejects(() => prepare(), (error) => {
      assert.equal(error.code, "RUNTIME_IDENTITY_CONFLICT");
      assert.deepEqual({ check: error.details.check, path: error.details.path, kind: error.details.kind }, expected);
      return true;
    });
    const replaced = await prepare({ replaceInvalid: true });
    assert.equal(replaced.reused, false);
    const { destination, record, ...failure } = replaced.quarantined;
    assert.deepEqual(failure, expected);
    assert.ok((await lstat(destination)).isSymbolicLink(), "the link itself is kept in quarantine");
    assert.ok((await lstat(prepared.root)).isDirectory());
    assert.ok(await findReady({ repoRoot: snapshotRoot, bridge: "cursor-acp", env: await isolatedRuntimeEnv(fixtureRoot) }));
    await access(record);
  } finally {
    await rm(snapshotRoot, { recursive: true, force: true });
    await rm(fixtureRoot, { recursive: true, force: true });
    await rm(nodeModules, { recursive: true, force: true });
    await rm(fake.fixtureRoot, { recursive: true, force: true });
  }
});

test("concurrent recoveries are serialized and never take a valid runtime away", async () => {
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), "saarius-acp-recovery-race-"));
  const counterPath = path.join(fixtureRoot, "npm.count");
  const fake = await makeFakeNpm({ delayMs: 50 });
  const nodeModules = await makeSyntheticNodeModules("cursor-acp");
  const snapshotRoot = await makeRepoSnapshot("cursor-acp");
  const env = await isolatedRuntimeEnv(fixtureRoot);
  const prepare = (options = {}) => prepareSnapshot({ bridge: "cursor-acp", snapshotRoot, runtimeRoot: fixtureRoot, command: fake.command, counterPath, nodeModules, ...options });
  try {
    const prepared = await prepare();
    await appendInsideFixture(fixtureRoot, path.join(prepared.root, ...driftedRuntimeFile.split("/")), `\n// ${CONTENT_MARKER}\n`);

    // Watch the runtime path the way a launcher would reach it: the drifted
    // tree may leave once, but after that the path must never go missing.
    let watching = true;
    const presence = [];
    const watcher = (async () => {
      while (watching) {
        let present;
        try {
          await lstat(path.join(prepared.root, "READY.json"));
          present = true;
        } catch {
          present = false;
        }
        if (presence.at(-1) !== present) presence.push(present);
        await new Promise((resolve) => setImmediate(resolve));
      }
    })();
    const results = await Promise.all([1, 2, 3].map(() => prepare({ replaceInvalid: true })));
    watching = false;
    await watcher;

    assert.deepEqual(presence, [true, false, true], "the runtime path went missing after it held a valid tree");
    assert.deepEqual(results.map((result) => result.root), [prepared.root, prepared.root, prepared.root]);
    assert.deepEqual(results.map((result) => Boolean(result.quarantined)).sort(), [false, false, true]);
    assert.equal(await countLines(counterPath), 2, "exactly one reinstall");
    assert.ok(await findReady({ repoRoot: snapshotRoot, bridge: "cursor-acp", env }));
    const quarantine = await readdir(path.join(fixtureRoot, ".quarantine", "cursor-acp"));
    assert.equal(quarantine.filter((name) => name.endsWith(".json")).length, 1);
    assert.deepEqual(await readdir(path.join(fixtureRoot, ".locks")), []);
    assert.deepEqual(await readdir(path.join(fixtureRoot, ".staging")), []);
  } finally {
    await rm(snapshotRoot, { recursive: true, force: true });
    await rm(fixtureRoot, { recursive: true, force: true });
    await rm(nodeModules, { recursive: true, force: true });
    await rm(fake.fixtureRoot, { recursive: true, force: true });
  }
});

test("a held or abandoned recovery lock leaves the invalid runtime untouched", async () => {
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), "saarius-acp-recovery-lock-"));
  const counterPath = path.join(fixtureRoot, "npm.count");
  const fake = await makeFakeNpm();
  const nodeModules = await makeSyntheticNodeModules("cursor-acp");
  const snapshotRoot = await makeRepoSnapshot("cursor-acp");
  const prepare = (options = {}) => prepareSnapshot({ bridge: "cursor-acp", snapshotRoot, runtimeRoot: fixtureRoot, command: fake.command, counterPath, nodeModules, ...options });
  try {
    const prepared = await prepare();
    const runtimeFile = path.join(prepared.root, ...driftedRuntimeFile.split("/"));
    await appendInsideFixture(fixtureRoot, runtimeFile, `\n// ${CONTENT_MARKER}\n`);
    const drifted = await readFile(runtimeFile);
    const lock = path.join(fixtureRoot, ".locks", `cursor-acp-${prepared.descriptor.identity}.lock`);
    await mkdir(lock, { recursive: true });

    await writeFile(path.join(lock, "owner.json"), JSON.stringify({ pid: process.pid }));
    await assert.rejects(() => prepare({ replaceInvalid: true, recoveryLockTimeoutMs: 300 }), (error) => {
      assert.equal(error.code, "RUNTIME_RECOVERY_BUSY");
      assert.deepEqual(error.details, { lock, pid: process.pid });
      return true;
    });

    await writeFile(path.join(lock, "owner.json"), JSON.stringify({ pid: 8_888_888 }));
    await assert.rejects(() => prepare({ replaceInvalid: true }), (error) => {
      assert.equal(error.code, "RUNTIME_RECOVERY_LOCK_STALE");
      assert.deepEqual(error.details, { lock, pid: 8_888_888 });
      return true;
    });
    await access(lock);
    assert.deepEqual(await readFile(runtimeFile), drifted, "no recovery ran while the lock was held");
    await assert.rejects(() => readdir(path.join(fixtureRoot, ".quarantine")), { code: "ENOENT" });

    await rm(lock, { recursive: true });
    const replaced = await prepare({ replaceInvalid: true });
    assert.ok(replaced.quarantined);
    assert.ok(await findReady({ repoRoot: snapshotRoot, bridge: "cursor-acp", env: await isolatedRuntimeEnv(fixtureRoot) }));
  } finally {
    await rm(snapshotRoot, { recursive: true, force: true });
    await rm(fixtureRoot, { recursive: true, force: true });
    await rm(nodeModules, { recursive: true, force: true });
    await rm(fake.fixtureRoot, { recursive: true, force: true });
  }
});

test("a waiting recovery re-validates under the lock and leaves a repaired runtime in place", async () => {
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), "saarius-acp-recovery-wait-"));
  const counterPath = path.join(fixtureRoot, "npm.count");
  const fake = await makeFakeNpm();
  const nodeModules = await makeSyntheticNodeModules("cursor-acp");
  const snapshotRoot = await makeRepoSnapshot("cursor-acp");
  const env = await isolatedRuntimeEnv(fixtureRoot);
  const prepare = (options = {}) => prepareSnapshot({ bridge: "cursor-acp", snapshotRoot, runtimeRoot: fixtureRoot, command: fake.command, counterPath, nodeModules, ...options });
  try {
    const prepared = await prepare();
    await appendInsideFixture(fixtureRoot, path.join(prepared.root, ...driftedRuntimeFile.split("/")), `\n// ${CONTENT_MARKER}\n`);
    const lock = path.join(fixtureRoot, ".locks", `cursor-acp-${prepared.descriptor.identity}.lock`);
    await mkdir(lock, { recursive: true });
    await writeFile(path.join(lock, "owner.json"), JSON.stringify({ pid: process.pid }));

    // The slow recovery has already seen the invalid tree and now waits.
    const slow = prepare({ replaceInvalid: true });
    await new Promise((resolve) => setTimeout(resolve, 300));
    // Meanwhile the lock holder repairs the runtime.
    await rename(await fixturePath(fixtureRoot, prepared.root), path.join(fixtureRoot, "set-aside"));
    assert.equal((await prepare()).reused, false);
    const repairedReady = await readFile(path.join(prepared.root, "READY.json"));

    let watching = true;
    let wentMissing = false;
    const watcher = (async () => {
      while (watching) {
        try {
          await lstat(path.join(prepared.root, "READY.json"));
        } catch {
          wentMissing = true;
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
    })();
    await rm(lock, { recursive: true });
    const result = await slow;
    watching = false;
    await watcher;

    assert.equal(wentMissing, false, "the repaired runtime was moved away");
    assert.deepEqual({ reused: result.reused, quarantined: result.quarantined }, { reused: true, quarantined: undefined });
    assert.deepEqual(await readFile(path.join(prepared.root, "READY.json")), repairedReady);
    assert.equal(await countLines(counterPath), 2, "the waiting recovery did not reinstall");
    await assert.rejects(() => readdir(path.join(fixtureRoot, ".quarantine")), { code: "ENOENT" });
    assert.ok(await findReady({ repoRoot: snapshotRoot, bridge: "cursor-acp", env }));
  } finally {
    await rm(snapshotRoot, { recursive: true, force: true });
    await rm(fixtureRoot, { recursive: true, force: true });
    await rm(nodeModules, { recursive: true, force: true });
    await rm(fake.fixtureRoot, { recursive: true, force: true });
  }
});
