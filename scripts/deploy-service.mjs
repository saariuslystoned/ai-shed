#!/usr/bin/env node
// Deploy step for the always-on box's shed (host-004). the worker runs one exact
// commit of main and changes only when someone runs this:
//
//   node scripts/deploy-service.mjs <full-commit-sha> [--no-restart]
//       fetch, check out the commit (detached), check the settings file and
//       the pinned Node, prepare the shed runtime with that Node, restart the
//       service, verify it and print a receipt
//   node scripts/deploy-service.mjs verify
//       verify the running service only; changes nothing
//   node scripts/deploy-service.mjs render-plist <out>
//       write the launchd plist for this clone (scripts/launchd/)
//
// Options: --repo <clone> (default: this script's clone), --remote <name>
// (origin), --branch <name> (main), --receipt <file>, --timeout-ms <ms>.
//
// A deploy refuses a dirty working tree, a commit that is not on
// <remote>/<branch>, and a restart when the installed plist is not this
// clone's rendered template. Any failure before the restart checks the
// previous commit out again, so the running service and its clone still
// match. The receipt never carries setting values: it names the commit, Node,
// runtime identity, and each check's result.
import { execFile as execFileCallback } from "node:child_process";
import { randomUUID } from "node:crypto";
import { open, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);

export const SERVICE_LABEL = "co.saarius.ai-shed";
export const SHED_BRIDGES = Object.freeze(["antigravity-acp"]);
export const RECEIPT_SCHEMA = "ai-shed.service-deploy.v1";
const DEFAULT_REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLIST_TEMPLATE = path.join("scripts", "launchd", `${SERVICE_LABEL}.plist`);
const COMMIT_PATTERN = /^[0-9a-f]{40}$/;
const DEFAULT_TIMEOUT_MS = 120_000;
const POLL_MS = 1_000;
const START_MARKER = Buffer.from('{"status":"starting","service":"shed-serve"');
const SCAN_CHUNK_BYTES = 1024 * 1024;
const PROBE_TIMEOUT_MS = 5_000;

export class DeployError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "DeployError";
    this.code = code;
    this.details = details;
  }
}

async function run(command, args, { cwd, env, timeout = 600_000 } = {}) {
  try {
    const { stdout, stderr } = await execFile(command, args, { cwd, env, timeout, maxBuffer: 16 * 1024 * 1024 });
    return { code: 0, stdout, stderr };
  } catch (error) {
    if (typeof error?.code !== "number") throw error;
    return { code: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
  }
}

async function git(repo, args) {
  const result = await run("git", ["-C", repo, ...args]);
  if (result.code !== 0) {
    throw new DeployError("GIT_FAILED", `git ${args[0]} failed`, { exitCode: result.code, stderr: result.stderr.trim().slice(0, 500) });
  }
  return result.stdout.trim();
}

function lastJsonLine(text) {
  for (const line of String(text).trim().split("\n").reverse()) {
    try {
      return JSON.parse(line);
    } catch {}
  }
  return null;
}

const xmlEscape = (value) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Fills the clone's template with its own path; templateRoot only lets the
// tests render paths for a clone that does not exist.
export async function renderPlist({ repo = DEFAULT_REPO, home = homedir(), templateRoot = repo } = {}) {
  const template = await readFile(path.join(templateRoot, PLIST_TEMPLATE), "utf8").catch((error) => {
    throw new DeployError("PLIST_TEMPLATE_MISSING", `${PLIST_TEMPLATE} could not be read`, { cause: error?.code ?? null });
  });
  return template.replaceAll("@REPO_ROOT@", xmlEscape(path.resolve(repo))).replaceAll("@HOME@", xmlEscape(path.resolve(home)));
}

export function installedPlistPath(home = homedir()) {
  return path.join(home, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`);
}

export async function assertClean(repo) {
  const status = await git(repo, ["status", "--porcelain=v1", "--untracked-files=normal"]);
  if (status) {
    const entries = status.split("\n");
    throw new DeployError("DIRTY_TREE", "the clone has uncommitted or untracked files; deploys run only from a clean tree", {
      count: entries.length,
      first: entries.slice(0, 5).map((entry) => entry.slice(3)),
    });
  }
}

export async function resolvePinnedCommit({ repo, commit, remote, branch }) {
  if (!COMMIT_PATTERN.test(commit ?? "")) {
    throw new DeployError("COMMIT_REQUIRED", "pass the exact 40-character commit SHA to deploy, never a branch or short SHA");
  }
  const exists = await run("git", ["-C", repo, "cat-file", "-e", `${commit}^{commit}`]);
  if (exists.code !== 0) throw new DeployError("COMMIT_UNKNOWN", `commit ${commit} is not in the clone after fetching ${remote}`);
  const onBranch = await run("git", ["-C", repo, "merge-base", "--is-ancestor", commit, `refs/remotes/${remote}/${branch}`]);
  if (onBranch.code !== 0) throw new DeployError("COMMIT_NOT_ON_BRANCH", `commit ${commit} is not on ${remote}/${branch}`);
  return commit;
}

// Runs the checked-out clone's own serve-script check: the settings file
// (exists, regular, mode 600, parses) and the pinned Node. Returns its JSON.
export async function checkServe({ repo, env = process.env }) {
  const result = await run("/bin/bash", [path.join(repo, "scripts", "shed-serve.sh"), "--check"], { cwd: repo, env });
  const report = lastJsonLine(result.code === 0 ? result.stdout : result.stderr);
  if (result.code !== 0 || report?.status !== "ok") {
    throw new DeployError(report?.code ?? "SERVE_CHECK_FAILED", report?.message ?? "scripts/shed-serve.sh --check failed", { exitCode: result.code });
  }
  return report;
}

export async function prepareRuntimes({ repo, nodeBin, env = process.env }) {
  const prepared = [];
  for (const bridge of SHED_BRIDGES) {
    const result = await run(path.join(nodeBin, "node"), [path.join(repo, "acp-runtime", "prepare.mjs"), "--bridge", bridge], {
      cwd: repo,
      env: { ...env, PATH: `${nodeBin}${env.PATH ? `:${env.PATH}` : ""}` },
    });
    const report = lastJsonLine(result.stdout);
    if (result.code !== 0 || report?.ok !== true) {
      throw new DeployError(report?.code ?? "RUNTIME_PREPARE_FAILED", `preparing the ${bridge} runtime failed`, { bridge, message: report?.message ?? null });
    }
    prepared.push({ bridge, code: report.code, identity: report.identity });
  }
  return prepared;
}

// Reads only the job's state, pid, program, arguments and working directory
// from `launchctl print`. Environment blocks hold the service's settings, so
// nothing inside a nested block other than the arguments is ever kept.
export function parseLaunchctlPrint(text) {
  const job = { state: null, pid: null, program: null, arguments: [], workingDirectory: null, lastExitCode: null };
  let depth = 0;
  let inArguments = false;
  for (const raw of String(text).split("\n")) {
    const line = raw.trim();
    if (line.endsWith("{")) {
      depth += 1;
      inArguments = depth === 2 && line === "arguments = {";
      continue;
    }
    if (line === "}") {
      depth = Math.max(0, depth - 1);
      inArguments = false;
      continue;
    }
    if (inArguments) {
      job.arguments.push(line);
      continue;
    }
    if (depth !== 1) continue;
    const match = /^([a-z ]+) = (.*)$/.exec(line);
    if (!match) continue;
    const [, key, value] = match;
    if (key === "state") job.state = value;
    else if (key === "pid") job.pid = Number(value);
    else if (key === "program") job.program = value;
    else if (key === "working directory") job.workingDirectory = value;
    else if (key === "last exit code") job.lastExitCode = value;
  }
  return job;
}

async function readLaunchdJob(uid) {
  const result = await run("launchctl", ["print", `gui/${uid}/${SERVICE_LABEL}`]);
  if (result.code !== 0) return { loaded: false };
  return { loaded: true, ...parseLaunchctlPrint(result.stdout) };
}

// The serve script's start line and the shed's listening line, from the
// stderr log after `offset` bytes. Only these two JSON records are read.
export function findServiceLines(text) {
  let starting = null;
  let listening = null;
  for (const line of String(text).split("\n")) {
    if (!line.startsWith("{")) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (record?.status === "starting" && record.service === "shed-serve") {
      starting = { node: record.node, commit: record.commit };
      listening = null;
    } else if (record?.status === "listening" && record.transport === "http" && starting) {
      listening = { host: record.host, port: record.port, path: record.path };
    }
  }
  return { starting, listening };
}

async function readLogFrom(file, offset) {
  let handle;
  try {
    handle = await open(file, "r");
    const { size } = await handle.stat();
    const start = size < offset ? 0 : offset;
    const buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    return buffer.toString("utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return "";
    throw error;
  } finally {
    await handle?.close();
  }
}

// Byte offset of the serve script's last start line, scanning back from the
// end in chunks (launchd never rotates the log), or the log's size if none.
export async function lastStartOffset(file) {
  let handle;
  try {
    handle = await open(file, "r");
    const { size } = await handle.stat();
    for (let end = size; end > 0;) {
      const start = Math.max(0, end - SCAN_CHUNK_BYTES);
      // Overlap by the marker's length so a line split across chunks is found.
      const length = Math.min(size, end + START_MARKER.length) - start;
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, start);
      const index = buffer.lastIndexOf(START_MARKER);
      if (index >= 0) return start + index;
      end = start;
    }
    return size;
  } catch (error) {
    if (error?.code === "ENOENT") return 0;
    throw error;
  } finally {
    await handle?.close();
  }
}

async function logSize(file) {
  try {
    return (await stat(file)).size;
  } catch (error) {
    if (error?.code === "ENOENT") return 0;
    throw error;
  }
}

// Probes the shed on its loopback port without credentials: the link card is
// public (200 for any well-formed id), while the session viewer and MCP must
// both refuse with 401, which shows the Access checks are in front of them.
// An authenticated MCP initialize needs a Cloudflare-signed assertion, so it
// can only be made through the tunnel (see docs/SERVICE.md).
export async function probeShed({ host, port, fetchImpl = fetch }) {
  const base = `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
  const request = async (pathname, init = {}) => {
    try {
      const response = await fetchImpl(`${base}${pathname}`, { ...init, redirect: "manual", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
      return { status: response.status, type: response.headers.get("content-type") ?? "", body: await response.text() };
    } catch (error) {
      return { status: null, error: error?.cause?.code ?? error?.name ?? "FETCH_FAILED" };
    }
  };
  const id = randomUUID();
  const card = await request(`/c/${id}`);
  const viewer = await request(`/s/${id}`);
  const mcp = await request("/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "deploy-service", version: "1" } },
    }),
  });
  let mcpMessage = null;
  try {
    mcpMessage = JSON.parse(mcp.body ?? "")?.error?.message ?? null;
  } catch {}
  return {
    card: { path: "/c/<uuid>", status: card.status, ok: card.status === 200 && /text\/html/.test(card.type), ...(card.error ? { error: card.error } : {}) },
    viewer: { path: "/s/<uuid>", status: viewer.status, ok: viewer.status === 401, ...(viewer.error ? { error: viewer.error } : {}) },
    mcp: { path: "/mcp initialize", status: mcp.status, message: mcpMessage, ok: mcp.status === 401 && mcpMessage === "unauthorized", ...(mcp.error ? { error: mcp.error } : {}) },
  };
}

export async function verifyService({ repo, expectedCommit, logOffset = 0, home = homedir(), uid = process.getuid(), timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = fetch, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  const errLog = path.join(home, "Shed", "logs", "ai-shed.err.log");
  const deadline = Date.now() + timeoutMs;
  let lines = { starting: null, listening: null };
  while (Date.now() < deadline) {
    lines = findServiceLines(await readLogFrom(errLog, logOffset));
    if (lines.listening) break;
    await sleep(POLL_MS);
  }
  const job = await readLaunchdJob(uid);
  const serveScript = path.join(path.resolve(repo), "scripts", "shed-serve.sh");
  const launchd = {
    loaded: job.loaded,
    state: job.state ?? null,
    pid: job.pid ?? null,
    program: job.program ?? null,
    runsServeScript: Boolean(job.arguments?.includes(serveScript)),
    ok: job.loaded === true && job.state === "running" && Number.isInteger(job.pid) && Boolean(job.arguments?.includes(serveScript)),
  };
  const start = {
    seen: Boolean(lines.starting),
    commit: lines.starting?.commit ?? null,
    node: lines.starting?.node ?? null,
    ok: Boolean(lines.starting) && lines.starting.commit === expectedCommit,
  };
  const listening = { seen: Boolean(lines.listening), ok: Boolean(lines.listening) };
  const probes = lines.listening
    ? await probeShed({ host: lines.listening.host, port: lines.listening.port, fetchImpl })
    : { card: { ok: false, skipped: "not listening" }, viewer: { ok: false, skipped: "not listening" }, mcp: { ok: false, skipped: "not listening" } };
  const checks = { launchd, start, listening, ...probes };
  return { ok: Object.values(checks).every((check) => check.ok), checks };
}

export async function deploy({ repo = DEFAULT_REPO, commit, remote = "origin", branch = "main", restart = true, home = homedir(), uid = process.getuid(), env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const receipt = { schema: RECEIPT_SCHEMA, ok: false, startedAt: new Date().toISOString(), repo: path.resolve(repo), remote, branch, commit: commit ?? null };
  let previous = null;
  let restarted = false;
  try {
    previous = await git(repo, ["rev-parse", "HEAD"]);
    receipt.previousCommit = previous;
    receipt.rollback = `node scripts/deploy-service.mjs ${previous}`;
    await assertClean(repo);
    await git(repo, ["fetch", "--prune", "--quiet", remote]);
    await resolvePinnedCommit({ repo, commit, remote, branch });
    await git(repo, ["checkout", "--detach", "--quiet", commit]);
    receipt.checkedOut = commit;
    // Checked against the new commit's template, before the slow prepare.
    const plistFile = installedPlistPath(home);
    const expected = await renderPlist({ repo, home });
    const installed = await readFile(plistFile, "utf8").catch(() => null);
    receipt.plist = { path: plistFile, matchesTemplate: installed === expected };
    if (restart && !receipt.plist.matchesTemplate) {
      throw new DeployError("PLIST_NOT_INSTALLED", `the installed ${SERVICE_LABEL} plist is not this clone's template; install it first (docs/SERVICE.md)`);
    }
    const serve = await checkServe({ repo, env });
    receipt.node = { bin: serve.nodeBin, version: serve.node };
    receipt.settings = { file: serve.envFile, count: serve.settings };
    receipt.runtimes = await prepareRuntimes({ repo, nodeBin: serve.nodeBin, env });
    if (!restart) {
      receipt.ok = true;
      receipt.restart = { skipped: true };
      return receipt;
    }
    const errLog = path.join(home, "Shed", "logs", "ai-shed.err.log");
    const logOffset = await logSize(errLog);
    const kick = await run("launchctl", ["kickstart", "-k", `gui/${uid}/${SERVICE_LABEL}`]);
    if (kick.code !== 0) throw new DeployError("RESTART_FAILED", `launchctl kickstart failed for ${SERVICE_LABEL}`, { exitCode: kick.code });
    restarted = true;
    receipt.restart = { label: SERVICE_LABEL, at: new Date().toISOString() };
    const verify = await verifyService({ repo, expectedCommit: commit, logOffset, home, uid, timeoutMs });
    receipt.verify = verify.checks;
    receipt.ok = verify.ok;
    if (!verify.ok) receipt.next = `verification failed; roll back with: ${receipt.rollback}`;
    return receipt;
  } catch (error) {
    if (receipt.checkedOut && !restarted) {
      try {
        await git(repo, ["checkout", "--detach", "--quiet", previous]);
        receipt.restoredCheckout = previous;
      } catch (restoreError) {
        receipt.restoreFailed = { code: restoreError.code ?? "GIT_FAILED", message: restoreError.message };
      }
    }
    throw Object.assign(error, { receipt });
  } finally {
    receipt.finishedAt = new Date().toISOString();
  }
}

function parseArgs(argv) {
  const options = { positional: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new DeployError("INVALID_ARGUMENT", `${arg} needs a value`);
      return argv[++i];
    };
    if (arg === "--repo") options.repo = path.resolve(value());
    else if (arg === "--remote") options.remote = value();
    else if (arg === "--branch") options.branch = value();
    else if (arg === "--receipt") options.receipt = path.resolve(value());
    else if (arg === "--timeout-ms") options.timeoutMs = Number(value());
    else if (arg === "--no-restart") options.restart = false;
    else if (arg.startsWith("--")) throw new DeployError("INVALID_ARGUMENT", `unknown option ${arg}`);
    else options.positional.push(arg);
  }
  if (options.timeoutMs !== undefined && !(Number.isInteger(options.timeoutMs) && options.timeoutMs > 0)) {
    throw new DeployError("INVALID_ARGUMENT", "--timeout-ms must be a positive integer");
  }
  return options;
}

async function emit(receipt, file) {
  const text = `${JSON.stringify(receipt, null, 2)}\n`;
  process.stdout.write(text);
  if (file) await writeFile(file, text, { mode: 0o644 });
}

async function main(argv) {
  const { positional, receipt: receiptFile, ...options } = parseArgs(argv);
  const [command, ...rest] = positional;
  // The serve script and launchd see the clone's real path; match it.
  options.repo = await realpath(options.repo ?? DEFAULT_REPO);
  if (command === "render-plist") {
    if (rest.length !== 1) throw new DeployError("INVALID_ARGUMENT", "usage: deploy-service.mjs render-plist <out>");
    const out = path.resolve(rest[0]);
    await writeFile(out, await renderPlist({ repo: options.repo }), { mode: 0o644 });
    const lint = process.platform === "darwin" ? await run("plutil", ["-lint", out]) : null;
    await emit({ ok: !lint || lint.code === 0, plist: out, lint: lint ? lint.stdout.trim() : "skipped (plutil is macOS only)" });
    if (lint && lint.code !== 0) process.exitCode = 1;
    return;
  }
  if (command === "verify") {
    if (rest.length !== 0) throw new DeployError("INVALID_ARGUMENT", "usage: deploy-service.mjs verify");
    const repo = options.repo;
    const commit = await git(repo, ["rev-parse", "HEAD"]);
    const logOffset = await lastStartOffset(path.join(homedir(), "Shed", "logs", "ai-shed.err.log"));
    const verify = await verifyService({ repo, expectedCommit: commit, logOffset, timeoutMs: options.timeoutMs ?? 5_000 });
    const receipt = { schema: RECEIPT_SCHEMA, mode: "verify", ok: verify.ok, at: new Date().toISOString(), repo, commit, verify: verify.checks };
    await emit(receipt, receiptFile);
    if (!verify.ok) process.exitCode = 1;
    return;
  }
  if (!command || rest.length !== 0) {
    throw new DeployError("INVALID_ARGUMENT", "usage: deploy-service.mjs <full-commit-sha> [--no-restart] | verify | render-plist <out>");
  }
  try {
    const receipt = await deploy({ ...options, commit: command });
    await emit(receipt, receiptFile);
    if (!receipt.ok) process.exitCode = 1;
  } catch (error) {
    if (error?.receipt) {
      error.receipt.error = { code: error.code ?? "DEPLOY_FAILED", message: error.message, ...(error.details ?? {}) };
      await emit(error.receipt, receiptFile);
      process.exitCode = 1;
      return;
    }
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${JSON.stringify({ ok: false, code: error?.code ?? "DEPLOY_FAILED", message: error?.message ?? String(error), ...(error?.details ?? {}) })}\n`);
    process.exitCode = 1;
  });
}
