import { codexCatalog, workerCatalog } from "./model-catalog.mjs";
import { spawn as defaultSpawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { accessSync, constants, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir as defaultHomedir } from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  BREAK_GLASS_PERMISSION_MODE,
  HostPolicyError,
  LIVE_PERMISSION_MODE,
  describeLivePermissionMode,
  resolveLivePermissionMode,
} from "../host-policy.mjs";
import { redactSensitive } from "../redaction.mjs";
import { BridgeError, parseTimeout, resolveDefaultTimeoutMs } from "../timeout.mjs";
import { parseShedCommitAuthor } from "./commit-identity.mjs";

// In-shed Codex broker. One `codex exec` process per delegated turn. It does
// not spawn during init or import: availability is a stat of the executable.
// Tests inject spawn and killProcess so nothing here calls a live Codex CLI.
export const DEFAULT_CODEX_COMMAND = "codex";
export const CODEX_EXECUTABLE_ENV = "CODEX_EXECUTABLE";
// Compatibility fallback for injected offline brokers only. The production
// worker resolves and explicitly pins a model from its own app-server.
export const DEFAULT_CODEX_ADVERTISED_MODELS = Object.freeze(["gpt-5.4"]);
// Cap on retained raw stdout/stderr bytes per job. JSONL events are parsed
// incrementally as they arrive, so hitting this cap only truncates the raw
// capture; terminal events after it are still parsed and preserved.
export const MAX_CODEX_OUTPUT_BYTES = 256 * 1024;
const MAX_OUTPUT_BYTES = MAX_CODEX_OUTPUT_BYTES;
// Cap on retained agent-message text (the handoff). Oldest messages are
// dropped first, so the final (terminal) message is always kept.
const MAX_PARSED_MESSAGE_CHARS = 256 * 1024;
export const DEFAULT_CODEX_KILL_GRACE_MS = 1_000;
export const DEFAULT_CODEX_KILL_WAIT_MS = 1_000;
const MIN_PATH = "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin";
const ENV_ALLOW = new Set(["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "SHELL", "CODEX_HOME"]);

function isExecutableRegularFile(candidate) {
  try {
    const info = statSync(candidate);
    if (!info.isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// CODEX_EXECUTABLE wins even when the file is missing (no PATH fallback).
// Otherwise the first executable `codex` on PATH. Null when neither exists.
export function resolveCodexExecutable({ codexExecutable, env = process.env } = {}) {
  const configured = (codexExecutable ?? env?.[CODEX_EXECUTABLE_ENV] ?? "").trim();
  if (configured) return path.resolve(configured);
  const command = process.platform === "win32" ? "codex.exe" : DEFAULT_CODEX_COMMAND;
  for (const dir of String(env?.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, command);
    if (isExecutableRegularFile(candidate)) return candidate;
  }
  return null;
}

function resolveRealPath(target) {
  const resolved = path.resolve(target);
  const tail = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = realpathSync(cursor);
      if (typeof real === "string" && path.isAbsolute(real)) {
        return path.resolve(tail.length ? path.join(real, ...tail.reverse()) : real);
      }
      return resolved;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function resolvePathAliases(p) {
  const resolved = path.resolve(p);
  const real = resolveRealPath(resolved);
  return real === resolved ? [resolved] : [resolved, real];
}

function isEqualOrAncestor(ancestor, descendant) {
  const rel = path.relative(ancestor, descendant);
  return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`));
}

function isStrictlyInside(parent, child) {
  if (path.resolve(parent) === path.resolve(child)) return false;
  return isEqualOrAncestor(parent, child);
}

function anyPair(leftAliases, rightAliases, predicate) {
  for (const left of leftAliases) {
    for (const right of rightAliases) {
      if (predicate(left, right)) return true;
    }
  }
  return false;
}

// Read a small regular file without ever following a symlink (lstat).
// Returns the text, or null when missing, not a regular file, or oversized.
function readSmallRegularFile(file, maxBytes = 4096) {
  let info;
  try {
    info = lstatSync(file);
  } catch {
    return null;
  }
  if (!info.isFile() || info.size > maxBytes) return null;
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

const CONTROL_CHARS = /[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const SYSTEM_READ_ROOTS = Object.freeze(["/opt", "/usr", "/bin", "/sbin", "/etc", "/private/etc"]);

// Returns the aliases that are safe to grant read-only (clear of "/", HOME,
// and CODEX_HOME), or null when any alias is unsafe. Under `:minimal` default-
// deny, validated linked-worktree git dirs need explicit read access whether
// they live under HOME or elsewhere.
function gitDirAliasesSafeForRead(aliases, homeDirAliases, codexHomeAliases) {
  for (const alias of aliases) {
    if (alias === "/") return null;
    for (const codex of codexHomeAliases) {
      if (isEqualOrAncestor(alias, codex) || isEqualOrAncestor(codex, alias)) return null;
    }
    for (const home of homeDirAliases) {
      if (isEqualOrAncestor(alias, home)) return null;
    }
  }
  return aliases;
}

// For a linked-worktree workspace, the `.git` file points outside the
// workspace; when it lives under HOME it is blocked by the HOME deny, so
// `git status` / `git diff` fail. Returns validated git-dir aliases to grant
// "read" (never "write"); empty when there is nothing safe to grant.
// Standalone callers without ShedTaskRunner: strict reciprocal verification
// so a forged `workspace/.git` or fake `commondir` ALWAYS returns [] on any
// check (a)-(f) failure.
function resolveLinkedWorktreeGitReadPaths(workspace, { homeDirAliases, codexHomeAliases }) {
  const gitFilePath = path.join(workspace, ".git");
  // (a) workspace/.git must be a small regular file (lstatSync, not symlink)
  // with single-line `gitdir: <target>`.
  const text = readSmallRegularFile(gitFilePath);
  if (typeof text !== "string" || CONTROL_CHARS.test(text)) return [];
  const body = text.replace(/\s+$/, "");
  if (body.includes("\n") || body.includes("\r")) return [];
  const match = /^gitdir: (.+)$/.exec(body);
  if (!match) return [];
  const target = match[1].trim();
  if (!target || CONTROL_CHARS.test(target)) return [];
  const worktreeGitDir = path.resolve(workspace, target);
  // (b) Must be a real directory (lstatSync isDirectory, NOT a symlink).
  try {
    const wInfo = lstatSync(worktreeGitDir);
    if (!wInfo.isDirectory() || wInfo.isSymbolicLink()) return [];
  } catch {
    return [];
  }
  // (c) HEAD must be a regular file.
  try {
    const headInfo = lstatSync(path.join(worktreeGitDir, "HEAD"));
    if (!headInfo.isFile() || headInfo.isSymbolicLink()) return [];
  } catch {
    return [];
  }
  // (d) Reciprocal back-pointer: readSmallRegularFile(gitdir) single-line
  // without control chars, resolved via resolveRealPath() to the workspace .git.
  const backText = readSmallRegularFile(path.join(worktreeGitDir, "gitdir"));
  if (typeof backText !== "string" || CONTROL_CHARS.test(backText)) return [];
  const backBody = backText.replace(/\s+$/, "");
  if (backBody.includes("\n") || backBody.includes("\r")) return [];
  const backTarget = backBody.trim();
  if (!backTarget || CONTROL_CHARS.test(backTarget)) return [];
  const backResolved = resolveRealPath(path.resolve(worktreeGitDir, backTarget));
  if (backResolved !== resolveRealPath(gitFilePath)) return [];
  // (e) commondir: single-line without control chars, resolving to a real
  // common git dir with HEAD file and objects dir, contained under
  // <common>/worktrees.
  const commondirText = readSmallRegularFile(path.join(worktreeGitDir, "commondir"));
  if (typeof commondirText !== "string" || CONTROL_CHARS.test(commondirText)) return [];
  const commonText = commondirText.trim();
  if (!commonText || /[\r\n\0]/.test(commonText)) return [];
  const commonGitDir = path.resolve(worktreeGitDir, commonText);
  try {
    const cInfo = lstatSync(commonGitDir);
    if (!cInfo.isDirectory() || cInfo.isSymbolicLink()) return [];
    const commonHead = lstatSync(path.join(commonGitDir, "HEAD"));
    if (!commonHead.isFile() || commonHead.isSymbolicLink()) return [];
    const objectsInfo = lstatSync(path.join(commonGitDir, "objects"));
    if (!objectsInfo.isDirectory() || objectsInfo.isSymbolicLink()) return [];
  } catch {
    return [];
  }
  if (!isStrictlyInside(path.join(resolveRealPath(commonGitDir), "worktrees"), resolveRealPath(worktreeGitDir))) return [];
  // (f) Both alias sets must pass gitDirAliasesSafeForRead.
  const worktreeAliases = resolvePathAliases(worktreeGitDir);
  const safeWorktree = gitDirAliasesSafeForRead(worktreeAliases, homeDirAliases, codexHomeAliases);
  if (!safeWorktree) return [];
  const commonAliases = resolvePathAliases(commonGitDir);
  const safeCommon = gitDirAliasesSafeForRead(commonAliases, homeDirAliases, codexHomeAliases);
  if (!safeCommon) return [];
  return [...safeWorktree, ...safeCommon];
}

function assertNoControlChars(p) {
  if (/[\r\n\0]/.test(p)) {
    throw new BridgeError("WORKSPACE_INVALID", "Codex workspace path must not contain control characters");
  }
}

export function codexExecArgv({
  model,
  permissionMode = LIVE_PERMISSION_MODE,
  workspace,
  env = process.env,
  executable,
  homedir: homedirFn,
  gitReadPaths,
} = {}) {
  const workspacePerm = permissionMode === BREAK_GLASS_PERMISSION_MODE
    ? "write"
    : permissionMode === LIVE_PERMISSION_MODE
      ? "read"
      : null;
  if (!workspacePerm) {
    throw new HostPolicyError(
      "INVALID_PERMISSION_MODE",
      `Codex permission mode must be ${LIVE_PERMISSION_MODE} or ${BREAK_GLASS_PERMISSION_MODE}`,
      { value: permissionMode },
    );
  }
  if (typeof workspace !== "string" || !workspace || !path.isAbsolute(workspace)) {
    throw new BridgeError("WORKSPACE_INVALID", "Codex workspace must be an absolute directory");
  }
  assertNoControlChars(workspace);

  const resolveHomedir = typeof homedirFn === "function" ? homedirFn : defaultHomedir;
  let homeDir;
  const rawHome = env?.HOME;
  if (typeof rawHome === "string" && rawHome.trim()) {
    assertNoControlChars(rawHome);
    if (!path.isAbsolute(rawHome)) {
      throw new BridgeError("RUNTIME_UNAVAILABLE", "Codex HOME must be an absolute path to enforce credential read isolation");
    }
    homeDir = rawHome;
  } else {
    let fallback = "";
    try {
      fallback = resolveHomedir();
    } catch {
      fallback = "";
    }
    if (typeof fallback === "string" && fallback.trim() && path.isAbsolute(fallback) && !/[\r\n\0]/.test(fallback)) {
      homeDir = fallback;
    }
  }

  let codexHome;
  const rawCodex = env?.CODEX_HOME;
  if (typeof rawCodex === "string" && rawCodex.trim()) {
    assertNoControlChars(rawCodex);
    if (!path.isAbsolute(rawCodex)) {
      throw new BridgeError("RUNTIME_UNAVAILABLE", "CODEX_HOME must be an absolute path to enforce credential read isolation");
    }
    codexHome = rawCodex;
  } else if (homeDir !== undefined) {
    codexHome = path.join(homeDir, ".codex");
  }

  if (homeDir === undefined && codexHome === undefined) {
    throw new BridgeError(
      "RUNTIME_UNAVAILABLE",
      "Codex requires HOME or CODEX_HOME to enforce credential read isolation",
    );
  }

  const workspaceAliases = resolvePathAliases(workspace);
  const homeDirAliases = homeDir !== undefined ? resolvePathAliases(homeDir) : [];
  const codexHomeAliases = codexHome !== undefined ? resolvePathAliases(codexHome) : [];
  let executableAliases = [];
  if (typeof executable === "string" && executable.trim()) {
    assertNoControlChars(executable);
    executableAliases = resolvePathAliases(executable);
  }

  for (const p of [...workspaceAliases, ...homeDirAliases, ...codexHomeAliases, ...executableAliases]) {
    if (/[\r\n\0]/.test(p)) {
      throw new BridgeError("WORKSPACE_INVALID", "Codex workspace path must not contain control characters");
    }
  }

  // Fail closed if workspace equals or contains HOME / CODEX_HOME, or sits
  // inside CODEX_HOME. Workspace strictly inside HOME (shed-tasks layout)
  // without touching CODEX_HOME is allowed.
  for (const w of workspaceAliases) {
    for (const h of homeDirAliases) {
      if (isEqualOrAncestor(w, h)) {
        throw new BridgeError(
          "WORKSPACE_INVALID",
          "Codex workspace must not equal or contain HOME",
        );
      }
    }
    for (const c of codexHomeAliases) {
      if (isEqualOrAncestor(w, c)) {
        throw new BridgeError(
          "WORKSPACE_INVALID",
          "Codex workspace must not equal or contain CODEX_HOME",
        );
      }
      if (isStrictlyInside(c, w)) {
        throw new BridgeError(
          "WORKSPACE_INVALID",
          "Codex workspace must not be inside CODEX_HOME",
        );
      }
    }
  }

  // Default-deny filesystem allowlist (`:minimal` + OS runtime toolchains).
  // Unlike `"/" = "read"` + `HOME = "none"`, `:minimal` keeps all of HOME,
  // sibling tasks, and arbitrary host files unreadable while still permitting
  // ancestor lstat traversal so git status/diff work inside HOME-contained
  // linked worktrees. CODEX_HOME is additionally denied explicitly as
  // defense-in-depth even if placed inside a system root.
  const entries = new Map();
  entries.set(":minimal", "read");
  for (const root of SYSTEM_READ_ROOTS) entries.set(root, "read");
  for (const p of codexHomeAliases) entries.set(p, "none");
  if (executableAliases.length > 0) {
    const insideSystem = anyPair(executableAliases, SYSTEM_READ_ROOTS, (exe, sys) => isEqualOrAncestor(sys, exe));
    const insideCodex = codexHomeAliases.length > 0
      ? anyPair(executableAliases, codexHomeAliases, (exe, c) => isEqualOrAncestor(c, exe))
      : false;
    if (!insideSystem && !insideCodex) {
      for (const p of executableAliases) {
        if (!entries.has(p)) entries.set(p, "read");
      }
    }
  }
  for (const p of workspaceAliases) entries.set(p, workspacePerm);
  // Runner-bound git read paths: when the shed runner passes gitReadPaths
  // (even []), NEVER read workspace/.git; validate each entry strictly and
  // grant validated aliases "read" only. Standalone callers (undefined)
  // fall back to strict reciprocal verification of workspace/.git.
  if (gitReadPaths !== undefined) {
    if (!Array.isArray(gitReadPaths)) {
      throw new BridgeError("WORKSPACE_INVALID", "Codex gitReadPaths must be an array");
    }
    for (const p of gitReadPaths) {
      if (typeof p !== "string" || !p || !path.isAbsolute(p)) {
        throw new BridgeError("WORKSPACE_INVALID", "Codex gitReadPaths entry must be a non-empty absolute path");
      }
      assertNoControlChars(p);
      let info;
      try {
        info = lstatSync(p);
      } catch {
        throw new BridgeError("WORKSPACE_INVALID", "Codex gitReadPaths entry does not exist");
      }
      if (!info.isDirectory() || info.isSymbolicLink()) {
        throw new BridgeError("WORKSPACE_INVALID", "Codex gitReadPaths entry must be a directory");
      }
      const aliases = resolvePathAliases(p);
      if (!gitDirAliasesSafeForRead(aliases, homeDirAliases, codexHomeAliases)) {
        throw new BridgeError("WORKSPACE_INVALID", "Codex gitReadPaths entry is not safe for read");
      }
      for (const alias of aliases) {
        if (!entries.has(alias)) entries.set(alias, "read");
      }
    }
  } else {
    // A linked-worktree workspace's `.git` file points at the real repo's
    // `.git/worktrees/<name>` (and `commondir` at its `.git`); grant those
    // validated dirs "read" only in both permission modes so git status/diff
    // work while hooks, config, and HOME credentials remain inaccessible.
    for (const p of resolveLinkedWorktreeGitReadPaths(workspace, { homeDirAliases, codexHomeAliases })) {
      if (!entries.has(p)) entries.set(p, "read");
    }
  }

  const fsTable = `{${[...entries.entries()].map(([k, v]) => `${JSON.stringify(k)} = ${JSON.stringify(v)}`).join(", ")}}`;

  const argv = [
    "--ask-for-approval",
    "never",
    "exec",
    "--json",
    "--ephemeral",
    "--skip-git-repo-check",
    "--ignore-user-config",
    "-c",
    'default_permissions="shed"',
    "-c",
    `permissions.shed.filesystem=${fsTable}`,
    "-c",
    "permissions.shed.network.enabled=false",
    ...(model ? ["--model", model] : []),
  ];
  return Object.freeze(argv);
}

function normalizeIdentity(raw) {
  if (!raw || typeof raw !== "object") return null;
  const name = typeof raw.name === "string" ? raw.name.replace(/[\r\n]+/g, " ").trim() : "";
  const email = typeof raw.email === "string" ? raw.email.replace(/[\r\n\s<>]+/g, "").trim() : "";
  if (!name || name.length > 100 || /[<>]/.test(name) || !/^[^<>\s@]+@[^<>\s]+$/.test(email)) return null;
  return { name, email };
}

function resolveCommitIdentity(commitIdentity) {
  if (commitIdentity !== undefined && commitIdentity !== null) {
    const explicit = normalizeIdentity(commitIdentity);
    if (!explicit) {
      throw new BridgeError("RUNTIME_UNAVAILABLE", "Codex commit identity is not a plain name and email");
    }
    return explicit;
  }
  const fallback = parseShedCommitAuthor();
  if (!fallback) {
    throw new BridgeError("RUNTIME_UNAVAILABLE", "Shed commit identity could not be parsed");
  }
  return fallback;
}

function childEnv(parent, identity) {
  const env = {};
  for (const [key, value] of Object.entries(parent ?? {})) {
    if (typeof value !== "string" || !value.trim() || /[\r\n\0]/.test(value)) continue;
    if (ENV_ALLOW.has(key) || key.startsWith("LC_") || key.startsWith("XDG_")) env[key] = value;
  }
  if (!env.PATH) env.PATH = MIN_PATH;
  // HOME is denied by the sandbox profile; redirect global/system git config
  // away from ~/.gitconfig so git status/diff succeed without reading HOME.
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_AUTHOR_NAME = identity.name;
  env.GIT_AUTHOR_EMAIL = identity.email;
  env.GIT_COMMITTER_NAME = identity.name;
  env.GIT_COMMITTER_EMAIL = identity.email;
  return env;
}

function takeChunk(chunks, counter, chunk) {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
  const room = MAX_OUTPUT_BYTES - counter.n;
  if (room <= 0 || buf.length === 0) return;
  const slice = buf.subarray(0, room);
  chunks.push(slice);
  counter.n += slice.length;
}

function failureMessage(event) {
  const message = event?.error?.message ?? event?.message;
  return typeof message === "string" && message.trim() ? message.trim() : "";
}

// Fold one parsed `codex exec --json` event into the job's result state.
// Called per complete line as stdout streams in, independent of the raw
// capture cap, so a terminal agent message / failure is never lost to
// truncation of earlier output.
function foldCodexEvent(state, event) {
  if (!event || typeof event !== "object") return;
  if (event.type === "item.completed" && event.item?.type === "agent_message" && typeof event.item.text === "string") {
    const text = event.item.text.slice(0, MAX_PARSED_MESSAGE_CHARS);
    state.messages.push(text);
    state.messageChars += text.length;
    while (state.messages.length > 1 && state.messageChars > MAX_PARSED_MESSAGE_CHARS) {
      state.messageChars -= state.messages.shift().length;
    }
  } else if (event.type === "turn.completed") {
    const textValue = event.turn?.text ?? event.text;
    if (typeof textValue === "string") state.turnText = textValue.slice(0, MAX_PARSED_MESSAGE_CHARS);
  } else if (event.type === "turn.failed" || event.type === "error") {
    const message = failureMessage(event);
    if (message) state.failed = message;
  }
}

function parsedHandoff(state) {
  return state.messages.length ? state.messages.join("\n\n") : state.turnText;
}

// The session-viewer event (`/s/<id>` transcript shapes from sessions.mjs:
// text_delta / tool_call / status) for one Codex JSONL event, or null.
function codexViewerEvent(event) {
  if (!event || typeof event !== "object") return null;
  if (event.type === "item.started" || event.type === "item.updated" || event.type === "item.completed") {
    const item = event.item;
    if (!item || typeof item !== "object") return null;
    if (item.type === "agent_message") {
      return event.type === "item.completed" && typeof item.text === "string" && item.text
        ? { type: "text_delta", stream: "message", text: item.text }
        : null;
    }
    if (item.type === "reasoning") {
      return event.type === "item.completed" && typeof item.text === "string" && item.text
        ? { type: "text_delta", stream: "thought", text: item.text }
        : null;
    }
    const failedTool = item.status === "failed" || (typeof item.exit_code === "number" && item.exit_code !== 0);
    const status = event.type === "item.completed" ? (failedTool ? "failed" : "completed") : String(item.status ?? "in_progress");
    const detail = typeof item.aggregated_output === "string" ? item.aggregated_output : typeof item.output === "string" ? item.output : "";
    return {
      type: "tool_call",
      toolCallId: typeof item.id === "string" ? item.id : undefined,
      title: String(item.type === "command_execution" ? item.command ?? "command" : item.type ?? "tool call"),
      kind: item.type ? String(item.type) : undefined,
      status,
      text: detail,
    };
  }
  if (event.type === "turn.failed" || event.type === "error") {
    const message = failureMessage(event);
    return message ? { type: "status", tag: "codex_error", text: message } : null;
  }
  return null;
}

function defaultKillProcess(pid, signal) {
  process.kill(pid, signal);
}

export class CodexAcpBroker {
  constructor({
    processEnv = process.env,
    spawn = defaultSpawn,
    killProcess = defaultKillProcess,
    advertisedModels,
    idFactory = () => randomBytes(8).toString("hex"),
    sessionIdFactory = () => randomUUID(),
    timeoutMs,
    killGraceMs = DEFAULT_CODEX_KILL_GRACE_MS,
    killWaitMs = DEFAULT_CODEX_KILL_WAIT_MS,
    probeProcessGroup,
  } = {}) {
    this.processEnv = processEnv;
    this.spawn = spawn;
    this.killProcess = killProcess;
    if (typeof probeProcessGroup === "function") {
      this.probeProcessGroup = probeProcessGroup;
    } else if (spawn === defaultSpawn && killProcess === defaultKillProcess) {
      // Real POSIX group probe: signal 0 to the process group. ESRCH means
      // the whole group is gone; EPERM means it exists but is not signalable.
      this.probeProcessGroup = (pid) => {
        try {
          defaultKillProcess(-pid, 0);
          return true;
        } catch (err) {
          return err?.code !== "ESRCH";
        }
      };
    } else {
      // A fake spawn/kill was injected without a probe: never probe an
      // arbitrary host pid (tests use dummy pids like 4242).
      this.probeProcessGroup = () => false;
    }
    if (advertisedModels) this.advertisedModels = Object.freeze([...advertisedModels]);
    this.idFactory = idFactory;
    this.sessionIdFactory = sessionIdFactory;
    // The shared shed execution timeout (SAARIUS_ACP_TIMEOUT_MS via
    // resolveDefaultTimeoutMs, like every other broker), never a private
    // hardcoded default. An explicit constructor timeout wins; a per-task
    // delegate({ timeoutMs }) overrides both.
    this.timeoutMs = timeoutMs ?? resolveDefaultTimeoutMs(processEnv);
    this.killGraceMs = Number.isFinite(killGraceMs) && killGraceMs >= 0 ? killGraceMs : DEFAULT_CODEX_KILL_GRACE_MS;
    this.killWaitMs = Number.isFinite(killWaitMs) && killWaitMs >= 0 ? killWaitMs : DEFAULT_CODEX_KILL_WAIT_MS;
    this.eventObservers = new Set();
    this.jobs = new Map();
    this.executable = null;
    this.ready = false;
  }

  async init() {
    if (this.ready) return this;
    resolveLivePermissionMode(this.processEnv);
    this.permission = describeLivePermissionMode(this.processEnv);
    const executable = resolveCodexExecutable({ env: this.processEnv });
    if (!executable || !isExecutableRegularFile(executable)) {
      throw new BridgeError(
        "RUNTIME_UNAVAILABLE",
        executable
          ? `Codex executable is missing or not executable: ${executable}`
          : "Codex executable was not found; set CODEX_EXECUTABLE or put codex on PATH",
      );
    }
    this.executable = executable;
    this.ready = true;
    return this;
  }

  // Session-viewer wiring, same contract as the other shed brokers: the
  // task runner subscribes once and folds (jobId, event) into the task's
  // `/s/<backendSessionId>` transcript.
  addEventObserver(observer) {
    if (typeof observer === "function") this.eventObservers.add(observer);
    return () => this.eventObservers.delete(observer);
  }

  emitEvent(job, event) {
    if (!job || !event) return;
    for (const observer of this.eventObservers) {
      try {
        observer(job.jobId, event);
      } catch {
        // Observers are best effort and read-only.
      }
    }
  }

  codexCatalog(workspace) {
    return codexCatalog(this.spawn(this.executable, ["app-server", "--listen", "stdio://"], {
      cwd: workspace, env: childEnv(this.processEnv, resolveCommitIdentity()),
      stdio: ["pipe", "pipe", "ignore"],
    }));
  }

  async getAdvertisedModels() {
    return this.advertisedModels ?? (await workerCatalog(this)).models;
  }

  async resolveModel(model) {
    if (!this.advertisedModels && !model) {
      const { defaultModel } = await workerCatalog(this);
      if (!defaultModel) throw new BridgeError("MODEL_UNAVAILABLE", "Select an exact Codex model");
      return defaultModel;
    }
    if (model === undefined || model === null || model === "") return undefined;
    const id = String(model).trim();
    const models = await this.getAdvertisedModels();
    if (!models.includes(id)) {
      throw new BridgeError("MODEL_UNAVAILABLE", `Unknown Codex model "${id}"`, {
        availableModelIds: [...models],
      });
    }
    return id;
  }

  async assertWorkspace(workspace) {
    if (typeof workspace !== "string" || !path.isAbsolute(workspace)) {
      throw new BridgeError("WORKSPACE_INVALID", "Codex workspace must be an absolute directory");
    }
    let info;
    try {
      info = await stat(workspace);
    } catch {
      throw new BridgeError("WORKSPACE_INVALID", "Codex workspace does not exist");
    }
    if (!info.isDirectory()) throw new BridgeError("WORKSPACE_INVALID", "Codex workspace must be a directory");
  }

  // One signal to the child's whole process group (`detached: true` makes
  // the child its leader), falling back to the child handle.
  signalJob(job, signal) {
    if (!job) return;
    try {
      if (job.pid) {
        this.killProcess(-job.pid, signal);
        return;
      }
    } catch {
      // Fall through to the child handle when the process group is already gone.
    }
    try {
      job.child?.kill?.(signal);
    } catch {
      // Already exited.
    }
  }

  // True while the job's process group outlives the leader (e.g. a
  // stdio-redirected background descendant that ignore SIGTERM).
  isGroupAlive(job) {
    return Boolean(job?.pid && this.probeProcessGroup(job.pid));
  }

  // Bounded process-tree termination: SIGTERM now, SIGKILL after the grace
  // window if the job has not settled (its stdio `close` finalizes it).
  startTermination(job) {
    if (!job || job.settled || job.terminating) return;
    job.terminating = true;
    this.signalJob(job, "SIGTERM");
    job.killTimer = setTimeout(() => {
      if (!job.settled) this.signalJob(job, "SIGKILL");
    }, this.killGraceMs);
    job.killTimer.unref?.();
    job.terminationTimer = setTimeout(() => {
      if (job.settled) return;
      this.finishJob(job, {
        complete: false,
        taskComplete: true,
        status: job.stdinFailed ? "failed" : job.cancelled ? "cancelled" : "failed",
        handoff: job.stdinFailed ? "" : parsedHandoff(job.parsed) || "",
        error: job.stdinError ?? (job.timedOut ? { code: "CODEX_FAILED", message: "Codex exec timed out" } : undefined),
        cleanup: { status: "uncertain", message: "Codex process group termination could not be confirmed before deadline" },
      });
    }, this.killGraceMs + this.killWaitMs);
    job.terminationTimer.unref?.();
  }

  // Start termination and wait, bounded, for the process tree to exit.
  // Re-ref the escalation timers while an explicit close/write-error waits so
  // the worker event loop cannot exit before SIGKILL fires on a detached tree.
  async terminateJob(job) {
    if (!job || job.settled) return;
    job.awaitingTermination = true;
    this.startTermination(job);
    job.killTimer?.ref?.();
    job.terminationTimer?.ref?.();
    job.groupPollTimer?.ref?.();
    await job.done;
  }

  finishJob(job, outcome) {
    if (!job || job.settled) return;
    job.settled = true;
    if (job.sessionId && outcome && outcome.backendSessionId === undefined) {
      outcome.backendSessionId = job.sessionId;
    }
    if (job.selectedModel && outcome.status === "completed") outcome.model = job.selectedModel;
    job.outcome = outcome;
    if (job.timer) clearTimeout(job.timer);
    if (job.killTimer) clearTimeout(job.killTimer);
    if (job.terminationTimer) clearTimeout(job.terminationTimer);
    if (job.groupPollTimer) clearInterval(job.groupPollTimer);
    // Release the large retained buffers; the small outcome above is all a
    // later result() needs, so a long-lived shed does not leak per job.
    job.stdout.length = 0;
    job.stderr.length = 0;
    job.lineBuffer = "";
    job.decoder = null;
    job.parsed.messages.length = 0;
    job.parsed.messageChars = 0;
    job.parsed.turnText = "";
    job.resolve?.(outcome);
    this.emitEvent(job, {
      type: "job_event",
      event: `job_${outcome?.status ?? "finished"}`,
      timestamp: new Date().toISOString(),
      details: { status: outcome?.status },
    });
  }

  // An async prompt-pipe failure (EPIPE / ERR_STREAM_DESTROYED / write
  // error). The prompt was not delivered: never settle immediately; start
  // bounded termination and let `close` (completed cleanup) or the
  // termination deadline (uncertain cleanup) settle the job.
  onStdinError(job, error) {
    if (!job || job.settled || job.stdinFailed) return;
    job.stdinFailed = true;
    job.stdinError = { code: "RUNTIME_UNAVAILABLE", message: redactSensitive(error?.message ?? "failed to write Codex prompt") };
    this.startTermination(job);
  }

  // Parse one complete stdout line: fold it into the result state and
  // forward its session-viewer event. Unparseable lines are dropped.
  onStdoutLine(job, line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      return;
    }
    foldCodexEvent(job.parsed, event);
    this.emitEvent(job, codexViewerEvent(event));
  }

  onStdoutData(job, chunk) {
    if (job.settled) return;
    takeChunk(job.stdout, job.stdoutBytes, chunk);
    // Parsing continues past the raw capture cap: only retention is capped.
    job.lineBuffer += job.decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    let newline;
    while ((newline = job.lineBuffer.indexOf("\n")) >= 0) {
      const line = job.lineBuffer.slice(0, newline);
      job.lineBuffer = job.lineBuffer.slice(newline + 1);
      this.onStdoutLine(job, line);
    }
    // A single overlong line can never be a terminal event worth keeping
    // whole; bound the residual so it cannot grow without limit.
    if (job.lineBuffer.length > MAX_OUTPUT_BYTES) {
      job.lineBuffer = job.lineBuffer.slice(-MAX_OUTPUT_BYTES);
    }
  }

  async delegate({ workspace, prompt, model, commitIdentity, timeoutMs, gitReadPaths } = {}) {
    if (!this.ready) await this.init();
    const permission = resolveLivePermissionMode(this.processEnv);
    this.permission = describeLivePermissionMode(this.processEnv);
    const selectedModel = await this.resolveModel(model);
    const effectiveTimeoutMs = timeoutMs === undefined ? this.timeoutMs : parseTimeout(timeoutMs);
    await this.assertWorkspace(workspace);
    const identity = resolveCommitIdentity(commitIdentity);
    const argv = codexExecArgv({
      model: selectedModel,
      permissionMode: permission.permissionMode,
      workspace,
      env: this.processEnv,
      executable: this.executable,
      gitReadPaths,
    });
    const jobId = this.idFactory();
    // The viewer session id for this job's `/s/<id>` page, reported as
    // backendSessionId exactly like the ACP brokers report theirs.
    const sessionId = this.sessionIdFactory();
    let resolve;
    const done = new Promise((doneResolve) => {
      resolve = doneResolve;
    });
    const job = {
      selectedModel,
      jobId,
      sessionId,
      handle: { backendSessionId: sessionId },
      timeoutMs: effectiveTimeoutMs,
      pid: null,
      child: null,
      cancelled: false,
      timedOut: false,
      settled: false,
      terminating: false,
      stdinFailed: false,
      exitCode: null,
      exitSignal: null,
      stdout: [],
      stderr: [],
      stdoutBytes: { n: 0 },
      stderrBytes: { n: 0 },
      decoder: new StringDecoder("utf8"),
      lineBuffer: "",
      parsed: { messages: [], messageChars: 0, turnText: "", failed: "" },
      outcome: null,
      done,
      resolve,
      timer: null,
      killTimer: null,
      terminationTimer: null,
      groupPollTimer: null,
      closed: false,
      closeCode: null,
      closeSignal: null,
      stdinError: null,
    };
    this.jobs.set(jobId, job);
    let child;
    try {
      child = this.spawn(this.executable, argv, {
        cwd: workspace,
        env: childEnv(this.processEnv, identity),
        detached: true,
        windowsHide: true,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      this.jobs.delete(jobId);
      throw new BridgeError("RUNTIME_UNAVAILABLE", redactSensitive(error?.message ?? "Codex exec failed to start"));
    }
    job.child = child;
    job.pid = child?.pid ?? null;
    child?.unref?.();
    child?.stdout?.on?.("error", () => {});
    child?.stderr?.on?.("error", () => {});
    child?.stdout?.on?.("data", (chunk) => this.onStdoutData(job, chunk));
    child?.stderr?.on?.("data", (chunk) => {
      if (!job.settled) takeChunk(job.stderr, job.stderrBytes, chunk);
    });
    // The prompt pipe can fail asynchronously (EPIPE once the child is
    // gone); without this listener that is an unhandled stream error.
    child?.stdin?.on?.("error", (error) => this.onStdinError(job, error));
    child?.once?.("error", (error) => {
      this.finishJob(job, {
        complete: true,
        taskComplete: true,
        status: "failed",
        handoff: "",
        error: { code: "RUNTIME_UNAVAILABLE", message: redactSensitive(error?.message ?? "Codex exec failed to start") },
        cleanup: { status: "completed" },
      });
    });
    // `exit` only records the code: stdio may still hold buffered output.
    // Finalizing waits for `close`, when every stream has drained.
    child?.once?.("exit", (code, signal) => {
      job.exitCode = code;
      job.exitSignal = signal;
    });
    child?.once?.("close", (code, signal) => this.onClose(job, code ?? job.exitCode, signal ?? job.exitSignal));
    job.timer = setTimeout(() => {
      job.timedOut = true;
      this.startTermination(job);
    }, effectiveTimeoutMs);
    job.timer.unref?.();
    try {
      child?.stdin?.write?.(String(prompt ?? ""), (error) => {
        if (error) this.onStdinError(job, error);
      });
      child?.stdin?.end?.();
    } catch (error) {
      this.onStdinError(job, error);
      await this.terminateJob(job);
      throw new BridgeError("RUNTIME_UNAVAILABLE", job.stdinError?.message ?? redactSensitive(error?.message ?? "failed to write Codex prompt"), {
        cleanup: job.outcome?.cleanup ?? { status: "uncertain" },
      });
    }
    return { jobId, backendSessionId: sessionId, timeoutMs: effectiveTimeoutMs, permission: describeLivePermissionMode(this.processEnv) };
  }

  onClose(job, code, signal) {
    if (job.settled || job.closed) return;
    job.closed = true;
    job.closeCode = code;
    job.closeSignal = signal;
    // Drain complete: flush the decoder and parse any unterminated final
    // line before reading the result state.
    if (job.decoder) job.lineBuffer += job.decoder.end();
    if (job.lineBuffer) {
      const rest = job.lineBuffer;
      job.lineBuffer = "";
      this.onStdoutLine(job, rest);
    }
    if (!this.isGroupAlive(job)) {
      this.finalizeClosedJob(job);
      return;
    }
    // A stdio-redirected descendant outlived the leader: keep the SIGTERM ->
    // SIGKILL -> uncertain-deadline escalation armed and poll the group until
    // it is gone, instead of settling with a completed cleanup.
    this.startTermination(job);
    job.groupPollTimer = setInterval(() => {
      if (job.settled) {
        clearInterval(job.groupPollTimer);
        return;
      }
      if (!this.isGroupAlive(job)) {
        clearInterval(job.groupPollTimer);
        job.groupPollTimer = null;
        this.finalizeClosedJob(job);
      }
    }, 25);
    if (!job.awaitingTermination) job.groupPollTimer.unref?.();
  }

  finalizeClosedJob(job) {
    if (job.settled) return;
    const code = job.closeCode;
    const signal = job.closeSignal;
    const handoff = parsedHandoff(job.parsed) || "";
    const failed = job.parsed.failed;
    const stderr = redactSensitive(Buffer.concat(job.stderr).toString("utf8")).replace(/\s+/g, " ").trim();
    if (job.stdinFailed) {
      this.finishJob(job, {
        complete: true,
        taskComplete: true,
        status: "failed",
        handoff: "",
        error: job.stdinError,
        cleanup: { status: "completed" },
      });
      return;
    }
    if (job.cancelled) {
      this.finishJob(job, { complete: true, taskComplete: true, status: "cancelled", handoff, cleanup: { status: "completed" } });
      return;
    }
    if (job.timedOut) {
      this.finishJob(job, {
        complete: true,
        taskComplete: true,
        status: "failed",
        handoff,
        error: { code: "CODEX_FAILED", message: "Codex exec timed out" },
        cleanup: { status: "completed" },
      });
      return;
    }
    if (code === 0 && !failed) {
      this.finishJob(job, { complete: true, taskComplete: true, status: "completed", handoff, cleanup: { status: "completed" } });
      return;
    }
    const message = redactSensitive(failed || stderr || `Codex exec exited ${code ?? signal ?? "unknown"}`);
    this.finishJob(job, {
      complete: true,
      taskComplete: true,
      status: "failed",
      handoff,
      error: { code: "CODEX_FAILED", message },
      cleanup: { status: "completed" },
    });
  }

  async result({ jobId, waitMs = 0 } = {}) {
    const job = this.jobs.get(jobId);
    if (!job) throw new BridgeError("JOB_NOT_FOUND", `No Codex job "${jobId ?? ""}"`);
    if (job.settled) return job.outcome;
    const running = { complete: false, status: "running", backendSessionId: job.sessionId, timeoutMs: job.timeoutMs };
    const wait = Number.isFinite(waitMs) && waitMs > 0 ? waitMs : 0;
    if (wait === 0) return running;
    let timer;
    const timed = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), wait);
      timer.unref?.();
    });
    const outcome = await Promise.race([job.done, timed]);
    clearTimeout(timer);
    if (!outcome) return running;
    return outcome;
  }

  async cancel({ jobId } = {}) {
    const job = this.jobs.get(jobId);
    if (!job) return { status: "not-found" };
    if (job.settled) return { status: job.outcome.status };
    job.cancelled = true;
    this.startTermination(job);
    return { status: "cancellation-requested" };
  }

  async steer() {
    throw new BridgeError("STEER_UNAVAILABLE", "Codex exec is one-shot and cannot be steered mid-turn");
  }

  // Closed means the process trees are gone: signal every live job's group
  // (SIGTERM, then SIGKILL after the grace window) and await each bounded
  // exit before resolving.
  async close() {
    const live = [...this.jobs.values()].filter((job) => !job.settled);
    for (const job of live) job.cancelled = true;
    await Promise.all(live.map((job) => this.terminateJob(job)));
  }
}
