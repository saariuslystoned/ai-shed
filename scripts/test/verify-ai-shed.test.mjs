// Executes the real bin/verify-ai-shed. The script and the real map check are
// copied byte for byte into a temporary tree, so what runs here is what CI
// runs; `sh -x` traces every executed command, which is how "nothing ran
// after the check" is asserted.
import "../../acp-runtime/test/isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { makeTree, mapText, repoRoot, sampleRow } from "./helpers.mjs";

const realVerifier = readFileSync(path.join(repoRoot, "bin/verify-ai-shed"), "utf8");
const realCheck = readFileSync(path.join(repoRoot, "scripts/check-feature-map.mjs"), "utf8");
const realTmpGuard = readFileSync(path.join(repoRoot, "scripts/check-tmp-clean.mjs"), "utf8");

// The suite itself may run under GitHub Actions; the verifier's own CI
// detection is exercised with explicit values below.
const baseEnv = { ...process.env };
delete baseEnv.CI;
delete baseEnv.GITHUB_ACTIONS;

const run = (root, args, env = {}) =>
  spawnSync("sh", ["-x", "bin/verify-ai-shed", ...args], { cwd: root, encoding: "utf8", env: { ...baseEnv, ...env } });

const realFiles = {
  "bin/verify-ai-shed": realVerifier,
  "scripts/check-feature-map.mjs": realCheck,
  "scripts/check-tmp-clean.mjs": realTmpGuard,
};

test("the real verifier fails closed on a drifted map and runs nothing after the check", async (t) => {
  const root = await makeTree(t, {
    ...realFiles,
    "stray.txt": "no row owns this\n",
    "FEATURE_MAP.md": mapText([sampleRow({ owned: "`lib/missing.mjs`", verifier: "`node scripts/check-feature-map.mjs`" })]),
  });
  const result = run(root, ["quick"]);
  assert.equal(result.status, 1, result.stderr);
  assert.ok(result.stderr.includes("+ node scripts/check-feature-map.mjs"), result.stderr);
  for (const line of [
    "feature_map: ai-shed.sample: Owned paths names a path the tree does not have: lib/missing.mjs",
    "feature_map: no row owns stray.txt",
    "feature_map: no row owns bin/verify-ai-shed",
    "feature_map: no row owns scripts/check-feature-map.mjs",
    "feature_map: no row owns scripts/check-tmp-clean.mjs",
    "feature_map: no row owns FEATURE_MAP.md",
    "feature_map=drift findings=6",
  ]) {
    assert.ok(result.stderr.includes(line), `${line}\n--\n${result.stderr}`);
  }
  assert.ok(!result.stderr.includes("+ node scripts/check-deps.mjs"), result.stderr);
  assert.ok(!result.stdout.includes("feature_map=clean"), result.stdout);
  assert.ok(!result.stdout.includes("passed"), result.stdout);
});

test("a clean map prints feature_map=clean and the verifier goes on to the next check", async (t) => {
  const root = await makeTree(t, {
    ...realFiles,
    "FEATURE_MAP.md": mapText([sampleRow({ owned: "`bin/`, `scripts/`, `FEATURE_MAP.md`", verifier: "`node scripts/check-feature-map.mjs`" })]),
  });
  const result = run(root, ["quick"]);
  assert.ok(result.stdout.includes("feature_map=clean surfaces=1 owned_files=4"), result.stdout + result.stderr);
  // The next line is attempted (and fails here, since the temporary tree has
  // no scripts/check-deps.mjs), which is the point: a clean map does not stop.
  assert.ok(result.stderr.includes("+ node scripts/check-deps.mjs"), result.stderr);
  assert.notEqual(result.status, 0);
});

test("the live tier refuses to run under CI and never starts a probe", async (t) => {
  const root = await makeTree(t, realFiles);
  for (const env of [{ GITHUB_ACTIONS: "true" }, { CI: "1" }]) {
    const result = run(root, ["live"], env);
    assert.equal(result.status, 2, result.stderr);
    assert.ok(result.stderr.includes("verify-ai-shed: the live tier is operator-only and never runs in CI"), result.stderr);
    assert.ok(!result.stderr.includes("+ node decision-switch/server.mjs"), result.stderr);
    assert.ok(!result.stderr.includes("+ npm run doctor"), result.stderr);
  }
});

test("an unknown or missing tier is a usage error", async (t) => {
  const root = await makeTree(t, realFiles);
  for (const args of [[], ["nightly"], ["Quick"]]) {
    const result = run(root, args);
    assert.equal(result.status, 2, JSON.stringify(args));
    assert.ok(result.stderr.includes("usage: bin/verify-ai-shed quick|full|live"), result.stderr);
    assert.ok(!result.stderr.includes("+ node scripts/check-feature-map.mjs"), result.stderr);
  }
});

test("the real verifier has one quick block whose first line is the map check and whose lines are all checks", async () => {
  const { quickTierLines, QUICK_BEGIN, QUICK_END } = await import("../check-feature-map.mjs");
  const lines = realVerifier.split("\n").map((l) => l.trim());
  assert.equal(lines.filter((l) => l === QUICK_BEGIN).length, 1);
  assert.equal(lines.filter((l) => l === QUICK_END).length, 1);
  const quick = [...quickTierLines(realVerifier)];
  assert.equal(quick[0], "node scripts/check-feature-map.mjs");
  // Control flow, output and tier switches live outside the block.
  assert.deepEqual(quick.filter((l) => /^(printf|exit|\[|if|fi|case|esac|set|cd|tier=)/.test(l)), []);
  assert.ok(quick.includes("python3 -m unittest discover -s harness2-replay/tests -v"));
  assert.ok(!quick.some((l) => l.startsWith("npm ls")), quick.join("\n"));
  assert.ok(!quick.some((l) => l.includes("doctor")), quick.join("\n"));
});

test("the verifier is POSIX sh with set -eu at its top, and every quick-block line is one plain command", async () => {
  const { quickTierLines } = await import("../check-feature-map.mjs");
  const lines = realVerifier.split("\n");
  assert.equal(lines[0], "#!/bin/sh");
  const firstCommand = lines.map((l) => l.trim()).find((l) => l && !l.startsWith("#"));
  assert.equal(firstCommand, "set -eu");
  // A plain command: after removing single-quoted literal arguments (the git
  // pathspec), no shell operator, substitution, redirection, grouping or
  // quoting character remains, so nothing can chain, mask or redirect it.
  for (const line of quickTierLines(realVerifier)) {
    const stripped = line.replace(/'[^']*'/g, "");
    assert.doesNotMatch(stripped, /[|;&$`<>(){}"'\\]/, line);
    assert.doesNotMatch(stripped, /\s(if|then|else|fi|while|do|done|case|esac|exit|exec)(\s|$)/, line);
  }
  // Nowhere in the script: a pipeline or a masked failure. A `case` pattern
  // line (first word ends in `)`) uses `|` as alternation and is not a command.
  const code = lines.map((l) => l.trim()).filter((l) => l && !l.startsWith("#") && !/^\S*\)/.test(l));
  assert.deepEqual(code.filter((l) => /(^|[^|])\|([^|]|$)/.test(l.replace(/'[^']*'/g, "")) || /\|\|\s*true\b/.test(l)), []);
});

test("every quick check runs in a fresh TMPDIR and the last quick line is the temporary-file guard", async () => {
  const { quickTierLines, QUICK_BEGIN, QUICK_END } = await import("../check-feature-map.mjs");
  const quick = [...quickTierLines(realVerifier)];
  assert.equal(quick.at(-1), "node scripts/check-tmp-clean.mjs");
  const lines = realVerifier.split("\n").map((l) => l.trim());
  const begin = lines.indexOf(QUICK_BEGIN);
  const end = lines.indexOf(QUICK_END);
  assert.deepEqual(lines.slice(begin - 3, begin), [
    "caller_tmpdir=${TMPDIR:-/tmp}",
    "TMPDIR=$(node scripts/check-tmp-clean.mjs --create)",
    "export TMPDIR",
  ]);
  assert.equal(lines[end + 1], "TMPDIR=$caller_tmpdir");
});

test("a run that stops at its first check leaves one empty ai-shed-verify-tmp-* directory and nothing else", async (t) => {
  const root = await makeTree(t, {
    ...realFiles,
    "FEATURE_MAP.md": mapText([sampleRow({ owned: "`lib/missing.mjs`", verifier: "`node scripts/check-feature-map.mjs`" })]),
  });
  const outer = path.join(root, "outer-tmp");
  mkdirSync(outer);
  const result = run(root, ["quick"], { TMPDIR: outer });
  assert.equal(result.status, 1, result.stderr);
  const left = readdirSync(outer);
  assert.equal(left.length, 1, left.join("\n"));
  assert.ok(left[0].startsWith("ai-shed-verify-tmp-"), left[0]);
  assert.deepEqual(readdirSync(path.join(outer, left[0])), []);
});

test("this repository's map is clean through the script's command line", () => {
  const result = spawnSync(process.execPath, ["scripts/check-feature-map.mjs"], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^feature_map=clean surfaces=\d+ owned_files=\d+\n$/);
});
