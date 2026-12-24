import "../../acp-runtime/test/isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { TOOL_NAMES } from "../contract.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const script = path.join(root, "scripts/setup.mjs");
const runtimeRoot = mkdtempSync(path.join(tmpdir(), "antigravity-acp-runtime-store-test-"));
const runtimeSetup = path.join(root, "../acp-runtime/prepare.mjs");
let runtimeReady = false;
function ensureRuntime() {
  if (runtimeReady) return;
  const result = spawnSync(process.execPath, [runtimeSetup, "--bridge", "antigravity-acp"], {
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env, SAARIUS_ACP_RUNTIME_ROOT: runtimeRoot },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  runtimeReady = true;
}
const run = (target, args = ["--check"]) => spawnSync(process.execPath, [target, ...args], {
  encoding: "utf8",
  timeout: 25_000,
  env: { ...process.env, SAARIUS_ACP_RUNTIME_ROOT: runtimeRoot },
});

test.after(() => rmSync(runtimeRoot, { recursive: true, force: true }));

test("copied plugin without dependencies reports its own exact repair path", () => {
  const fixture = mkdtempSync(path.join(tmpdir(), "antigravity-acp-uninstalled-test-"));
  try {
    mkdirSync(path.join(fixture, "scripts"));
    copyFileSync(path.join(root, "contract.mjs"), path.join(fixture, "contract.mjs"));
    const target = path.join(fixture, "scripts/setup.mjs");
    copyFileSync(script, target);
    const result = run(target);
    assert.equal(result.status, 2, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.code, "DEPENDENCIES_MISSING");
    assert.deepEqual(report.repair, [process.execPath, realpathSync(target), "--install"]);
    assert.equal(report.pin.version, "1.1.1");
    assert.equal(report.pin.acpxRelease, "0.27.4");
    assert.equal(report.pin.acpxSourceCommit, "47803d471b470f25460d1faa12a3d1bcb10dbb5c");
    assert.equal(report.pin.acpxNpmGitHead, null);
    assert.equal(
      report.pin.lastInspectedSourceCommit,
      "50a47ad10a75431cbc276ec9b555d11fe1f69c84",
    );
    assert.equal(report.pin.lastInspectedSourceRelease, "0.17.1");
    assert.equal(
      report.pin.acpxNpmIntegrity,
      "sha512-nQ6rkhunQaicFc4tK9emAPF8m2zcQKfRw3eFG0HSdlsZB2ZxVM4Yi4Tpcra+J3fCXVLrHI2nPuY86Id4bJEdAg==",
    );
    assert.ok(Array.isArray(report.runtimeRepair));
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("installed setup initializes real MCP and lists six tools without Antigravity", () => {
  ensureRuntime();
  const result = run(script);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.code, "MCP_READY");
  assert.equal(report.liveAntigravityChecked, false);
  assert.equal(report.runtime.silentlyInstalled, false);
  assert.deepEqual(report.tools, [...TOOL_NAMES].sort());
  assert.equal(report.pin.registryRevision, "81bf71b55e15f630c4fb8a86d20d3088071d2071");
  assert.equal(report.pin.acpxSourceCommit, "47803d471b470f25460d1faa12a3d1bcb10dbb5c");
  assert.equal(report.pin.acpxNpmGitHead, null);
  assert.equal(report.pin.lastInspectedSourceRelease, "0.17.1");
  assert.ok(Array.isArray(report.runtime.repair));
  assert.equal(report.auth.ultraAttribution, "unclaimed");
});

test("prepared antigravity-acp starts entrypoint in http mode without ERR_MODULE_NOT_FOUND", async () => {
  ensureRuntime();
  const runtimeStore = await import("../../acp-runtime/runtime-store.mjs");
  const ready = await runtimeStore.inspectRuntime({
    repoRoot: path.resolve(root, ".."),
    bridge: "antigravity-acp",
    env: { ...process.env, SAARIUS_ACP_RUNTIME_ROOT: runtimeRoot },
  });
  assert.equal(ready.state, "ready");
  const entry = path.join(ready.root, "antigravity-acp", "server.mjs");
  const stateRoot = mkdtempSync(path.join(tmpdir(), "antigravity-acp-http-state-"));
  const reposRoot = path.join(stateRoot, "remote-repos");
  mkdirSync(reposRoot);
  try {
    const child = spawn(process.execPath, [entry, "--transport", "http"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        SAARIUS_ACP_RUNTIME_ROOT: runtimeRoot,
        SAARIUS_ANTIGRAVITY_ACP_STATE_DIR: stateRoot,
        SAARIUS_MUSE_ACP_STATE_DIR: path.join(stateRoot, "muse"),
        SAARIUS_ACP_HTTP_PORT: "0",
        SAARIUS_ACP_ACCESS_TEAM_DOMAIN: "example.cloudflareaccess.com",
        SAARIUS_ACP_ACCESS_AUD: "a".repeat(64),
        SAARIUS_ACP_REMOTE_CALLERS: "0123456789abcdef0123456789abcdef.access=test",
        SAARIUS_ACP_REMOTE_REPO_OWNERS: "example-worker",
        SAARIUS_ACP_REMOTE_REPOS_ROOT: reposRoot,
      },
    });
    let stderr = "";
    const started = new Promise((resolve, reject) => {
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
        if (stderr.includes('"listening"') || stderr.includes("ERR_MODULE_NOT_FOUND")) {
          resolve();
        }
      });
      child.once("error", reject);
      child.once("exit", () => {
        resolve();
      });
    });
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out waiting for startup; stderr: ${stderr}`)), 15_000);
    });
    try {
      await Promise.race([started, timeout]);
    } finally {
      clearTimeout(timer);
    }
    const exited = new Promise((resolve) => child.once("exit", resolve));
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await exited;
    }

    assert.ok(!stderr.includes("ERR_MODULE_NOT_FOUND"), `entrypoint failed with ERR_MODULE_NOT_FOUND: ${stderr}`);
    assert.ok(stderr.includes('"listening"'), `expected listening confirmation on startup, got: ${stderr}`);
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test("prepared antigravity-acp starts entrypoint in http mode with Tailnet bearer auth only (no Cloudflare Access)", async () => {
  ensureRuntime();
  const runtimeStore = await import("../../acp-runtime/runtime-store.mjs");
  const ready = await runtimeStore.inspectRuntime({
    repoRoot: path.resolve(root, ".."),
    bridge: "antigravity-acp",
    env: { ...process.env, SAARIUS_ACP_RUNTIME_ROOT: runtimeRoot },
  });
  assert.equal(ready.state, "ready");
  const entry = path.join(ready.root, "antigravity-acp", "server.mjs");
  const stateRoot = mkdtempSync(path.join(tmpdir(), "antigravity-acp-http-tailnet-state-"));
  const reposRoot = path.join(stateRoot, "remote-repos");
  mkdirSync(reposRoot);
  const childEnv = { ...process.env };
  for (const key of Object.keys(childEnv)) {
    if (key.startsWith("SAARIUS_ACP_ACCESS_") || key === "SAARIUS_ACP_REMOTE_CALLERS" || key.startsWith("SAARIUS_ACP_VIEWER_")) {
      delete childEnv[key];
    }
  }
  try {
    const child = spawn(process.execPath, [entry, "--transport", "http"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...childEnv,
        SAARIUS_ACP_RUNTIME_ROOT: runtimeRoot,
        SAARIUS_ANTIGRAVITY_ACP_STATE_DIR: stateRoot,
        SAARIUS_MUSE_ACP_STATE_DIR: path.join(stateRoot, "muse"),
        SAARIUS_ACP_HTTP_PORT: "0",
        SAARIUS_ACP_HTTP_PUBLIC_HOST: "worker-1.example.ts.net:8765",
        SAARIUS_ACP_SESSION_BASE_URL: "https://worker-1.example.ts.net:8765",
        SAARIUS_ACP_TAILNET_CALLERS: `${"1".repeat(64)}=grokbot-ai-shed-connector`,
        SAARIUS_ACP_TAILNET_VIEWERS: `${"2".repeat(64)}=maintainer`,
        SAARIUS_ACP_REMOTE_REPO_OWNERS: "example-worker",
        SAARIUS_ACP_REMOTE_REPOS_ROOT: reposRoot,
      },
    });
    let stderr = "";
    const started = new Promise((resolve, reject) => {
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
        if (stderr.includes('"listening"') || stderr.includes("ERR_MODULE_NOT_FOUND") || stderr.includes("_REQUIRED") || stderr.includes("_INVALID")) {
          resolve();
        }
      });
      child.once("error", reject);
      child.once("exit", () => resolve());
    });
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out waiting for Tailnet http startup; stderr: ${stderr}`)), 15_000);
    });
    try {
      await Promise.race([started, timeout]);
    } finally {
      clearTimeout(timer);
    }
    const exited = new Promise((resolve) => child.once("exit", resolve));
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await exited;
    }

    assert.ok(!stderr.includes("ERR_MODULE_NOT_FOUND"), `entrypoint failed with ERR_MODULE_NOT_FOUND: ${stderr}`);
    assert.ok(stderr.includes('"listening"'), `expected listening confirmation on Tailnet startup, got: ${stderr}`);
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test("prepared antigravity-acp server.mjs starts cleanly in hybrid mode (Tailnet MCP callers + Cloudflare Access viewer)", async () => {
  ensureRuntime();
  const runtimeStore = await import("../../acp-runtime/runtime-store.mjs");
  const ready = await runtimeStore.inspectRuntime({
    repoRoot: path.resolve(root, ".."),
    bridge: "antigravity-acp",
    env: { ...process.env, SAARIUS_ACP_RUNTIME_ROOT: runtimeRoot },
  });
  assert.equal(ready.state, "ready");

  const entry = path.join(ready.root, "antigravity-acp", "server.mjs");
  const stateRoot = mkdtempSync(path.join(tmpdir(), "ai-shed-http-hybrid-test-"));
  const reposRoot = path.join(stateRoot, "repos");
  mkdirSync(reposRoot, { recursive: true });
  const childEnv = { ...process.env };
  for (const key of Object.keys(childEnv)) {
    if (key.startsWith("SAARIUS_ACP_ACCESS_") || key === "SAARIUS_ACP_REMOTE_CALLERS" || key.startsWith("SAARIUS_ACP_VIEWER_") || key.startsWith("SAARIUS_ACP_TAILNET_")) {
      delete childEnv[key];
    }
  }
  try {
    const child = spawn(process.execPath, [entry, "--transport", "http"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...childEnv,
        SAARIUS_ACP_RUNTIME_ROOT: runtimeRoot,
        SAARIUS_ANTIGRAVITY_ACP_STATE_DIR: stateRoot,
        SAARIUS_MUSE_ACP_STATE_DIR: path.join(stateRoot, "muse"),
        SAARIUS_ACP_HTTP_PORT: "0",
        SAARIUS_ACP_HTTP_PUBLIC_HOST: "worker-1.example.ts.net:8765",
        SAARIUS_ACP_SESSION_BASE_URL: "https://shed.example.invalid",
        SAARIUS_ACP_TAILNET_CALLERS: `${"1".repeat(64)}=grokbot-ai-shed-connector`,
        SAARIUS_ACP_ACCESS_TEAM_DOMAIN: "ai-shed.cloudflareaccess.com",
        SAARIUS_ACP_VIEWER_ACCESS_AUD: "b".repeat(64),
        SAARIUS_ACP_VIEWER_EMAILS: "owner@example.com",
        SAARIUS_ACP_REMOTE_REPO_OWNERS: "example-worker",
        SAARIUS_ACP_REMOTE_REPOS_ROOT: reposRoot,
      },
    });
    let stderr = "";
    const started = new Promise((resolve, reject) => {
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
        if (stderr.includes('"listening"') || stderr.includes("ERR_MODULE_NOT_FOUND") || stderr.includes("_REQUIRED") || stderr.includes("_INVALID")) {
          resolve();
        }
      });
      child.once("error", reject);
      child.once("exit", () => resolve());
    });
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out waiting for hybrid http startup; stderr: ${stderr}`)), 15_000);
    });
    try {
      await Promise.race([started, timeout]);
    } finally {
      clearTimeout(timer);
    }
    const exited = new Promise((resolve) => child.once("exit", resolve));
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await exited;
    }

    assert.ok(!stderr.includes("ACCESS_AUD_REQUIRED"), `hybrid startup wrongly required MCP Access AUD: ${stderr}`);
    assert.ok(stderr.includes('"listening"'), `expected listening confirmation on hybrid startup, got: ${stderr}`);
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test("prepared antigravity-acp carries builder/: the shed process can import it from the runtime", async () => {
  ensureRuntime();
  const runtimeStore = await import("../../acp-runtime/runtime-store.mjs");
  const ready = await runtimeStore.inspectRuntime({
    repoRoot: path.resolve(root, ".."),
    bridge: "antigravity-acp",
    env: { ...process.env, SAARIUS_ACP_RUNTIME_ROOT: runtimeRoot },
  });
  assert.equal(ready.state, "ready");
  const entry = path.join(ready.root, "builder", "builder.mjs");
  // Import only: no App is configured, so nothing reaches GitHub.
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `const m = await import(${JSON.stringify(entry)}); console.log(typeof m.Builder, m.BUILD_BRANCH_PREFIX);`], {
    encoding: "utf8",
    timeout: 25_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "function builder/");
});

test("prepared antigravity-acp server.mjs serves POST /grokbot/receipts from the runtime store", async () => {
  ensureRuntime();
  const runtimeStore = await import("../../acp-runtime/runtime-store.mjs");
  const ready = await runtimeStore.inspectRuntime({
    repoRoot: path.resolve(root, ".."),
    bridge: "antigravity-acp",
    env: { ...process.env, SAARIUS_ACP_RUNTIME_ROOT: runtimeRoot },
  });
  assert.equal(ready.state, "ready");

  const entry = path.join(ready.root, "antigravity-acp", "server.mjs");
  const stateRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "antigravity-acp-grokbot-receipts-state-")));
  const reposRoot = path.join(stateRoot, "remote-repos");
  mkdirSync(reposRoot);
  const receiptToken = "prepared-runtime-grokbot-receipt-token-012345";
  const receiptDigest = createHash("sha256").update(receiptToken, "utf8").digest("hex");

  const childEnv = { ...process.env };
  for (const key of Object.keys(childEnv)) {
    if (
      key.startsWith("SAARIUS_ACP_ACCESS_")
      || key === "SAARIUS_ACP_REMOTE_CALLERS"
      || key.startsWith("SAARIUS_ACP_VIEWER_")
      || key.startsWith("SAARIUS_ACP_TAILNET_")
      || key === "SAARIUS_ACP_GROKBOT_RECEIPTS_FILE"
    ) {
      delete childEnv[key];
    }
  }

  try {
    const child = spawn(process.execPath, [entry, "--transport", "http"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...childEnv,
        SAARIUS_ACP_RUNTIME_ROOT: runtimeRoot,
        SAARIUS_ANTIGRAVITY_ACP_STATE_DIR: stateRoot,
        SAARIUS_MUSE_ACP_STATE_DIR: path.join(stateRoot, "muse"),
        SAARIUS_ACP_HTTP_PORT: "0",
        SAARIUS_ACP_HTTP_PUBLIC_HOST: "worker-1.example.ts.net:8765",
        SAARIUS_ACP_SESSION_BASE_URL: "https://worker-1.example.ts.net:8765",
        SAARIUS_ACP_TAILNET_CALLERS: `${"1".repeat(64)}=grokbot-ai-shed-connector`,
        SAARIUS_ACP_TAILNET_VIEWERS: `${"2".repeat(64)}=owner-viewer`,
        SAARIUS_ACP_TAILNET_GROKBOT_RECEIPTS: `${receiptDigest}=grokbot-vm`,
        SAARIUS_ACP_REMOTE_REPO_OWNERS: "example-worker",
        SAARIUS_ACP_REMOTE_REPOS_ROOT: reposRoot,
      },
    });
    let stderr = "";
    const started = new Promise((resolve, reject) => {
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
        if (stderr.includes('"listening"\n') || stderr.includes('"path":"/mcp"') || stderr.includes("ERR_MODULE_NOT_FOUND") || stderr.includes("_REQUIRED") || stderr.includes("_INVALID")) {
          resolve();
        }
      });
      child.once("error", reject);
      child.once("exit", () => resolve());
    });
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out waiting for prepared receipt server startup; stderr: ${stderr}`)), 15_000);
    });
    try {
      await Promise.race([started, timeout]);
    } finally {
      clearTimeout(timer);
    }

    try {
      const listeningLine = stderr
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.includes('"status":"listening"'));
      assert.ok(listeningLine, `expected listening JSON line in stderr, got: ${stderr}`);
      const { port } = JSON.parse(listeningLine);
      const res = await fetch(`http://127.0.0.1:${port}/grokbot/receipts`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${receiptToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          bot: "grokbot-vm",
          routine: "prepared.smoke",
          status: "ok",
          summary: "Prepared runtime appended receipt cleanly",
        }),
      });
      assert.equal(res.status, 201);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.caller, "grokbot-vm");

      const receiptsFile = path.join(reposRoot, ".ai-shed", "grokbot-receipts.jsonl");
      assert.equal(lstatSync(receiptsFile).mode & 0o777, 0o600);
      const stored = JSON.parse(readFileSync(receiptsFile, "utf8").trim());
      assert.equal(stored.receipt_id, body.receipt_id);
      assert.equal(stored.routine, "prepared.smoke");
    } finally {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await exited;
      }
    }
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
  }
});
