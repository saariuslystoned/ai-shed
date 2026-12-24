import "../../acp-runtime/test/isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { checkDeps, installCommand, pythonTooOld } from "../check-deps.mjs";
import { makeTree, repoRoot } from "./helpers.mjs";

test("python 3.12 is the floor", () => {
  assert.equal(pythonTooOld("Python 3.11.9"), true);
  assert.equal(pythonTooOld("Python 3.12.0"), false);
  assert.equal(pythonTooOld("Python 3.13.1"), false);
  assert.equal(pythonTooOld("Python 4.0.0"), false);
  assert.equal(pythonTooOld("garbage"), true);
});

test("a package with a tracked lockfile but no installed dependencies is named with its install command", async (t) => {
  const root = await makeTree(t, {
    "pkg/package.json": '{"name":"pkg"}\n',
    "pkg/package-lock.json": '{"name":"pkg","lockfileVersion":3}\n',
    "ready/package.json": '{"name":"ready"}\n',
    "ready/package-lock.json": '{"name":"ready","lockfileVersion":3}\n',
    "ready/node_modules/.package-lock.json": "{}\n",
    "fixtures/package-lock.json": '{"name":"fixture","lockfileVersion":3}\n',
  });
  const { findings, packages } = checkDeps(root);
  assert.deepEqual(packages, ["pkg", "ready"]);
  assert.deepEqual(findings, [`pkg dependencies are not installed; run: ${installCommand("pkg")}`]);
  assert.equal(installCommand("pkg"), "npm ci --ignore-scripts --no-audit --no-fund --prefix pkg");
});

test("this checkout has every tool and package the quick tier needs", () => {
  const { findings, versions, packages } = checkDeps(repoRoot);
  assert.deepEqual(findings, []);
  assert.deepEqual(packages, ["antigravity-acp", "cursor-acp", "grok-acp", "muse-acp", "muse-agent-acp"]);
  assert.match(versions.node, /^v\d+/);
  assert.match(versions.actionlint, /^\d+\.\d+\.\d+/);
});
