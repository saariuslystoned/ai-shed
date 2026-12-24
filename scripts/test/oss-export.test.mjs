import "../../acp-runtime/test/isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import test from "node:test";

const root = fileURLToPath(new URL("../../", import.meta.url));
// Withheld private-repo operational files stay outside the public export
// manifest. Private identifier denylist enforcement runs externally in the
// private pre-publication gate and must never be embedded in public tests.
const withheld = /^(?:proof\/|\.grilltrack\/|\.github\/workflows\/clawsweeper|FEATURE_MAP\.local\.md$)/;

test("the export manifest enumerates exactly the reviewed regular files and binary allowlist", () => {
  const { version, paths, binary_allowlist: binaryAllowlist = [] } = JSON.parse(
    readFileSync(join(root, "oss-export-allowlist.json")),
  );
  assert.equal(version, 1);
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
  assert.deepEqual(paths, files.filter(file => !withheld.test(file)), "review every added or removed file before updating the allowlist");
  const pathSet = new Set(paths);
  for (const file of paths) {
    assert.ok(!withheld.test(file), `withheld path in allowlist: ${file}`);
    const full = join(root, file);
    assert.ok(lstatSync(full).isFile(), file);
  }
  for (const bin of binaryAllowlist) {
    assert.ok(pathSet.has(bin), `binary_allowlist entry not in paths: ${bin}`);
    assert.ok(lstatSync(join(root, bin)).isFile(), bin);
  }
});
