import { BackendClient, clampTimeoutMs } from "./backend-client.mjs";
import { DEFAULT_TIMEOUT_MS, GatewayError, MAX_EAGER_TOOLS, MAX_TIMEOUT_MS, MIN_TIMEOUT_MS } from "./config.mjs";
import { redactString, redactValue } from "./redaction.mjs";

const MUTATING_NAME_PATTERN =
  /(?:^|[_-])(create|update|delete|remove|write|edit|patch|put|post|deploy|push|commit|merge|send|place|revoke|cancel|steer|delegate|upload|install|uninstall|start|stop|kill|set|add|apply|run|exec|sync|publish|rotate|reset)(?:$|[_-])/i;

const READ_ONLY_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

export const META_TOOLS = Object.freeze([
  {
    name: "gateway_list_backends",
    description: "List MCP backends, health/circuit state, and tool counts allowed for your caller profile.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        refresh: { type: "boolean", description: "Lazily connect enabled backends to populate live tool counts (default false)." },
        profile: { type: "string", description: "Caller profile ID when gateway is unpinned." },
      },
    },
  },
  {
    name: "gateway_search_tools",
    description: "Search allowlisted backend tools by keyword or backend without loading full JSON schemas.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: { type: "string", description: "Keyword(s) to match tool name, description, or backend." },
        backend: { type: "string", description: "Optional backend ID filter." },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Max matches to return (default 15)." },
        profile: { type: "string", description: "Caller profile ID when gateway is unpinned." },
      },
    },
  },
  {
    name: "gateway_describe",
    description: "Return full JSON inputSchema and annotations for selected allowlisted tool(s) on a backend.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["backend"],
      properties: {
        backend: { type: "string", description: "Backend ID." },
        tool: { type: "string", description: "Single tool name to describe." },
        tools: { type: "array", items: { type: "string" }, description: "List of tool names to describe (max 20)." },
        profile: { type: "string", description: "Caller profile ID when gateway is unpinned." },
      },
    },
  },
  {
    name: "gateway_run_tool",
    description: "Dispatch an allowlisted backend tool call with timeout bounds and profile/mutation policy enforcement.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["backend", "tool"],
      properties: {
        backend: { type: "string", description: "Backend ID." },
        tool: { type: "string", description: "Tool name on the backend." },
        arguments: { type: "object", description: "Tool arguments object." },
        timeoutMs: { type: "integer", minimum: MIN_TIMEOUT_MS, maximum: MAX_TIMEOUT_MS, description: "Optional call timeout in ms." },
        profile: { type: "string", description: "Caller profile ID when gateway is unpinned." },
      },
    },
  },
  {
    name: "gateway_debug_recent_calls",
    description: "Inspect bounded in-memory ring buffer of recent gateway calls with secrets and tokens redacted.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Max entries to return (default 20)." },
        backend: { type: "string", description: "Optional backend ID filter." },
        status: { type: "string", enum: ["all", "ok", "error", "denied"], description: "Filter by outcome status." },
        profile: { type: "string", description: "Caller profile ID when gateway is unpinned." },
      },
    },
  },
]);

export function matchGlob(pattern, value) {
  const p = String(pattern ?? "");
  const v = String(value ?? "");
  if (p === "*") return true;
  if (!p.includes("*")) return p === v;
  const escaped = p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(v);
}

function matchesAnyPattern(patterns, backendId, toolName) {
  const scoped = `${backendId}:${toolName}`;
  for (const raw of patterns) {
    const pattern = String(raw);
    if (pattern.includes(":")) {
      if (matchGlob(pattern, scoped)) return true;
    } else if (matchGlob(pattern, toolName)) {
      return true;
    }
  }
  return false;
}

export function isToolMutating(tool, backendConfig) {
  const name = tool?.name ?? "";
  if (backendConfig?.mutatingTools?.includes(name)) return true;

  // Explicit tool annotations take precedence over fallback readOnlyTools config lists.
  const annotations = tool?.annotations;
  if (annotations && typeof annotations === "object") {
    if (annotations.destructiveHint === true) return true;
    if (annotations.readOnlyHint === false) return true;
    if (annotations.readOnlyHint === true) return false;
  }

  if (backendConfig?.readOnlyTools?.includes(name)) return false;

  // Fail closed for unannotated tools on readOnly profiles, and flag obvious mutators too.
  if (MUTATING_NAME_PATTERN.test(name)) return true;
  return true;
}

export function isToolAllowedByPatterns(profile, backendConfig, toolName) {
  if (profile.denyTools?.length && matchesAnyPattern(profile.denyTools, backendConfig.id, toolName)) {
    return false;
  }
  if (backendConfig.denyTools?.length && matchesAnyPattern(backendConfig.denyTools, backendConfig.id, toolName)) {
    return false;
  }
  // An explicit empty allowTools array (`[]`) denies every tool (fail-closed); only `undefined` leaves it unrestricted.
  if (Array.isArray(profile.allowTools) && !matchesAnyPattern(profile.allowTools, backendConfig.id, toolName)) {
    return false;
  }
  if (Array.isArray(backendConfig.allowTools) && !matchesAnyPattern(backendConfig.allowTools, backendConfig.id, toolName)) {
    return false;
  }
  return true;
}

function summarizeArgsHint(inputSchema) {
  const props = inputSchema?.properties;
  if (!props || typeof props !== "object") return [];
  const required = new Set(Array.isArray(inputSchema.required) ? inputSchema.required : []);
  return Object.keys(props)
    .slice(0, 10)
    .map((key) => (required.has(key) ? `${key}*` : key));
}

function oneLineSummary(text, maxChars = 140) {
  const normalized = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 1)}…`;
}

export function createToolGateway({
  config,
  pinnedProfile = null,
  env = process.env,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
} = {}) {
  if (!config || typeof config !== "object") {
    throw new GatewayError("INVALID_CONFIG", "createToolGateway requires a resolved config");
  }
  if (pinnedProfile && !Object.hasOwn(config.profiles, pinnedProfile)) {
    throw new GatewayError("UNKNOWN_PROFILE", `Pinned profile "${pinnedProfile}" is not defined`);
  }

  const clients = new Map();
  for (const [id, backend] of Object.entries(config.backends)) {
    clients.set(id, new BackendClient(backend, { env, fetchImpl, now }));
  }

  const ringCapacity = config.debugBufferSize ?? 100;
  const MAX_DEBUG_ENTRY_BYTES = 4_096;
  const MAX_DEBUG_BUFFER_BYTES = 256 * 1024;
  const recentCalls = [];
  let recentCallBytes = 0;
  let nextCallSeq = 1;
  let closed = false;

  function ensureOpen() {
    if (closed) {
      throw new GatewayError("GATEWAY_CLOSED", "Tool gateway is closed");
    }
  }

  function recordDebugEntry(entry) {
    let bounded = entry;
    let entryBytes = Buffer.byteLength(JSON.stringify(bounded), "utf8");
    if (entryBytes > MAX_DEBUG_ENTRY_BYTES) {
      bounded = {
        ...entry,
        redactedArgs: { _truncated: true, originalBytes: entryBytes },
      };
      entryBytes = Buffer.byteLength(JSON.stringify(bounded), "utf8");
    }
    recentCalls.push({ entry: bounded, bytes: entryBytes });
    recentCallBytes += entryBytes;
    while (recentCalls.length > ringCapacity || (recentCalls.length > 1 && recentCallBytes > MAX_DEBUG_BUFFER_BYTES)) {
      const dropped = recentCalls.shift();
      if (!dropped) break;
      recentCallBytes = Math.max(0, recentCallBytes - dropped.bytes);
    }
  }

  function resolveProfile(requestedProfile, callerContext = {}) {
    const contextPinned = callerContext.pinnedProfile ?? pinnedProfile;
    if (contextPinned) {
      if (requestedProfile && requestedProfile !== contextPinned) {
        throw new GatewayError(
          "PROFILE_MISMATCH",
          `Requested profile "${requestedProfile}" does not match caller's bound profile "${contextPinned}"`,
        );
      }
      const profile = config.profiles[contextPinned];
      if (!profile) {
        throw new GatewayError("UNKNOWN_PROFILE", `Unknown caller profile "${contextPinned}"`);
      }
      return profile;
    }

    const effectiveId = (typeof requestedProfile === "string" && requestedProfile.trim())
      ? requestedProfile.trim()
      : config.defaultProfile;
    if (!effectiveId || !Object.hasOwn(config.profiles, effectiveId)) {
      throw new GatewayError("UNKNOWN_PROFILE", `Unknown caller profile "${effectiveId ?? ""}"`);
    }
    return config.profiles[effectiveId];
  }

  function requireAllowedBackend(profile, backendId) {
    if (typeof backendId !== "string" || !backendId.trim()) {
      throw new GatewayError("INVALID_INPUT", "backend must be a non-empty string");
    }
    const id = backendId.trim();
    const backend = config.backends[id];
    if (!backend) {
      throw new GatewayError("UNKNOWN_BACKEND", `Backend "${id}" is not registered`);
    }
    if (!profile.allowedBackends.includes(id)) {
      throw new GatewayError(
        "BACKEND_NOT_ALLOWED",
        `Backend "${id}" is not allowlisted for profile "${profile.id}"`,
      );
    }
    if (backend.enabled === false) {
      throw new GatewayError(
        "BACKEND_DISABLED",
        backend.disabledReason || `Backend "${id}" is disabled`,
      );
    }
    return { backend, client: clients.get(id) };
  }

  function filterAllowedTools(profile, backend, tools) {
    const denyMutations = Boolean(profile.readOnly || profile.denyMutations || profile.mutatesRepos === false);
    const out = [];
    for (const tool of tools) {
      if (!isToolAllowedByPatterns(profile, backend, tool.name)) continue;
      const mutating = isToolMutating(tool, backend);
      if (denyMutations && mutating) continue;
      out.push({ tool, mutating });
    }
    return out;
  }

  function checkToolPermission(profile, backend, tool) {
    if (!isToolAllowedByPatterns(profile, backend, tool.name)) {
      throw new GatewayError(
        "TOOL_NOT_ALLOWED",
        `Tool "${backend.id}:${tool.name}" is disallowed by profile "${profile.id}"`,
      );
    }
    const denyMutations = Boolean(profile.readOnly || profile.denyMutations || profile.mutatesRepos === false);
    const mutating = isToolMutating(tool, backend);
    if (denyMutations && mutating) {
      throw new GatewayError(
        "MUTATION_DENIED",
        `Tool "${backend.id}:${tool.name}" is blocked for read-only profile "${profile.id}"`,
      );
    }
    return mutating;
  }

  async function listBackends(args = {}, callerContext = {}) {
    ensureOpen();
    const profile = resolveProfile(args?.profile, callerContext);
    const refresh = Boolean(args?.refresh);
    const results = [];

    for (const backendId of profile.allowedBackends) {
      const backend = config.backends[backendId];
      const client = clients.get(backendId);
      if (!backend || !client) continue;

      let refreshError = null;
      if (refresh && backend.enabled !== false) {
        try {
          await client.ensureConnected({ signal: callerContext?.signal });
        } catch (err) {
          refreshError = {
            code: err?.code || "BACKEND_CONNECT_FAILED",
            message: redactString(err?.message || "Failed to connect"),
          };
        }
      }

      const status = client.status();
      const allowedCount = status.connected
        ? filterAllowedTools(profile, backend, client.tools).length
        : null;

      results.push({
        id: backend.id,
        description: backend.description,
        transport: backend.transport,
        enabled: status.enabled,
        ...(status.disabledReason ? { disabledReason: status.disabledReason } : {}),
        health: status.health,
        connected: status.connected,
        circuitState: status.circuit.state,
        retryAfterMs: status.circuit.retryAfterMs,
        toolCount: allowedCount,
        ...(refreshError ? { refreshError } : {}),
      });
    }

    return {
      profile: profile.id,
      readOnly: Boolean(profile.readOnly || profile.denyMutations || profile.mutatesRepos === false),
      eagerToolsCount: profile.eagerTools?.length ?? 0,
      backends: results,
    };
  }

  async function searchTools(args = {}, callerContext = {}) {
    ensureOpen();
    const profile = resolveProfile(args?.profile, callerContext);
    const limit = Math.max(1, Math.min(50, Number.isInteger(args?.limit) ? args.limit : 15));
    const query = String(args?.query ?? "").trim().toLowerCase();
    const terms = query ? query.split(/\s+/).filter(Boolean) : [];

    let targetBackendIds;
    if (typeof args?.backend === "string" && args.backend.trim()) {
      const { backend } = requireAllowedBackend(profile, args.backend);
      targetBackendIds = [backend.id];
    } else {
      targetBackendIds = profile.allowedBackends.filter((id) => config.backends[id]?.enabled !== false);
    }

    const matches = [];
    const errors = [];
    let backendsChecked = 0;

    for (const backendId of targetBackendIds) {
      const backend = config.backends[backendId];
      const client = clients.get(backendId);
      if (!backend || !client) continue;
      backendsChecked += 1;

      let rawTools;
      try {
        rawTools = await client.listTools({ signal: callerContext?.signal });
      } catch (err) {
        errors.push({
          backend: backendId,
          code: err?.code || "BACKEND_UNAVAILABLE",
          message: redactString(err?.message || "Backend unavailable"),
        });
        continue;
      }

      for (const { tool, mutating } of filterAllowedTools(profile, backend, rawTools)) {
        const haystack = `${backendId} ${tool.name} ${tool.description ?? ""}`.toLowerCase();
        if (terms.length > 0 && !terms.every((term) => haystack.includes(term))) {
          continue;
        }
        let score = 0;
        if (terms.length > 0) {
          const lowerName = tool.name.toLowerCase();
          for (const term of terms) {
            if (lowerName === term) score += 10;
            else if (lowerName.includes(term)) score += 5;
            else score += 1;
          }
        }
        matches.push({
          score,
          backend: backendId,
          name: tool.name,
          summary: oneLineSummary(tool.description),
          readOnly: !mutating,
          argsHint: summarizeArgsHint(tool.inputSchema),
        });
      }
    }

    matches.sort((a, b) => b.score - a.score || a.backend.localeCompare(b.backend) || a.name.localeCompare(b.name));
    const truncated = matches.length > limit;
    const compact = matches.slice(0, limit).map(({ score: _score, ...rest }) => rest);

    return {
      profile: profile.id,
      query: query || null,
      backendsChecked,
      totalMatches: matches.length,
      truncated,
      matches: compact,
      ...(errors.length ? { errors } : {}),
    };
  }

  async function describeTools(args = {}, callerContext = {}) {
    ensureOpen();
    const profile = resolveProfile(args?.profile, callerContext);
    const { backend, client } = requireAllowedBackend(profile, args?.backend);

    const requested = [];
    if (typeof args?.tool === "string" && args.tool.trim()) requested.push(args.tool.trim());
    if (Array.isArray(args?.tools)) {
      for (const item of args.tools) {
        if (typeof item === "string" && item.trim()) requested.push(item.trim());
      }
    }
    const uniqueNames = [...new Set(requested)];
    if (uniqueNames.length === 0) {
      throw new GatewayError("INVALID_INPUT", "Provide tool or tools[] to describe");
    }
    if (uniqueNames.length > 20) {
      throw new GatewayError("INVALID_INPUT", "At most 20 tools may be described at once");
    }

    await client.listTools({ signal: callerContext?.signal });

    const described = [];
    for (const toolName of uniqueNames) {
      const tool = client.toolsByName.get(toolName);
      if (!tool) {
        throw new GatewayError("UNKNOWN_TOOL", `Tool "${backend.id}:${toolName}" was not found`);
      }
      const mutating = checkToolPermission(profile, backend, tool);
      described.push({
        name: tool.name,
        description: tool.description ?? "",
        readOnly: !mutating,
        annotations: tool.annotations ?? null,
        inputSchema: tool.inputSchema ?? { type: "object" },
      });
    }

    return {
      profile: profile.id,
      backend: backend.id,
      tools: described,
    };
  }

  async function runTool(args = {}, callerContext = {}) {
    ensureOpen();
    const startedAt = now();
    const profileIdForLog = callerContext.pinnedProfile ?? pinnedProfile ?? args?.profile ?? config.defaultProfile ?? "unknown";
    const backendForLog = typeof args?.backend === "string" ? args.backend.trim() : "";
    const toolForLog = typeof args?.tool === "string" ? args.tool.trim() : "";
    const redactedArgs = redactValue(args?.arguments ?? {});

    const callerId = typeof callerContext.clientId === "string" && callerContext.clientId ? callerContext.clientId : null;

    const logOutcome = ({ decision, status, errorCode = null, errorMessage = null, effectiveProfile = profileIdForLog }) => {
      recordDebugEntry({
        id: nextCallSeq++,
        timestamp: new Date(now()).toISOString(),
        callerId,
        profile: redactString(effectiveProfile, 64),
        backend: backendForLog ? redactString(backendForLog, 80) : null,
        tool: toolForLog ? redactString(toolForLog, 120) : null,
        decision,
        status,
        latencyMs: Math.max(0, now() - startedAt),
        errorCode,
        errorMessage: errorMessage ? redactString(errorMessage, 200) : null,
        redactedArgs,
      });
    };

    let profile;
    try {
      await callerContext.assertAuthorized?.();
      profile = resolveProfile(args?.profile, callerContext);
      if (!toolForLog) {
        throw new GatewayError("INVALID_INPUT", "tool must be a non-empty string");
      }
      const { backend, client } = requireAllowedBackend(profile, backendForLog);

      // Fail closed on pattern rules before hitting the backend.
      if (!isToolAllowedByPatterns(profile, backend, toolForLog)) {
        throw new GatewayError(
          "TOOL_NOT_ALLOWED",
          `Tool "${backend.id}:${toolForLog}" is disallowed by profile "${profile.id}"`,
        );
      }

      if (args?.arguments !== undefined && (typeof args.arguments !== "object" || args.arguments === null || Array.isArray(args.arguments))) {
        throw new GatewayError("INVALID_INPUT", "arguments must be an object");
      }

      const signal = callerContext?.signal;
      const backendDeadline = clampTimeoutMs(backend.timeoutMs, DEFAULT_TIMEOUT_MS);
      let totalBudgetMs = backendDeadline;
      if (args?.timeoutMs !== undefined) {
        if (!Number.isInteger(args.timeoutMs) || args.timeoutMs < MIN_TIMEOUT_MS || args.timeoutMs > MAX_TIMEOUT_MS) {
          throw new GatewayError("INVALID_INPUT", `timeoutMs must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`);
        }
        totalBudgetMs = args.timeoutMs;
      }
      const countTimeoutFailure = args?.timeoutMs === undefined || totalBudgetMs >= backendDeadline;
      const deadlineAt = startedAt + totalBudgetMs;

      const listBudgetMs = deadlineAt - now();
      if (listBudgetMs <= 0) {
        throw new GatewayError("BACKEND_TIMEOUT", `Call deadline (${totalBudgetMs}ms) expired before backend discovery for ${backend.id}:${toolForLog}`);
      }
      // Streamable HTTP backends without a persistent GET SSE stream cannot push list_changed notifications between calls.
      const permissionRestricted = Boolean(
        profile.readOnly ||
        profile.denyMutations ||
        profile.mutatesRepos === false ||
        profile.denyTools?.length ||
        backend.denyTools?.length ||
        !profile.allowTools?.includes("*") ||
        (Array.isArray(backend.allowTools) && !backend.allowTools.includes("*")),
      );
      await client.listTools({
        timeoutMs: listBudgetMs,
        signal,
        countTimeoutFailure,
        forceRefresh: backend.transport === "http" && permissionRestricted,
      });

      const tool = client.toolsByName.get(toolForLog);
      if (!tool) {
        throw new GatewayError("UNKNOWN_TOOL", `Tool "${backend.id}:${toolForLog}" was not found`);
      }
      checkToolPermission(profile, backend, tool);

      // Revalidate caller authorization right before final backend I/O so deferred discovery cannot carry stale authority.
      await callerContext.assertAuthorized?.();

      const callBudgetMs = deadlineAt - now();
      if (callBudgetMs <= 0) {
        throw new GatewayError("BACKEND_TIMEOUT", `Call deadline (${totalBudgetMs}ms) exhausted during discovery for ${backend.id}:${toolForLog}`);
      }
      const result = await client.callTool(tool.name, args?.arguments ?? {}, {
        timeoutMs: callBudgetMs,
        signal,
        countTimeoutFailure,
        enforceExactTimeout: true,
      });
      const isToolError = Boolean(result?.isError);
      logOutcome({
        decision: "allow",
        status: isToolError ? "error" : "ok",
        errorCode: isToolError ? "TOOL_ERROR" : null,
        effectiveProfile: profile.id,
      });
      return result;
    } catch (err) {
      const code = err instanceof GatewayError ? err.code : "INTERNAL_ERROR";
      const message = redactString(err?.message || "Tool call failed");
      const isDenied =
        code === "ACCESS_DENIED" ||
        code === "UNKNOWN_PROFILE" ||
        code === "PROFILE_MISMATCH" ||
        code === "BACKEND_NOT_ALLOWED" ||
        code === "BACKEND_DISABLED" ||
        code === "TOOL_NOT_ALLOWED" ||
        code === "MUTATION_DENIED";
      logOutcome({
        decision: isDenied ? "deny" : "allow",
        status: isDenied ? "denied" : "error",
        errorCode: code,
        errorMessage: message,
        effectiveProfile: profile?.id ?? profileIdForLog,
      });
      if (err instanceof GatewayError) throw err;
      throw new GatewayError(code, message);
    }
  }

  function debugRecentCalls(args = {}, callerContext = {}) {
    ensureOpen();
    const profile = resolveProfile(args?.profile, callerContext);
    const limit = Math.max(1, Math.min(100, Number.isInteger(args?.limit) ? args.limit : 20));
    const backendFilter = typeof args?.backend === "string" && args.backend.trim() ? args.backend.trim() : null;
    const statusFilter = args?.status && args.status !== "all" ? args.status : null;
    const isPinned = Boolean(callerContext.pinnedProfile ?? pinnedProfile);
    const callerId = typeof callerContext.clientId === "string" && callerContext.clientId ? callerContext.clientId : null;

    const entries = recentCalls.map((item) => item.entry);
    const callerScoped = entries.filter((entry) => {
      if (callerId) return entry.callerId === callerId;
      if (isPinned && entry.profile !== profile.id) return false;
      return true;
    });

    const filtered = callerScoped.filter((entry) => {
      if (backendFilter && entry.backend !== backendFilter) return false;
      if (statusFilter && entry.status !== statusFilter) return false;
      return true;
    });

    const slice = filtered.slice(-limit).reverse().map(({ callerId: _callerId, ...rest }) => rest);
    return {
      profile: profile.id,
      capacity: ringCapacity,
      totalBuffered: callerScoped.length,
      returned: slice.length,
      calls: slice,
    };
  }

  async function resolveEagerTools(callerContext = {}) {
    const profile = resolveProfile(undefined, callerContext);
    if (!profile.eagerTools || profile.eagerTools.length === 0) return [];

    const out = [];
    for (const spec of profile.eagerTools.slice(0, MAX_EAGER_TOOLS)) {
      let resolved;
      try {
        resolved = requireAllowedBackend(profile, spec.backend);
      } catch {
        continue;
      }
      const { backend, client } = resolved;
      try {
        await client.listTools({ signal: callerContext?.signal });
      } catch {
        continue;
      }
      const tool = client.toolsByName.get(spec.tool);
      if (!tool) continue;
      try {
        checkToolPermission(profile, backend, tool);
      } catch {
        continue;
      }
      const exposedName = spec.alias || `${backend.id}__${tool.name}`;
      out.push({
        exposedName,
        backend: backend.id,
        toolName: tool.name,
        definition: {
          name: exposedName,
          description: `[${backend.id}] ${tool.description ?? ""}`.trim(),
          annotations: tool.annotations,
          inputSchema: tool.inputSchema ?? { type: "object" },
        },
      });
    }
    return out;
  }

  async function listToolsForCaller(callerContext = {}) {
    ensureOpen();
    const eager = await resolveEagerTools(callerContext);
    return [...META_TOOLS, ...eager.map((entry) => entry.definition)];
  }

  async function callToolByName(name, args = {}, callerContext = {}) {
    ensureOpen();
    if (name === "gateway_list_backends") return { kind: "json", payload: await listBackends(args, callerContext) };
    if (name === "gateway_search_tools") return { kind: "json", payload: await searchTools(args, callerContext) };
    if (name === "gateway_describe") return { kind: "json", payload: await describeTools(args, callerContext) };
    if (name === "gateway_run_tool") return { kind: "mcp", result: await runTool(args, callerContext) };
    if (name === "gateway_debug_recent_calls") return { kind: "json", payload: debugRecentCalls(args, callerContext) };

    const eager = await resolveEagerTools(callerContext);
    const match = eager.find((entry) => entry.exposedName === name);
    if (match) {
      return {
        kind: "mcp",
        result: await runTool({ backend: match.backend, tool: match.toolName, arguments: args }, callerContext),
      };
    }
    throw new GatewayError("UNKNOWN_TOOL", `Unknown tool: ${name}`, { topLevel: true });
  }

  async function close() {
    closed = true;
    await Promise.allSettled([...clients.values()].map((client) => client.close()));
  }

  function readinessSummary() {
    const backendStates = {};
    for (const [id, backend] of Object.entries(config.backends)) {
      const client = clients.get(id);
      backendStates[id] = {
        transport: backend.transport,
        enabled: backend.enabled !== false,
        health: client?.status()?.health ?? "idle",
        source: backend.source,
      };
    }
    return {
      status: "ok",
      server: "tool-gateway",
      defaultProfile: config.defaultProfile,
      pinnedProfile: pinnedProfile ?? null,
      excludedBackends: config.excludedBackends ?? [],
      profiles: Object.keys(config.profiles),
      backends: backendStates,
      metaTools: META_TOOLS.map((t) => t.name),
      rawValueExposed: false,
    };
  }

  return {
    listBackends,
    searchTools,
    describeTools,
    runTool,
    debugRecentCalls,
    listToolsForCaller,
    callToolByName,
    close,
    readinessSummary,
    getClient: (id) => clients.get(id),
  };
}
