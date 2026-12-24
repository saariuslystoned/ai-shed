// Shared by the repo-contract tests: synthetic git trees and feature-map text.
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { COLUMNS } from "../check-feature-map.mjs";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// A temporary git repository holding `files` (relative path -> content), all
// added to the index so `git ls-files` sees them. Removed after the test.
export async function makeTree(t, files) {
  const root = await mkdtemp(path.join(tmpdir(), "ai-shed-verify-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(root, relative);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content);
  }
  execFileSync("git", ["init", "-q"], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["add", "-A"], { cwd: root, stdio: "ignore" });
  return root;
}

export const row = (cells) => `| ${cells.join(" | ")} |`;

export function mapText(rows, { header = COLUMNS } = {}) {
  return ["# Map", "", row(header), row(header.map(() => "---")), ...rows.map(row), ""].join("\n");
}

// One valid row for a tree with lib/a.mjs and lib/a.test.mjs.
export function sampleRow(over = {}) {
  const cells = {
    id: "`ai-shed.sample`",
    responsibility: "Sample surface.",
    owned: "`lib/`",
    entry: "`node lib/a.mjs`",
    driver: "run it",
    success: "prints ok",
    verifier: "`node --test lib/*.test.mjs`",
    ...over,
  };
  return [cells.id, cells.responsibility, cells.owned, cells.entry, cells.driver, cells.success, cells.verifier];
}

// A stand-in bin/verify-ai-shed for text checks: a quick block holding one
// comment that names a command and two real lines, then a full-tier line.
export const SAMPLE_VERIFIER = [
  "#!/bin/sh",
  "set -eu",
  "# quick: begin",
  "# node scripts/commented.mjs",
  "node scripts/check-feature-map.mjs",
  "node --test lib/*.test.mjs",
  "# quick: end",
  "npm ls --prefix lib",
  "",
].join("\n");

export const SAMPLE_FILES = {
  "bin/verify-ai-shed": SAMPLE_VERIFIER,
  "lib/a.mjs": "export const a = 1;\n",
  "lib/a.test.mjs": "import test from 'node:test';\ntest('a', () => {});\n",
};
