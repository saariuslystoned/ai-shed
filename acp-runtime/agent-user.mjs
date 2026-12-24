import { execFile, spawn } from "node:child_process";
import { createReadStream, existsSync } from "node:fs";
import { access, open, readFile, rm } from "node:fs/promises";
import { userInfo } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { redactSensitive } from "./redaction.mjs";
import { BridgeError } from "./timeout.mjs";

// Separate non-admin macOS user for shed agent CLIs (golive-011). When
// SAARIUS_ACP_AGENT_USER is set on the HTTP shed, each harness broker runs in
// a dedicated child worker as that user with a scrubbed environment, so acpx
// file/terminal handlers and the vendor CLIs never run as the shed owner or
// inherit shed.env secrets. The shed owner still runs every git fetch, push,
// PR and GitHub comment. Local and SSH stdio plugin routes never set or use
// this module.
//
// Repository handoff (agent-owned clone): the agent never gets any access to
// the shed owner's clone or its .git. Per task the owner writes a git bundle of
// the exact start commit and streams it over stdin to a command running as the
// agent user, which builds a self-contained clone it owns under
// <agentHome>/shed-tasks/<taskId>/work. At the end the agent side commits any
// leftovers (hooks and fsmonitor off) and streams a bundle of startSha..HEAD
// back over stdout into an owner-only file. The owner treats that bundle as
// untrusted data: `git bundle verify`, a single HEAD ref, an fsck'd fetch into
// refs/shed/incoming/<taskId>, then every check and the push run against that
// immutable SHA from the owner's own clone. The owner never runs git with a
// cwd inside, or fetches directly from, any agent-owned path.
export const AGENT_USER_ENV = "SAARIUS_ACP_AGENT_USER";
export const AGENT_HOME_ENV = "SAARIUS_ACP_AGENT_HOME";
export const SUDO_PATH = "/usr/bin/sudo";
export const ENV_PATH = "/usr/bin/env";
export const CHMOD_PATH = "/bin/chmod";
export const ID_PATH = "/usr/bin/id";

export const SEARCH_ACL = "allow search";
export const READ_ACL = "allow list,search,read,execute,readattr,readextattr,readsecurity";
// Upper bound on a bundle the agent hands back (bytes); larger output is refused.
export const AGENT_BUNDLE_MAX_BYTES = 512 * 1024 * 1024;
const AGENT_STDOUT_MAX_BYTES = 1024 * 1024;
const AGENT_TASK_ID_PATTERN = /^shed-[0-9TZ]+-[a-f0-9]{6}$/;
const SHA_PATTERN = /^[0-9a-f]{40}$/;
// Applied to every agent-side git command: never run hooks or fsmonitor, even
// the agent's own (they would run as the agent anyway, but stay off so the
// handoff is deterministic).
const AGENT_GIT_SAFE_CONFIG = Object.freeze(["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"]);
// Applied to every owner-side git command that reads an agent bundle.
const OWNER_BUNDLE_GIT_CONFIG = Object.freeze([
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=false",
  "-c", "fetch.fsckObjects=true",
  "-c", "transfer.fsckObjects=true",
]);

const USER_PATTERN = /^[a-z_][a-z0-9._-]{0,30}$/i;
const DEFAULT_WORKER_SCRIPT_PATH = fileURLToPath(new URL("./agent-user-worker.mjs", import.meta.url));
const PASSTHROUGH_ENV_KEYS = Object.freeze([
  "SAARIUS_ACP_PERMISSION_MODE",
  "SAARIUS_ACP_PERMISSION_SOURCE",
  "SAARIUS_ACP_TIMEOUT_MS",
  "SAARIUS_ANTIGRAVITY_ACP_TIMEOUT_MS",
  "SAARIUS_MUSE_ACP_TIMEOUT_MS",
  "SAARIUS_GROK_ACP_TIMEOUT_MS",
  "ANTIGRAVITY_ACP_RUNTIME_DIR",
  "ANTIGRAVITY_ACP_SERVER",
  "ANTIGRAVITY_HARNESS_PATH",
  "MUSE_REASONING_EFFORT",
  "GROK_REASONING_EFFORT",
]);
const EXECUTABLE_ENV_KEYS = Object.freeze(["GROK_EXECUTABLE", "MUSE_EXECUTABLE", "CODEX_EXECUTABLE"]);

const cleanError = (error, max = 240) => {
  const text = redactSensitive(String(error?.stderr || error?.message || error || "error"))
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

export function resolveAgentUser(env = process.env, { ownerUser } = {}) {
  const rawUser = typeof env?.[AGENT_USER_ENV] === "string" ? env[AGENT_USER_ENV].trim() : "";
  if (!rawUser) return null;
  if (!USER_PATTERN.test(rawUser) || rawUser.toLowerCase() === "root" || rawUser === "0") {
    throw new BridgeError(
      "AGENT_USER_INVALID",
      `${AGENT_USER_ENV} must be a non-root macOS username (letters, digits, _ . -)`,
    );
  }
  let resolvedOwner = typeof ownerUser === "string" ? ownerUser.trim() : "";
  if (!resolvedOwner && typeof env?.USER === "string") resolvedOwner = env.USER.trim();
  if (!resolvedOwner) {
    try {
      resolvedOwner = userInfo().username;
    } catch {
      resolvedOwner = "";
    }
  }
  if (!resolvedOwner || !USER_PATTERN.test(resolvedOwner)) {
    throw new BridgeError("AGENT_USER_INVALID", "Could not determine the shed owner username");
  }
  if (rawUser.toLowerCase() === resolvedOwner.toLowerCase()) {
    throw new BridgeError(
      "AGENT_USER_INVALID",
      `${AGENT_USER_ENV} ("${rawUser}") must be a separate user from the shed owner ("${resolvedOwner}")`,
    );
  }
  const rawHome = typeof env?.[AGENT_HOME_ENV] === "string" && env[AGENT_HOME_ENV].trim()
    ? env[AGENT_HOME_ENV].trim()
    : path.posix.join("/Users", rawUser);
  if (!path.posix.isAbsolute(rawHome)) {
    throw new BridgeError("AGENT_USER_INVALID", `${AGENT_HOME_ENV} must be an absolute path`);
  }
  const home = path.posix.normalize(rawHome).replace(/\/+$/, "") || "/";
  const ownerHome = typeof env?.HOME === "string" && env.HOME.trim()
    ? path.posix.normalize(env.HOME.trim()).replace(/\/+$/, "")
    : path.posix.join("/Users", resolvedOwner);
  if (home === "/" || home === "/Users" || home === ownerHome) {
    throw new BridgeError(
      "AGENT_USER_INVALID",
      `${AGENT_HOME_ENV} ("${home}") must be the agent user's own home directory, separate from "${ownerHome}"`,
    );
  }
  return Object.freeze({ user: rawUser, home, ownerUser: resolvedOwner, ownerHome });
}

export function buildAgentUserEnv(agentUser, env = process.env, { execPath = process.execPath } = {}) {
  const pathEntries = [
    path.dirname(execPath),
    path.posix.join(agentUser.home, ".local", "bin"),
    path.posix.join(agentUser.home, ".grok", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ];
  const childEnv = {
    HOME: agentUser.home,
    USER: agentUser.user,
    LOGNAME: agentUser.user,
    SHELL: "/bin/zsh",
    TMPDIR: "/tmp",
    LANG: typeof env?.LANG === "string" && env.LANG.trim() ? env.LANG.trim() : "en_US.UTF-8",
    // Never an owner-home entry (e.g. a mise/owner node): the agent cannot
    // traverse the owner's home, and the path itself is not its business.
    PATH: [...new Set(pathEntries.filter((p) => p && !isWithinOrEqual(path.resolve(p), agentUser.ownerHome)))].join(":"),
  };
  for (const key of PASSTHROUGH_ENV_KEYS) {
    const val = env?.[key];
    if (typeof val === "string" && val.trim() && !/[\r\n\0]/.test(val)) {
      childEnv[key] = val.trim();
    }
  }
  const ownerPrefix = `${agentUser.ownerHome}/`;
  for (const key of EXECUTABLE_ENV_KEYS) {
    const val = env?.[key];
    if (typeof val === "string" && val.trim() && !/[\r\n\0]/.test(val)) {
      const trimmed = val.trim();
      childEnv[key] = trimmed.startsWith(ownerPrefix)
        ? `${agentUser.home}/${trimmed.slice(ownerPrefix.length)}`
        : trimmed;
    }
  }
  return childEnv;
}

// Node binaries outside any user home the agent may run when the shed's own
// node lives in the owner's home (mise, nvm).
export const AGENT_NODE_FALLBACKS = Object.freeze(["/opt/homebrew/bin/node", "/usr/local/bin/node"]);

export function resolveAgentExecPath(agentUser, execPath = process.execPath, { exists = existsSync } = {}) {
  if (!isWithinOrEqual(path.resolve(execPath), agentUser.ownerHome)) return execPath;
  const fallback = AGENT_NODE_FALLBACKS.find((candidate) => exists(candidate));
  if (!fallback) {
    throw new BridgeError(
      "AGENT_NODE_UNAVAILABLE",
      `The shed's node is inside ${agentUser.ownerHome}, which the agent user cannot read; install node at ${AGENT_NODE_FALLBACKS.join(" or ")}`,
    );
  }
  return fallback;
}

export function buildAgentUserSudoArgs(
  agentUser,
  harness,
  {
    env = process.env,
    envPath = ENV_PATH,
    execPath = process.execPath,
    workerScriptPath = DEFAULT_WORKER_SCRIPT_PATH,
    brokerModule,
  } = {},
) {
  execPath = resolveAgentExecPath(agentUser, execPath);
  const workerEnv = buildAgentUserEnv(agentUser, env, { execPath });
  return [
    "-n",
    "-u",
    agentUser.user,
    "-H",
    "--",
    envPath,
    "-i",
    ...Object.entries(workerEnv).map(([k, v]) => `${k}=${v}`),
    execPath,
    workerScriptPath,
    harness,
    ...(brokerModule ? ["--broker-module", brokerModule] : []),
  ];
}

export async function verifyAgentUser(
  agentUser,
  { run, cwd = "/tmp", sudoPath = SUDO_PATH, idPath = ID_PATH } = {},
) {
  let out;
  try {
    out = await run(sudoPath, ["-n", "-u", agentUser.user, "-H", "--", idPath, "-un"], {
      cwd,
      timeoutMs: 15_000,
    });
  } catch (error) {
    throw new BridgeError(
      "AGENT_USER_UNAVAILABLE",
      `Agent user "${agentUser.user}" is not reachable via non-interactive sudo: ${cleanError(error)}`,
    );
  }
  const actual = String(out ?? "").trim();
  if (actual !== agentUser.user) {
    throw new BridgeError(
      "AGENT_USER_UNAVAILABLE",
      `Agent user check returned "${actual || "(empty)"}", expected "${agentUser.user}"`,
    );
  }
  return true;
}

function isWithinOrEqual(childPath, basePath) {
  if (!basePath) return false;
  const rel = path.relative(basePath, childPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

// Collects owned ancestor directories that need traverse-only (`allow search`)
// permission so the agent user can reach a target directory without listing
// any parent directory along the way.
export function collectSearchAncestors(targets, roots = []) {
  const validRoots = roots.filter((r) => typeof r === "string" && path.isAbsolute(r)).map((r) => path.resolve(r));
  const out = new Set();
  for (const rawTarget of targets) {
    if (typeof rawTarget !== "string" || !path.isAbsolute(rawTarget)) continue;
    let current = path.dirname(path.resolve(rawTarget));
    while (current && current !== "/" && current !== "/Users") {
      if (validRoots.some((root) => isWithinOrEqual(current, root))) {
        out.add(current);
      }
      const next = path.dirname(current);
      if (next === current) break;
      current = next;
    }
  }
  return [...out].sort((a, b) => a.length - b.length);
}

// Read-only runtime access for the worker script is granted once per process.
const runtimeAccessGranted = new Set();

export async function ensureAgentUserRuntimeAccess({
  agentUser,
  workerScriptPath = DEFAULT_WORKER_SCRIPT_PATH,
  run,
  chmodPath = CHMOD_PATH,
} = {}) {
  if (!agentUser || typeof run !== "function") return;
  const runtimeTreeRoot = path.resolve(path.dirname(workerScriptPath), "..");
  if (!isWithinOrEqual(runtimeTreeRoot, agentUser.ownerHome)) return;
  const key = `${agentUser.user}\0${runtimeTreeRoot}`;
  if (runtimeAccessGranted.has(key)) return;
  const ancestors = collectSearchAncestors([runtimeTreeRoot], [agentUser.ownerHome]);
  if (ancestors.length > 0) {
    await run(chmodPath, ["+a", `user:${agentUser.user} ${SEARCH_ACL}`, ...ancestors], { cwd: "/tmp" });
  }
  await run(chmodPath, ["-R", "-P", "+a", `user:${agentUser.user} ${READ_ACL}`, runtimeTreeRoot], {
    cwd: "/tmp",
  });
  // Only after both grants succeeded (a failure throws and fails the broker load).
  runtimeAccessGranted.add(key);
}

// Per-task paths in the agent's own home. The owner never reads or writes
// them; every command touching them runs as the agent user.
export function agentTaskPaths(agentUser, taskId) {
  if (!agentUser?.home || !AGENT_TASK_ID_PATTERN.test(String(taskId))) {
    throw new BridgeError("AGENT_TASK_INVALID", "agent task paths need an agent user and a shed task id");
  }
  const tasksRoot = path.posix.join(agentUser.home, "shed-tasks");
  const root = path.posix.join(tasksRoot, taskId);
  return Object.freeze({ tasksRoot, root, work: path.posix.join(root, "work"), seed: path.posix.join(root, "seed.bundle") });
}

// Environment for one-shot commands run as the agent (git, mkdir, rm): no
// passthrough settings at all, only identity, a PATH without owner-home
// entries, and git's non-interactive switches.
export function buildAgentCommandEnv(agentUser, env = process.env, { execPath = process.execPath } = {}) {
  return {
    ...buildAgentUserEnv(agentUser, { LANG: env?.LANG }, { execPath }),
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
  };
}

export function buildAgentCommandArgv(
  agentUser,
  command,
  args = [],
  { env = process.env, useSudo = true, sudoPath = SUDO_PATH, envPath = ENV_PATH, execPath = process.execPath } = {},
) {
  const envArgs = Object.entries(buildAgentCommandEnv(agentUser, env, { execPath })).map(([k, v]) => `${k}=${v}`);
  const tail = [envPath, "-i", ...envArgs, command, ...args];
  return useSudo
    ? { file: sudoPath, argv: ["-n", "-u", agentUser.user, "-H", "--", ...tail] }
    : { file: envPath, argv: tail.slice(1) };
}

// Runs one command as the agent user (sudo -n -u <agent> -- env -i ...), with
// cwd /tmp so the owner process never sits in an agent path. `inputFile`
// (owner-owned) is streamed to stdin; `outputFile` (created owner-only,
// O_EXCL) receives stdout up to `maxOutputBytes`. Rejects on non-zero exit,
// timeout or an oversized output; never resolves after a failed step.
export function runAsAgentUser(
  agentUser,
  command,
  args = [],
  {
    env = process.env,
    useSudo = true,
    sudoPath = SUDO_PATH,
    envPath = ENV_PATH,
    execPath = process.execPath,
    spawnImpl = spawn,
    timeoutMs = 120_000,
    inputFile,
    outputFile,
    maxOutputBytes = AGENT_BUNDLE_MAX_BYTES,
    openOutput = (target) => open(target, "wx", 0o600),
  } = {},
) {
  const { file, argv } = buildAgentCommandArgv(agentUser, command, args, { env, useSudo, sudoPath, envPath, execPath });
  return (async () => {
    const out = outputFile ? await openOutput(outputFile) : null;
    try {
      return await new Promise((resolve, reject) => {
        let settled = false;
        let stdout = "";
        let stdoutBytes = 0;
        let stderrTail = "";
        let failure = null;
        let killTimer;
        let deadlineTimer;
        let input = null;
        // Never rejects: a failed write is captured at once (no rejection
        // waits for the child's close) and stops the producer.
        let writeChain = Promise.resolve();
        let pendingWrites = 0;
        const child = spawnImpl(file, argv, { cwd: "/tmp", stdio: [inputFile ? "pipe" : "ignore", "pipe", "pipe"] });
        const finish = (error, value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          clearTimeout(killTimer);
          clearTimeout(deadlineTimer);
          if (error) reject(error);
          else resolve(value);
        };
        const quiet = (fn) => {
          try {
            fn();
          } catch {
            // already gone
          }
        };
        // First failure wins. The child is a sudo process running as another
        // uid, so do not rely on signals alone: close every pipe (the agent
        // command gets EPIPE / EOF), then signal, then settle after a bounded
        // wait even if no close event arrives.
        const stop = (error) => {
          if (failure) return;
          failure = error;
          quiet(() => input?.destroy());
          quiet(() => child.stdin?.destroy());
          quiet(() => child.stdout?.destroy());
          quiet(() => child.kill("SIGTERM"));
          killTimer = setTimeout(() => quiet(() => child.kill("SIGKILL")), 5_000);
          killTimer.unref?.();
          deadlineTimer = setTimeout(() => writeChain.then(() => finish(failure)), 10_000);
          deadlineTimer.unref?.();
        };
        const timer = setTimeout(
          () => stop(new BridgeError("AGENT_COMMAND_TIMEOUT", `agent-user command timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
        timer.unref?.();
        child.stdout.on("error", (error) => stop(error));
        child.stderr.on("error", () => {});
        child.stdout.on("data", (chunk) => {
          if (failure) return;
          stdoutBytes += chunk.length;
          if (out) {
            if (stdoutBytes > maxOutputBytes) {
              stop(new BridgeError("AGENT_OUTPUT_TOO_LARGE", `agent-user output exceeded ${maxOutputBytes} bytes`));
              return;
            }
            // Backpressure: pause the agent's stream while writes queue up.
            pendingWrites += 1;
            if (pendingWrites >= 16) quiet(() => child.stdout.pause());
            writeChain = writeChain
              .then(() => (failure ? undefined : out.write(chunk)))
              .finally(() => {
                pendingWrites -= 1;
                if (pendingWrites < 4 && !failure) quiet(() => child.stdout.resume());
              })
              .catch((error) => stop(Object.assign(new BridgeError("AGENT_OUTPUT_WRITE_FAILED", `could not write agent-user output: ${cleanError(error)}`), { cause: error })));
          } else if (stdoutBytes > AGENT_STDOUT_MAX_BYTES) {
            stop(new BridgeError("AGENT_OUTPUT_TOO_LARGE", "agent-user command output too large"));
          } else {
            stdout += chunk.toString("utf8");
          }
        });
        child.stderr.on("data", (chunk) => {
          stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-4_000);
        });
        if (inputFile) {
          input = createReadStream(inputFile);
          input.on("error", (error) => stop(error));
          child.stdin.on("error", () => {
            // EPIPE when the agent command exits early; its exit code decides.
          });
          input.pipe(child.stdin);
        }
        child.once("error", (error) => {
          stop(error);
          writeChain.then(() => finish(failure));
        });
        child.once("close", (code, signal) => {
          writeChain.then(() => {
            if (failure) return finish(failure);
            if (code !== 0) {
              const detail = stderrTail ? `: ${cleanError(stderrTail)}` : "";
              const error = new Error(`agent-user command failed (${code ?? signal})${detail}`);
              error.code = "AGENT_COMMAND_FAILED";
              error.exitCode = code;
              error.stderr = redactSensitive(stderrTail);
              return finish(error);
            }
            finish(null, stdout.trim());
          });
        });
      });
    } finally {
      await out?.close().catch(() => {});
    }
  })();
}

const agentError = (code, message, error) =>
  new BridgeError(code, error ? `${message}: ${cleanError(error)}` : message);

// Builds the agent-owned clone for one task at the exact start commit. The
// owner writes a bundle of `startSha` from its own clone into its own state
// dir (`handoffDir`, mode 0700); the bundle bytes are streamed to the agent
// over stdin. Any failing step throws (the task fails closed).
export async function prepareAgentClone({
  agentUser,
  taskId,
  repoDir,
  startSha,
  branch,
  author,
  handoffDir,
  run,
  agentRun,
}) {
  if (!SHA_PATTERN.test(String(startSha))) throw new BridgeError("AGENT_CLONE_FAILED", "start commit must be a full sha");
  const paths = agentTaskPaths(agentUser, taskId);
  const baseRef = `refs/shed/base/${taskId}`;
  const seedFile = path.join(handoffDir, `${taskId}.seed.bundle`);
  try {
    // refs/shed/base/<taskId> keeps the start commit (the agent bundle's
    // prerequisite) in the owner's clone until finish() drops it.
    await run("git", ["update-ref", baseRef, startSha], { cwd: repoDir });
    await rm(seedFile, { force: true });
    await run("git", ["bundle", "create", "--quiet", seedFile, baseRef], { cwd: repoDir, timeoutMs: 600_000 });
    await agentRun("/bin/mkdir", ["-p", paths.tasksRoot]);
    await agentRun("/bin/mkdir", ["-m", "700", paths.root]);
    await agentRun("/bin/sh", ["-c", 'umask 077 && exec /bin/cat > "$1"', "sh", paths.seed], {
      inputFile: seedFile,
      timeoutMs: 600_000,
    });
    await agentRun("git", [...AGENT_GIT_SAFE_CONFIG, "init", "--quiet", paths.work]);
    await agentRun(
      "git",
      [...AGENT_GIT_SAFE_CONFIG, "-C", paths.work, "fetch", "--quiet", "--no-tags", paths.seed, `${baseRef}:refs/shed/start`],
      { timeoutMs: 600_000 },
    );
    await agentRun("git", [...AGENT_GIT_SAFE_CONFIG, "-C", paths.work, "checkout", "--quiet", "-B", branch, startSha]);
    await agentRun("git", [...AGENT_GIT_SAFE_CONFIG, "-C", paths.work, "update-ref", "-d", "refs/shed/start"]);
    if (author?.name && author?.email) {
      await agentRun("git", ["-C", paths.work, "config", "user.name", author.name]);
      await agentRun("git", ["-C", paths.work, "config", "user.email", author.email]);
    }
    await agentRun("/bin/rm", ["-f", paths.seed]);
    const head = await agentRun("git", [...AGENT_GIT_SAFE_CONFIG, "-C", paths.work, "rev-parse", "HEAD"]);
    if (head !== startSha) throw new Error(`clone HEAD ${head || "(none)"} is not the start commit`);
  } catch (error) {
    throw agentError("AGENT_CLONE_FAILED", "could not prepare the agent-owned clone", error);
  } finally {
    await rm(seedFile, { force: true }).catch(() => {});
  }
  return paths;
}

// Agent side of the handoff: commit leftovers (hooks/fsmonitor off) and stream
// a bundle of startSha..HEAD into `outFile`. Returns false when the agent's
// HEAD has no commits past the start (nothing to hand back).
export async function exportAgentWork({ agentUser, taskId, startSha, title, body, outFile, agentRun, maxBundleBytes }) {
  const { work } = agentTaskPaths(agentUser, taskId);
  const git = (args, options) => agentRun("git", [...AGENT_GIT_SAFE_CONFIG, "-C", work, ...args], options);
  try {
    if (await git(["status", "--porcelain"])) {
      await git(["add", "-A"]);
      await git(["commit", "--quiet", "--no-verify", "-m", title, ...(body ? ["-m", body] : [])]);
    }
    const ahead = Number.parseInt(await git(["rev-list", "--count", `${startSha}..HEAD`]), 10) || 0;
    if (ahead === 0) return false;
    await rm(outFile, { force: true });
    await git(["bundle", "create", "--quiet", "-", "HEAD", `^${startSha}`], {
      outputFile: outFile,
      timeoutMs: 600_000,
      ...(maxBundleBytes ? { maxOutputBytes: maxBundleBytes } : {}),
    });
    return true;
  } catch (error) {
    await rm(outFile, { force: true }).catch(() => {});
    throw agentError("AGENT_EXPORT_FAILED", "could not export the agent's work", error);
  }
}

// Owner side of the handoff. The bundle is untrusted data: verified against
// the owner's clone, required to carry exactly one ref named HEAD, fetched with
// fsck into refs/shed/incoming/<taskId>, and resolved to the immutable commit
// every later check and the push use. Runs only in the owner's own clone.
export async function importAgentBundle({ repoDir, bundlePath, taskId, run }) {
  if (!AGENT_TASK_ID_PATTERN.test(String(taskId))) throw new BridgeError("AGENT_BUNDLE_INVALID", "invalid task id");
  const incoming = `refs/shed/incoming/${taskId}`;
  const git = (args, options) => run("git", [...OWNER_BUNDLE_GIT_CONFIG, ...args], { cwd: repoDir, ...options });
  let sha;
  try {
    await git(["bundle", "verify", "--quiet", bundlePath], { timeoutMs: 300_000 });
    const heads = String(await git(["bundle", "list-heads", bundlePath])).split("\n").map((l) => l.trim()).filter(Boolean);
    const match = heads.length === 1 ? /^([0-9a-f]{40}) HEAD$/.exec(heads[0]) : null;
    if (!match) throw new Error(`bundle must carry exactly one HEAD ref (found ${heads.length})`);
    sha = match[1];
    await git(
      ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--no-auto-gc", bundlePath, `+HEAD:${incoming}`],
      { timeoutMs: 600_000 },
    );
    const got = await git(["rev-parse", "--verify", "--end-of-options", `${incoming}^{commit}`]);
    if (got !== sha) throw new Error("imported ref does not match the bundle head");
  } catch (error) {
    await git(["update-ref", "-d", incoming]).catch(() => {});
    throw agentError("AGENT_BUNDLE_INVALID", "the agent's bundle was rejected", error);
  }
  return sha;
}

export async function removeAgentTaskRoot({ agentUser, taskId, agentRun }) {
  const { root } = agentTaskPaths(agentUser, taskId);
  await agentRun("/bin/rm", ["-rf", root], { timeoutMs: 300_000 });
}

export const SECURITY_PATH = "/usr/bin/security";

function execFileText(command, args, { timeoutMs = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        reject(Object.assign(new Error("command failed"), { code: error.code, stderr: String(stderr ?? "") }));
      } else {
        resolve(String(stdout ?? ""));
      }
    });
  });
}

// Runs inside the agent-user worker (as the agent) before any broker loads.
// Muse and Antigravity keep their logins in the agent's macOS login keychain,
// which is locked again after a reboot. When both the keychain and the
// agent-only password file (~/.config/ai-shed/keychain-pass, mode 600) exist,
// unlock it. Absent files mean nothing to do (tests, other hosts). The
// password is passed to `security` as an argument (visible only to root and
// the agent uid) and never appears in the returned status or any log.
export async function unlockAgentKeychain({
  home = process.env.HOME,
  securityPath = SECURITY_PATH,
  run = execFileText,
  exists = existsSync,
} = {}) {
  if (typeof home !== "string" || !path.isAbsolute(home)) return { status: "absent" };
  const keychain = path.join(home, "Library", "Keychains", "login.keychain-db");
  const passFile = path.join(home, ".config", "ai-shed", "keychain-pass");
  if (!exists(keychain) || !exists(passFile)) return { status: "absent" };
  let pass = "";
  try {
    pass = (await readFile(passFile, "utf8")).trim();
    if (!pass) throw new Error("keychain password file is empty");
    await run(securityPath, ["unlock-keychain", "-p", pass, keychain], { timeoutMs: 15_000 });
    return { status: "unlocked" };
  } catch (error) {
    const raw = String(error?.stderr || error?.message || "unlock failed");
    const scrubbed = pass ? raw.split(pass).join("[redacted]") : raw;
    return { status: "failed", message: cleanError(scrubbed) };
  }
}

export class AgentUserBrokerProxy {
  constructor({
    harness,
    agentUser,
    env = process.env,
    spawnImpl = spawn,
    sudoPath = SUDO_PATH,
    envPath = ENV_PATH,
    execPath = process.execPath,
    workerScriptPath = DEFAULT_WORKER_SCRIPT_PATH,
    useSudo = true,
    brokerModule,
    run,
  } = {}) {
    this.harness = harness;
    this.agent = harness;
    this.agentUser = agentUser;
    this.env = env;
    this.spawnImpl = spawnImpl;
    this.sudoPath = sudoPath;
    this.envPath = envPath;
    this.execPath = execPath;
    this.workerScriptPath = workerScriptPath;
    this.useSudo = useSudo;
    this.brokerModule = brokerModule;
    this.run = run;
    this.eventObservers = new Set();
    this.active = new Map();
    this.pending = new Map();
    this.nextId = 1;
    this.child = null;
    this.stderrTail = "";
    this.closing = false;
  }

  addEventObserver(observer) {
    this.eventObservers.add(observer);
    return () => this.eventObservers.delete(observer);
  }

  async init() {
    if (this.useSudo && this.run) {
      await ensureAgentUserRuntimeAccess({
        agentUser: this.agentUser,
        workerScriptPath: this.workerScriptPath,
        run: this.run,
      });
    }
    this.startProcess();
    const info = await this.request("init", {});
    this.keychain = info?.keychain ?? null;
    if (this.keychain?.status === "failed") {
      // Shows in the shed's error log; the broker still loads (CLIs with
      // file-backed logins keep working, keychain-backed ones report auth).
      process.stderr.write(`[agent-user] ${this.harness}: login keychain unlock failed: ${cleanError(this.keychain.message)}\n`);
    }
    if (info?.canListModels) {
      this.modelCatalog = () => this.request("catalog", {});
      this.getAdvertisedModels = async () => (await this.modelCatalog()).models;
    }
    if (info?.hasVerifyModel) {
      this.verifyModel = () => {};
    }
    if (Array.isArray(info?.advertisedModels)) {
      this.advertisedModels = info.advertisedModels;
    }
    return this;
  }

  startProcess() {
    const sudoArgs = buildAgentUserSudoArgs(this.agentUser, this.harness, {
      env: this.env,
      envPath: this.envPath,
      execPath: this.execPath,
      workerScriptPath: this.workerScriptPath,
      brokerModule: this.brokerModule,
    });
    const command = this.useSudo ? this.sudoPath : this.envPath;
    const args = this.useSudo ? sudoArgs : sudoArgs.slice(sudoArgs.indexOf("--") + 2);
    const child = this.spawnImpl(command, args, {
      cwd: "/tmp",
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.stderrTail = "";
    // EPIPE after the worker died surfaces through the write callback and the
    // exit handler; an unhandled stream 'error' would crash the shed.
    child.stdin?.on?.("error", () => {});
    child.stdout?.on?.("error", () => {});
    child.stderr?.on?.("error", () => {});
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      this.stderrTail = `${this.stderrTail}${chunk}`.slice(-4_000);
    });
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => this.onLine(line));
    const onExit = (code, signal) => {
      if (this.child === child) this.child = null;
      this.active.clear();
      const detail = this.stderrTail ? `: ${cleanError(this.stderrTail)}` : "";
      const err = new BridgeError(
        "BROKER_UNAVAILABLE",
        `${this.harness} agent-user worker exited (${code ?? signal ?? "unknown"})${detail}`,
      );
      for (const { reject } of this.pending.values()) reject(err);
      this.pending.clear();
    };
    child.once("error", (error) => onExit(error?.code ?? "spawn_error", null));
    child.once("exit", onExit);
  }

  onLine(line) {
    const trimmed = String(line ?? "").trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (msg?.type === "event" && typeof msg.jobId === "string") {
      for (const observer of this.eventObservers) {
        try {
          observer(msg.jobId, msg.event);
        } catch {
          // observers never affect the turn
        }
      }
      return;
    }
    const entry = this.pending.get(msg?.id);
    if (!entry) return;
    this.pending.delete(msg.id);
    if (msg.ok) {
      entry.resolve(msg.result);
    } else {
      const err = msg.error ?? {};
      entry.reject(new BridgeError(err.code || "BRIDGE_ERROR", err.message || "Worker RPC failed", err.details));
    }
  }

  request(method, params = {}) {
    if (!this.child || !this.child.stdin?.writable) {
      return Promise.reject(
        new BridgeError("BROKER_UNAVAILABLE", `${this.harness} agent-user worker is not running`),
      );
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(`${JSON.stringify({ id, method, params })}\n`, (err) => {
        if (err && this.pending.has(id)) {
          this.pending.delete(id);
          reject(new BridgeError("BROKER_UNAVAILABLE", `Failed writing to ${this.harness} worker: ${cleanError(err)}`));
        }
      });
    });
  }

  async delegate(params) {
    const res = await this.request("delegate", params);
    if (res?.jobId) this.active.set(res.jobId, { jobId: res.jobId });
    return res;
  }

  async result(params) {
    const res = await this.request("result", params);
    if (params?.jobId) {
      if (res?.active === false || res?.complete === true) {
        this.active.delete(params.jobId);
      } else if (res?.active === true) {
        this.active.set(params.jobId, { jobId: params.jobId });
      }
    }
    return res;
  }

  async cancel(params) {
    return this.request("cancel", params);
  }

  async steer(params) {
    return this.request("steer", params);
  }

  async steerViaRuntime(params) {
    return this.request("steerViaRuntime", params);
  }

  async close() {
    this.closing = true;
    const child = this.child;
    if (!child) return;
    let timer;
    try {
      await Promise.race([
        this.request("close", {}),
        new Promise((resolve) => {
          timer = setTimeout(resolve, 5_000);
          timer.unref?.();
        }),
      ]);
    } catch {
      // best effort
    } finally {
      if (timer) clearTimeout(timer);
    }
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    if (this.child === child) {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
  }
}
