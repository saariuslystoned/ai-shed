import "../../acp-runtime/test/isolated-tmpdir.mjs";
// The temporary-file guard: every test file isolates its TMPDIR, the isolation
// really leaves nothing behind (even when fixtures never clean up, a child
// process writes there, or a test fails), and scripts/check-tmp-clean.mjs, the
// last quick line, fails a run that leaves entries in its TMPDIR.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { checkVerifyTmpdir, createVerifyTmpdir, VERIFY_TMP_PREFIX } from "../check-tmp-clean.mjs";
import { repoRoot } from "./helpers.mjs";

const HELPER = path.join(repoRoot, "acp-runtime/test/isolated-tmpdir.mjs");
const CHECK = path.join(repoRoot, "scripts/check-tmp-clean.mjs");

// A test file whose fixtures never clean up: two mkdtemp roots, a child
// process that makes its own, and (with `fail`) a test that fails after
// leaking one more.
function leakyTestFile({ helper, fail }) {
  return [
    helper ? `import ${JSON.stringify(pathToFileURL(HELPER).href)};` : "",
    'import { mkdtempSync, writeFileSync } from "node:fs";',
    'import { mkdtemp } from "node:fs/promises";',
    'import { spawnSync } from "node:child_process";',
    'import { tmpdir } from "node:os";',
    'import path from "node:path";',
    'import test from "node:test";',
    'test("fixtures that never clean up", async () => {',
    '  writeFileSync(path.join(mkdtempSync(path.join(tmpdir(), "fixture-sync-")), "file"), "x");',
    '  await mkdtemp(path.join(tmpdir(), "fixture-async-"));',
    '  const child = spawnSync(process.execPath, ["-e", "require(\'node:fs\').mkdtempSync(require(\'node:path\').join(require(\'node:os\').tmpdir(), \'fixture-child-\'))"], { env: process.env, encoding: "utf8" });',
    '  if (child.status !== 0) throw new Error(child.stderr);',
    "});",
    fail ? 'test("a failure after leaking", () => { mkdtempSync(path.join(tmpdir(), "fixture-fail-")); throw new Error("expected"); });' : "",
    "",
  ].join("\n");
}

function runTestFile(source) {
  const dir = mkdtempSync(path.join(tmpdir(), "fixture-file-"));
  const file = path.join(dir, "leaky.test.mjs");
  writeFileSync(file, source);
  const guard = createVerifyTmpdir();
  // A fresh runner, not a subtest of this one (the runner sets
  // NODE_TEST_CONTEXT in its children and skips nested file runs).
  const env = { ...process.env, TMPDIR: guard };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap", file], { encoding: "utf8", env });
  return { guard, result };
}

test("every tracked test file imports isolated-tmpdir.mjs before anything else", () => {
  const files = spawnSync("git", ["ls-files", "*.test.mjs"], { cwd: repoRoot, encoding: "utf8" }).stdout.split("\n").filter(Boolean);
  assert.ok(files.length > 50, files.join("\n"));
  const offenders = [];
  for (const file of files) {
    const first = readFileSync(path.join(repoRoot, file), "utf8").split("\n").find((line) => /^import\b/.test(line));
    const match = /^import "([^"]+)";$/.exec(first ?? "");
    if (!match || path.resolve(repoRoot, path.dirname(file), match[1]) !== HELPER) offenders.push(`${file}: ${first ?? "(no import)"}`);
  }
  assert.deepEqual(offenders, [], `first import must be the isolated-tmpdir helper:\n${offenders.join("\n")}`);
});

test("a test file that imports the helper leaves nothing in TMPDIR, even when a test fails", () => {
  const { guard, result } = runTestFile(leakyTestFile({ helper: true, fail: true }));
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /# pass 1\n/);
  assert.match(result.stdout, /# fail 1\n/);
  assert.deepEqual(readdirSync(guard), []);
  assert.deepEqual(checkVerifyTmpdir(guard), { status: 0, stdout: "tmp=clean\n", stderr: "" });
  assert.equal(existsSync(guard), false);
});

test("without the helper the same file leaks, and the guard names every entry it left", () => {
  const { guard, result } = runTestFile(leakyTestFile({ helper: false, fail: false }));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const check = checkVerifyTmpdir(guard);
  assert.equal(check.status, 1);
  for (const prefix of ["fixture-async-", "fixture-child-", "fixture-sync-"]) {
    assert.match(check.stderr, new RegExp(`^check-tmp-clean: left behind: ${prefix}`, "m"), check.stderr);
  }
  assert.ok(check.stderr.endsWith(`tmp=leaked entries=3 dir=${guard}\n`), check.stderr);
  assert.equal(readdirSync(guard).length, 3, "entries stay for inspection");
});

test("the guard removes Node's compile cache directory and still fails on a file or symlink of that name", () => {
  const cacheOnly = createVerifyTmpdir();
  mkdirSync(path.join(cacheOnly, "node-compile-cache", "v24.22.1-arm64"), { recursive: true });
  writeFileSync(path.join(cacheOnly, "node-compile-cache", "v24.22.1-arm64", "entry"), "x");
  assert.deepEqual(checkVerifyTmpdir(cacheOnly), {
    status: 0, stdout: "check-tmp-clean: removed tool cache node-compile-cache\ntmp=clean\n", stderr: "",
  });
  assert.equal(existsSync(cacheOnly), false);

  const cacheAndLeak = createVerifyTmpdir();
  mkdirSync(path.join(cacheAndLeak, "node-compile-cache"));
  mkdirSync(path.join(cacheAndLeak, "shed-root-abc123"));
  const mixed = checkVerifyTmpdir(cacheAndLeak);
  assert.equal(mixed.status, 1);
  assert.equal(mixed.stdout, "check-tmp-clean: removed tool cache node-compile-cache\n");
  assert.ok(mixed.stderr.endsWith(`check-tmp-clean: left behind: shed-root-abc123\ntmp=leaked entries=1 dir=${cacheAndLeak}\n`), mixed.stderr);

  for (const make of [(p) => writeFileSync(p, "not a cache"), (p) => symlinkSync(tmpdir(), p)]) {
    const dir = createVerifyTmpdir();
    make(path.join(dir, "node-compile-cache"));
    const check = checkVerifyTmpdir(dir);
    assert.equal(check.status, 1, check.stderr);
    assert.match(check.stderr, /left behind: node-compile-cache\n/);
    assert.ok(existsSync(tmpdir()));
  }
});

test("the guard refuses a TMPDIR that --create did not make and touches nothing in it", () => {
  const foreign = mkdtempSync(path.join(tmpdir(), "not-a-verify-dir-"));
  mkdirSync(path.join(foreign, "someone-elses-entry"));
  for (const dir of [foreign, undefined, ""]) {
    const check = checkVerifyTmpdir(dir);
    assert.equal(check.status, 2, String(dir));
    assert.match(check.stderr, /TMPDIR is not a directory made by --create/);
  }
  assert.deepEqual(readdirSync(foreign), ["someone-elses-entry"]);
  const cli = spawnSync(process.execPath, [CHECK], { encoding: "utf8", env: { ...process.env, TMPDIR: foreign } });
  assert.equal(cli.status, 2, cli.stderr);
  assert.deepEqual(readdirSync(foreign), ["someone-elses-entry"]);
});

test("the command line: --create prints a fresh directory, the check passes and removes it, other arguments are usage errors", () => {
  const created = spawnSync(process.execPath, [CHECK, "--create"], { encoding: "utf8" });
  assert.equal(created.status, 0, created.stderr);
  const dir = created.stdout.trim();
  assert.equal(path.dirname(dir), tmpdir());
  assert.ok(path.basename(dir).startsWith(VERIFY_TMP_PREFIX), dir);
  assert.deepEqual(readdirSync(dir), []);
  const checked = spawnSync(process.execPath, [CHECK], { encoding: "utf8", env: { ...process.env, TMPDIR: dir } });
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(checked.stdout, "tmp=clean\n");
  assert.equal(existsSync(dir), false);
  for (const args of [["--check"], ["--create", "extra"]]) {
    const usage = spawnSync(process.execPath, [CHECK, ...args], { encoding: "utf8" });
    assert.equal(usage.status, 2, JSON.stringify(args));
    assert.match(usage.stderr, /^usage: node scripts\/check-tmp-clean\.mjs \[--create\]\n$/);
  }
});
