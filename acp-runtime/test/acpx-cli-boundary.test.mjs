// acpx 0.27.4 changed the CLI's usage-error exit code from 1 to 2 (and, with
// --format json, reports the error as a JSON-RPC USAGE error). These tests pin
// why that cannot reach a bridge: production code uses acpx only in-process
// through its public runtime modules, where failures are thrown errors, and
// never runs the acpx CLI or reads its exit status. acp-runtime/hop.mjs also
// refuses any hop argv that names acpx (HOP_ACPX_REFUSED, hop.test.mjs). The
// last test records the installed CLI's 0.27.4 behavior, so a future bump that
// changes it again is seen here.
import "./isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BRIDGES = ["antigravity-acp", "cursor-acp", "grok-acp", "muse-acp"];
const ALLOWED_SPECIFIERS = new Set(["acpx/runtime", "acpx/agent-registry"]);

function productionModules() {
  const listed = spawnSync("git", ["ls-files", "*.mjs"], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(listed.status, 0, listed.stderr);
  return listed.stdout.split("\n").filter((file) => file &&
    !/(^|\/)test\//.test(file) && !file.startsWith("proof/") && !file.startsWith(".grilltrack/"));
}

test("bridge code reaches acpx only through its in-process runtime modules, never the CLI", () => {
  const files = productionModules();
  const offenders = [];
  const importers = new Set();
  for (const file of files) {
    const source = readFileSync(path.join(repoRoot, file), "utf8");
    for (const match of source.matchAll(/(?:from\s+|import\(\s*|require\(\s*)["']((?:acpx)(?:\/[^"']*)?)["']/g)) {
      if (ALLOWED_SPECIFIERS.has(match[1])) importers.add(file);
      else offenders.push(`${file}: imports ${match[1]}`);
    }
    if (/acpx\/dist\/cli|node_modules\/\.bin\/acpx/.test(source)) offenders.push(`${file}: names the acpx CLI entry`);
    for (const match of source.matchAll(/\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|fork)\s*\(\s*["'`]([^"'`]*)["'`]/g)) {
      if (/(^|\/)acpx(\.cmd|\.exe)?$/i.test(match[1])) offenders.push(`${file}: runs ${match[1]}`);
    }
  }
  assert.deepEqual(offenders, []);
  // The scan sees the real call sites: every broker imports the public runtime.
  for (const bridge of BRIDGES) assert.ok(importers.has(`${bridge}/broker.mjs`), `${bridge}/broker.mjs`);
});

test("the installed acpx 0.27.4 CLI exits 2 on a usage error and reports a JSON-RPC USAGE error", { timeout: 120_000 }, (t) => {
  const home = mkdtempSync(path.join(tmpdir(), "acpx-cli-usage-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const bridge of BRIDGES) {
    const require = createRequire(path.join(repoRoot, bridge, "package.json"));
    const manifestPath = require.resolve("acpx/package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    assert.equal(manifest.version, "0.27.4", bridge);
    const cli = path.join(path.dirname(manifestPath), manifest.bin.acpx);
    const run = (args) => spawnSync(process.execPath, [cli, ...args], {
      encoding: "utf8", timeout: 30_000, env: { PATH: process.env.PATH ?? "", HOME: home },
    });
    const plain = run(["sessions", "list", "--bogus"]);
    assert.equal(plain.status, 2, `${bridge}: ${plain.stderr}`);
    assert.match(plain.stderr, /unknown option '--bogus'/);
    const json = run(["--format", "json", "sessions", "list", "--bogus"]);
    assert.equal(json.status, 2, `${bridge}: ${json.stderr}`);
    const envelope = JSON.parse(json.stdout.trim().split("\n").at(-1));
    assert.equal(envelope.jsonrpc, "2.0");
    assert.equal(envelope.error.code, -32602);
    assert.equal(envelope.error.data.acpxCode, "USAGE");
  }
});
