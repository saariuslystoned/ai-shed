import "./isolated-tmpdir.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bridgeNames, setupCommand, allSetupCommand } from "../runtime-store.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "../..");
const SCRIPT_PATH = path.join(REPO_ROOT, "acp-runtime", "prepare.mjs");
const DEFAULT_RUNTIME_ROOT = path.join(homedir(), ".local", "state", "ai-shed", "acp-runtime");

async function isolatedRuntimeEnv(runtimeRoot) {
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
  assert.ok(!resolved.startsWith(DEFAULT_RUNTIME_ROOT), `runtime root must not be the default store: ${runtimeRoot}`);
  return { SAARIUS_ACP_RUNTIME_ROOT: runtimeRoot };
}

async function appendInsideFixture(fixtureRoot, filePath, text) {
  const target = await realpath(filePath);
  assert.ok(target.startsWith(`${await realpath(fixtureRoot)}${path.sep}`), `fixture write escapes ${fixtureRoot}: ${target}`);
  await writeFile(target, text, { flag: "a" });
}

async function makeFakeNpm() {
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), "saarius-fake-npm-all-"));
  const command = path.join(fixtureRoot, "npm");
  await writeFile(
    command,
    `#!/usr/bin/env node
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const bridge = path.basename(process.cwd());
if (process.env.SAARIUS_TEST_NPM_LOG) {
  await appendFile(process.env.SAARIUS_TEST_NPM_LOG, \`\${bridge}\\n\`);
}
if (process.env.SAARIUS_TEST_FAIL_BRIDGE === bridge) {
  process.stderr.write("simulated install failure\\n");
  process.exit(7);
}

const nodeModules = path.join(process.cwd(), "node_modules");
const { dependencies = {} } = JSON.parse(await readFile(path.join(process.cwd(), "package.json"), "utf8"));
for (const [name, version] of Object.entries(dependencies)) {
  const pkgDir = path.join(nodeModules, name);
  await mkdir(pkgDir, { recursive: true });
  await writeFile(path.join(pkgDir, "package.json"), \`\${JSON.stringify({ name, version })}\\n\`);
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
  const target = path.join(nodeModules, relativePath);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, "export {};\\n");
}
`,
  );
  await chmod(command, 0o755);
  return { command, fixtureRoot };
}

async function makeFullRepoSnapshot() {
  const snapshotRoot = await mkdtemp(path.join(tmpdir(), "saarius-all-repo-snapshot-"));

  for (const bridge of bridgeNames()) {
    const sourceRoot = path.join(REPO_ROOT, bridge);
    const targetRoot = path.join(snapshotRoot, bridge);
    await mkdir(targetRoot, { recursive: true });
    for (const relativePath of [
      "package.json",
      "package-lock.json",
      "server.mjs",
      ...(bridge === "grok-acp" || bridge === "muse-acp" ? ["server-errors.mjs"] : []),
      ...(bridge === "muse-acp" ? ["tools.mjs", "adapter/server.mjs", "adapter/msp-client.mjs", "adapter/translate.mjs"] : []),
      ...(bridge === "antigravity-acp" ? ["contract.mjs", "tools.mjs", "shed.mjs"] : []),
      "broker.mjs",
    ]) {
      const src = path.join(sourceRoot, relativePath);
      const dst = path.join(targetRoot, relativePath);
      await mkdir(path.dirname(dst), { recursive: true });
      await cp(src, dst);
    }
  }

  const sharedRoot = path.join(snapshotRoot, "acp-runtime");
  await mkdir(sharedRoot, { recursive: true });
  for (const file of [
    "lifecycle.mjs", "recovery.mjs", "process-identity.mjs", "timeout.mjs", "host-policy.mjs", "owner-config.mjs", "config-schema.mjs",
    "redaction.mjs", "job-text.mjs", "final-report.mjs", "conversation-capture.mjs", "owner-records.mjs",
    "access-auth.mjs", "repo-allowlist.mjs", "agent-user.mjs", "agent-user-worker.mjs", "untrusted-text.mjs",
    "shed/model-catalog.mjs", "shed/tasks.mjs", "shed/caller-defaults.mjs", "shed/sessions.mjs", "shed/tools.mjs",
    "shed/viewer-redact.mjs", "shed/http-host.mjs", "shed/card.mjs", "shed/grokbot-receipts.mjs",
    "shed/commit-identity.mjs", "shed/codex-harness.mjs", "shed/claude-harness.mjs",
    "shed/card-assets/antigravity.png", "shed/card-assets/muse.png", "shed/card-assets/generic.png",
    "runtime-store.mjs", "launcher.mjs", "hop.mjs", "owner-config.mjs", "prepare.mjs", "recover.mjs",
  ]) {
    await mkdir(path.dirname(path.join(sharedRoot, file)), { recursive: true });
    await cp(path.join(REPO_ROOT, "acp-runtime", file), path.join(sharedRoot, file));
  }

  const builderRoot = path.join(snapshotRoot, "builder");
  await mkdir(builderRoot, { recursive: true });
  for (const file of [
    "builder.mjs", "events.mjs", "github-app.mjs", "store.mjs", "text.mjs",
    "queue/claim-client.mjs", "queue/src/config.mjs", "queue/src/signing.mjs",
  ]) {
    const dst = path.join(builderRoot, file);
    await mkdir(path.dirname(dst), { recursive: true });
    await cp(path.join(REPO_ROOT, "builder", file), dst);
  }

  return snapshotRoot;
}

async function readInstallLog(logPath) {
  try {
    const raw = await readFile(logPath, "utf8");
    return raw.trim() ? raw.trim().split("\n") : [];
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

test("prepare.mjs rejects invalid arguments with usage ending in [--replace-invalid]", async () => {
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), "saarius-invalid-args-fixture-"));
  try {
    const storeEnv = await isolatedRuntimeEnv(path.join(fixtureRoot, "runtime-store"));
    const badInvocations = [
      [],
      ["--all", "--invalid"],
      ["--all", "--bridge", "cursor-acp"],
      ["--all", "cursor-acp"],
      ["--bridge"],
      ["--bridge", "nonexistent-broker"],
      ["--bridge", "cursor-acp", "--extra"],
      ["--replace-invalid"],
      ["--replace-invalid", "--all"],
      ["--replace-invalid", "--bridge", "cursor-acp"],
    ];

    for (const args of badInvocations) {
      const res = spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "", HOME: fixtureRoot, ...storeEnv },
      });
      assert.equal(res.status, 2, `expected code 2 for args: ${JSON.stringify(args)}`);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.code, "INVALID_ARGUMENT");
      assert.match(parsed.usage, /\[--replace-invalid\]$/);
    }
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});

test("prepare.mjs --all prepares each supported broker sequentially, reuses valid trees, and repairs conflicts", async () => {
  let fixtureRoot;
  let fakeNpm;
  let snapshotRoot;

  try {
    fixtureRoot = await mkdtemp(path.join(tmpdir(), "saarius-all-test-fixture-"));
    fakeNpm = await makeFakeNpm();
    snapshotRoot = await makeFullRepoSnapshot();

    const storeRoot = path.join(fixtureRoot, "runtime-store");
    const npmLogPath = path.join(fixtureRoot, "npm-installs.log");
    const storeEnv = await isolatedRuntimeEnv(storeRoot);
    const baseEnv = {
      PATH: `${fakeNpm.fixtureRoot}:${process.env.PATH ?? ""}`,
      HOME: fixtureRoot,
      SAARIUS_TEST_NPM_LOG: npmLogPath,
      ...storeEnv,
    };

    const runPrepare = (args, extraEnv = {}) =>
      spawnSync(process.execPath, [path.join(snapshotRoot, "acp-runtime", "prepare.mjs"), ...args], {
        encoding: "utf8",
        env: { ...baseEnv, ...extraEnv },
        timeout: 60_000,
      });

    // 1. Initial run with one lane failing install: continues sequentially across remaining lanes and exits 2
    const partialFailRes = runPrepare(["--all"], { SAARIUS_TEST_FAIL_BRIDGE: "antigravity-acp" });
    assert.equal(partialFailRes.status, 2);
    const partialFailReport = JSON.parse(partialFailRes.stdout);
    assert.equal(partialFailReport.ok, false);
    assert.equal(partialFailReport.code, "RUNTIME_PREPARE_FAILED");
    const canonicalSnapshot = await realpath(snapshotRoot);
    assert.equal(partialFailReport.pluginRoot, canonicalSnapshot);
    assert.equal(partialFailReport.currentNode, process.execPath);
    assert.equal(partialFailReport.nodeVersion, process.versions.node);
    assert.deepEqual(partialFailReport.lanes.map((l) => l.bridge), bridgeNames());
    assert.deepEqual(await readInstallLog(npmLogPath), bridgeNames());

    const failedAntigravity = partialFailReport.lanes.find((l) => l.bridge === "antigravity-acp");
    assert.equal(failedAntigravity.ok, false);
    assert.equal(failedAntigravity.code, "DEPENDENCY_INSTALL_FAILED");
    for (const lane of partialFailReport.lanes.filter((l) => l.bridge !== "antigravity-acp")) {
      assert.equal(lane.ok, true);
      assert.equal(lane.code, "RUNTIME_READY");
      assert.ok(lane.root);
      assert.match(lane.identity, /^[0-9a-f]{64}$/);
    }

    // 2. Retry --all without failure injection: reuses 3 prepared lanes, installs only missing antigravity-acp
    const firstRes = runPrepare(["--all"]);
    assert.equal(firstRes.status, 0, firstRes.stderr || firstRes.stdout);
    const firstReport = JSON.parse(firstRes.stdout);
    assert.equal(firstReport.ok, true);
    assert.equal(firstReport.code, "RUNTIME_READY");
    assert.equal(firstReport.pluginRoot, canonicalSnapshot);
    assert.equal(firstReport.currentNode, process.execPath);
    assert.equal(firstReport.nodeVersion, process.versions.node);
    assert.equal(firstReport.lanes.length, bridgeNames().length);
    assert.deepEqual(await readInstallLog(npmLogPath), [...bridgeNames(), "antigravity-acp"]);

    for (const lane of firstReport.lanes) {
      assert.equal(lane.ok, true);
      assert.equal(lane.code, lane.bridge === "antigravity-acp" ? "RUNTIME_READY" : "RUNTIME_REUSED");
      assert.ok(lane.root);
      assert.match(lane.identity, /^[0-9a-f]{64}$/);
    }

    // 3. Subsequent --all run: reuses all 4 lanes with zero npm invocations
    const secondRes = runPrepare(["--all"]);
    assert.equal(secondRes.status, 0, secondRes.stderr || secondRes.stdout);
    const secondReport = JSON.parse(secondRes.stdout);
    assert.equal(secondReport.ok, true);
    assert.equal(secondReport.code, "RUNTIME_REUSED");
    assert.equal(secondReport.pluginRoot, canonicalSnapshot);
    for (const lane of secondReport.lanes) {
      assert.equal(lane.ok, true);
      assert.equal(lane.code, "RUNTIME_REUSED");
    }
    assert.equal((await readInstallLog(npmLogPath)).length, bridgeNames().length + 1);

    // 4. Per-bridge mode reports additive identity fields while preserving existing contract fields
    const singleReuseRes = runPrepare(["--bridge", "cursor-acp"]);
    assert.equal(singleReuseRes.status, 0, singleReuseRes.stderr || singleReuseRes.stdout);
    const singleReuseReport = JSON.parse(singleReuseRes.stdout);
    assert.equal(singleReuseReport.ok, true);
    assert.equal(singleReuseReport.code, "RUNTIME_REUSED");
    assert.equal(singleReuseReport.bridge, "cursor-acp");
    assert.match(singleReuseReport.identity, /^[0-9a-f]{64}$/);
    assert.equal(singleReuseReport.pluginRoot, canonicalSnapshot);
    assert.equal(singleReuseReport.currentNode, process.execPath);
    assert.equal(singleReuseReport.nodeVersion, process.versions.node);

    // 5. Tamper with cursor-acp inside isolated fixture store
    const cursorRoot = firstReport.lanes.find((l) => l.bridge === "cursor-acp").root;
    await appendInsideFixture(fixtureRoot, path.join(cursorRoot, "cursor-acp", "server.mjs"), "\n// tampered\n");

    // Per-bridge conflict includes additive diagnostic fields and exits 2
    const singleFailRes = runPrepare(["--bridge", "cursor-acp"]);
    assert.equal(singleFailRes.status, 2);
    const singleFailReport = JSON.parse(singleFailRes.stdout);
    assert.equal(singleFailReport.ok, false);
    assert.equal(singleFailReport.code, "RUNTIME_IDENTITY_CONFLICT");
    assert.equal(singleFailReport.bridge, "cursor-acp");
    assert.equal(singleFailReport.pluginRoot, canonicalSnapshot);
    assert.equal(singleFailReport.currentNode, process.execPath);
    assert.equal(singleFailReport.nodeVersion, process.versions.node);
    assert.ok(singleFailReport.details);

    // --all without --replace-invalid fails closed on drifted lane, reuses healthy lanes, exits 2
    const failRes = runPrepare(["--all"]);
    assert.equal(failRes.status, 2);
    const failReport = JSON.parse(failRes.stdout);
    assert.equal(failReport.ok, false);
    assert.equal(failReport.code, "RUNTIME_PREPARE_FAILED");
    assert.equal(failReport.pluginRoot, canonicalSnapshot);
    assert.equal(failReport.currentNode, process.execPath);
    assert.equal(failReport.nodeVersion, process.versions.node);

    const cursorLane = failReport.lanes.find((l) => l.bridge === "cursor-acp");
    assert.equal(cursorLane.ok, false);
    assert.equal(cursorLane.code, "RUNTIME_IDENTITY_CONFLICT");
    assert.ok(cursorLane.details);

    for (const lane of failReport.lanes.filter((l) => l.bridge !== "cursor-acp")) {
      assert.equal(lane.ok, true);
      assert.equal(lane.code, "RUNTIME_REUSED");
    }

    // 6. --all --replace-invalid quarantines and repairs only drifted lane, exits 0
    const repairRes = runPrepare(["--all", "--replace-invalid"]);
    assert.equal(repairRes.status, 0, repairRes.stderr || repairRes.stdout);
    const repairReport = JSON.parse(repairRes.stdout);
    assert.equal(repairReport.ok, true);
    assert.equal(repairReport.code, "RUNTIME_READY");

    const repairedCursor = repairReport.lanes.find((l) => l.bridge === "cursor-acp");
    assert.equal(repairedCursor.ok, true);
    assert.equal(repairedCursor.code, "RUNTIME_READY");
    assert.ok(repairedCursor.quarantined);

    for (const lane of repairReport.lanes.filter((l) => l.bridge !== "cursor-acp")) {
      assert.equal(lane.ok, true);
      assert.equal(lane.code, "RUNTIME_REUSED");
    }
    assert.deepEqual(await readInstallLog(npmLogPath), [
      ...bridgeNames(),
      "antigravity-acp",
      "cursor-acp",
    ]);
  } finally {
    if (snapshotRoot) await rm(snapshotRoot, { recursive: true, force: true });
    if (fixtureRoot) await rm(fixtureRoot, { recursive: true, force: true });
    if (fakeNpm?.fixtureRoot) await rm(fakeNpm.fixtureRoot, { recursive: true, force: true });
  }
});

test("setupCommand and allSetupCommand generate expected CLI invocation", () => {
  assert.match(allSetupCommand(), /prepare\.mjs --all$/);
  assert.match(allSetupCommand({ replaceInvalid: true }), /prepare\.mjs --all --replace-invalid$/);
  assert.match(setupCommand(), /prepare\.mjs --all$/);
  assert.match(setupCommand("--all"), /prepare\.mjs --all$/);
  assert.match(setupCommand("cursor-acp"), /prepare\.mjs --bridge cursor-acp$/);
  assert.match(setupCommand("cursor-acp", { replaceInvalid: true }), /prepare\.mjs --bridge cursor-acp --replace-invalid$/);
});
