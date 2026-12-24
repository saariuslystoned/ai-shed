import "./isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { DOCTOR_STARTUP_TIMEOUT_MS, doctorStartupTimeoutMs } from "../runtime-store.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("the doctor waits 60 s by default and accepts a bounded override", () => {
  assert.equal(DOCTOR_STARTUP_TIMEOUT_MS, 60_000);
  assert.equal(doctorStartupTimeoutMs({}), 60_000);
  assert.equal(doctorStartupTimeoutMs({ SAARIUS_ACP_DOCTOR_TIMEOUT_MS: "120000" }), 120_000);
  assert.equal(doctorStartupTimeoutMs({ SAARIUS_ACP_DOCTOR_TIMEOUT_MS: " 1000 " }), 1_000);
  assert.equal(doctorStartupTimeoutMs({ SAARIUS_ACP_DOCTOR_TIMEOUT_MS: "600000" }), 600_000);
  for (const value of ["", "abc", "0", "999", "600001", "-5000", "1.5e4", "15000ms"]) {
    assert.equal(doctorStartupTimeoutMs({ SAARIUS_ACP_DOCTOR_TIMEOUT_MS: value }), 60_000, JSON.stringify(value));
  }
});

test("every broker doctor uses the shared startup window, not a fixed 15 s", () => {
  for (const bridge of ["antigravity-acp", "cursor-acp", "grok-acp", "muse-acp"]) {
    const source = readFileSync(path.join(repoRoot, bridge, "scripts/setup.mjs"), "utf8");
    assert.match(source, /setTimeout\(\(\) => \{ void transport\.close\(\); \}, doctorStartupTimeoutMs\(\)\)/, bridge);
    assert.doesNotMatch(source, /transport\.close\(\); \}, 15_000\)/, bridge);
  }
});
