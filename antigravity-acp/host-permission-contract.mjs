// Host-owned per-session permission contract for the AGY candidate
// createAcpRuntime route. Decisions are one-time and in-memory only.
// This is not an OS sandbox: fs:false/terminal:false disable ACP client
// callbacks, but the agent process can still write any reachable path.
// Agent-supplied paths are matched as host-policy equality only.
// toolCallId is an opaque per-session identifier, never a permission kind.
import path from "node:path";

export const HOST_PERMISSION_SCHEMA = "puppet.antigravity-acp-host-permission/v1";
// Fixture path label only. Grants require an explicit task-owned relative path.
export const INTENDED_WRITE_RELATIVE = "bin/normalize-lines.mjs";
export const INTENDED_WRITE_RELATIVE_MAX = 200;
export const FORBIDDEN_TURN_PERMISSION_KEYS = Object.freeze([
  "permissionMode",
  "nonInteractivePermissions",
  "permissionPolicy",
  "onPermissionRequest",
  "onElicitation",
  "sessionPermissions",
  "elicitationModes",
]);
export const HOST_PERMISSION_KINDS = Object.freeze([
  "edit",
  "denied",
  "interaction",
  "elicitation",
  "ambiguous",
]);
export const ACP_TOOL_KINDS = Object.freeze([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other",
]);
export const KIND_SOURCES = Object.freeze(["standardized", "inferred", "absent"]);
export const ID_CLASSES = Object.freeze(["opaque", "interaction", "absent"]);
export const PATH_SOURCES = Object.freeze([
  "raw_input",
  "locations",
  "both",
  "absent",
  "multiple",
  "conflicting",
]);
export const PATH_CARDINALITIES = Object.freeze(["zero", "one", "multiple"]);
export const PATH_CLASSES = Object.freeze(["intended", "non_intended", "absent", "ambiguous"]);
export const OPTION_KINDS = Object.freeze([
  "allow_once",
  "allow_always",
  "reject_once",
  "reject_always",
]);
export const HOST_PERMISSION_DECISION_LIMIT = 32;
export const PERMISSION_REASONS = Object.freeze([
  "granted_once",
  "replay",
  "absent_kind",
  "other_kind",
  "inferred_kind_only",
  "absent_path",
  "multiple_paths",
  "conflicting_paths",
  "non_intended_path",
  "absent_allow_once",
  "interaction",
  "elicitation",
  "ambiguous",
  "missing_session",
]);

const RUNTIME_OUTCOMES = new Set(["allow_once", "reject_once", "cancel", "selected"]);
const ACP_KIND_SET = new Set(ACP_TOOL_KINDS);
const OPTION_KIND_SET = new Set(OPTION_KINDS);

function pickEnum(value, allowed, fallback) {
  return typeof value === "string" && allowed.includes(value) ? value : fallback;
}

function isRuntimeOutcome(value) {
  return typeof value === "string" && RUNTIME_OUTCOMES.has(value);
}

function requestRaw(request) {
  return request?.raw ?? request;
}

function requestToolCall(request) {
  const raw = requestRaw(request);
  return raw?.toolCall ?? raw?.params?.toolCall ?? {};
}

export function isInteractionQuestion(request) {
  return classifyIdClass(requestToolCallId(request)) === "interaction";
}

export function requireIntendedRelativePath(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("host permission intended relative path is missing");
  }
  const relative = value.trim();
  const rawParts = relative.split("/");
  if (
    relative.length > INTENDED_WRITE_RELATIVE_MAX
    || path.isAbsolute(relative)
    || relative.startsWith("/")
    || relative.includes("\\")
    || /[\0\n\r]/.test(relative)
    || rawParts.some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error("host permission intended relative path is invalid");
  }
  const normalized = path.posix.normalize(relative);
  const parts = normalized.split("/");
  if (
    normalized === "."
    || normalized.startsWith("..")
    || path.posix.isAbsolute(normalized)
    || normalized.endsWith("/")
    || parts.some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error("host permission intended relative path is invalid");
  }
  return normalized;
}

export function intendedWritePath(workspaceRoot, intendedRelativePath) {
  if (typeof workspaceRoot !== "string" || !workspaceRoot) {
    throw new Error("host permission workspace is missing");
  }
  return path.resolve(workspaceRoot, requireIntendedRelativePath(intendedRelativePath));
}

export function requestToolCallId(request) {
  const raw = requestRaw(request);
  const toolCall = requestToolCall(request);
  const candidates = [
    toolCall?.toolCallId,
    raw?.toolCallId,
    request?.toolCallId,
    raw?.params?.toolCallId,
  ];
  for (const id of candidates) {
    if (typeof id === "string" && id) return id;
  }
  return undefined;
}

export function classifyIdClass(toolCallId) {
  if (typeof toolCallId !== "string" || !toolCallId) return "absent";
  if (toolCallId.startsWith("interaction_")) return "interaction";
  return "opaque";
}

function readPathCandidate(value) {
  if (typeof value === "string" && value.trim()) return value.trim();
  return undefined;
}

function officialRawInputPath(toolCall) {
  const input = toolCall?.rawInput;
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  return readPathCandidate(input.path);
}

function officialLocationPaths(toolCall) {
  const locations = Array.isArray(toolCall?.locations) ? toolCall.locations : [];
  const found = [];
  for (const location of locations) {
    const candidate = readPathCandidate(location?.path);
    if (candidate) found.push(candidate);
  }
  return found;
}

export function requestWritePaths(request) {
  const toolCall = requestToolCall(request);
  const found = new Set();
  const rawInputPath = officialRawInputPath(toolCall);
  if (rawInputPath) found.add(rawInputPath);
  for (const locationPath of officialLocationPaths(toolCall)) {
    found.add(locationPath);
  }
  return [...found];
}

export function resolveWorkspacePath(workspaceRoot, supplied) {
  if (typeof supplied !== "string" || !supplied) return undefined;
  return path.isAbsolute(supplied) ? path.resolve(supplied) : path.resolve(workspaceRoot, supplied);
}

export function pathMatchesIntendedWrite(workspaceRoot, supplied, intendedRelativePath) {
  const resolved = resolveWorkspacePath(workspaceRoot, supplied);
  return resolved === intendedWritePath(workspaceRoot, intendedRelativePath);
}

export function rejectCallerTurnPermissionHooks(payload, label = "startTurn") {
  if (!payload || typeof payload !== "object") {
    throw new Error(`${label} is invalid`);
  }
  if (FORBIDDEN_TURN_PERMISSION_KEYS.some((key) => Object.hasOwn(payload, key))) {
    const error = new Error("approve-all or MCP broker policy is not imported");
    error.code = "BROKER_POLICY";
    throw error;
  }
  return payload;
}

function classifyKind(request) {
  const standardized = requestToolCall(request)?.kind;
  const inferred = request?.inferredKind;
  if (ACP_KIND_SET.has(standardized)) {
    return { kind: standardized, kind_source: "standardized" };
  }
  if (ACP_KIND_SET.has(inferred)) {
    return { kind: inferred, kind_source: "inferred" };
  }
  return { kind: "absent", kind_source: "absent" };
}

function classifyOfficialPaths(request, workspaceRoot) {
  const toolCall = requestToolCall(request);
  const rawInputPath = officialRawInputPath(toolCall);
  const locationPaths = officialLocationPaths(toolCall);
  const resolvedRaw = rawInputPath ? resolveWorkspacePath(workspaceRoot, rawInputPath) : undefined;
  const resolvedLocations = [
    ...new Set(
      locationPaths
        .map((candidate) => resolveWorkspacePath(workspaceRoot, candidate))
        .filter(Boolean),
    ),
  ];
  const unique = new Set();
  if (resolvedRaw) unique.add(resolvedRaw);
  for (const location of resolvedLocations) unique.add(location);
  if (unique.size === 0) {
    return {
      paths: [],
      path_source: "absent",
      path_cardinality: "zero",
      path_class: "absent",
    };
  }
  if (unique.size > 1) {
    const bothSources = Boolean(resolvedRaw) && resolvedLocations.length > 0;
    return {
      paths: [...unique],
      path_source: bothSources ? "conflicting" : "multiple",
      path_cardinality: "multiple",
      path_class: "ambiguous",
    };
  }
  const [resolved] = unique;
  const bothSources = Boolean(resolvedRaw) && resolvedLocations.length > 0;
  return {
    paths: [resolved],
    path_source: bothSources ? "both" : (resolvedRaw ? "raw_input" : "locations"),
    path_cardinality: "one",
    path_class: "ambiguous",
  };
}

function rawOfferedOptions(request) {
  const raw = requestRaw(request);
  return Array.isArray(raw?.options)
    ? raw.options
    : (Array.isArray(raw?.params?.options) ? raw.params.options : []);
}

// Offered options a decision may select exactly: a known kind plus a
// non-empty optionId. An optionId offered with two different kinds is
// ambiguous at the wire and is dropped entirely (fail closed). The full
// offer list is validated: authorization must never act on a prefix
// while same-kind duplicates hide beyond a cutoff. Lists beyond the
// scan bound are oversized and unusable, never partially trusted.
const MAX_OFFERED_OPTIONS = 256;

function classifyOfferedOptions(request) {
  const raw = rawOfferedOptions(request);
  if (raw.length > MAX_OFFERED_OPTIONS) {
    return { options: [], oversized: true };
  }
  const byId = new Map();
  for (const option of raw) {
    const kind = option?.kind;
    const optionId = option?.optionId;
    if (typeof kind !== "string" || !OPTION_KIND_SET.has(kind)) continue;
    if (typeof optionId !== "string" || !optionId) continue;
    const existing = byId.get(optionId);
    if (existing === null) continue;
    if (existing !== undefined && existing !== kind) {
      byId.set(optionId, null);
      continue;
    }
    byId.set(optionId, kind);
  }
  return {
    options: [...byId.entries()]
      .filter(([, kind]) => kind !== null)
      .map(([optionId, kind]) => ({ optionId, kind })),
    oversized: false,
  };
}

export function offeredOptions(request) {
  return classifyOfferedOptions(request).options;
}

export function offeredOptionKinds(request) {
  const options = rawOfferedOptions(request);
  const kinds = [];
  for (const option of options) {
    const kind = option?.kind;
    if (typeof kind === "string" && OPTION_KIND_SET.has(kind) && !kinds.includes(kind)) {
      kinds.push(kind);
    }
    if (kinds.length >= OPTION_KINDS.length) break;
  }
  return kinds;
}

function emptyDiagnostics(overrides = {}) {
  return {
    kind: "absent",
    kind_source: "absent",
    id_class: "absent",
    path_source: "absent",
    path_cardinality: "zero",
    path_class: "absent",
    offered_option_kinds: [],
    selected_option_kind: "absent",
    ...overrides,
  };
}

function decisionWith(outcome, permissionKind, reason, diagnostics) {
  return {
    outcome,
    permission_kind: permissionKind,
    reason,
    ...diagnostics,
  };
}

function receiptOutcome(decision) {
  if (decision.outcome === "allow_once") return "allow_once";
  if (decision.outcome === "reject_once") return "denied";
  if (decision.outcome === "selected") {
    if (decision.selected_option_kind === "allow_once") return "allow_once";
    if (decision.selected_option_kind === "reject_once") return "denied";
  }
  return "cancelled";
}

function boundOfferedOptionKinds(value) {
  if (!Array.isArray(value)) return [];
  const kinds = [];
  for (const kind of value) {
    if (typeof kind === "string" && OPTION_KIND_SET.has(kind) && !kinds.includes(kind)) {
      kinds.push(kind);
    }
    if (kinds.length >= OPTION_KINDS.length) break;
  }
  return kinds;
}

export function boundPermissionDecision(decision) {
  if (!isRuntimeOutcome(decision?.outcome)) {
    throw new Error("host permission decision is invalid");
  }
  return {
    outcome: receiptOutcome(decision),
    permission_kind: pickEnum(decision.permission_kind, HOST_PERMISSION_KINDS, "ambiguous"),
    kind: pickEnum(decision.kind, [...ACP_TOOL_KINDS, "absent"], "absent"),
    kind_source: pickEnum(decision.kind_source, KIND_SOURCES, "absent"),
    id_class: pickEnum(decision.id_class, ID_CLASSES, "absent"),
    path_source: pickEnum(decision.path_source, PATH_SOURCES, "absent"),
    path_cardinality: pickEnum(decision.path_cardinality, PATH_CARDINALITIES, "zero"),
    path_class: pickEnum(decision.path_class, PATH_CLASSES, "absent"),
    offered_option_kinds: boundOfferedOptionKinds(decision.offered_option_kinds),
    // Bounded enum only: the raw agent-supplied optionId stays in-memory
    // and never enters the body-free receipt.
    selected_option_kind: pickEnum(decision.selected_option_kind, [...OPTION_KINDS, "absent"], "absent"),
    reason: pickEnum(decision.reason, PERMISSION_REASONS, "ambiguous"),
  };
}

export function decideHostPermission(request, state) {
  if (!state || typeof state.sessionKey !== "string" || !state.sessionKey) {
    return decisionWith("cancel", "ambiguous", "missing_session", emptyDiagnostics());
  }
  let intendedRelativePath;
  try {
    intendedRelativePath = requireIntendedRelativePath(state.intendedRelativePath);
  } catch {
    return decisionWith("cancel", "ambiguous", "ambiguous", emptyDiagnostics());
  }
  const toolCallId = requestToolCallId(request);
  const idClass = classifyIdClass(toolCallId);
  const classifiedKind = classifyKind(request);
  const paths = classifyOfficialPaths(request, state.workspaceRoot);
  const options = offeredOptionKinds(request);
  const diagnostics = {
    ...classifiedKind,
    id_class: idClass,
    path_source: paths.path_source,
    path_cardinality: paths.path_cardinality,
    path_class: paths.path_class,
    offered_option_kinds: options,
    selected_option_kind: "absent",
  };
  // Exact selection (#63): a grant or denial names one offered optionId,
  // never a kind a runtime resolves by first match. The intended kind must
  // be offered exactly once with a selectable id; zero keeps the existing
  // absent/cancel rules and duplicates fail closed instead of guessing
  // which same-kind scope would be picked.
  const { options: offered, oversized } = classifyOfferedOptions(request);
  const allowOptions = offered.filter((option) => option.kind === "allow_once");
  const rejectOptions = offered.filter((option) => option.kind === "reject_once");
  const selectedDecision = (option, permissionKind, reason) => ({
    ...decisionWith("selected", permissionKind, reason, {
      ...diagnostics,
      selected_option_kind: option.kind,
    }),
    optionId: option.optionId,
  });
  const denyDecision = (permissionKind, reason) => (!oversized && rejectOptions.length === 1
    ? selectedDecision(rejectOptions[0], permissionKind, reason)
    : decisionWith("cancel", permissionKind, reason, diagnostics));
  if (idClass === "interaction") {
    return decisionWith("cancel", "interaction", "interaction", {
      ...diagnostics,
      path_class: paths.path_cardinality === "one" ? "ambiguous" : paths.path_class,
    });
  }
  if (classifiedKind.kind_source !== "standardized") {
    const reason = classifiedKind.kind_source === "inferred" ? "inferred_kind_only" : "absent_kind";
    return decisionWith("cancel", "ambiguous", reason, diagnostics);
  }
  if (classifiedKind.kind !== "edit") {
    return decisionWith("cancel", "ambiguous", "other_kind", diagnostics);
  }
  if (paths.path_source === "conflicting") {
    return decisionWith("cancel", "ambiguous", "conflicting_paths", diagnostics);
  }
  if (paths.path_cardinality === "multiple") {
    return decisionWith("cancel", "ambiguous", "multiple_paths", diagnostics);
  }
  if (paths.path_cardinality !== "one") {
    return decisionWith("cancel", "ambiguous", "absent_path", diagnostics);
  }
  const intended = pathMatchesIntendedWrite(
    state.workspaceRoot,
    paths.paths[0],
    intendedRelativePath,
  );
  diagnostics.path_class = intended ? "intended" : "non_intended";
  if (!intended) {
    return denyDecision("denied", "non_intended_path");
  }
  if (oversized) {
    return decisionWith("cancel", "ambiguous", "ambiguous", diagnostics);
  }
  if (allowOptions.length === 0) {
    return decisionWith("cancel", "ambiguous", "absent_allow_once", diagnostics);
  }
  if (state.grantedWriteOnce === true) {
    return denyDecision("edit", "replay");
  }
  if (allowOptions.length > 1) {
    return decisionWith("cancel", "ambiguous", "ambiguous", diagnostics);
  }
  state.grantedWriteOnce = true;
  return selectedDecision(allowOptions[0], "edit", "granted_once");
}

function boundPermissionHistory(source) {
  const valid = [];
  if (Array.isArray(source)) {
    for (const decision of source) {
      if (!isRuntimeOutcome(decision?.outcome)) continue;
      valid.push(boundPermissionDecision(decision));
    }
  }
  const truncated = valid.length > HOST_PERMISSION_DECISION_LIMIT;
  return {
    decisions: truncated
      ? valid.slice(valid.length - HOST_PERMISSION_DECISION_LIMIT)
      : valid,
    decision_count: valid.length,
    decisions_truncated: truncated,
    grant_count: valid.filter((decision) => decision.outcome === "allow_once").length,
  };
}

export function bodyFreePermissionReceipt(state) {
  const history = boundPermissionHistory(state?.decisions);
  const last = history.decisions[history.decisions.length - 1];
  const outcome = last?.outcome ?? "cancelled";
  return {
    schema: HOST_PERMISSION_SCHEMA,
    state: outcome,
    outcome,
    permission_id: last?.permission_kind ?? "host",
    permission_kind: last?.permission_kind ?? "ambiguous",
    kind: last?.kind ?? "absent",
    kind_source: last?.kind_source ?? "absent",
    id_class: last?.id_class ?? "absent",
    path_source: last?.path_source ?? "absent",
    path_cardinality: last?.path_cardinality ?? "zero",
    path_class: last?.path_class ?? "absent",
    offered_option_kinds: last?.offered_option_kinds ?? [],
    selected_option_kind: last?.selected_option_kind ?? "absent",
    reason: last?.reason ?? "ambiguous",
    decisions: history.decisions,
    decision_count: history.decision_count,
    decisions_truncated: history.decisions_truncated,
    grant_count: history.grant_count,
    allowed: history.grant_count === 1,
    persisted: false,
    approve_all: false,
    os_sandbox: false,
    fs: false,
    terminal: false,
    ordinary_launch: "unavailable",
    body_retained: false,
    invented_decision: null,
  };
}

export function createHostPermissionContract({
  sessionKey,
  workspaceRoot,
  intendedRelativePath,
  selectedOutcome = false,
}) {
  if (typeof sessionKey !== "string" || !sessionKey) {
    throw new Error("host permission contract sessionKey is missing");
  }
  if (typeof workspaceRoot !== "string" || !workspaceRoot) {
    throw new Error("host permission contract workspace is missing");
  }
  const relative = requireIntendedRelativePath(intendedRelativePath);
  const emitSelectedOutcome = selectedOutcome === true;
  const state = {
    sessionKey,
    workspaceRoot: path.resolve(workspaceRoot),
    intendedRelativePath: relative,
    grantedWriteOnce: false,
    decisions: [],
  };
  const record = (decision) => {
    if (!RUNTIME_OUTCOMES.has(decision.outcome)) {
      throw new Error("host permission decision is invalid");
    }
    state.decisions.push(decision);
    return decision;
  };
  return {
    sessionKey,
    workspaceRoot: state.workspaceRoot,
    intendedRelativePath: relative,
    persisted: false,
    approve_all: false,
    os_sandbox: false,
    fs: false,
    terminal: false,
    ordinary_launch: "unavailable",
    selected_outcome: emitSelectedOutcome,
    onPermissionRequest: async (request) => {
      const decision = record(decideHostPermission(request, state));
      if (decision.outcome !== "selected") {
        return { outcome: decision.outcome };
      }
      if (
        decision.selected_option_kind !== "allow_once"
        && decision.selected_option_kind !== "reject_once"
      ) {
        return { outcome: "cancel" };
      }
      // Emit { outcome: "selected", optionId } only for a runtime that
      // implements the acpx 0.20 selected outcome. The pinned candidate
      // acpx 0.18 has no such branch: its decision resolver throws on the
      // unknown outcome and falls through to mode-based policy, which
      // would silently replace this one-path contract. The kind form
      // stays exact there because decideHostPermission only selects when
      // the intended kind is offered exactly once (first match == only
      // match), on every runtime version.
      if (emitSelectedOutcome && typeof decision.optionId === "string" && decision.optionId) {
        return { outcome: "selected", optionId: decision.optionId };
      }
      return { outcome: decision.selected_option_kind };
    },
    onElicitation: async () => {
      record(decisionWith(
        "cancel",
        "elicitation",
        "elicitation",
        emptyDiagnostics({ reason: "elicitation" }),
      ));
      return { action: "cancel" };
    },
    snapshot() {
      return bodyFreePermissionReceipt(state);
    },
  };
}

export function createHostPermissionContractRegistry() {
  const contracts = new Map();
  return {
    forSession({ sessionKey, workspaceRoot, intendedRelativePath, selectedOutcome = false }) {
      const relative = requireIntendedRelativePath(intendedRelativePath);
      const existing = contracts.get(sessionKey);
      if (existing) {
        if (existing.workspaceRoot !== path.resolve(workspaceRoot)) {
          throw new Error("host permission contract workspace drifted");
        }
        if (existing.intendedRelativePath !== relative) {
          throw new Error("host permission contract path drifted");
        }
        if ((existing.selected_outcome ?? false) !== (selectedOutcome === true)) {
          throw new Error("host permission contract outcome drifted");
        }
        return existing;
      }
      const created = createHostPermissionContract({
        sessionKey,
        workspaceRoot,
        intendedRelativePath: relative,
        selectedOutcome,
      });
      contracts.set(sessionKey, created);
      return created;
    },
  };
}
