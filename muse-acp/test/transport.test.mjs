import "../../acp-runtime/test/isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const server = fileURLToPath(new URL("../server.mjs", import.meta.url));

// The remote shed runs from antigravity-acp; muse-acp has no HTTP mode.
test("muse-acp serves stdio only and refuses an http transport before starting", () => {
  const stateRoot = mkdtempSync(path.join(tmpdir(), "muse-acp-transport-"));
  try {
    for (const { args, env } of [
      { args: ["--transport", "http"], env: {} },
      { args: [], env: { SAARIUS_ACP_TRANSPORT: "http" } },
    ]) {
      const result = spawnSync(process.execPath, [server, ...args], {
        encoding: "utf8",
        timeout: 15_000,
        env: { ...process.env, SAARIUS_MUSE_ACP_STATE_DIR: stateRoot, ...env },
      });
      assert.notEqual(result.status, 0, result.stdout);
      assert.match(result.stderr, /TRANSPORT_INVALID|serves stdio only/);
    }
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
  }
});
