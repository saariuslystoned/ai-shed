import { inspectProcessIdentity, compareProcessStartTimes } from "../acp-runtime/process-identity.mjs";
export { inspectProcessIdentity } from "../acp-runtime/process-identity.mjs";
import { defaultBinderIdForStateRoot, createProcessLifecycleTracker, isUnsupportedBackendSessionClose,
  WORKER_EXIT_WAIT_MS, publicWorkerIdentity, captureJobWorkers, lifecycleReceipt, brokerProcessLifecycle } from "../acp-runtime/lifecycle.mjs";
import { recoverConversation } from "../acp-runtime/recovery.mjs";
import { pruneOwnerRecordsIfDue, writeOwnerRecord } from "../acp-runtime/owner-records.mjs";
export { createProcessLifecycleTracker, isUnsupportedBackendSessionClose, processIdentitiesMatch } from "../acp-runtime/lifecycle.mjs";
import { accessSync, constants } from "node:fs";
import { access, appendFile, link, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { execFile as execFileCallback, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { createAcpRuntime, createAgentRegistry } from "acpx/runtime";
import {
  AUTH_MODE,
  BODY_KEYS,
  FORBIDDEN_ENV_NAMES,
  PREFERRED_DEFAULT_MODEL_ID,
  PROFILE_ENV,
  RUNTIME_PIN,
  authRepair,
  currentPlatformId,
  defaultGeminiHome,
  defaultRuntimeDir,
  defaultStateRoot,
  platformLaunch,
  presentForbiddenEnvNames,
  runtimeRepair,
  settingsPath,
} from "./contract.mjs";
import {
  ADMISSION_STATE_BOUND,
  ADMISSION_STATE_RELEASED,
  ADMISSION_STATE_STARTING,
  ADMISSION_STATE_STARTED,
  ADMISSION_STATE_UNSTARTED,
  HostPolicyError,
  claimConversationBind,
  classifyConversationAdmission,
  decideConversationRebind,
  isPermissionPromptUnavailable,
  livePermissionDecision,
  permissionPromptUnavailableError,
  resolveConversationIdentity,
  describeLivePermissionMode,
  resolveLivePermissionMode,
  sameWorkspacePath,
} from "../acp-runtime/host-policy.mjs";

import {
  BridgeError,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
  parseTimeout,
  resolveDefaultTimeoutMs,
  timeoutMsZod,
} from "../acp-runtime/timeout.mjs";
export {
  BridgeError,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
  parseTimeout,
  resolveDefaultTimeoutMs,
  timeoutMsZod,
};
import { redactSensitive, safeMessage } from "../acp-runtime/redaction.mjs";
import { beginAcpConversationCapture } from "../acp-runtime/conversation-capture.mjs";
import { MAX_PROMPT_CHARS, MAX_STEER_CHARS, formatAge, summarizeToolCall } from "../acp-runtime/job-text.mjs";
export { MAX_PROMPT_CHARS, MAX_STEER_CHARS, formatAge, redactSensitive, safeMessage, summarizeToolCall };
export { REDACTION_RULES, redactText } from "../acp-runtime/redaction.mjs";
// ACpx constructor timeout covers session connect/close, not the job turn.
// Keep it at the previous 10-minute control-plane budget.
export const RUNTIME_CONTROL_TIMEOUT_MS = 10 * 60 * 1000;

const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled", "needs-input"]);
const JOB_ID_PATTERN = /^[0-9a-f-]{36}$/i;
const OWNER_ID_MAX_CHARS = 80;
const OWNER_HEARTBEAT_MS = 5_000;
const OWNER_OBSERVE_WAIT_SLICE_MS = 250;
const execFile = promisify(execFileCallback);

const BRIDGE_SYSTEM_PROMPT = [
  "You are official Google Antigravity ACP acting as a bounded implementation worker.",
  "Work only inside the explicitly supplied workspace.",
  "Do not access credentials, auth logs, .env files, private keys, or files outside that workspace.",
  "Do not push, deploy, send external messages, change accounts, spend money, or install global tools.",
  "Do not use API keys, Cloud projects, alternate accounts, paid credits, or overage fallback.",
  "Make only the requested bounded implementation change and run only relevant local checks.",
  "The parent agent owns decisions and independent review; do not broaden the task.",
  "If you need a fixed-choice answer or permission, stop; do not guess.",
  "Finish with a concise handoff naming changed files, commit SHA if one exists, tests/proof run, and remaining risks.",
].join(" ");

export function toBridgeError(error) {
  if (error instanceof BridgeError) return error;
  if (error instanceof HostPolicyError) {
    return new BridgeError(error.code, error.message, error.details);
  }
  return error;
}

export function isTerminalStatus(status) {
  return TERMINAL_STATUSES.has(status);
}

async function inspectConversationRebind(broker, existing) {
  const isActive = broker.active.has(existing.jobId);
  let job;
  try {
    job = await broker.getJob(existing.jobId);
  } catch {
    return decideConversationRebind({
      classification: { kind: "unreadable" },
      isActive,
    });
  }
  const classification = classifyConversationAdmission(job);
  const ownerState = !isActive && classification.kind === "unstarted"
    ? classifyOwnerIdentity(job.owner, await broker.probeOwner(job.owner))
    : "unknown";
  return decideConversationRebind({
    classification,
    isActive,
    ownerState,
    jobTerminal: isTerminalStatus(job.status),
    cleanupComplete: isCanonicalComplete(job),
  });
}

function isSafeOwnerId(brokerId) {
  return typeof brokerId === "string" &&
    brokerId.length > 0 &&
    brokerId.length <= OWNER_ID_MAX_CHARS &&
    /^[0-9A-Za-z_-]+$/.test(brokerId);
}

export function isCompleteOwnerIdentity(owner) {
  return Boolean(
    owner &&
      isSafeOwnerId(owner.brokerId) &&
      Number.isInteger(owner.pid) &&
      owner.pid > 0 &&
      typeof owner.startTime === "string" &&
      owner.startTime.trim().length > 0,
  );
}

export function ownerIdentitiesMatch(left, right) {
  if (!isCompleteOwnerIdentity(left) || !isCompleteOwnerIdentity(right)) return false;
  return left.brokerId === right.brokerId &&
    left.pid === right.pid &&
    left.startTime === right.startTime;
}

export function classifyOwnerIdentity(owner, probe) {
  if (!isCompleteOwnerIdentity(owner)) return "unknown";
  if (!probe || probe.status === "error" || probe.status === "unknown") return "unknown";
  if (probe.status === "missing") return "dead";
  if (probe.status !== "alive" || typeof probe.startTime !== "string" || !probe.startTime.trim()) {
    return "unknown";
  }
  const comparison = compareProcessStartTimes(owner.startTime, probe.startTime);
  return comparison === "matching" ? "live" : comparison === "different" ? "reused" : "unknown";
}

export function shouldRecoverOwnedJob(job, lease, probe) {
  if (!job || isTerminalStatus(job.status)) return false;
  if (!ownerIdentitiesMatch(job.owner, lease)) return false;
  const state = classifyOwnerIdentity(job.owner, probe);
  return state === "dead" || state === "reused";
}

export function isCleanupObservedComplete(cleanup) {
  return cleanup?.status === "completed" || cleanup?.status === "recovered";
}

export function isCleanupReady(job) {
  if (!job) return false;
  if (isCleanupObservedComplete(job.cleanup)) return true;
  if (!isTerminalStatus(job.status) || job.handle || job.cleanup) return false;
  return ![ADMISSION_STATE_STARTING, ADMISSION_STATE_STARTED].includes(job.admission?.state);
}

export function isCanonicalComplete(job) {
  return isTerminalStatus(job?.status) && isCleanupReady(job);
}

export function needsCleanupFence(job) {
  if (!job?.workspace || !isTerminalStatus(job.status)) return false;
  if (isCleanupObservedComplete(job.cleanup)) return false;
  return Boolean(job.handle || job.cleanup);
}

export function shouldRecoverCleanupFence(job, lease, probe) {
  if (!needsCleanupFence(job)) return false;
  if (!ownerIdentitiesMatch(job.owner, lease)) return false;
  const state = classifyOwnerIdentity(job.owner, probe);
  return state === "dead" || state === "reused";
}

function cleanupIdentity(job, handle) {
  return {
    jobId: job.jobId,
    workspace: job.workspace,
    owner: job.owner ? { ...job.owner } : undefined,
    handle: handle ? publicHandle(handle) : job.handle,
  };
}


export function hashText(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function isOmittedAntigravityModel(requestedModel) {
  return requestedModel === undefined || requestedModel === null;
}

export function preferredDefaultAdvertised(availableModelIds) {
  const advertised = Array.isArray(availableModelIds) ? availableModelIds : [];
  return advertised.filter((modelId) => modelId === PREFERRED_DEFAULT_MODEL_ID).length === 1;
}

export function resolvePreferredDefaultAntigravityModel(availableModelIds) {
  const advertised = Array.isArray(availableModelIds) ? availableModelIds : [];
  try {
    return resolveRequestedAntigravityModel(PREFERRED_DEFAULT_MODEL_ID, advertised);
  } catch (error) {
    if (error instanceof BridgeError && error.code === "MODEL_UNAVAILABLE") {
      throw new BridgeError(
        "MODEL_REQUIRED",
        `plugin default ${PREFERRED_DEFAULT_MODEL_ID} is not advertised; pass an exact advertised model id`,
        {
          preferredDefaultModelId: PREFERRED_DEFAULT_MODEL_ID,
          availableModelCount: advertised.length,
          availableModelIds: advertised.slice(0, 20),
        },
      );
    }
    throw error;
  }
}

export function resolveAntigravityModelChoice(requestedModel, availableModelIds) {
  if (isOmittedAntigravityModel(requestedModel)) {
    return resolvePreferredDefaultAntigravityModel(availableModelIds);
  }
  return resolveRequestedAntigravityModel(requestedModel, availableModelIds);
}

export function resolveRequestedAntigravityModel(requestedModel, availableModelIds) {
  if (typeof requestedModel !== "string" || requestedModel.trim().length === 0) {
    throw new BridgeError(
      "MODEL_REQUIRED",
      "model must be an exact advertised Antigravity ACP model id",
    );
  }
  if (requestedModel.includes("\u0000") || requestedModel !== requestedModel.trim()) {
    throw new BridgeError("MODEL_UNAVAILABLE", "model must be an exact advertised id with no wrapping whitespace");
  }
  const advertised = Array.isArray(availableModelIds) ? availableModelIds : [];
  const matches = advertised.filter((modelId) => modelId === requestedModel);
  if (matches.length === 0) {
    throw new BridgeError(
      "MODEL_UNAVAILABLE",
      `Antigravity ACP did not advertise the exact model ${requestedModel}`,
      {
        requestedModel,
        availableModelCount: advertised.length,
        availableModelIds: advertised.slice(0, 20),
      },
    );
  }
  if (matches.length !== 1) {
    throw new BridgeError(
      "MODEL_AMBIGUOUS",
      `Antigravity ACP advertised a duplicate exact id for ${requestedModel}`,
      { requestedModel, candidates: matches },
    );
  }
  return matches[0];
}

export function assertEffortUnsupported(effort) {
  if (effort !== undefined && effort !== null) {
    throw new BridgeError(
      "EFFORT_UNSUPPORTED",
      "ACP effort selection is unsupported until proved; pass an exact advertised model id instead of inferring effort from a label.",
    );
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let python3AvailableCache;
function defaultHasPython3() {
  if (python3AvailableCache === undefined) {
    try {
      const probe = spawnSync("python3", ["--version"], { stdio: "ignore" });
      python3AvailableCache = !probe.error && probe.status === 0;
    } catch {
      python3AvailableCache = false;
    }
  }
  return python3AvailableCache;
}

export function wrapWorkerInProcessGroup(command, args = [], {
  platform = process.platform,
  hasPython3 = defaultHasPython3,
} = {}) {
  // Windows has no POSIX process groups, and hosts without python3 must still
  // launch: fall back to the direct command. Termination compensates by
  // killing captured descendants (POSIX) or taskkill /T (Windows).
  if (platform === "win32" || !hasPython3()) {
    return [command, ...(args ?? [])];
  }
  return [
    "python3",
    "-c",
    "import os, sys; os.setpgrp(); os.execvp(sys.argv[1], sys.argv[1:])",
    command,
    ...(args ?? []),
  ];
}

async function defaultDescendantsOf(rootPid) {
  try {
    const { stdout } = await execFile("ps", ["-eo", "pid=,ppid="], {
      timeout: 5_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    const childrenByParent = new Map();
    for (const line of String(stdout).split("\n")) {
      const [child, parent] = line.trim().split(/\s+/).map(Number);
      if (!Number.isInteger(child) || !Number.isInteger(parent)) continue;
      if (!childrenByParent.has(parent)) childrenByParent.set(parent, []);
      childrenByParent.get(parent).push(child);
    }
    const descendants = [];
    const queue = [rootPid];
    const seen = new Set([rootPid]);
    while (queue.length > 0) {
      for (const child of childrenByParent.get(queue.shift()) ?? []) {
        if (seen.has(child)) continue;
        seen.add(child);
        descendants.push(child);
        queue.push(child);
      }
    }
    return descendants;
  } catch {
    return [];
  }
}

async function defaultTaskkill(target, force) {
  await execFile("taskkill", ["/PID", String(target), "/T", ...(force ? ["/F"] : [])], {
    timeout: 10_000,
  });
}

export async function terminateProcessGroup(pid, {
  signal = "SIGTERM",
  escalateSignal = "SIGKILL",
  graceMs = 10_000,
  pollMs = 50,
  platform = process.platform,
  kill = (target, sig) => process.kill(target, sig),
  descendantsOf = defaultDescendantsOf,
  taskkill = defaultTaskkill,
} = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return { exited: true, signal: null };

  // Negative-pid group signals are POSIX-only; on Windows address the worker
  // process itself or every probe/signal fails before any fallback runs.
  const groupTarget = platform === "win32" ? pid : -pid;
  // Capture descendants before signaling the parent: once it exits, children
  // are reparented and can no longer be found. This covers launches that had
  // no process group (win32 / no-python3 fallback), so cancellation never
  // reports complete while spawned child work keeps running.
  const descendants = platform === "win32"
    ? []
    : (await descendantsOf(pid).catch(() => []))
        .filter((child) => Number.isInteger(child) && child > 0 && child !== pid);

  const probe = (target) => {
    try {
      kill(target, 0);
      return true;
    } catch {
      return false;
    }
  };

  const isAlive = () => {
    try {
      kill(groupTarget, 0);
      return true;
    } catch (e) {
      if (e.code === "ESRCH" && groupTarget !== pid && probe(pid)) return true;
    }
    return descendants.some((child) => probe(child));
  };

  const send = async (sig) => {
    let sent = false;
    if (platform === "win32") {
      try {
        await taskkill(pid, sig === escalateSignal);
        sent = true;
      } catch {
        try {
          kill(pid, sig);
          sent = true;
        } catch {}
      }
      return sent;
    }
    try {
      kill(groupTarget, sig);
      sent = true;
    } catch (e) {
      if (e.code === "ESRCH" && groupTarget !== pid) {
        try {
          kill(pid, sig);
          sent = true;
        } catch {}
      }
    }
    for (const child of descendants) {
      try {
        kill(child, sig);
        sent = true;
      } catch {}
    }
    return sent;
  };

  if (!isAlive()) return { exited: true, signal: null };

  await send(signal);
  let effectiveSignal = signal;

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    await sleep(pollMs);
    if (!isAlive()) {
      return { exited: true, signal: effectiveSignal };
    }
  }

  // If still alive after graceMs, escalate to SIGKILL
  if (isAlive()) {
    effectiveSignal = escalateSignal;
    await send(escalateSignal);
    const killDeadline = Date.now() + 5_000;
    while (Date.now() < killDeadline) {
      await sleep(pollMs);
      if (!isAlive()) {
        return { exited: true, signal: effectiveSignal };
      }
    }
  }

  return { exited: !isAlive(), signal: effectiveSignal };
}

export function isInteractionQuestion(request) {
  const raw = request?.raw ?? request;
  const candidates = [
    raw?.toolCall?.toolCallId,
    raw?.params?.toolCall?.toolCallId,
    raw?.toolCallId,
    request?.toolCallId,
    raw?.params?.toolCallId,
  ];
  return candidates.some((id) => typeof id === "string" && id.startsWith("interaction_"));
}

export function containsBodyKeys(value) {
  if (Array.isArray(value)) return value.some(containsBodyKeys);
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, nested]) => BODY_KEYS.includes(key) || containsBodyKeys(nested));
}

function resolveConfiguredStateRoot(env = process.env) {
  const configured = env.SAARIUS_ANTIGRAVITY_ACP_STATE_DIR?.trim();
  if (configured) return path.resolve(configured);
  const pluginData = env.PLUGIN_DATA?.trim();
  if (pluginData) return path.resolve(pluginData, "antigravity-acp");
  return defaultStateRoot();
}

function resolveConfiguredGeminiHome(env = process.env) {
  const scoped = env.SAARIUS_ANTIGRAVITY_ACP_GEMINI_HOME?.trim() || env.GEMINI_HOME?.trim();
  if (scoped) return path.resolve(scoped);
  return defaultGeminiHome();
}

function assertJobId(jobId) {
  if (typeof jobId !== "string" || !JOB_ID_PATTERN.test(jobId)) {
    throw new BridgeError("INVALID_JOB_ID", "jobId must be a UUID returned by antigravity_acp_delegate");
  }
}

function assertBoundedText(value, field, maxChars) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new BridgeError("INVALID_INPUT", `${field} must be a non-empty string`);
  }
  if (value.includes("\u0000")) {
    throw new BridgeError("INVALID_INPUT", `${field} contains an invalid NUL character`);
  }
  if (value.length > maxChars) {
    throw new BridgeError("INVALID_INPUT", `${field} exceeds the ${maxChars}-character limit`);
  }
  return value.trim();
}

function parseWait(value, max = 300_000) {
  if (value === undefined) return 0;
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new BridgeError("INVALID_INPUT", `waitMs must be an integer between 0 and ${max}`);
  }
  return value;
}

async function requireDirectory(value, field, { defaultValue } = {}) {
  const candidate = value === undefined ? defaultValue : value;
  if (typeof candidate !== "string" || !path.isAbsolute(candidate)) {
    throw new BridgeError("INVALID_WORKSPACE", `${field} must be an absolute directory path`);
  }
  const resolved = path.resolve(candidate);
  let info;
  try {
    info = await stat(resolved);
  } catch (error) {
    throw new BridgeError("WORKSPACE_UNAVAILABLE", `${field} is not accessible`, {
      cause: safeMessage(error?.message),
    });
  }
  if (!info.isDirectory()) {
    throw new BridgeError("INVALID_WORKSPACE", `${field} must name a directory`);
  }
  return resolved;
}

async function atomicWrite(filePath, contents) {
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, contents, { encoding: "utf8", mode: 0o600 });
  const { rename } = await import("node:fs/promises");
  await rename(temporaryPath, filePath);
}

function whichOnPath(command, envPath = process.env.PATH ?? "") {
  if (!command || command.includes("/") || command.includes("\\")) return undefined;
  const parts = envPath.split(path.delimiter).filter(Boolean);
  for (const directory of parts) {
    const candidate = path.join(directory, command);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Keep searching PATH.
    }
  }
  return undefined;
}

function routeSummary(launch, model) {
  return {
    agent: "antigravity",
    transport: RUNTIME_PIN.id,
    runtime: RUNTIME_PIN,
    executable: launch?.command,
    argv: launch ? [launch.command, ...launch.args] : [],
    helper: launch?.helper,
    platformId: launch?.platformId,
    model: model ?? null,
  };
}

function publicHandle(handle) {
  return {
    sessionKey: handle?.sessionKey,
    backend: handle?.backend,
    runtimeSessionName: handle?.runtimeSessionName,
    cwd: handle?.cwd,
    acpxRecordId: handle?.acpxRecordId,
    backendSessionId: handle?.backendSessionId,
    agentSessionId: handle?.agentSessionId,
  };
}

function modelSnapshot(status) {
  const models = status?.models ?? {};
  return {
    currentModelId: models.currentModelId,
    availableModelIds: Array.isArray(models.availableModelIds) ? models.availableModelIds : [],
    availableModels: Array.isArray(models.availableModels) ? models.availableModels : undefined,
  };
}

function publicModel(model) {
  const advertised = Array.isArray(model.availableModelIds) ? model.availableModelIds : [];
  return {
    requestedModel: model.requestedModel ?? null,
    selectedModelId: model.selectedModelId ?? null,
    currentModelId: model.currentModelId,
    preferredDefaultModelId: PREFERRED_DEFAULT_MODEL_ID,
    preferredDefaultAvailable: preferredDefaultAdvertised(advertised),
    availableModelCount: advertised.length,
    matchingModelIds: model.selectedModelId ? [model.selectedModelId] : [],
    effort: null,
    effortPolicy: "unsupported_until_acp_proof",
  };
}

function safeError(error, fallbackCode = "BRIDGE_ERROR") {
  if (error instanceof BridgeError) {
    return {
      code: error.code,
      message: safeMessage(error.message),
      details: error.details && Object.keys(error.details).length ? error.details : undefined,
    };
  }
  return {
    code: typeof error?.code === "string" ? error.code : fallbackCode,
    message: safeMessage(error?.message ?? error),
  };
}

function classifyFailure(error, interaction) {
  const safe = safeError(error);
  const lower = `${safe.code} ${safe.message}`.toLowerCase();
  // acpx 0.27.4 intercepts interaction_ tool calls before the host
  // permission callback and fails the turn with its own message; that is
  // still a human-answer question, not a permission-policy refusal.
  if (
    interaction?.question
    || lower.includes("interaction question")
    || lower.includes("requested a user answer")
  ) {
    return {
      status: "needs-input",
      error: {
        code: "INPUT_REQUIRED",
        message: "Antigravity ACP asked a fixed-choice interaction question; the bridge cancelled it and will not auto-answer.",
      },
      question: {
        state: "cancelled",
        humanRequired: true,
        outcome: "cancelled",
      },
    };
  }
  if (interaction?.permissionDenied || isPermissionPromptUnavailable(error) || safe.code === "PERMISSION_PROMPT_UNAVAILABLE") {
    return {
      status: "failed",
      error: {
        code: "PERMISSION_PROMPT_UNAVAILABLE",
        message: "Live MCP approve-reads failed a write or exec that would prompt. approve-all is an explicit break-glass, not the default.",
      },
    };
  }
  if (
    interaction?.elicitation ||
    lower.includes("elicitation") ||
    lower.includes("login") ||
    lower.includes("authenticate") ||
    lower.includes("authentication") ||
    lower.includes("permission") ||
    lower.includes("approval")
  ) {
    return {
      status: "needs-input",
      error: {
        code: "INPUT_REQUIRED",
        message: "Antigravity ACP needs personal OAuth, permission, or an interactive answer; the bridge will not invent one.",
      },
    };
  }
  if (lower.includes("timeout") || lower.includes("timed out")) {
    return {
      status: "failed",
      error: { code: "TIMEOUT", message: "Antigravity ACP exceeded the bounded job timeout." },
    };
  }
  return { status: "failed", error: safe };
}

function sanitizedAgentEnv(env, { geminiHome, helperPath }) {
  const child = {
    PATH: env.PATH ?? "",
    GEMINI_HOME: geminiHome,
    AGY_ACP_FORCE_FILE_STORAGE: "1",
  };
  if (env.HOME) child.HOME = env.HOME;
  if (env.TMPDIR) child.TMPDIR = env.TMPDIR;
  if (env.LANG) child.LANG = env.LANG;
  if (helperPath) child.ANTIGRAVITY_HARNESS_PATH = helperPath;
  return child;
}

export async function readAuthPolicyFile(geminiHome) {
  const filePath = settingsPath(geminiHome);
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    const authType = parsed?.auth?.type;
    const overageFlag = parsed?.useG1Credits;
    return {
      settingsPresent: true,
      authType: typeof authType === "string" ? authType : "missing",
      overageState:
        overageFlag === false ? "never" : overageFlag === true ? "enabled" : "unproven",
    };
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { settingsPresent: false, authType: "missing", overageState: "unproven" };
    }
    return { settingsPresent: true, authType: "unreadable", overageState: "unproven" };
  }
}

// Inherited-env policy for agent children (#62): acpx essentials only
// (PATH/HOME/TMPDIR/LANG/... plus LC_*/XDG_*), no other parent names.
// Auth is personal OAuth in files under GEMINI_HOME (supplied by the
// sanitizedAgentEnv overlay below), never parent env, so nothing needs
// allowlisting. The block re-states the contract's forbidden provider
// names so they stay out even if the allowlist ever widens. Broker-only
// settings (SAARIUS_* from shed.env, builder secrets) no longer reach
// the vendor agent, its command probes, or ACP terminals.
export const AGENT_PROCESS_ENV_ALLOW = Object.freeze([]);
export const AGENT_PROCESS_ENV_BLOCK = FORBIDDEN_ENV_NAMES;

export function createDefaultRuntime({
  stateRoot,
  launch,
  geminiHome,
  timeoutMs = RUNTIME_CONTROL_TIMEOUT_MS,
  processEnv = process.env,
  processLifecycle,
}) {
  const [workerCommand, ...workerArgs] = wrapWorkerInProcessGroup(
    launch.command,
    launch.args ?? [],
  );
  const registry = createAgentRegistry({
    overrides: { antigravity: [workerCommand, ...workerArgs] },
  });
  const sessions = new Map();
  const permission = resolveLivePermissionMode(processEnv);
  const runtime = createAcpRuntime({
    cwd: stateRoot,
    sessionStore: {
      async load(id) {
        const record = sessions.get(id);
        return record === undefined ? undefined : structuredClone(record);
      },
      async save(record) {
        sessions.set(record.acpxRecordId, structuredClone(record));
      },
    },
    agentRegistry: registry,
    agentProcessEnv: sanitizedAgentEnv(processEnv, {
      geminiHome,
      helperPath: launch.helper,
    }),
    agentProcessEnvAllow: AGENT_PROCESS_ENV_ALLOW,
    agentProcessEnvBlock: AGENT_PROCESS_ENV_BLOCK,
    // Live MCP copies OpenClaw's ACP-host default: approve-reads + fail.
    // approve-all is an explicit SAARIUS_ACP_PERMISSION_MODE break-glass.
    // One-path allow_once stays on the candidate Puppet controller, not here.
    permissionMode: permission.permissionMode,
    nonInteractivePermissions: permission.nonInteractivePermissions,
    timeoutMs,
    processLifecycle,
  });
  const shutdown = runtime.shutdown.bind(runtime);
  runtime.shutdown = async () => {
    try {
      await shutdown();
    } finally {
      sessions.clear();
    }
  };
  return runtime;
}

export class AntigravityAcpBroker {
  constructor(options = {}) {
    const explicitStateRoot = options.stateRoot !== undefined;
    this.processEnv = options.processEnv ?? process.env;
    this.stateRoot = path.resolve(options.stateRoot ?? resolveConfiguredStateRoot(this.processEnv));
    this.jobsRoot = path.join(this.stateRoot, "jobs");
    this.runsRoot = path.join(this.stateRoot, "runs");
    this.ownersRoot = path.join(this.stateRoot, "owners");
    // false turns the background owner-record prune off; an object overrides its limits.
    this.ownerPrune = options.ownerPrune ?? {};
    this.ownerPrunePromise = null;
    this.bindingsRoot = path.join(this.stateRoot, "bindings");
    this.brokerId = options.brokerId ?? randomUUID();
    this.defaultHostConversationId = options.defaultHostConversationId ?? null;
    this.defaultBinderId = options.defaultBinderId ?? defaultBinderIdForStateRoot(this.stateRoot);
    this.maxWorkersPerConversation = options.maxWorkersPerConversation;
    this.bindLockWaitMs = Number.isInteger(options.bindLockWaitMs) && options.bindLockWaitMs >= 0
      ? options.bindLockWaitMs
      : 2_000;
    this.pid = Number.isInteger(options.pid) && options.pid > 0 ? options.pid : process.pid;
    this.startTime = typeof options.startTime === "string" && options.startTime.trim()
      ? options.startTime.trim()
      : null;
    this.inspectProcess = options.inspectProcess ?? inspectProcessIdentity;
    this.geminiHome = path.resolve(options.geminiHome ?? resolveConfiguredGeminiHome(this.processEnv));
    this.runtimeDir =
      options.runtimeDir ??
      this.processEnv.ANTIGRAVITY_ACP_RUNTIME_DIR?.trim() ??
      defaultRuntimeDir();
    this.runtimeServer = options.runtimeServer ?? this.processEnv.ANTIGRAVITY_ACP_SERVER?.trim();
    this.helperPath = options.helperPath ?? this.processEnv.ANTIGRAVITY_HARNESS_PATH?.trim();
    this.defaultWorkspace = options.defaultWorkspace ?? process.cwd();
    this.timeoutMs = options.timeoutMs ?? resolveDefaultTimeoutMs(options.processEnv ?? process.env);
    this.runtimeControlTimeoutMs = options.runtimeControlTimeoutMs ?? RUNTIME_CONTROL_TIMEOUT_MS;
    this.idFactory = options.idFactory ?? randomUUID;
    this.now = options.now ?? (() => new Date().toISOString());
    this.which = options.which ?? ((command) => whichOnPath(command, this.processEnv.PATH));
    this.readAuthPolicy = options.readAuthPolicy ?? readAuthPolicyFile;
    this.runtime = options.runtime;
    this.runtimeFactory = options.runtimeFactory;
    this.processLifecycleTracker = options.processLifecycleTracker ?? createProcessLifecycleTracker();
    this.workerExitWaitMs = Number.isInteger(options.workerExitWaitMs) && options.workerExitWaitMs >= 0
      ? options.workerExitWaitMs
      : WORKER_EXIT_WAIT_MS;
    this.onAdmissionBoundary = options.onAdmissionBoundary;
    // Explicit/injected state roots receive an isolated capture spool.
    this.captureRoot = options.captureRoot ?? (explicitStateRoot
      ? path.join(this.stateRoot, "conversation-captures")
      : undefined);
    // Read-only observers of live ACP turn events (session viewer). An
    // observer can never affect the turn: errors are swallowed.
    this.eventObservers = new Set();
    this.jobWriteQueues = new Map();
    this.active = new Map();
    this.changeWaiters = new Map();
    this.initPromise = null;
    this.heartbeatTimer = null;
  }

  get harness() {
    return "antigravity";
  }

  get agent() {
    return "antigravity";
  }

  ownerIdentity() {
    return { brokerId: this.brokerId, pid: this.pid, startTime: this.startTime };
  }

  conversationIdentity(input = {}) {
    try {
      return resolveConversationIdentity(input, this.processEnv, {
        defaultHostConversationId: this.defaultHostConversationId,
        defaultBinderId: this.defaultBinderId,
      });
    } catch (error) {
      throw toBridgeError(error);
    }
  }

  async bindConversation({ hostConversationId, binderId, jobId, workspace }) {
    try {
      return await claimConversationBind(
        this.bindingsRoot,
        { hostConversationId, binderId, jobId, workspace },
        {
          now: this.now,
          atomicWrite,
          owner: this.ownerIdentity(),
          inspectOwner: (owner) => this.inspectProcess(owner.pid),
          inspectExisting: (existing) => inspectConversationRebind(this, existing),
          env: this.processEnv,
          maxWorkersPerConversation: this.maxWorkersPerConversation,
          lockWaitMs: this.bindLockWaitMs,
        },
      );
    } catch (error) {
      if (
        error?.code === "CONVERSATION_REBIND_UNSAFE" &&
        error.details?.reason === "previous_job_cleanup_unproven" &&
        sameWorkspacePath(error.details?.canonicalWorkspace ?? error.details?.workspace, workspace)
      ) {
        throw new BridgeError(
          "WORKSPACE_CLEANUP_PENDING",
          "A prior job in this workspace still has unresolved terminal cleanup; wait for observed cleanup or owner-controlled recovery before replacing the session.",
          error.details,
        );
      }
      throw toBridgeError(error);
    }
  }

  async closeAdmissionHandle(handle, reason) {
    if (!handle || !this.ensureRuntime()?.close) return;
    try {
      await this.ensureRuntime().close({
        handle,
        reason,
        discardPersistentState: true,
      });
    } catch {
      // Admission failures must not hide the readiness refusal.
    }
    try {
      await this.waitForOwnedWorkerExit(handle.sessionKey);
    } catch {
      // Same as readiness: do not hide the primary diagnostic.
    }
  }

  async persistAdmission(job, state) {
    job.admission = {
      ...(job.admission ?? {}),
      state,
    };
    await this.saveJob(job);
    if (typeof this.onAdmissionBoundary === "function") {
      await this.onAdmissionBoundary(state, job);
    }
  }

  async confirmAdmissionWorkerReleased(handle, reason, startupAttempted = false) {
    if (!handle) return !startupAttempted;
    const runtime = this.ensureRuntime();
    if (typeof runtime?.close !== "function") return false;
    try {
      await runtime.close({
        handle,
        reason,
        discardPersistentState: true,
      });
      return true;
    } catch {
      return false;
    }
  }

  async releaseAdmission(job, handle, cause) {
    const startupAttempted = [ADMISSION_STATE_STARTING, ADMISSION_STATE_STARTED]
      .includes(job?.admission?.state);
    const released = await this.confirmAdmissionWorkerReleased(
      handle,
      "delegate admission failed",
      startupAttempted,
    );
    if (!job?.jobId) return;
    let current;
    try {
      current = await this.getJob(job.jobId);
    } catch {
      return;
    }
    current.error = {
      code: cause?.code ?? "ADMISSION_FAILED",
      message: safeMessage(cause?.message ?? "ACP admission failed before the job became runnable"),
    };
    if (!released) {
      await this.saveJob(current).catch(() => undefined);
      return;
    }
    current.status = "failed";
    current.admission = {
      ...(current.admission ?? job.admission ?? {}),
      state: ADMISSION_STATE_RELEASED,
      releasedAt: this.now(),
    };
    current.cleanup = {
      status: "completed",
      observed: handle ? "admission_handle_closed" : "admission_unstarted",
    };
    delete current.handle;
    try {
      await this.saveJob(current);
      if (current.proof?.events) {
        await this.recordEvent(current, "admission_released", {
          observed: current.cleanup.observed,
        });
      }
    } catch {
      // Leave the already-durable job/bind records for the next owner probe.
    }
  }

  async init() {
    if (!this.initPromise) {
      this.initPromise = (async () => {
        await mkdir(this.jobsRoot, { recursive: true, mode: 0o700 });
        await mkdir(this.runsRoot, { recursive: true, mode: 0o700 });
        await mkdir(this.ownersRoot, { recursive: true, mode: 0o700 });
        await mkdir(this.bindingsRoot, { recursive: true, mode: 0o700 });
        if (this.startTime == null) {
          const self = await this.inspectProcess(this.pid);
          if (self.status === "alive" && self.startTime) this.startTime = self.startTime;
        }
        await this.writeOwnerLease();
        this.startOwnerHeartbeat();
        await this.recoverStaleJobs();
        this.ownerPrunePromise = this.pruneOwnerRecords();
        return this;
      })().catch((error) => {
        this.initPromise = null;
        throw error;
      });
    }
    return this.initPromise;
  }

  async recoverStaleJobs() {
    let names;
    try {
      names = await readdir(this.jobsRoot);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      await this.recoverJobFile(name);
    }
  }

  async recoverJobFile(name) {
    let snapshot;
    try {
      snapshot = JSON.parse(await readFile(path.join(this.jobsRoot, name), "utf8"));
    } catch {
      return;
    }
    await this.recoverOwnedJobIfEligible(snapshot);
    try {
      await this.recoverCleanupFenceIfEligible(await this.getJob(snapshot.jobId));
    } catch {
      // Missing or unreadable job state is not a reason to recover another job.
    }
  }

  async recoverOwnedJobIfEligible(snapshot) {
    if (!snapshot?.jobId || !JOB_ID_PATTERN.test(snapshot.jobId) || isTerminalStatus(snapshot.status)) return;
    const lease = await this.readOwnerLease(snapshot.owner?.brokerId);
    const probe = await this.probeOwner(snapshot.owner);
    if (!shouldRecoverOwnedJob(snapshot, lease, probe)) return;
    const job = await this.getJob(snapshot.jobId);
    if (!shouldRecoverOwnedJob(job, await this.readOwnerLease(job.owner?.brokerId), await this.probeOwner(job.owner))) return;
    const previousStatus = job.status;
    job.status = "failed";
    job.updatedAt = this.now();
    job.error = {
      code: "BRIDGE_RESTARTED",
      message: "The owning broker is gone; task interrupted. Worker cleanup is unproven. Inspect exact ownership before explicit recovery and retry.",
    };
    // Owner PID death can interrupt the job. It is not proof that the owned
    // ACP worker/session stopped, so unresolved cleanup stays pending/uncertain.
    await this.saveJob(job);
    await this.recordEvent(job, "bridge_restarted", { previousStatus });
    this.notifyChange(job.jobId);
  }

  async recoverCleanupFenceIfEligible(snapshot) {
    if (!snapshot?.jobId || !JOB_ID_PATTERN.test(snapshot.jobId) || !needsCleanupFence(snapshot)) return;
    const lease = await this.readOwnerLease(snapshot.owner?.brokerId);
    const probe = await this.probeOwner(snapshot.owner);
    if (!shouldRecoverCleanupFence(snapshot, lease, probe)) return;
    const job = await this.getJob(snapshot.jobId);
    if (!shouldRecoverCleanupFence(
      job,
      await this.readOwnerLease(job.owner?.brokerId),
      await this.probeOwner(job.owner),
    )) return;
    // Owner PID death is not independent exact-worker/session termination
    // proof. Keep pending/uncertain cleanup and the replacement fence.
  }

  async probeOwner(owner) {
    if (!isCompleteOwnerIdentity(owner)) return { status: "unknown" };
    return this.inspectProcess(owner.pid);
  }

  ownerLeasePath(brokerId) {
    if (!isSafeOwnerId(brokerId)) return null;
    return path.join(this.ownersRoot, `${brokerId}.json`);
  }

  async readOwnerLease(brokerId) {
    const leasePath = this.ownerLeasePath(brokerId);
    if (!leasePath) return null;
    try {
      const lease = JSON.parse(await readFile(leasePath, "utf8"));
      return isCompleteOwnerIdentity(lease) ? lease : null;
    } catch {
      return null;
    }
  }

  async writeOwnerLease({ released = false } = {}) {
    const leasePath = this.ownerLeasePath(this.brokerId);
    if (!leasePath || !this.startTime) return;
    await writeOwnerRecord(leasePath, `${JSON.stringify({
      schema: "saarius.antigravity-acp.owner.v1",
      ...this.ownerIdentity(),
      heartbeatAt: this.now(),
      released,
    }, null, 2)}\n`);
  }

  // Runs in the background after init, at most once an hour per lane, so a
  // start never waits on it; it never throws (acp-runtime/owner-records.mjs).
  pruneOwnerRecords() {
    if (this.ownerPrune === false) return Promise.resolve(null);
    return pruneOwnerRecordsIfDue({
      ownersRoot: this.ownersRoot,
      referenceRoots: [this.jobsRoot, this.bindingsRoot],
      selfBrokerId: this.brokerId,
      inspectProcess: this.inspectProcess,
      ...this.ownerPrune,
    }).catch(() => null);
  }

  startOwnerHeartbeat() {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      void this.writeOwnerLease().catch(() => undefined);
    }, OWNER_HEARTBEAT_MS);
    this.heartbeatTimer.unref?.();
  }

  async observeJob(jobId) {
    let job = await this.getJob(jobId);
    const active = this.active.get(jobId);
    if (active?.job?.latestEvent) {
      job.latestEvent = active.job.latestEvent;
    }
    if (!isTerminalStatus(job.status) && !this.active.has(jobId)) {
      if (job.cancelRequested) {
        job.status = "cancelled";
        job.handoff = "Antigravity ACP cancelled the active turn.";
        await this.saveAndRecord(job, "cancelled", {
          eventCount: job.eventCount ?? 0,
          toolCallCount: job.toolCallCount ?? 0,
        }).catch(() => {});
      } else {
        await this.recoverOwnedJobIfEligible(job);
      }
      job = await this.getJob(jobId);
    }
    if (needsCleanupFence(job) && !this.active.has(jobId)) {
      await this.recoverCleanupFenceIfEligible(job);
      job = await this.getJob(jobId);
    }
    return job;
  }

  cleanupRecord(job, { status, observed, message, handle, worker, backendSessionDiscard } = {}) {
    return {
      status,
      observed,
      at: this.now(),
      ...cleanupIdentity(job, handle),
      ...(message ? { message } : {}),
      ...(backendSessionDiscard ? { backendSessionDiscard } : {}),
      ...(worker ? { worker } : {}),
    };
  }

  async recordCleanup(job, fields) {
    job.cleanup = this.cleanupRecord(job, fields);
    job.updatedAt = this.now();
    await this.saveJob(job);
    await this.recordEvent(job, `cleanup_${fields.status}`, {
      observed: fields.observed,
      message: fields.message,
      backendSessionDiscard: fields.backendSessionDiscard,
      worker: fields.worker,
      workspace: job.workspace,
      owner: job.owner,
    });
    this.notifyChange(job.jobId);
  }

  async recoverConversation(input) {
    return recoverConversation(this, input, claimConversationBind, atomicWrite);
  }

  async closeRuntimeSession(job, handle) {
    if (isCleanupObservedComplete(job.cleanup)) return;
    if (!handle || !this.ensureRuntime()?.close) {
      await this.recordCleanup(job, {
        status: handle ? "uncertain" : "completed",
        observed: handle ? "runtime_close_unavailable" : "admission_unstarted",
        handle,
      });
      return;
    }
    await this.recordCleanup(job, {
      status: "pending",
      observed: "runtime_close_started",
      handle,
    });
    try {
      await this.ensureRuntime().close({
        handle,
        reason: `job ${job.status} terminal cleanup`,
        discardPersistentState: true,
      });
      await this.recordCleanup(job, {
        status: "completed",
        observed: "runtime_close_returned",
        handle,
      });
    } catch (error) {
      const observedExit = isUnsupportedBackendSessionClose(error)
        ? await this.waitForOwnedWorkerExit(handle?.sessionKey)
        : null;
      if (observedExit) {
        await this.recordCleanup(job, {
          status: "completed",
          observed: "local_worker_terminated_backend_session_discard_unsupported",
          message: "local worker termination observed; backend session discard unsupported",
          backendSessionDiscard: "unsupported",
          worker: publicWorkerIdentity(observedExit),
          handle,
        });
        return;
      }
      await this.recordCleanup(job, {
        status: "uncertain",
        observed: "runtime_close_failed",
        message: safeMessage(error?.message),
        handle,
      });
    }
  }

  async waitForOwnedWorkerExit(sessionKey) {
    if (!sessionKey || !this.processLifecycleTracker) return null;
    const proof = await this.processLifecycleTracker.waitForOwnedExit(sessionKey, {
      timeoutMs: this.workerExitWaitMs,
    });
    if (proof.status !== "exited") return null;
    return proof.exits[0] ?? null;
  }

  async listJobSnapshots() {
    let names;
    try {
      names = await readdir(this.jobsRoot);
    } catch {
      return [];
    }
    const snapshots = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      try {
        snapshots.push(JSON.parse(await readFile(path.join(this.jobsRoot, name), "utf8")));
      } catch {
        // Skip unreadable records; admission still fail-closes on a readable fence.
      }
    }
    return snapshots;
  }

  async findWorkspaceCleanupFence(workspace) {
    const resolved = path.resolve(workspace);
    for (const snapshot of await this.listJobSnapshots()) {
      if (path.resolve(snapshot.workspace ?? "") !== resolved) continue;
      if (!this.active.has(snapshot.jobId)) {
        await this.recoverCleanupFenceIfEligible(snapshot);
      }
      let job;
      try {
        job = await this.getJob(snapshot.jobId);
      } catch {
        continue;
      }
      if (needsCleanupFence(job)) return job;
    }
    return null;
  }

  async assertWorkspaceAdmissible(workspace) {
    const fence = await this.findWorkspaceCleanupFence(workspace);
    if (!fence) return;
    throw new BridgeError(
      "WORKSPACE_CLEANUP_PENDING",
      "A prior job in this workspace still has unresolved terminal cleanup; wait for observed cleanup or owner-controlled recovery before replacing the session.",
      {
        jobId: fence.jobId,
        workspace: fence.workspace,
        owner: fence.owner,
        cleanup: fence.cleanup,
        status: fence.status,
      },
    );
  }

  async close() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    try {
      await this.writeOwnerLease({ released: true });
    } catch {
      // Process identity remains the recovery source of truth.
    }
    for (const [jobId, active] of this.active) {
      try {
        await active.turn?.cancel({ reason: "bridge shutdown" });
      } catch {
        // Best effort. The runtime owns process cleanup.
      }
      this.active.delete(jobId);
    }
    await this.ensureRuntime()?.shutdown?.();
  }

  ensureRuntime() {
    if (this.runtime) return this.runtime;
    const launch = this.resolvedLaunch;
    if (!launch) return undefined;
    const runtimeOptions = {
      stateRoot: this.stateRoot,
      launch,
      geminiHome: this.geminiHome,
      timeoutMs: this.runtimeControlTimeoutMs,
      processEnv: this.processEnv,
      processLifecycle: brokerProcessLifecycle(this),
    };
    this.runtime = this.runtimeFactory
      ? this.runtimeFactory(runtimeOptions)
      : createDefaultRuntime(runtimeOptions);
    return this.runtime;
  }

  async resolveLaunch() {
    const platformId = currentPlatformId();
    const launch = platformLaunch(platformId);
    if (!launch) {
      throw new BridgeError(
        "PLATFORM_UNSUPPORTED",
        `No pinned antigravity-acp ${RUNTIME_PIN.version} launch shape for ${platformId}`,
        { platformId, repair: runtimeRepair(platformId) },
      );
    }
    const basename = path.basename(launch.runtimeCommand);
    let command;
    if (this.runtimeServer) {
      command = path.resolve(this.runtimeServer);
    } else if (this.runtimeDir) {
      command = path.resolve(this.runtimeDir, basename);
    } else {
      command = this.which(basename);
    }
    if (!command) {
      throw new BridgeError(
        "RUNTIME_MISSING",
        `Pinned antigravity-acp ${RUNTIME_PIN.version} runtime ${basename} is not installed`,
        { platformId, repair: runtimeRepair(platformId) },
      );
    }
    try {
      await access(command, constants.X_OK);
    } catch {
      throw new BridgeError(
        "RUNTIME_MISSING",
        `Antigravity ACP runtime is not executable: ${command}`,
        { platformId, repair: runtimeRepair(platformId) },
      );
    }
    const helperName = path.basename(launch.helper);
    let helper;
    if (this.helperPath) {
      helper = path.resolve(this.helperPath);
    } else {
      helper = path.join(path.dirname(command), helperName);
    }
    try {
      await access(helper, constants.X_OK);
    } catch {
      throw new BridgeError(
        "HELPER_MISSING",
        `Pinned helper ${helperName} is missing beside the ${RUNTIME_PIN.version} runtime`,
        { platformId, helper, repair: runtimeRepair(platformId) },
      );
    }
    this.resolvedLaunch = {
      platformId,
      command,
      args: [...launch.runtimeArgs],
      helper,
      archive: launch.archive,
    };
    return this.resolvedLaunch;
  }

  async diagnoseAuth() {
    const forbidden = presentForbiddenEnvNames(this.processEnv);
    const policy = await this.readAuthPolicy(this.geminiHome);
    const diagnosis = {
      mode: AUTH_MODE,
      profileEnv: PROFILE_ENV,
      profilePath: this.geminiHome,
      credentialSource: "runtime_owned",
      settingsPresent: policy.settingsPresent,
      settingsAuthType: policy.authType,
      accountState: "unproven",
      apiKeyPresent: forbidden.some((name) => /API_KEY/i.test(name)),
      cloudCredentialsPresent: forbidden.some((name) => !/API_KEY/i.test(name)),
      forbiddenEnvNames: forbidden,
      alternateAccount: false,
      interactiveLogin: false,
      overageState: policy.overageState,
      ultraAttribution: "unclaimed",
      repair: authRepair(this.geminiHome),
    };
    if (forbidden.length > 0) {
      throw new BridgeError(
        "AUTH_FALLBACK_FORBIDDEN",
        "API-key, Cloud, or alternate-credential environment variables are present; the bridge will not use them.",
        { ...diagnosis, accountState: "blocked" },
      );
    }
    if (policy.authType !== AUTH_MODE) {
      throw new BridgeError(
        "INPUT_REQUIRED",
        `Personal OAuth is not configured at ${settingsPath(this.geminiHome)}; complete runtime-owned sign-in in an interactive ACP client.`,
        { ...diagnosis, accountState: "needs-input" },
      );
    }
    if (policy.overageState !== "never" && policy.overageState !== "disabled") {
      throw new BridgeError(
        "OVERAGE_UNPROVEN",
        "AI-credit overage is not proven disabled/never; the bridge will not start a turn or invent entitlement evidence.",
        { ...diagnosis, accountState: "unproven" },
      );
    }
    return diagnosis;
  }

  async discover({ workspace, model, effort, includeModelIds = false } = {}) {
    await this.init();
    assertEffortUnsupported(effort);
    const targetWorkspace = await requireDirectory(workspace, "workspace", {
      defaultValue: this.defaultWorkspace,
    });
    const platformId = currentPlatformId();
    const permission = describeLivePermissionMode(this.processEnv);
    const diagnosisBase = {
      ready: false,
      route: routeSummary({ platformId, command: null, args: [], helper: null }, model ?? null),
      workspace: targetWorkspace,
      pin: RUNTIME_PIN,
      permission,
      effortPolicy: "unsupported_until_acp_proof",
      ultraAttribution: "unclaimed",
    };
    let launch;
    let auth;
    try {
      launch = await this.resolveLaunch();
      auth = await this.diagnoseAuth();
    } catch (error) {
      const failure = safeError(error, "READINESS_FAILED");
      return {
        ...diagnosisBase,
        route: routeSummary(launch ?? { platformId, command: null, args: [], helper: null }, model ?? null),
        auth: error?.details ?? undefined,
        error: failure,
        setup: {
          runtime: launch ? { present: true, command: launch.command, helper: launch.helper } : { present: false },
          repair: error?.details?.repair ?? runtimeRepair(platformId),
        },
      };
    }
    diagnosisBase.route = routeSummary(launch, model ?? null);
    diagnosisBase.auth = publicAuth(auth);
    const sessionKey = `antigravity-acp-probe:${this.idFactory()}`;
    let handle;
    try {
      const runtime = this.ensureRuntime();
      handle = await runtime.ensureSession({
        sessionKey,
        agent: "antigravity",
        mode: "oneshot",
        cwd: targetWorkspace,
      });
      const models = await this.verifyModel(handle, targetWorkspace, model, {
        requireSelection: !isOmittedAntigravityModel(model),
      });
      return {
        ready: true,
        route: routeSummary(launch, models.selectedModelId ?? model ?? null),
        workspace: targetWorkspace,
        pin: RUNTIME_PIN,
        auth: { ...publicAuth(auth), sessionOpened: true, accountState: "session-opened-unproven-entitlement" },
        permission,
        model: { ...publicModel(models), ...(includeModelIds ? { availableModelIds: models.availableModelIds } : {}) },
        session: publicHandle(handle),
        effortPolicy: "unsupported_until_acp_proof",
        ultraAttribution: "unclaimed",
        note: "Readiness opened and closed an ACP session without sending a model turn. Session success is not Google AI Ultra quota proof.",
      };
    } catch (error) {
      const failure = classifyFailure(error, {});
      return {
        ...diagnosisBase,
        ready: false,
        error: failure.error,
        status: failure.status,
      };
    } finally {
      if (handle) {
        try {
          await this.ensureRuntime().close({
            handle,
            reason: "readiness probe complete",
            discardPersistentState: true,
          });
        } catch {
          // A readiness failure must not hide the primary diagnostic.
        }
        try {
          await this.waitForOwnedWorkerExit(handle.sessionKey);
        } catch {
          // Readiness must stay honest about the probe without hiding diagnostics.
        }
      }
    }
  }

  async verifyModel(handle, workspace, requestedModel, { requireSelection = true } = {}) {
    const runtime = this.ensureRuntime();
    if (typeof runtime.getStatus !== "function") {
      throw new BridgeError("MODEL_SELECTION_UNCONFIRMED", "Runtime did not expose model status");
    }
    let status = await runtime.getStatus({ handle });
    let models = modelSnapshot(status);
    const omitted = isOmittedAntigravityModel(requestedModel);
    if (omitted && !requireSelection && !preferredDefaultAdvertised(models.availableModelIds)) {
      return { ...models, requestedModel: null, selectedModelId: null, workspace };
    }
    const selectedModelId = resolveAntigravityModelChoice(requestedModel, models.availableModelIds);
    if (models.currentModelId !== selectedModelId && typeof runtime.setModel === "function") {
      await runtime.setModel({ handle, model: selectedModelId });
      status = await runtime.getStatus({ handle });
      models = modelSnapshot(status);
    }
    if (models.currentModelId !== selectedModelId) {
      throw new BridgeError(
        "MODEL_SELECTION_UNCONFIRMED",
        `Antigravity ACP did not confirm exact model ${selectedModelId}`,
        {
          requestedModel: omitted ? null : requestedModel,
          preferredDefaultModelId: PREFERRED_DEFAULT_MODEL_ID,
          currentModelId: models.currentModelId,
          availableModelIds: models.availableModelIds,
        },
      );
    }
    return {
      ...models,
      requestedModel: omitted ? null : requestedModel,
      selectedModelId,
      workspace,
    };
  }

  async delegate({ workspace, prompt, model, effort, timeoutMs, hostConversationId, binderId } = {}) {
    await this.init();
    assertEffortUnsupported(effort);
    const targetWorkspace = await requireDirectory(workspace, "workspace");
    const conversation = this.conversationIdentity({ hostConversationId, binderId });
    await this.assertWorkspaceAdmissible(targetWorkspace);
    const taskPrompt = assertBoundedText(prompt, "prompt", MAX_PROMPT_CHARS);
    const requestedModel = isOmittedAntigravityModel(model)
      ? undefined
      : resolveRequestedAntigravityModel(model, [model]);
    const boundedTimeout = timeoutMs === undefined ? this.timeoutMs : parseTimeout(timeoutMs);
    let launch;
    let auth;
    try {
      launch = await this.resolveLaunch();
      auth = await this.diagnoseAuth();
    } catch (error) {
      throw toBridgeError(error);
    }

    const jobId = this.idFactory();
    const sessionKey = `antigravity-acp:${jobId}`;
    const runDir = path.join(this.runsRoot, jobId);
    const runtime = this.ensureRuntime();
    const job = {
      schema: "saarius.antigravity-acp.job.v1",
      jobId,
      status: "admitted",
      createdAt: this.now(),
      updatedAt: this.now(),
      route: routeSummary(launch, null),
      workspace: targetWorkspace,
      timeoutMs: boundedTimeout,
      owner: this.ownerIdentity(),
      admission: {
        state: ADMISSION_STATE_UNSTARTED,
        hostConversationId: conversation.hostConversationId,
        binderId: conversation.binderId,
      },
      request: { promptSha256: hashText(taskPrompt), promptChars: taskPrompt.length },
      // Issue #92: the submission receipt carries the resolved permission
      // policy so a cockpit sees approve-reads before the first write fails.
      permission: describeLivePermissionMode(this.processEnv),
      auth: publicAuth(auth),
      sessionKey,
      runDir,
      proof: {
        state: path.join(runDir, "STATE.md"),
        events: path.join(runDir, "events.jsonl"),
        proof: path.join(runDir, "PROOF.md"),
      },
    };
    await mkdir(runDir, { recursive: true, mode: 0o700 });
    const capture = await beginAcpConversationCapture({
      harness: "antigravity",
      jobId,
      sessionKey,
      prompt: taskPrompt,
      hostConversationId: conversation.hostConversationId,
      root: this.captureRoot,
      now: this.now,
    });
    job.capture = { state: "incomplete", issues: [...capture.issues] };
    let handle;
    try {
      await this.persistAdmission(job, ADMISSION_STATE_UNSTARTED);
      await this.recordEvent(job, "admitted", {
        hostConversationId: conversation.hostConversationId,
        binderId: conversation.binderId,
        workspace: targetWorkspace,
      });
      const binding = await this.bindConversation({
        ...conversation,
        jobId,
        workspace: targetWorkspace,
      });
      job.binding = binding;
      await this.persistAdmission(job, ADMISSION_STATE_BOUND);
      await this.persistAdmission(job, ADMISSION_STATE_STARTING);
      handle = await runtime.ensureSession({
        sessionKey,
        agent: "antigravity",
        mode: "persistent",
        cwd: targetWorkspace,
        sessionOptions: {
          systemPrompt: { append: BRIDGE_SYSTEM_PROMPT },
        },
      });
      const models = await this.verifyModel(handle, targetWorkspace, requestedModel, {
        requireSelection: true,
      });
      job.route = routeSummary(launch, models.selectedModelId);
      job.model = models;
      job.handle = publicHandle(handle);
      await captureJobWorkers(this, job, handle);
      job.status = "submitted";
      await this.persistAdmission(job, ADMISSION_STATE_STARTED);
      await this.recordEvent(job, "submitted", {
        promptSha256: job.request.promptSha256,
        permissionMode: job.permission.permissionMode,
        workspace: targetWorkspace,
        requestedModel,
        hostConversationId: binding.hostConversationId,
        binderId: binding.binderId,
      });
      const promise = Promise.resolve()
        .then(() => this.runJob(job, taskPrompt, requestedModel, { handle, capture }))
        .catch(() => undefined);
      this.active.set(jobId, { promise, handle });
      // ACP session/new has completed here; surface its id for the session viewer.
      return { ...this.publicJob(job), backendSessionId: job.handle?.backendSessionId };
    } catch (error) {
      // Admission cleanup may classify the terminal result or itself fail.
      // Capture must run in either case without masking its original error.
      try {
        await this.releaseAdmission(job, handle, error);
      } finally {
        try {
          const persisted = await this.getJob(job.jobId).catch(() => null);
          const status = isTerminalStatus(persisted?.status) ? persisted.status
            : isTerminalStatus(job.status) ? job.status : "failed";
          job.capture = await capture.finalize(status);
          if (persisted) await this.saveJob({ ...persisted, capture: job.capture }).catch(() => undefined);
        } catch { /* Capture failure must not replace the original admission error. */ }
      }
      throw toBridgeError(error);
    }
  }

  async recordWorkerExited(job, { exitSignal = null, signal = null, exitCode = null, pid = null } = {}) {
    const effectiveSignal = exitSignal ?? signal ?? null;
    if (!job.recordedWorkerExits) job.recordedWorkerExits = new Set();
    const key = `${pid}:${effectiveSignal}:${exitCode}`;
    if (job.recordedWorkerExits.has(key)) return;
    job.recordedWorkerExits.add(key);
    await this.recordEvent(job, "worker_exited", {
      exitSignal: effectiveSignal,
      signal: effectiveSignal,
      ...(exitCode !== null && exitCode !== undefined ? { exitCode } : {}),
      ...(pid ? { pid } : {}),
    });
  }

  async terminateJobProcessGroup(job, { signal = "SIGTERM", graceMs = this.workerExitWaitMs ?? 10_000 } = {}) {
    const pids = new Set();
    if (Array.isArray(job.workers)) {
      for (const w of job.workers) {
        if (Number.isInteger(w.pid) && w.pid > 0) pids.add(w.pid);
      }
    }
    const tracked = this.processLifecycleTracker?.snapshotOwned?.(job.sessionKey)?.started ?? [];
    for (const w of tracked) {
      if (Number.isInteger(w.pid) && w.pid > 0) pids.add(w.pid);
    }
    for (const pid of pids) {
      const result = await terminateProcessGroup(pid, { signal, graceMs });
      if (result.signal) {
        await this.recordWorkerExited(job, {
          exitSignal: result.signal,
          signal: result.signal,
          pid,
        });
      }
    }
  }

  async handleToolCallEvent(job, event, activeToolCalls) {
    const toolCallId = event.toolCallId || `call-${activeToolCalls.size + 1}`;
    const { tool, summary } = summarizeToolCall(event);
    const isFinished = event.status === "completed" || event.status === "failed" || event.status === "error";
    const isNewToolCall = !activeToolCalls.has(toolCallId);

    if (isNewToolCall) {
      const startedAt = Date.now();
      activeToolCalls.set(toolCallId, { tool, summary, startedAt });
      await this.recordEvent(job, "tool_call_started", {
        toolCallId,
        tool,
        summary,
      });
    }

    if (isFinished) {
      const started = activeToolCalls.get(toolCallId);
      const finishedAt = Date.now();
      const durationMs = Math.max(0, finishedAt - (started?.startedAt ?? finishedAt));
      const duration = durationMs / 1000;
      const exitStatus = event.rawOutput?.exitCode !== undefined
        ? event.rawOutput.exitCode
        : (event.status ?? "completed");
      await this.recordEvent(job, "tool_call_finished", {
        toolCallId,
        tool: tool || started?.tool || "tool",
        summary: summary || started?.summary || "",
        duration,
        durationMs,
        exitStatus,
      });
      activeToolCalls.delete(toolCallId);
    }
    return isNewToolCall;
  }

  async finalizeActiveToolCalls(job, activeToolCalls) {
    for (const [id, started] of activeToolCalls) {
      const finishedAt = Date.now();
      const durationMs = Math.max(0, finishedAt - started.startedAt);
      await this.recordEvent(job, "tool_call_finished", {
        toolCallId: id,
        tool: started.tool,
        summary: started.summary,
        duration: durationMs / 1000,
        durationMs,
        exitStatus: job.cancelRequested ? "cancelled" : "interrupted",
      }).catch(() => {});
    }
    activeToolCalls.clear();
  }

  async runJob(job, taskPrompt, requestedModel, prepared = {}) {
    let handle = prepared.handle;
    const capture = prepared.capture;
    let turn;
    const interaction = { permissionDenied: false, elicitation: false, question: false };
    let finalText = "";
    let eventCount = 0;
    let toolCallCount = 0;
    try {
      job.status = "running";
      job.startedAt = this.now();
      await this.saveAndRecord(job, "running", { workspace: job.workspace });
      const runtime = this.ensureRuntime();
      if (!handle) {
        await this.persistAdmission(job, ADMISSION_STATE_STARTING);
        handle = await runtime.ensureSession({
          sessionKey: job.sessionKey,
          agent: "antigravity",
          mode: "persistent",
          cwd: job.workspace,
          sessionOptions: {
            systemPrompt: { append: BRIDGE_SYSTEM_PROMPT },
          },
        });
        job.handle = publicHandle(handle);
        await captureJobWorkers(this, job, handle);
        const model = await this.verifyModel(handle, job.workspace, requestedModel, {
          requireSelection: true,
        });
        job.model = model;
        job.route = { ...job.route, model: model.selectedModelId };
      }
      if (capture) capture.backendSessionId = handle?.backendSessionId ?? null;
      await this.saveJob(job);
      await this.recordEvent(job, "model_confirmed", {
        currentModelId: job.model.currentModelId,
        availableModelCount: job.model.availableModelIds.length,
      });

      turn = runtime.startTurn({
        handle,
        text: taskPrompt,
        mode: "prompt",
        requestId: job.jobId,
        timeoutMs: job.timeoutMs,
        onPermissionRequest: async (request) => {
          const decision = livePermissionDecision(request, { isInteractionQuestion });
          if (decision.outcome === "cancel") {
            interaction.question = true;
            return { outcome: "cancel" };
          }
          // Returning undefined lets the pinned runtime apply its configured
          // approve-reads/approve-all policy for ordinary permissions.
          return undefined;
        },
        onElicitation: async () => {
          interaction.elicitation = true;
          return { action: "cancel" };
        },
      });
      this.active.set(job.jobId, { promise: this.active.get(job.jobId)?.promise, handle, turn, job });
      await turn.promptStarted;
      await this.recordEvent(job, "prompt_started", { requestId: job.jobId });

      const activeToolCalls = new Map();
      const eventsPromise = this.consumeEvents(turn.events, async (event) => {
        eventCount += 1;
        if (event?.type === "tool_call") {
          // Start and completion arrive as separate lifecycle updates for the
          // same toolCallId; count each tool call once, when first seen.
          if (await this.handleToolCallEvent(job, event, activeToolCalls)) toolCallCount += 1;
        }
        for (const observer of this.eventObservers) {
          try {
            observer(job.jobId, event);
          } catch {
            // observers are best effort and read-only
          }
        }
        if (event?.type === "text_delta" && !["thought", "tool", "error", "auth"].includes(event.stream)) {
          capture?.appendResponse(String(event.text ?? ""));
          finalText = `${finalText}${String(event.text ?? "")}`.slice(-12_000);
        }
        if (event?.type === "status") {
          job.lastEventTag = event.tag;
        }
      });
      let result;
      try {
        result = await turn.result.catch((err) => {
          if (job.cancelRequested) return { status: "cancelled", stopReason: job.cancelReason ?? "cancelled" };
          throw err;
        });
      } finally {
        // Finalize started tool calls on every path: a rejected turn must not
        // leave tool_call_started records permanently unclosed.
        await eventsPromise.catch(() => {});
        if (!job.cancelRequested) {
          const persisted = await this.getJob(job.jobId).catch(() => null);
          if (persisted?.cancelRequested) {
            job.cancelRequested = true;
            job.cancelReason = persisted.cancelReason;
          }
        }
        await this.finalizeActiveToolCalls(job, activeToolCalls);
      }
      job.eventCount = eventCount;
      job.toolCallCount = toolCallCount;
      job.updatedAt = this.now();
      if (job.cancelRequested || result?.status === "cancelled") {
        job.status = "cancelled";
        job.handoff = "Antigravity ACP cancelled the active turn.";
        await this.saveAndRecord(job, "cancelled", { eventCount, toolCallCount });
      } else if (interaction.question) {
        job.status = "needs-input";
        job.error = {
          code: "INPUT_REQUIRED",
          message: "Antigravity ACP asked a fixed-choice interaction question; the bridge cancelled it and will not auto-answer.",
        };
        job.question = { state: "cancelled", humanRequired: true, outcome: "cancelled" };
        await this.saveAndRecord(job, "needs-input", { eventCount, toolCallCount, question: "cancelled" });
      } else if (interaction.permissionDenied) {
        const failure = classifyFailure(
          permissionPromptUnavailableError("live MCP does not grant one-path allow_once"),
          interaction,
        );
        job.status = failure.status;
        job.error = failure.error;
        await this.saveAndRecord(job, failure.status, { eventCount, toolCallCount });
      } else if (interaction.elicitation) {
        job.status = "needs-input";
        job.error = {
          code: "INPUT_REQUIRED",
          message: "Antigravity ACP required an elicitation; the bridge cancelled it and will not auto-approve.",
        };
        await this.saveAndRecord(job, "needs-input", { eventCount, toolCallCount });
      } else if (result?.status === "completed") {
        job.status = "completed";
        job.handoff = compactHandoff(finalText);
        job.stopReason = safeMessage(result.stopReason ?? "completed", 120);
        await this.saveAndRecord(job, "completed", {
          stopReason: job.stopReason,
          eventCount,
          toolCallCount,
        });
      } else {
        const failure = classifyFailure(
          new BridgeError(
            result?.error?.code ?? "ACP_TURN_FAILED",
            result?.error?.message ?? "Antigravity ACP turn failed",
          ),
          interaction,
        );
        job.status = failure.status;
        job.error = failure.error;
        if (failure.question) job.question = failure.question;
        await this.saveAndRecord(job, failure.status, { eventCount, toolCallCount });
      }
    } catch (error) {
      if (!job.cancelRequested) {
        const persisted = await this.getJob(job.jobId).catch(() => null);
        if (persisted?.cancelRequested) {
          job.cancelRequested = true;
          job.cancelReason = persisted.cancelReason;
        }
      }
      if (job.cancelRequested) {
        job.status = "cancelled";
        job.handoff = "Antigravity ACP cancelled the active turn.";
        await this.saveAndRecord(job, "cancelled", { eventCount, toolCallCount });
      } else {
        const failure = classifyFailure(error, interaction);
        if (failure.error?.code === "TIMEOUT") {
          await this.terminateJobProcessGroup(job).catch(() => {});
        }
        job.status = failure.status;
        job.error = failure.error;
        if (failure.question) job.question = failure.question;
        job.updatedAt = this.now();
        await this.saveAndRecord(job, failure.status, { eventCount, toolCallCount });
      }
    } finally {
      if (job.cancelRequested && !isTerminalStatus(job.status)) {
        job.status = "cancelled";
        job.handoff = "Antigravity ACP cancelled the active turn.";
        await this.saveAndRecord(job, "cancelled", { eventCount, toolCallCount });
      }
      if (capture && isTerminalStatus(job.status)) {
        job.capture = await capture.finalize(job.status);
        await this.saveJob(job).catch(() => undefined);
      }
      if (handle && isTerminalStatus(job.status)) await this.closeRuntimeSession(job, handle);
      this.notifyChange(job.jobId);
      if (isTerminalStatus(job.status)) this.active.delete(job.jobId);
    }
    return this.publicJob(job);
  }

  addEventObserver(observer) {
    this.eventObservers.add(observer);
    return () => this.eventObservers.delete(observer);
  }

  async consumeEvents(events, onEvent) {
    try {
      for await (const event of events) await onEvent(event);
    } catch (error) {
      throw new BridgeError("ACP_EVENT_STREAM_FAILED", safeMessage(error?.message));
    }
  }

  async getJob(jobId) {
    assertJobId(jobId);
    try {
      const raw = await readFile(path.join(this.jobsRoot, `${jobId}.json`), "utf8");
      return JSON.parse(raw);
    } catch (error) {
      if (error?.code === "ENOENT") throw new BridgeError("JOB_NOT_FOUND", `Unknown job ${jobId}`);
      throw new BridgeError("JOB_STATE_INVALID", "Job state could not be read");
    }
  }

  publicWaitResult(job, boundedWait = 0) {
    const taskComplete = isTerminalStatus(job.status);
    const cleanupReady = isCleanupReady(job);
    return {
      ...this.publicJob(job),
      taskComplete,
      cleanupReady,
      complete: taskComplete && cleanupReady,
      waitExpired: boundedWait > 0 && !(taskComplete && cleanupReady),
    };
  }

  async status({ jobId, waitMs } = {}) {
    const boundedWait = parseWait(waitMs, 10_000);
    let job = await this.observeJob(jobId);
    if (boundedWait > 0 && !isCanonicalComplete(job)) {
      await this.waitForChange(jobId, boundedWait);
      job = await this.observeJob(jobId);
    }
    return this.publicWaitResult(job, boundedWait);
  }

  async result({ jobId, waitMs } = {}) {
    const boundedWait = parseWait(waitMs, 300_000);
    let job = await this.observeJob(jobId);
    if (boundedWait > 0 && !isCanonicalComplete(job)) {
      await this.waitForTerminal(jobId, boundedWait);
      job = await this.observeJob(jobId);
    }
    return this.publicWaitResult(job, boundedWait);
  }

  async steer({ jobId, message } = {}) {
    assertBoundedText(message, "message", MAX_STEER_CHARS);
    const job = await this.observeJob(jobId);
    if (job.status !== "running") {
      throw new BridgeError("JOB_NOT_RUNNING", `Job ${jobId} is ${job.status}; steering is unavailable`);
    }
    const active = this.active.get(jobId);
    if (!active?.handle || !active.turn) {
      throw new BridgeError(
        "JOB_NOT_ACTIVE",
        "The bridge has no active ACP turn for this job; resubmit explicitly instead of replacing the session",
      );
    }
    throw new BridgeError(
      "STEERING_UNSUPPORTED",
      "Active-turn steering is unproved for Antigravity ACP. Wait for the job's terminal result, then explicitly delegate a bounded follow-up.",
    );
  }

  async cancel({ jobId, reason } = {}) {
    const job = await this.observeJob(jobId);
    if (isTerminalStatus(job.status)) return { ...this.publicJob(job), cancellationRequested: false };
    const active = this.active.get(jobId);
    if (!active?.handle || !active.turn) {
      throw new BridgeError(
        "JOB_NOT_ACTIVE",
        "The bridge has no active ACP turn for this job; cancellation is fail-closed",
      );
    }
    const safeReason = reason ? safeMessage(reason, 200) : "cancelled by parent agent";
    job.cancelRequested = true;
    job.cancelReason = safeReason;
    if (active.job) {
      active.job.cancelRequested = true;
      active.job.cancelReason = safeReason;
    }
    await this.saveAndRecord(job, "cancel_requested", { reason: safeReason });
    const turnCancelPromise = active.turn.cancel({ reason: safeReason }).catch(() => {});
    const killPromise = this.terminateJobProcessGroup(job, { graceMs: this.workerExitWaitMs }).catch(() => {});

    Promise.allSettled([turnCancelPromise, killPromise]).then(async () => {
      const current = await this.getJob(jobId).catch(() => null);
      if (current && !isTerminalStatus(current.status)) {
        current.status = "cancelled";
        current.cancelRequested = true;
        current.cancelReason = safeReason;
        current.handoff = "Antigravity ACP cancelled the active turn.";
        await this.saveAndRecord(current, "cancelled", {
          eventCount: current.eventCount ?? 0,
          toolCallCount: current.toolCallCount ?? 0,
        }).catch(() => {});
      }
    });

    return {
      jobId,
      status: "cancellation-requested",
      route: job.route,
      model: job.model?.selectedModelId ?? job.model?.currentModelId ?? job.route.model,
    };
  }

  // Serialize every write to a job's JSON file. Without this, recordEvent's
  // latestEvent read-modify-write can interleave with a terminal saveJob and
  // resurrect stale running state over cancellation/completion fields.
  enqueueJobWrite(jobId, write) {
    const previous = this.jobWriteQueues.get(jobId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(write);
    const tracked = next.catch(() => {});
    this.jobWriteQueues.set(jobId, tracked);
    tracked.then(() => {
      if (this.jobWriteQueues.get(jobId) === tracked) this.jobWriteQueues.delete(jobId);
    });
    return next;
  }

  async saveJob(job) {
    if (job.owner?.brokerId === this.brokerId) await captureJobWorkers(this, job, job.handle);
    if (containsBodyKeys(job)) {
      throw new BridgeError("BODY_PERSISTENCE_FORBIDDEN", "Job state must not retain raw prompt, output, or question bodies");
    }
    job.updatedAt = job.updatedAt ?? this.now();
    await this.enqueueJobWrite(job.jobId, async () => {
      await atomicWrite(path.join(this.jobsRoot, `${job.jobId}.json`), `${JSON.stringify(job, null, 2)}\n`);
      await this.writeState(job);
    });
  }

  async saveAndRecord(job, status, details = {}) {
    job.status = status;
    job.updatedAt = this.now();
    await this.saveJob(job);
    await this.recordEvent(job, status, details);
    this.notifyChange(job.jobId);
  }

  async recordEvent(job, event, details = {}) {
    const entry = {
      timestamp: this.now(),
      event,
      jobId: job.jobId,
      details: redactObject(details),
    };
    job.latestEvent = {
      event,
      timestamp: entry.timestamp,
      at: entry.timestamp,
      ...entry.details,
    };
    await appendFile(job.proof.events, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
    await writeFile(path.join(job.runDir, "heartbeat"), `${entry.timestamp}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      await this.enqueueJobWrite(job.jobId, async () => {
        const jobPath = path.join(this.jobsRoot, `${job.jobId}.json`);
        const existingRaw = await readFile(jobPath, "utf8").catch(() => null);
        if (existingRaw) {
          const parsed = JSON.parse(existingRaw);
          parsed.latestEvent = job.latestEvent;
          parsed.updatedAt = entry.timestamp;
          await atomicWrite(jobPath, `${JSON.stringify(parsed, null, 2)}\n`);
        }
      });
    } catch {}
    if (isTerminalStatus(job.status)) await this.writeProof(job);
    for (const observer of this.eventObservers) {
      try {
        observer(job.jobId, { type: "job_event", ...entry });
      } catch {}
    }
  }

  async writeState(job) {
    const lines = [
      `# Antigravity ACP job ${job.jobId}`,
      "",
      `Status: ${job.status}`,
      `Workspace: ${job.workspace}`,
      `Runtime: antigravity-acp ${RUNTIME_PIN.version}`,
      `Requested model: ${job.route.model ?? "unselected"}`,
      `Owner: ${job.owner?.brokerId ?? "unknown"}`,
      `Cleanup: ${job.cleanup?.status ?? "pending"}`,
      `Updated: ${job.updatedAt}`,
      "",
      "The request body is intentionally not persisted; only its SHA-256 and character count are recorded.",
    ];
    await atomicWrite(job.proof.state, `${lines.join("\n")}\n`);
  }

  async writeProof(job) {
    const lines = [
      `# Antigravity ACP job ${job.jobId}`,
      "",
      `Outcome: ${job.status}`,
      `Workspace: ${job.workspace}`,
      `Runtime: ${job.route.executable ?? "unresolved"}`,
      `Model: ${job.model?.selectedModelId ?? job.model?.currentModelId ?? job.route.model}`,
      `Prompt SHA-256: ${job.request.promptSha256}`,
      `Events observed: ${job.eventCount ?? 0}`,
      `Tool calls observed: ${job.toolCallCount ?? 0}`,
      `Cleanup: ${job.cleanup?.status ?? "unrecorded"}`,
      "",
      "## Bounded handoff",
      "",
      job.handoff ?? job.error?.message ?? "No handoff was produced.",
    ];
    await atomicWrite(job.proof.proof, `${lines.join("\n")}\n`);
  }

  publicJob(job) {
    const result = {
      ...lifecycleReceipt(job, { terminal: isTerminalStatus(job.status), cleanupReady: isCleanupReady(job), active: this.active.has(job.jobId) }),
      jobId: job.jobId,
      status: job.status,
      route: job.route,
      workspace: job.workspace,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      startedAt: job.startedAt,
      timeoutMs: job.timeoutMs,
      model: job.model?.selectedModelId ?? job.model?.currentModelId ?? job.route.model,
      binding: job.binding,
      cleanup: job.cleanup,
      proof: job.proof,
    };
    if (job.status === "completed" || job.status === "cancelled") result.handoff = job.handoff;
    if (job.permission) result.permission = job.permission;
    if (job.error) result.error = job.error;
    if (job.stopReason) result.stopReason = job.stopReason;
    if (job.cancelRequested) result.cancelRequested = true;
    if (job.question) result.question = job.question;
    if (job.capture) result.capture = job.capture;
    if (job.latestEvent) {
      result.latestEvent = job.latestEvent;
      const at = job.latestEvent.timestamp ?? job.latestEvent.at;
      const atMs = at ? new Date(at).getTime() : null;
      if (atMs && Number.isFinite(atMs)) {
        const ageMs = Math.max(0, new Date(this.now()).getTime() - atMs);
        result.latestEventAgeMs = ageMs;
        result.latestEventAge = formatAge(ageMs);
      }
    }
    return result;
  }

  async waitForChange(jobId, waitMs) {
    const current = this.changeWaiters.get(jobId) ?? new Set();
    this.changeWaiters.set(jobId, current);
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        current.delete(notify);
        resolve();
      }, waitMs);
      const notify = () => {
        clearTimeout(timer);
        current.delete(notify);
        resolve();
      };
      current.add(notify);
    });
    if (current.size === 0) this.changeWaiters.delete(jobId);
  }

  async waitForTerminal(jobId, waitMs) {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      const job = await this.observeJob(jobId);
      if (isCanonicalComplete(job)) return;
      if (isTerminalStatus(job.status) && job.cleanup?.status === "uncertain") return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      await this.waitForChange(
        jobId,
        this.active.has(jobId) ? remaining : Math.min(remaining, OWNER_OBSERVE_WAIT_SLICE_MS),
      );
    }
  }

  notifyChange(jobId) {
    for (const resolve of this.changeWaiters.get(jobId) ?? []) resolve();
  }
}

function publicAuth(auth) {
  if (!auth) return undefined;
  return {
    mode: auth.mode,
    profileEnv: auth.profileEnv,
    credentialSource: auth.credentialSource,
    accountState: auth.accountState,
    settingsAuthType: auth.settingsAuthType,
    overageState: auth.overageState,
    apiKeyPresent: auth.apiKeyPresent,
    cloudCredentialsPresent: auth.cloudCredentialsPresent,
    alternateAccount: false,
    interactiveLogin: false,
    ultraAttribution: "unclaimed",
  };
}

function compactHandoff(value) {
  const safe = redactSensitive(value).trim();
  if (!safe) return "Antigravity ACP completed without a textual handoff.";
  return safe.length > 2_400 ? `…${safe.slice(-2_399)}` : safe;
}

function redactObject(value) {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return safeMessage(value, 500);
  if (Array.isArray(value)) return value.slice(0, 20).map(redactObject);
  if (typeof value !== "object") return value;
  const output = {};
  for (const [key, nested] of Object.entries(value).slice(0, 30)) {
    if (BODY_KEYS.includes(key) || /token|secret|password|credential|authorization|private/i.test(key)) {
      output[key] = "[redacted]";
    } else {
      output[key] = redactObject(nested);
    }
  }
  return output;
}
