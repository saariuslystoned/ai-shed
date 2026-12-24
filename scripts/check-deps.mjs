#!/usr/bin/env node
// Names what `bin/verify-ai-shed quick` needs before any suite runs, so a
// missing tool fails here with its fix instead of in the middle of a suite.
// Installs nothing.
//   - on PATH: node, npm, git, bash, python3 (3.12 or newer), actionlint;
//   - each package (a directory with a tracked package.json and a tracked
//     package-lock.json beside it) is installed: node_modules/.package-lock.json
//     exists, which `npm ci` writes.
//
//   node scripts/check-deps.mjs [root]
// prints `deps=ok node=.. npm=.. python3=.. actionlint=.. packages=N` and
// exits 0, or every finding and `deps=missing findings=K` on stderr, exit 1.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const INSTALL_HINTS = Object.freeze({
  node: "Node 24 (the version CI pins in .github/workflows/tests.yml)",
  npm: "ships with Node",
  git: "git",
  bash: "bash (only `bash -n` is used)",
  python3: "Python 3.12 or newer",
  actionlint: "brew install actionlint, or the pinned download step in .github/workflows/tests.yml",
});
export const MIN_PYTHON = Object.freeze([3, 12]);

function version(tool, args = ["--version"]) {
  try {
    const out = execFileSync(tool, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return out.split("\n").find((l) => l.trim())?.trim() ?? "";
  } catch {
    return null;
  }
}

export function pythonTooOld(versionLine) {
  const match = /(\d+)\.(\d+)/.exec(versionLine ?? "");
  if (!match) return true;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  return major < MIN_PYTHON[0] || (major === MIN_PYTHON[0] && minor < MIN_PYTHON[1]);
}

export const installCommand = (pkg) => `npm ci --ignore-scripts --no-audit --no-fund --prefix ${pkg}`;

export function checkDeps(root) {
  const findings = [];
  const versions = {};
  for (const tool of Object.keys(INSTALL_HINTS)) {
    const line = version(tool);
    if (line === null) {
      findings.push(`${tool} is not on PATH (${INSTALL_HINTS[tool]})`);
      continue;
    }
    const stripped = line.replace(/^\S*\s*(v(?:ersion)?\s*)?/i, (m) => (tool === "node" ? m : "")).trim() || line;
    versions[tool] = tool === "node" ? stripped : stripped.replace(/^v(?=\d)/, "");
  }
  if (versions.python3 !== undefined && pythonTooOld(versions.python3)) {
    findings.push(`python3 is ${versions.python3}; ${INSTALL_HINTS.python3} is required`);
  }
  const tracked = new Set(
    execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0").filter(Boolean),
  );
  const packages = [...tracked]
    .filter((file) => path.basename(file) === "package-lock.json" && tracked.has(path.join(path.dirname(file), "package.json")))
    .map((lock) => path.dirname(lock))
    .sort();
  for (const pkg of packages) {
    if (!existsSync(path.join(root, pkg, "node_modules", ".package-lock.json"))) {
      findings.push(`${pkg} dependencies are not installed; run: ${installCommand(pkg)}`);
    }
  }
  return { findings, versions, packages };
}

function main() {
  const root = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
  const { findings, versions, packages } = checkDeps(root);
  if (findings.length > 0) {
    for (const finding of findings) process.stderr.write(`deps: ${finding}\n`);
    process.stderr.write(`deps=missing findings=${findings.length}\n`);
    process.exitCode = 1;
    return;
  }
  const shown = ["node", "npm", "python3", "actionlint"].map((t) => `${t}=${versions[t]}`).join(" ");
  process.stdout.write(`deps=ok ${shown} packages=${packages.length}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
