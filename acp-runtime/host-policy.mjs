import { compareProcessStartTimes } from "./process-identity.mjs";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export const LIVE_PERMISSION_MODE = "approve-reads";
export const BREAK_GLASS_PERMISSION_MODE = "approve-all";
export const LIVE_NON_INTERACTIVE_PERMISSIONS = "fail";
export const PERMISSION_MODE_ENV = "SAARIUS_ACP_PERMISSION_MODE";
// Set by the launcher next to PERMISSION_MODE_ENV when the value came from the
// machine owner's file (acp-runtime/owner-config.mjs), not from the harness.
export const PERMISSION_SOURCE_ENV = "SAARIUS_ACP_PERMISSION_SOURCE";
export const OWNER_FILE_PERMISSION_SOURCE = "owner-file";
export const HOST_CONVERSATION_ENV = "SAARIUS_ACP_HOST_CONVERSATION_ID";
export const BINDER_ENV = "SAARIUS_ACP_BINDER_ID";
export const MAX_WORKERS_PER_CONVERSATION_ENV = "SAARIUS_ACP_MAX_WORKERS_PER_CONVERSATION";
export const DEFAULT_MAX_WORKERS_PER_CONVERSATION = 4;
export const MAX_WORKERS_PER_CONVERSATION_CEILING = 16;
export const SYSTEM_BINDER_ID = "system";
export const CONVERSATION_BIND_SCHEMA = "saarius.acp.conversation-bind.v1";
export const WORKSPACE_SCOPED_MULTI_ACTIVE_JOB_ID = "workspace-scoped-multi-active";
export const ADMISSION_STATE_UNSTARTED = "unstarted";
export const ADMISSION_STATE_BOUND = "bound";
export const ADMISSION_STATE_STARTING = "starting";
export const ADMISSION_STATE_STARTED = "started";
export const ADMISSION_STATE_RELEASED = "released";
export const IDENTITY_MAX_CHARS = 120;
export const IDENTITY_PATTERN = /^[0-9A-Za-z_.:@-]+$/;

export class HostPolicyError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "HostPolicyError";
    this.code = code;
    this.details = details;
  }
}

function firstNonEmpty(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

export function normalizeHostIdentity(value, field, code) {
  if (typeof value !== "string" || !value.trim()) {
    throw new HostPolicyError(code, `${field} is required`);
  }
  const normalized = value.trim();
  if (normalized.length > IDENTITY_MAX_CHARS || !IDENTITY_PATTERN.test(normalized)) {
    throw new HostPolicyError(code, `${field} must be a safe ${IDENTITY_MAX_CHARS}-character identity`);
  }
  if (normalized.includes("..")) {
    throw new HostPolicyError(code, `${field} must not contain path traversal`);
  }
  return normalized;
}

export function resolveLivePermissionMode(env = process.env) {
  const raw = firstNonEmpty(env?.[PERMISSION_MODE_ENV]);
  if (raw === BREAK_GLASS_PERMISSION_MODE) {
    return {
      permissionMode: BREAK_GLASS_PERMISSION_MODE,
      nonInteractivePermissions: LIVE_NON_INTERACTIVE_PERMISSIONS,
      breakGlass: true,
    };
  }
  if (raw && raw !== LIVE_PERMISSION_MODE) {
    throw new HostPolicyError(
      "INVALID_PERMISSION_MODE",
      `${PERMISSION_MODE_ENV} accepts ${LIVE_PERMISSION_MODE} or explicit break-glass ${BREAK_GLASS_PERMISSION_MODE}`,
      { value: raw },
    );
  }
  return {
    permissionMode: LIVE_PERMISSION_MODE,
    nonInteractivePermissions: LIVE_NON_INTERACTIVE_PERMISSIONS,
    breakGlass: false,
  };
}

// Readiness- and receipt-facing view of the live permission policy. Never
// throws: an invalid SAARIUS_ACP_PERMISSION_MODE is reported, not hidden, and
// approve-reads stays green because it is the designed default. `source`
// names the env variable when the host delivered a value, is "owner-file"
// when the launcher applied the machine owner's default (perm-001), and is
// "default" when the bridge fell back to approve-reads on its own (issue #92).
export const DEFAULT_PERMISSION_SOURCE = "default";

export function describeLivePermissionMode(env = process.env) {
  const source = !firstNonEmpty(env?.[PERMISSION_MODE_ENV])
    ? DEFAULT_PERMISSION_SOURCE
    : env?.[PERMISSION_SOURCE_ENV] === OWNER_FILE_PERMISSION_SOURCE ? OWNER_FILE_PERMISSION_SOURCE : PERMISSION_MODE_ENV;
  const capabilities = {
    supportedModes: [LIVE_PERMISSION_MODE, BREAK_GLASS_PERMISSION_MODE],
    configuration: {
      environmentVariable: PERMISSION_MODE_ENV,
      scope: "server-process",
      perJobOverride: false,
      restartRequired: true,
    },
  };
  try {
    const resolved = resolveLivePermissionMode(env);
    const description = {
      permissionMode: resolved.permissionMode,
      nonInteractivePermissions: resolved.nonInteractivePermissions,
      breakGlass: resolved.breakGlass,
      source,
      ...capabilities,
      toolApproval: { read: true, write: resolved.breakGlass, exec: resolved.breakGlass },
    };
    if (!resolved.breakGlass) {
      description.warning =
        `${PERMISSION_MODE_ENV} resolved to ${LIVE_PERMISSION_MODE}: the first write or exec that would prompt fails with PERMISSION_PROMPT_UNAVAILABLE. ` +
        `Set ${PERMISSION_MODE_ENV}=${BREAK_GLASS_PERMISSION_MODE} in the host MCP environment, or write ${BREAK_GLASS_PERMISSION_MODE} to the machine owner's ~/.config/ai-shed/permission-mode, as an explicit break-glass before delegating an implementation slice.`;
    }
    return description;
  } catch (error) {
    return {
      permissionMode: null,
      nonInteractivePermissions: LIVE_NON_INTERACTIVE_PERMISSIONS,
      breakGlass: false,
      source,
      ...capabilities,
      toolApproval: { read: false, write: false, exec: false },
      error: {
        code: error?.code ?? "INVALID_PERMISSION_MODE",
        message: error?.message ?? String(error),
      },
    };
  }
}

export function resolveHostConversationId(explicit, env = process.env, fallback) {
  const requested = firstNonEmpty(explicit);
  const configured = firstNonEmpty(env?.[HOST_CONVERSATION_ENV], fallback);
  if (requested && configured) {
    const requestedId = normalizeHostIdentity(requested, "hostConversationId", "INVALID_HOST_CONVERSATION");
    const configuredId = normalizeHostIdentity(configured, "hostConversationId", "INVALID_HOST_CONVERSATION");
    if (requestedId !== configuredId) {
      throw new HostPolicyError(
        "HOST_CONVERSATION_NOT_HOST_CONTROLLED",
        "The request hostConversationId must match the host-controlled conversation identity",
        { hostConversationId: requestedId, hostConfiguredConversationId: configuredId },
      );
    }
    return configuredId;
  }
  const value = requested ?? configured;
  if (!value) {
    throw new HostPolicyError(
      "HOST_CONVERSATION_REQUIRED",
      "Live ACP delegate requires one parent conversation id (hostConversationId or SAARIUS_ACP_HOST_CONVERSATION_ID)",
    );
  }
  return normalizeHostIdentity(value, "hostConversationId", "INVALID_HOST_CONVERSATION");
}

export function resolveBinderId(explicit, env = process.env, fallback) {
  const hostValue = firstNonEmpty(env?.[BINDER_ENV], fallback, env?.USER, "local");
  const hostBinderId = normalizeHostIdentity(hostValue, "binderId", "INVALID_BINDER");
  const requested = firstNonEmpty(explicit);
  if (requested) {
    const requestedBinderId = normalizeHostIdentity(requested, "binderId", "INVALID_BINDER");
    if (requestedBinderId !== hostBinderId) {
      throw new HostPolicyError(
        "BINDER_ID_NOT_HOST_CONTROLLED",
        "The request binderId must match the host-controlled binder identity",
        { binderId: requestedBinderId, hostBinderId },
      );
    }
  }
  return hostBinderId;
}

export function resolveConversationIdentity(input = {}, env = process.env, defaults = {}) {
  return {
    hostConversationId: resolveHostConversationId(
      input.hostConversationId,
      env,
      defaults.defaultHostConversationId,
    ),
    binderId: resolveBinderId(input.binderId, env, defaults.defaultBinderId),
  };
}

export function canRebindConversation(existing, binderId) {
  if (!existing) return { ok: true, reason: "unbound" };
  if (existing.binderId === binderId) {
    return { ok: true, reason: "owner" };
  }
  return {
    ok: false,
    reason: "foreign_binder",
    boundBy: existing.binderId,
  };
}

export function assertRebindAllowed(existing, binderId) {
  const decision = canRebindConversation(existing, binderId);
  if (decision.ok) return decision;
  throw new HostPolicyError(
    "CONVERSATION_REBIND_FORBIDDEN",
    `Only ${existing.binderId} can rebind this conversation.`,
    {
      hostConversationId: existing.hostConversationId,
      boundBy: existing.binderId,
      binderId,
    },
  );
}

export function resolveMaxWorkersPerConversation(env = process.env, explicit) {
  if (explicit !== undefined && explicit !== null) {
    if (
      !Number.isInteger(explicit) ||
      explicit < 1 ||
      explicit > MAX_WORKERS_PER_CONVERSATION_CEILING
    ) {
      throw new HostPolicyError(
        "INVALID_CONVERSATION_CONCURRENCY_LIMIT",
        `${MAX_WORKERS_PER_CONVERSATION_ENV} must be an integer between 1 and ${MAX_WORKERS_PER_CONVERSATION_CEILING}`,
        { value: explicit, min: 1, max: MAX_WORKERS_PER_CONVERSATION_CEILING },
      );
    }
    return explicit;
  }
  const raw = firstNonEmpty(env?.[MAX_WORKERS_PER_CONVERSATION_ENV]);
  if (!raw) return DEFAULT_MAX_WORKERS_PER_CONVERSATION;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new HostPolicyError(
      "INVALID_CONVERSATION_CONCURRENCY_LIMIT",
      `${MAX_WORKERS_PER_CONVERSATION_ENV} must be a positive integer between 1 and ${MAX_WORKERS_PER_CONVERSATION_CEILING}`,
      { value: raw, min: 1, max: MAX_WORKERS_PER_CONVERSATION_CEILING },
    );
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_WORKERS_PER_CONVERSATION_CEILING) {
    throw new HostPolicyError(
      "INVALID_CONVERSATION_CONCURRENCY_LIMIT",
      `${MAX_WORKERS_PER_CONVERSATION_ENV} must be an integer between 1 and ${MAX_WORKERS_PER_CONVERSATION_CEILING}`,
      { value: raw, min: 1, max: MAX_WORKERS_PER_CONVERSATION_CEILING },
    );
  }
  return parsed;
}

function sha256Hex(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function validateWorkspaceInput(workspace) {
  if (
    typeof workspace !== "string" ||
    workspace.length === 0 ||
    workspace.includes("\u0000") ||
    !path.isAbsolute(workspace)
  ) {
    throw new HostPolicyError("INVALID_WORKSPACE", "workspace must be an absolute directory path");
  }
  return path.resolve(workspace);
}

export function canonicalizeWorkspacePathSync(workspace) {
  const resolved = validateWorkspaceInput(workspace);
  try {
    return realpathSync(resolved);
  } catch (error) {
    if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") {
      return resolved;
    }
  }
  const tail = [];
  let current = resolved;
  while (true) {
    const parent = path.dirname(current);
    if (parent === current) break;
    tail.unshift(path.basename(current));
    current = parent;
    try {
      return path.join(realpathSync(current), ...tail);
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") {
        return resolved;
      }
    }
  }
  return resolved;
}

export async function canonicalizeWorkspacePath(workspace) {
  const resolved = validateWorkspaceInput(workspace);
  try {
    return await realpath(resolved);
  } catch (error) {
    if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") {
      return resolved;
    }
  }
  const tail = [];
  let current = resolved;
  while (true) {
    const parent = path.dirname(current);
    if (parent === current) break;
    tail.unshift(path.basename(current));
    current = parent;
    try {
      return path.join(await realpath(current), ...tail);
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") {
        return resolved;
      }
    }
  }
  return resolved;
}

async function safeCanonicalizeWorkspace(workspace) {
  if (typeof workspace !== "string" || workspace.length === 0) return null;
  try {
    return await canonicalizeWorkspacePath(workspace);
  } catch {
    return null;
  }
}

function isWorkspaceScopedFence(record) {
  return Boolean(record && record.workspaceScopedFence === true);
}

export function sameWorkspacePath(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  if (left === right) return true;
  try {
    return canonicalizeWorkspacePathSync(left) === canonicalizeWorkspacePathSync(right);
  } catch {
    return false;
  }
}

export function conversationBindKey(conversationId, workspace) {
  const canonicalWorkspace = canonicalizeWorkspacePathSync(workspace);
  return `${sha256Hex(conversationId)}--${sha256Hex(canonicalWorkspace)}`;
}

export function conversationBindFilename(conversationId, workspace) {
  if (workspace === undefined || workspace === null) {
    return `${sha256Hex(conversationId)}.json`;
  }
  return `${conversationBindKey(conversationId, workspace)}.json`;
}

export function conversationBindPath(bindingsRoot, conversationId, workspace) {
  return path.join(bindingsRoot, conversationBindFilename(conversationId, workspace));
}

export function conversationLockPath(bindingsRoot, conversationId) {
  return `${conversationBindPath(bindingsRoot, conversationId)}.lock`;
}

async function readConversationBindFile(filePath, expectedConversationId) {
  try {
    const raw = JSON.parse(await readFile(filePath, "utf8"));
    if (raw?.schema !== CONVERSATION_BIND_SCHEMA) return null;
    if (expectedConversationId && raw.hostConversationId !== expectedConversationId) {
      throw new HostPolicyError("CONVERSATION_BIND_INVALID", "conversation bind could not be read");
    }
    return raw;
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    if (error instanceof HostPolicyError) throw error;
    throw new HostPolicyError("CONVERSATION_BIND_INVALID", "conversation bind could not be read");
  }
}

export async function loadConversationBind(bindingsRoot, conversationId, workspace) {
  if (workspace === undefined || workspace === null) {
    return readConversationBindFile(conversationBindPath(bindingsRoot, conversationId), conversationId);
  }
  const canonicalWorkspace = await canonicalizeWorkspacePath(workspace);
  const scopedPath = path.join(
    bindingsRoot,
    `${sha256Hex(conversationId)}--${sha256Hex(canonicalWorkspace)}.json`,
  );
  const scoped = await readConversationBindFile(scopedPath, conversationId);
  if (scoped) return scoped;
  const legacy = await readConversationBindFile(conversationBindPath(bindingsRoot, conversationId), conversationId);
  if (!legacy || isWorkspaceScopedFence(legacy)) return null;
  const legacyCanonical = await safeCanonicalizeWorkspace(legacy.canonicalWorkspace ?? legacy.workspace);
  return legacyCanonical === canonicalWorkspace ? legacy : null;
}

const SCOPED_BIND_PATTERN = /^[0-9a-f]{64}--[0-9a-f]{64}\.json$/;

async function readConversationBindingsState(bindingsRoot, conversationId) {
  const convHash = sha256Hex(conversationId);
  const legacyName = `${convHash}.json`;
  const scopedPrefix = `${convHash}--`;
  let names;
  try {
    names = await readdir(bindingsRoot);
  } catch (error) {
    if (error?.code === "ENOENT") return { bindings: [], fence: null };
    throw error;
  }
  const candidates = [];
  for (const name of names) {
    if (name === legacyName) {
      candidates.push({ kind: "legacy", filePath: path.join(bindingsRoot, name) });
    } else if (name.startsWith(scopedPrefix) && SCOPED_BIND_PATTERN.test(name)) {
      candidates.push({ kind: "workspace", filePath: path.join(bindingsRoot, name) });
    }
  }
  candidates.sort((left, right) => left.filePath.localeCompare(right.filePath));
  const bindings = [];
  let fence = null;
  for (const candidate of candidates) {
    const record = await readConversationBindFile(candidate.filePath, conversationId);
    if (!record) continue;
    if (candidate.kind === "legacy" && isWorkspaceScopedFence(record)) {
      fence = { kind: "fence", filePath: candidate.filePath, record };
      continue;
    }
    const canonicalWorkspace = await safeCanonicalizeWorkspace(record.canonicalWorkspace ?? record.workspace);
    bindings.push({
      kind: candidate.kind,
      filePath: candidate.filePath,
      record,
      canonicalWorkspace,
    });
  }
  return { bindings, fence };
}

export async function listConversationBindings(bindingsRoot, conversationId) {
  const { bindings } = await readConversationBindingsState(bindingsRoot, conversationId);
  return bindings;
}

function isCompleteLockOwner(owner) {
  return Boolean(
    owner &&
      typeof owner.brokerId === "string" &&
      owner.brokerId.length > 0 &&
      owner.brokerId.length <= IDENTITY_MAX_CHARS &&
      IDENTITY_PATTERN.test(owner.brokerId) &&
      Number.isInteger(owner.pid) &&
      owner.pid > 0 &&
      typeof owner.startTime === "string" &&
      owner.startTime.trim().length > 0,
  );
}

function lockOwnersMatch(left, right) {
  return isCompleteLockOwner(left) && isCompleteLockOwner(right) &&
    left.brokerId === right.brokerId &&
    left.pid === right.pid &&
    left.startTime === right.startTime;
}

async function inspectConversationLock(lockPath) {
  try {
    const raw = await readFile(path.join(lockPath, "owner.json"), "utf8");
    try {
      const owner = JSON.parse(raw);
      return isCompleteLockOwner(owner)
        ? { status: "readable", owner }
        : { status: "unreadable" };
    } catch {
      return { status: "unreadable" };
    }
  } catch (error) {
    if (error?.code === "ENOENT") return { status: "unknown" };
    return { status: "unknown" };
  }
}

async function tryAcquireConversationReclaim(reclaimPath, owner, inspectOwner) {
  if (!isCompleteLockOwner(owner) || typeof inspectOwner !== "function") return false;
  try {
    await mkdir(reclaimPath, { mode: 0o700 });
    await writeFile(path.join(reclaimPath, "owner.json"), `${JSON.stringify(owner)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    return true;
  } catch (error) {
    if (error?.code === "EEXIST") return { recoveryRequired: true };
    throw error;
  }
}

function isOwnerProvenDead(observedOwner, probe) {
  return probe?.status === "missing" ||
    (probe?.status === "alive" && compareProcessStartTimes(observedOwner.startTime, probe.startTime) === "different");
}

async function reclaimDeadConversationLock(lockPath, reclaimPath, owner, inspectOwner) {
  const fence = await tryAcquireConversationReclaim(reclaimPath, owner, inspectOwner);
  if (fence?.recoveryRequired) return fence;
  if (!fence) return false;
  try {
    const observed = await inspectConversationLock(lockPath);
    if (observed.status !== "readable") return false;
    let probe;
    try {
      probe = await inspectOwner(observed.owner);
    } catch {
      return false;
    }
    if (!isOwnerProvenDead(observed.owner, probe)) return false;

    const current = await inspectConversationLock(lockPath);
    if (current.status !== "readable" || !lockOwnersMatch(current.owner, observed.owner)) return false;
    let confirmed;
    try {
      confirmed = await inspectOwner(current.owner);
    } catch {
      return false;
    }
    if (!isOwnerProvenDead(current.owner, confirmed)) return false;
    await rm(lockPath, { recursive: true, force: true });
    return true;
  } finally {
    await rm(reclaimPath, { recursive: true, force: true });
  }
}

export async function claimConversationBind(
  bindingsRoot,
  record,
  {
    now,
    atomicWrite,
    inspectExisting,
    owner,
    inspectOwner,
    recoverExisting,
    healFence = false,
    env = process.env,
    maxWorkersPerConversation,
    lockWaitMs = 0,
  } = {},
) {
  let canonicalWorkspace = null;
  let target = null;
  let bindingKey = null;
  let maxWorkers = null;
  if (!recoverExisting) {
    canonicalWorkspace = await canonicalizeWorkspacePath(record.workspace);
    bindingKey = `${sha256Hex(record.hostConversationId)}--${sha256Hex(canonicalWorkspace)}`;
    target = path.join(bindingsRoot, `${bindingKey}.json`);
    maxWorkers = resolveMaxWorkersPerConversation(env, maxWorkersPerConversation);
  }
  const lockPath = conversationLockPath(bindingsRoot, record.hostConversationId);
  const reclaimPath = `${lockPath}.reclaim`;
  const waitMs = Number.isInteger(lockWaitMs) && lockWaitMs > 0 ? lockWaitMs : 0;
  const deadline = waitMs > 0 ? Date.now() + waitMs : 0;
  let acquired = false;
  let reclaimAttempted = false;
  while (true) {
    try {
      await mkdir(lockPath, { mode: 0o700 });
      acquired = true;
      if (owner) {
        await writeFile(path.join(lockPath, "owner.json"), `${JSON.stringify(owner)}\n`, {
          encoding: "utf8",
          mode: 0o600,
        });
      }
      break;
    } catch (error) {
      if (acquired) {
        await rm(lockPath, { recursive: true, force: true });
        throw error;
      }
      if (error?.code !== "EEXIST") throw error;
      if (waitMs > 0) {
        const observed = await inspectConversationLock(lockPath);
        if (observed.status === "unknown" || (observed.status === "readable" && lockOwnersMatch(observed.owner, owner))) {
          if (Date.now() < deadline) {
            await sleep(15);
            continue;
          }
          throw new HostPolicyError(
            "CONVERSATION_BIND_BUSY",
            "The conversation binding is being claimed by another worker; retry after its claim completes",
            { hostConversationId: record.hostConversationId },
          );
        }
        if (observed.status === "readable" && typeof inspectOwner === "function") {
          let probe;
          try {
            probe = await inspectOwner(observed.owner);
          } catch {
            probe = null;
          }
          if (!isOwnerProvenDead(observed.owner, probe)) {
            if (Date.now() < deadline) {
              await sleep(15);
              continue;
            }
            throw new HostPolicyError(
              "CONVERSATION_BIND_BUSY",
              "The conversation binding is being claimed by another worker; retry after its claim completes",
              { hostConversationId: record.hostConversationId },
            );
          }
        }
      }
      const reclaim = await reclaimDeadConversationLock(lockPath, reclaimPath, owner, inspectOwner);
      if (reclaim?.recoveryRequired) {
        throw new HostPolicyError(
          "CONVERSATION_BIND_RECOVERY_REQUIRED",
          "Conversation lock recovery is already fenced by another or interrupted reclaimer; owner recovery is required",
          { hostConversationId: record.hostConversationId, reclaimPath },
        );
      }
      if (reclaim) {
        if (reclaimAttempted) break;
        reclaimAttempted = true;
        continue;
      }
      if (waitMs > 0 && Date.now() < deadline) {
        await sleep(15);
        continue;
      }
      throw new HostPolicyError(
        "CONVERSATION_BIND_BUSY",
        "The conversation binding is being claimed by another worker; retry after its claim completes",
        { hostConversationId: record.hostConversationId },
      );
    }
  }
  if (!acquired) {
    throw new HostPolicyError(
      "CONVERSATION_BIND_BUSY",
      "The conversation binding is being claimed by another worker; retry after its claim completes",
      { hostConversationId: record.hostConversationId },
    );
  }
  try {
    const { bindings: entries, fence } = await readConversationBindingsState(bindingsRoot, record.hostConversationId);
    const persistJson = async (filePath, value) => {
      const serialized = `${JSON.stringify(value, null, 2)}\n`;
      if (atomicWrite) await atomicWrite(filePath, serialized);
      else await writeFile(filePath, serialized, { encoding: "utf8", mode: 0o600 });
    };
    if (recoverExisting) {
      let matched = null;
      let duplicateLegacy = null;
      let candidates = entries;
      if (record.workspace !== undefined && record.workspace !== null) {
        const requestedCanonical = await canonicalizeWorkspacePath(record.workspace);
        candidates = entries.filter((entry) => entry.canonicalWorkspace === requestedCanonical);
      }
      if (record.jobId) {
        const matches = candidates.filter((entry) => entry.record.jobId === record.jobId);
        if (matches.length === 1) {
          matched = matches[0];
        } else if (matches.length === 2) {
          const scopedMatch = matches.find((entry) => entry.kind === "workspace");
          const legacyMatch = matches.find((entry) => entry.kind === "legacy");
          const isMigrationPair = Boolean(
            scopedMatch &&
              legacyMatch &&
              scopedMatch.canonicalWorkspace !== null &&
              scopedMatch.canonicalWorkspace === legacyMatch.canonicalWorkspace &&
              scopedMatch.record.workspace === legacyMatch.record.workspace &&
              scopedMatch.record.binderId === legacyMatch.record.binderId &&
              scopedMatch.record.hostConversationId === legacyMatch.record.hostConversationId,
          );
          if (!isMigrationPair) {
            throw new HostPolicyError(
              "CONVERSATION_BIND_INVALID",
              "Multiple conversation bindings reference the same jobId",
              { hostConversationId: record.hostConversationId, jobId: record.jobId },
            );
          }
          matched = scopedMatch;
          duplicateLegacy = legacyMatch;
        } else if (matches.length > 2) {
          throw new HostPolicyError(
            "CONVERSATION_BIND_INVALID",
            "Multiple conversation bindings reference the same jobId",
            { hostConversationId: record.hostConversationId, jobId: record.jobId },
          );
        }
      } else {
        matched = candidates.find((entry) => entry.kind === "workspace")
          ?? candidates.find((entry) => entry.kind === "legacy")
          ?? null;
      }
      const existing = matched?.record ?? null;
      const next = await recoverExisting(existing);
      if (next && matched) {
        if (duplicateLegacy) {
          // Step 1: convert the duplicate legacy file into a backwards-readable
          // fence carrying the old binder FIRST so a crash before step 2 leaves
          // only one non-fence binding (scoped, old binder) and keeps retry
          // restartable with the original expectedBinderId.
          const otherEntries = entries.filter(
            (entry) => entry.filePath !== matched.filePath && entry.filePath !== duplicateLegacy.filePath,
          );
          const fenceBase = {
            schema: CONVERSATION_BIND_SCHEMA,
            hostConversationId: record.hostConversationId,
            jobId: otherEntries.length > 0 ? WORKSPACE_SCOPED_MULTI_ACTIVE_JOB_ID : next.jobId,
            workspace: next.workspace,
            canonicalWorkspace: matched.canonicalWorkspace,
            bindingKey: next.bindingKey ?? (
              matched.canonicalWorkspace
                ? `${sha256Hex(record.hostConversationId)}--${sha256Hex(matched.canonicalWorkspace)}`
                : undefined
            ),
            boundAt: next.boundAt,
            workspaceScopedFence: true,
          };
          await persistJson(duplicateLegacy.filePath, {
            ...fenceBase,
            binderId: existing.binderId,
          });
          // Step 2: publish the recovered workspace-scoped binding.
          await persistJson(matched.filePath, next);
          // Step 3: synchronize the fence binderId if it migrated.
          if (next.binderId !== existing.binderId) {
            const remainingOldBinder = otherEntries.some((entry) => entry.record.binderId === existing.binderId);
            if (!remainingOldBinder) {
              await persistJson(duplicateLegacy.filePath, {
                ...fenceBase,
                binderId: next.binderId,
              });
            }
          }
        } else {
          await persistJson(matched.filePath, next);
          if (
            matched.kind === "workspace" &&
            fence &&
            fence.record.binderId === existing?.binderId &&
            next.binderId !== fence.record.binderId
          ) {
            const remainingOldBinder = entries.some(
              (entry) => entry.filePath !== matched.filePath && entry.record.binderId === existing.binderId,
            );
            if (!remainingOldBinder) {
              await persistJson(fence.filePath, {
                ...fence.record,
                binderId: next.binderId,
              });
            }
          }
        }
      } else if (healFence && !next && matched?.kind === "workspace" && fence && fence.record.binderId !== matched.record.binderId) {
        // Idempotent apply retry after a crash between step 2 and step 3: heal the
        // fence's stale binderId once no remaining binding uses it.
        const remainingFenceBinder = entries.some((entry) => entry.record.binderId === fence.record.binderId);
        if (!remainingFenceBinder) {
          await persistJson(fence.filePath, {
            ...fence.record,
            binderId: matched.record.binderId,
          });
        }
      }
      return next ?? existing;
    }

    const sameWorkspaceEntries = [];
    const otherWorkspaceEntries = [];
    for (const entry of entries) {
      if (
        entry.filePath === target ||
        entry.canonicalWorkspace === canonicalWorkspace ||
        (entry.kind === "legacy" && entry.canonicalWorkspace === null)
      ) {
        sameWorkspaceEntries.push(entry);
      } else {
        otherWorkspaceEntries.push(entry);
      }
    }

    // A non-fence legacy record on the same workspace is newer than any
    // retained workspace-scoped record (a new runtime always replaces the
    // legacy file with workspaceScopedFence: true), so it is authoritative.
    const authoritativeSameWorkspace = sameWorkspaceEntries.find((entry) => entry.kind === "legacy")
      ?? sameWorkspaceEntries.find((entry) => entry.kind === "workspace")
      ?? null;

    if (record.expectedJobId) {
      if (!authoritativeSameWorkspace || authoritativeSameWorkspace.record.jobId !== record.expectedJobId) {
        throw new HostPolicyError(
          "CONVERSATION_BIND_CHANGED",
          "The expected predecessor is no longer the current conversation job.",
        );
      }
    }

    for (const entry of entries) {
      assertRebindAllowed(entry.record, record.binderId);
    }
    if (entries.length === 0 && fence) {
      assertRebindAllowed(fence.record, record.binderId);
    }

    if (typeof inspectExisting === "function") {
      for (const entry of sameWorkspaceEntries) {
        const decision = await inspectExisting(entry.record);
        if (!decision?.ok) {
          throw new HostPolicyError(
            "CONVERSATION_REBIND_UNSAFE",
            "The previous conversation worker is still active or its cleanup is not proven complete",
            {
              hostConversationId: record.hostConversationId,
              jobId: entry.record.jobId,
              workspace: entry.record.workspace,
              canonicalWorkspace: entry.canonicalWorkspace,
              reason: decision?.reason ?? "unknown",
              ...(entry.kind === "legacy" ? { legacy: true } : {}),
            },
          );
        }
      }
    }

    const activeByJobId = new Map();
    const entryActive = new Map();
    for (const entry of otherWorkspaceEntries) {
      let active = true;
      let reason = "existing_binding_active";
      if (typeof inspectExisting === "function") {
        const decision = await inspectExisting(entry.record);
        active = !decision?.ok;
        reason = decision?.reason ?? "unknown";
      }
      entryActive.set(entry.filePath, active);
      if (active && !activeByJobId.has(entry.record.jobId)) {
        activeByJobId.set(entry.record.jobId, { entry, reason });
      }
    }
    const activeOther = [...activeByJobId.values()];

    if (activeOther.length >= maxWorkers) {
      throw new HostPolicyError(
        "CONVERSATION_CONCURRENCY_LIMIT",
        `Conversation ${record.hostConversationId} already has ${activeOther.length} active worker(s), reaching the limit of ${maxWorkers}. Wait for an active workspace to finish cleanup before starting another.`,
        {
          hostConversationId: record.hostConversationId,
          workspace: record.workspace,
          canonicalWorkspace,
          activeCount: activeOther.length,
          maxWorkers,
          activeBindings: activeOther.map(({ entry, reason }) => ({
            jobId: entry.record.jobId,
            workspace: entry.record.workspace,
            canonicalWorkspace: entry.canonicalWorkspace,
            reason,
            ...(entry.kind === "legacy" ? { legacy: true } : {}),
          })),
        },
      );
    }

    // Reconcile any pre-upgrade legacy binding for another workspace against
    // any pre-existing scoped file for that same workspace before writing.
    const legacyMigrations = [];
    for (const entry of otherWorkspaceEntries) {
      if (entry.kind !== "legacy" || !entry.canonicalWorkspace) continue;
      const migratedKey = `${sha256Hex(record.hostConversationId)}--${sha256Hex(entry.canonicalWorkspace)}`;
      const migratedPath = path.join(bindingsRoot, `${migratedKey}.json`);
      const existingScoped = otherWorkspaceEntries.find(
        (other) => other.kind === "workspace" && other.filePath === migratedPath,
      );
      if (!existingScoped) {
        legacyMigrations.push({
          filePath: migratedPath,
          record: {
            ...entry.record,
            canonicalWorkspace: entry.canonicalWorkspace,
            bindingKey: migratedKey,
          },
        });
        continue;
      }
      if (existingScoped.record.jobId === entry.record.jobId) {
        continue;
      }
      const scopedIsActive = entryActive.get(existingScoped.filePath) === true;
      const legacyIsActive = entryActive.get(entry.filePath) === true;
      if (scopedIsActive && legacyIsActive) {
        throw new HostPolicyError(
          "CONVERSATION_REBIND_UNSAFE",
          "Conflicting active legacy and workspace-scoped bindings exist for the same workspace",
          {
            hostConversationId: record.hostConversationId,
            jobId: entry.record.jobId,
            conflictingJobId: existingScoped.record.jobId,
            workspace: entry.record.workspace,
            canonicalWorkspace: entry.canonicalWorkspace,
            reason: "conflicting_active_legacy_and_scoped_bindings",
            legacy: true,
          },
        );
      }
      if (!scopedIsActive) {
        legacyMigrations.push({
          filePath: migratedPath,
          record: {
            ...entry.record,
            canonicalWorkspace: entry.canonicalWorkspace,
            bindingKey: migratedKey,
            ...(entry.record.replacedJobId ? {} : { replacedJobId: existingScoped.record.jobId }),
          },
        });
      }
    }

    const predecessor = authoritativeSameWorkspace?.record ?? null;
    const next = {
      schema: CONVERSATION_BIND_SCHEMA,
      hostConversationId: record.hostConversationId,
      binderId: record.binderId,
      jobId: record.jobId,
      workspace: record.workspace,
      canonicalWorkspace,
      bindingKey,
      boundAt: typeof now === "function" ? now() : new Date().toISOString(),
      ...(predecessor?.jobId ? { replacedJobId: predecessor.jobId } : {}),
      concurrency: {
        active: activeOther.length + 1,
        max: maxWorkers,
      },
      ...(predecessor?.recoveries ? { recoveries: predecessor.recoveries } : {}),
    };

    for (const migration of legacyMigrations) {
      await persistJson(migration.filePath, migration.record);
    }

    await persistJson(target, next);

    // Maintain a backwards-readable fence at <conversationHash>.json so any
    // concurrent pre-upgrade broker that reads only the legacy path still sees
    // the conversation's binderId (blocking foreign binders) and an active or
    // multi-worker sentinel jobId (blocking overlapping claims).
    const legacyFencePath = conversationBindPath(bindingsRoot, record.hostConversationId);
    const activeWorkspaces = [
      ...activeOther.map(({ entry }) => ({
        jobId: entry.record.jobId,
        workspace: entry.record.workspace,
        canonicalWorkspace: entry.canonicalWorkspace,
        bindingKey: entry.record.bindingKey ?? (
          entry.canonicalWorkspace
            ? `${sha256Hex(record.hostConversationId)}--${sha256Hex(entry.canonicalWorkspace)}`
            : undefined
        ),
      })),
      {
        jobId: next.jobId,
        workspace: next.workspace,
        canonicalWorkspace: next.canonicalWorkspace,
        bindingKey: next.bindingKey,
      },
    ];
    await persistJson(legacyFencePath, {
      schema: CONVERSATION_BIND_SCHEMA,
      hostConversationId: record.hostConversationId,
      binderId: record.binderId,
      jobId: activeOther.length > 0 ? WORKSPACE_SCOPED_MULTI_ACTIVE_JOB_ID : next.jobId,
      workspace: next.workspace,
      canonicalWorkspace: next.canonicalWorkspace,
      bindingKey: next.bindingKey,
      boundAt: next.boundAt,
      workspaceScopedFence: true,
      activeWorkspaces,
    });

    return next;
  } finally {
    await rm(lockPath, { recursive: true, force: true });
  }
}

const STARTED_JOB_STATUSES = new Set(["submitted", "running"]);
const TERMINAL_JOB_STATUSES = new Set(["completed", "failed", "cancelled", "needs-input"]);

export function classifyConversationAdmission(job) {
  if (!job || typeof job !== "object" || typeof job.jobId !== "string" || job.jobId.length === 0) {
    return { kind: "unreadable" };
  }
  const state = job.admission?.state;
  if (state === ADMISSION_STATE_RELEASED) return { kind: "released" };
  const hasWorker = Boolean(job.handle) ||
    state === ADMISSION_STATE_STARTING ||
    state === ADMISSION_STATE_STARTED;
  if (!hasWorker && (state === ADMISSION_STATE_UNSTARTED || state === ADMISSION_STATE_BOUND)) {
    return { kind: "unstarted" };
  }
  if (hasWorker || STARTED_JOB_STATUSES.has(job.status)) return { kind: "started" };
  if (TERMINAL_JOB_STATUSES.has(job.status)) return { kind: "legacy_terminal" };
  return { kind: "uncertain" };
}

export function decideConversationRebind({
  classification,
  isActive = false,
  ownerState = "unknown",
  jobTerminal = false,
  cleanupComplete = false,
} = {}) {
  if (isActive) return { ok: false, reason: "previous_job_active" };
  const kind = classification?.kind;
  if (!kind || kind === "unreadable") return { ok: false, reason: "previous_job_unreadable" };
  if (kind === "released") return { ok: true, reason: "previous_admission_released" };
  if (kind === "unstarted") {
    if (ownerState === "dead" || ownerState === "reused") {
      return { ok: true, reason: "previous_admission_unstarted_owner_gone" };
    }
    if (ownerState === "live") return { ok: false, reason: "previous_admission_in_progress" };
    return { ok: false, reason: "previous_admission_owner_unobservable" };
  }
  if (jobTerminal && cleanupComplete) {
    return { ok: true, reason: "previous_job_terminal_cleanup_complete" };
  }
  if (kind === "started" && !jobTerminal) return { ok: false, reason: "previous_job_nonterminal" };
  if (kind === "started" || kind === "legacy_terminal") {
    return { ok: false, reason: "previous_job_cleanup_unproven" };
  }
  return { ok: false, reason: "previous_admission_uncertain" };
}

export function isReadinessRed(report) {
  return !report?.ready;
}

export function refuseUnlessReady(report) {
  if (report?.ready) return report;
  const code = report?.error?.code ?? "READINESS_FAILED";
  const message = report?.error?.message ?? "ACP delegate refused because readiness is red.";
  throw new HostPolicyError(code, message, {
    readiness: {
      ready: false,
      status: report?.status,
      error: report?.error,
    },
  });
}

export function livePermissionDecision(request, { isInteractionQuestion } = {}) {
  if (typeof isInteractionQuestion === "function" && isInteractionQuestion(request)) {
    return { outcome: "cancel", reason: "interaction_question" };
  }
  return { defer: true, reason: "approve_reads_fail" };
}

export function permissionPromptUnavailableError(message) {
  const error = new Error(message);
  error.name = "PermissionPromptUnavailableError";
  error.code = "PERMISSION_PROMPT_UNAVAILABLE";
  return error;
}

export function isPermissionPromptUnavailable(error) {
  if (!error || typeof error !== "object") return false;
  if (error.code === "PERMISSION_PROMPT_UNAVAILABLE") return true;
  if (error.name === "PermissionPromptUnavailableError") return true;
  return /permission prompt unavailable/i.test(String(error.message ?? ""));
}
