#!/usr/bin/env node
// The temporary-file guard around `bin/verify-ai-shed quick`.
//
//   node scripts/check-tmp-clean.mjs --create
//     makes a fresh directory ai-shed-verify-tmp-* under the caller's TMPDIR
//     and prints its path. The verifier exports it as TMPDIR for every quick
//     check, so whatever a check leaves in its temporary directory lands there.
//   node scripts/check-tmp-clean.mjs
//     the last quick line. TMPDIR must be a directory --create made. If it is
//     empty it is removed and `tmp=clean` is printed (exit 0). Otherwise every
//     entry left behind is named (the first 50), with
//     `tmp=leaked entries=N dir=<path>` on stderr (exit 1), and the entries
//     stay for inspection.
//
// One entry is a tool cache, not a leak: node-compile-cache, the directory
// Node's module compile cache uses under os.tmpdir() when a process (npm does)
// enables it. The check removes that directory, only when it is a real
// directory, and names it on stdout; a file or symlink of that name counts as
// a leftover like any other.
//
// It never lists or removes anything in a directory whose name does not start
// with ai-shed-verify-tmp-; TMPDIR naming any other directory is a usage
// error (exit 2). Test files keep their own entries out of the directory by
// importing acp-runtime/test/isolated-tmpdir.mjs first.
import { lstatSync, mkdtempSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const VERIFY_TMP_PREFIX = "ai-shed-verify-tmp-";
export const TOOL_CACHES = Object.freeze(["node-compile-cache"]);
const SHOWN = 50;

export function createVerifyTmpdir(parent = tmpdir()) {
  return mkdtempSync(path.join(parent, VERIFY_TMP_PREFIX));
}

// { status, stdout, stderr } for the check of `dir`; removes `dir` when empty.
export function checkVerifyTmpdir(dir) {
  if (!dir || !path.basename(dir).startsWith(VERIFY_TMP_PREFIX)) {
    return {
      status: 2,
      stdout: "",
      stderr: `check-tmp-clean: TMPDIR is not a directory made by --create (${VERIFY_TMP_PREFIX}*): ${dir || "(unset)"}\n`,
    };
  }
  let entries;
  try {
    entries = readdirSync(dir).sort();
  } catch (error) {
    return { status: 2, stdout: "", stderr: `check-tmp-clean: cannot read ${dir}: ${error.code ?? error.message}\n` };
  }
  let notes = "";
  for (const cache of TOOL_CACHES) {
    if (!entries.includes(cache)) continue;
    const cachePath = path.join(dir, cache);
    if (!lstatSync(cachePath).isDirectory()) continue;
    rmSync(cachePath, { recursive: true, force: true });
    entries = entries.filter((name) => name !== cache);
    notes += `check-tmp-clean: removed tool cache ${cache}\n`;
  }
  if (entries.length === 0) {
    rmdirSync(dir);
    return { status: 0, stdout: `${notes}tmp=clean\n`, stderr: "" };
  }
  const lines = entries.slice(0, SHOWN).map((name) => `check-tmp-clean: left behind: ${name}`);
  if (entries.length > SHOWN) lines.push(`check-tmp-clean: and ${entries.length - SHOWN} more`);
  lines.push(`tmp=leaked entries=${entries.length} dir=${dir}`);
  return { status: 1, stdout: notes, stderr: `${lines.join("\n")}\n` };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--create") {
    process.stdout.write(`${createVerifyTmpdir()}\n`);
  } else if (args.length === 0) {
    const result = checkVerifyTmpdir(process.env.TMPDIR);
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    process.exitCode = result.status;
  } else {
    process.stderr.write("usage: node scripts/check-tmp-clean.mjs [--create]\n");
    process.exitCode = 2;
  }
}
