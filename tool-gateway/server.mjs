#!/usr/bin/env node
// Progressive MCP Tool Gateway server (stdio and fail-closed loopback HTTP JSON-RPC 2.0).
//
//   node tool-gateway/server.mjs                  MCP server on stdio
//   node tool-gateway/server.mjs --check          Local readiness check (no network/subprocesses/secrets)
//   node tool-gateway/server.mjs --transport http Loopback HTTP JSON-RPC 2.0 server with Bearer token auth

import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { parseHostAuthority } from "../acp-runtime/shed/http-host.mjs";
import { GatewayError, isLoopbackHostname, resolveGatewayConfig } from "./config.mjs";
import { createToolGateway } from "./gateway.mjs";
import { redactString } from "./redaction.mjs";
import { configuredEnv } from "../acp-runtime/owner-config.mjs";
import { toolEnv } from "../acp-runtime/tool-env.mjs";

const SERVER_INFO = { name: "tool-gateway", version: "0.2.9" };
const DEFAULT_PROTOCOL = "2025-06-18";
const DEFAULT_HTTP_PORT = 8766;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_SESSIONS = 64;
const SESSION_IDLE_MS = 60 * 60 * 1000;

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/i;
const CALLER_LABEL_PATTERN = /^[A-Za-z0-9_.@-]{1,64}$/;
const BEARER_PATTERN = /^Bearer[ \t]+([A-Za-z0-9._~+/=-]{16,512})$/i;
const MAX_JSONRPC_ID_CHARS = 256;

export function isValidJsonRpcId(id) {
  if (id === undefined || id === null) return true;
  if (typeof id === "string") return id.length <= MAX_JSONRPC_ID_CHARS;
  if (typeof id === "number") return Number.isFinite(id);
  return false;
}

export function parseCliArgs(argv = []) {
  const opts = {
    check: false,
    transport: null,
    profile: null,
    configPath: null,
    host: null,
    port: null,
    tokensFile: null,
    excludeBackends: [],
  };
  const takeValue = (flag, index) => {
    if (index + 1 >= argv.length) throw new GatewayError("INVALID_ARGS", `${flag} requires a value`);
    return argv[index + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") opts.check = true;
    else if (arg === "--transport") opts.transport = takeValue(arg, i++);
    else if (arg === "--profile") opts.profile = takeValue(arg, i++);
    else if (arg === "--config") opts.configPath = takeValue(arg, i++);
    else if (arg === "--host") opts.host = takeValue(arg, i++);
    else if (arg === "--port") opts.port = takeValue(arg, i++);
    else if (arg === "--tokens-file") opts.tokensFile = takeValue(arg, i++);
    else if (arg === "--exclude-backend") opts.excludeBackends.push(takeValue(arg, i++));
    else throw new GatewayError("INVALID_ARGS", `Unknown argument: ${arg}`);
  }
  return opts;
}

function isScalarRpcId(id) {
  return (typeof id === "string" && id.length <= MAX_JSONRPC_ID_CHARS) || (typeof id === "number" && Number.isFinite(id));
}

function requestRegistryKey(sessionScope, id) {
  return `${sessionScope}\0${typeof id}:${String(id)}`;
}

export function createRequestRegistry() {
  const active = new Map();
  return {
    register(sessionScope, id, externalSignal = null, meta = null) {
      const controller = new AbortController();
      const onExternalAbort = () => {
        controller.abort(externalSignal?.reason);
      };
      if (externalSignal) {
        if (externalSignal.aborted) {
          controller.abort(externalSignal.reason);
        } else {
          externalSignal.addEventListener("abort", onExternalAbort, { once: true });
        }
      }
      const hasKey = id !== undefined && id !== null;
      const key = hasKey ? requestRegistryKey(sessionScope, id) : null;
      const record = { controller, meta };
      if (key) active.set(key, record);
      return {
        signal: controller.signal,
        cleanup() {
          if (key && active.get(key) === record) active.delete(key);
          if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
        },
      };
    },
    cancel(sessionScope, id, reason) {
      if (!isScalarRpcId(id)) return false;
      const key = requestRegistryKey(sessionScope, id);
      const record = active.get(key);
      if (!record) return false;
      active.delete(key);
      const safeReason = typeof reason === "string" && reason.trim() ? redactString(reason) : "Caller cancelled request";
      record.controller.abort(new GatewayError("CANCELLED", safeReason));
      return true;
    },
    cancelWhere(predicate, reason = "Caller authorization revoked or reassigned") {
      let cancelled = 0;
      for (const [key, record] of active.entries()) {
        if (predicate(record.meta, key)) {
          active.delete(key);
          record.controller.abort(new GatewayError("ACCESS_DENIED", reason));
          cancelled += 1;
        }
      }
      return cancelled;
    },
    cancelAll() {
      for (const [key, record] of active.entries()) {
        active.delete(key);
        record.controller.abort(new GatewayError("CANCELLED", "Gateway closing"));
      }
    },
    size() {
      return active.size;
    },
  };
}

export function parseGatewayTokens(raw) {
  const entries = [];
  const seenHex = new Set();
  for (const tokenSpec of String(raw ?? "").split(/[\s,]+/).filter(Boolean)) {
    const eq = tokenSpec.indexOf("=");
    if (eq <= 0) {
      throw new GatewayError(
        "HTTP_AUTH_INVALID",
        "AI_SHED_TOOL_GATEWAY_TOKENS entries must be <sha256-hex>=<profile> or <sha256-hex>=<label>:<profile>",
      );
    }
    const rawDigest = tokenSpec.slice(0, eq);
    const rhs = tokenSpec.slice(eq + 1);
    if (!SHA256_HEX_PATTERN.test(rawDigest)) {
      throw new GatewayError("HTTP_AUTH_INVALID", "Token digest must be 64-character SHA-256 hex");
    }
    const digestHex = rawDigest.toLowerCase();
    if (seenHex.has(digestHex)) {
      throw new GatewayError("HTTP_AUTH_INVALID", "Duplicate token digest in AI_SHED_TOOL_GATEWAY_TOKENS");
    }
    seenHex.add(digestHex);

    const colon = rhs.indexOf(":");
    const label = colon > 0 ? rhs.slice(0, colon) : rhs;
    const profile = colon > 0 ? rhs.slice(colon + 1) : rhs;
    if (!CALLER_LABEL_PATTERN.test(label) || !CALLER_LABEL_PATTERN.test(profile)) {
      throw new GatewayError("HTTP_AUTH_INVALID", "Caller label and profile must match [A-Za-z0-9_.@-]{1,64}");
    }
    entries.push({
      digestHex,
      digest: Buffer.from(digestHex, "hex"),
      label,
      profile,
    });
  }
  if (entries.length === 0) {
    throw new GatewayError(
      "HTTP_AUTH_REQUIRED",
      "HTTP mode requires AI_SHED_TOOL_GATEWAY_TOKENS (<sha256-hex>=<label>:<profile>)",
    );
  }
  return entries;
}

export function createBearerAuthenticator({ env = process.env, profiles, pinnedProfile = null, tokensFile = null } = {}) {
  const resolvedTokensFile =
    (typeof tokensFile === "string" && tokensFile.trim()) ||
    (typeof env?.AI_SHED_TOOL_GATEWAY_TOKENS_FILE === "string" ? env.AI_SHED_TOOL_GATEWAY_TOKENS_FILE.trim() : "") ||
    null;

  const compileEntries = (raw) => {
    const parsed = parseGatewayTokens(raw);
    for (const entry of parsed) {
      if (profiles && !Object.hasOwn(profiles, entry.profile)) {
        throw new GatewayError(
          "UNKNOWN_PROFILE",
          `AI_SHED_TOOL_GATEWAY_TOKENS binds unknown profile "${entry.profile}"`,
        );
      }
      if (pinnedProfile && entry.profile !== pinnedProfile) {
        throw new GatewayError(
          "PROFILE_MISMATCH",
          `Token "${entry.label}" binds profile "${entry.profile}" which conflicts with server-wide --profile "${pinnedProfile}"`,
        );
      }
    }
    return parsed;
  };

  const readTokenSource = () => {
    if (resolvedTokensFile) {
      let stat;
      let rawText;
      try {
        stat = statSync(resolvedTokensFile);
        rawText = readFileSync(resolvedTokensFile, "utf8");
      } catch (err) {
        throw new GatewayError("HTTP_AUTH_INVALID", `Unable to read gateway tokens file: ${err?.message || "read error"}`);
      }
      return { raw: rawText, stamp: `${stat.mtimeMs}:${stat.size}` };
    }
    return { raw: env?.AI_SHED_TOOL_GATEWAY_TOKENS, stamp: null };
  };

  let initialSource = readTokenSource();
  let cachedRaw = initialSource.raw;
  let cachedStamp = initialSource.stamp;
  let entries = compileEntries(cachedRaw);

  const reload = () => {
    const next = readTokenSource();
    entries = compileEntries(next.raw);
    cachedRaw = next.raw;
    cachedStamp = next.stamp;
  };

  const hasActiveBinding = (clientId, profile) => {
    for (const entry of entries) {
      if (`gateway-sha256:${entry.digestHex}` === clientId && entry.profile === profile) {
        return true;
      }
    }
    return false;
  };

  const refreshIfChanged = () => {
    if (resolvedTokensFile) {
      const stat = statSync(resolvedTokensFile);
      const nextStamp = `${stat.mtimeMs}:${stat.size}`;
      if (nextStamp !== cachedStamp) {
        reload();
        return true;
      }
      return false;
    }
    const currentRaw = env?.AI_SHED_TOOL_GATEWAY_TOKENS;
    if (currentRaw !== cachedRaw) {
      reload();
      return true;
    }
    return false;
  };

  const authenticate = (headers) => {
    try {
      refreshIfChanged();
    } catch {
      throw new GatewayError("ACCESS_DENIED", "Gateway token configuration is unavailable");
    }
    const raw = headers?.authorization;
    if (typeof raw !== "string" || !raw.trim() || raw.length > 4_096) {
      throw new GatewayError("ACCESS_DENIED", "Missing or malformed Authorization header");
    }
    const match = BEARER_PATTERN.exec(raw.trim());
    if (!match) {
      throw new GatewayError("ACCESS_DENIED", "Authorization header must be Bearer <token>");
    }
    const presented = createHash("sha256").update(match[1], "utf8").digest();
    let matched = null;
    for (const entry of entries) {
      if (timingSafeEqual(presented, entry.digest)) matched = entry;
    }
    if (!matched) {
      throw new GatewayError("ACCESS_DENIED", "Bearer token was not accepted");
    }
    return {
      label: matched.label,
      profile: matched.profile,
      clientId: `gateway-sha256:${matched.digestHex}`,
    };
  };
  authenticate.reload = reload;
  authenticate.hasActiveBinding = hasActiveBinding;
  return authenticate;
}

function resolveHttpSettings({ opts = {}, env = process.env } = {}) {
  const host = (opts.host || env?.AI_SHED_TOOL_GATEWAY_HTTP_HOST || "127.0.0.1").trim();
  if (!isLoopbackHostname(host)) {
    throw new GatewayError(
      "HTTP_BIND_REFUSED",
      `HTTP host must be a loopback address (got "${host}"); publish through Tailscale Serve or Cloudflare Tunnel`,
    );
  }
  const portRaw = opts.port ?? env?.AI_SHED_TOOL_GATEWAY_HTTP_PORT;
  const port = portRaw !== undefined && String(portRaw).trim() !== "" ? Number(portRaw) : DEFAULT_HTTP_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new GatewayError("HTTP_PORT_INVALID", `Invalid HTTP port: ${portRaw}`);
  }
  const publicHosts = [];
  for (const rawEntry of String(env?.AI_SHED_TOOL_GATEWAY_PUBLIC_HOSTS ?? "").split(",")) {
    const trimmed = rawEntry.trim();
    if (!trimmed) continue;
    const parsed = parseHostAuthority(trimmed);
    if (!parsed) {
      throw new GatewayError("HTTP_PUBLIC_HOST_INVALID", `Invalid public host entry: ${trimmed}`);
    }
    publicHosts.push(parsed.port !== null ? `${parsed.name}:${parsed.port}` : parsed.name);
  }
  return { host, port, publicHosts };
}

function isAllowedHostHeader(hostHeader, { boundPort, publicHosts }) {
  const parsed = parseHostAuthority(hostHeader);
  if (!parsed) return false;
  const exact = parsed.port !== null ? `${parsed.name}:${parsed.port}` : parsed.name;
  for (const allowed of publicHosts) {
    if (allowed === exact || allowed === parsed.name) return true;
  }
  return ["127.0.0.1", "localhost", "[::1]"].includes(parsed.name) && (parsed.port === null || parsed.port === boundPort);
}

function toolJsonResult(payload, isError = false) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError,
  };
}

export async function handleMcpMessage(
  message,
  {
    gateway,
    callerContext = {},
    requestRegistry = null,
    sessionScope = callerContext?.clientId || "stdio",
    externalSignal = null,
    preRegistered = null,
  } = {},
) {
  const { id, method, params } = message ?? {};
  if (!isValidJsonRpcId(id) || typeof method !== "string" || !method) {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid JSON-RPC request" } };
  }
  const isRequest = id !== undefined && id !== null;
  const reply = (result) => (isRequest ? { jsonrpc: "2.0", id, result } : null);
  const fail = (code, text) => (isRequest ? { jsonrpc: "2.0", id, error: { code, message: text } } : null);

  switch (method) {
    case "initialize":
      return reply({
        protocolVersion: params?.protocolVersion || DEFAULT_PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    case "ping":
      return reply({});
    case "notifications/cancelled": {
      if (
        requestRegistry &&
        params &&
        typeof params === "object" &&
        !Array.isArray(params) &&
        isScalarRpcId(params.requestId)
      ) {
        requestRegistry.cancel(sessionScope, params.requestId, params.reason);
      }
      return null;
    }
    case "tools/list": {
      const reg = preRegistered ?? ((isRequest || externalSignal) && requestRegistry
        ? requestRegistry.register(sessionScope, id, externalSignal, callerContext)
        : null);
      if (reg?.signal.aborted) {
        reg.cleanup();
        if (reg.signal.reason instanceof GatewayError && reg.signal.reason.code === "ACCESS_DENIED") {
          return fail(-32001, redactString(reg.signal.reason.message));
        }
        return null;
      }
      try {
        const ctx = reg ? { ...callerContext, signal: reg.signal } : callerContext;
        return reply({ tools: await gateway.listToolsForCaller(ctx) });
      } catch (err) {
        if (reg?.signal.aborted) {
          if (reg.signal.reason instanceof GatewayError && reg.signal.reason.code === "ACCESS_DENIED") {
            return fail(-32001, redactString(reg.signal.reason.message));
          }
          return null;
        }
        throw err;
      } finally {
        reg?.cleanup();
      }
    }
    case "tools/call": {
      if (!isRequest) {
        preRegistered?.cleanup();
        return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "tools/call requires a valid non-null request id" } };
      }
      const name = params?.name;
      const args = params?.arguments ?? {};
      if (typeof name !== "string" || !name) {
        preRegistered?.cleanup();
        return fail(-32602, "tools/call requires a tool name");
      }
      const reg = preRegistered ?? (isRequest && requestRegistry
        ? requestRegistry.register(sessionScope, id, externalSignal, callerContext)
        : externalSignal
          ? { signal: externalSignal, cleanup() {} }
          : null);
      if (reg?.signal.aborted) {
        reg.cleanup();
        if (reg.signal.reason instanceof GatewayError && reg.signal.reason.code === "ACCESS_DENIED") {
          return fail(-32001, redactString(reg.signal.reason.message));
        }
        return null;
      }
      const ctx = reg ? { ...callerContext, signal: reg.signal } : callerContext;
      try {
        const outcome = await gateway.callToolByName(name, args, ctx);
        if (reg?.signal.aborted) {
          if (reg.signal.reason instanceof GatewayError && reg.signal.reason.code === "ACCESS_DENIED") {
            return fail(-32001, redactString(reg.signal.reason.message));
          }
          return null;
        }
        if (outcome.kind === "mcp") {
          return reply(outcome.result);
        }
        return reply(toolJsonResult(outcome.payload, false));
      } catch (err) {
        if (reg?.signal.aborted) {
          if (reg.signal.reason instanceof GatewayError && reg.signal.reason.code === "ACCESS_DENIED") {
            return fail(-32001, redactString(reg.signal.reason.message));
          }
          return null;
        }
        if (err instanceof GatewayError && err.code === "UNKNOWN_TOOL" && err.details?.topLevel) {
          return fail(-32602, err.message);
        }
        const code = err instanceof GatewayError ? err.code : "INTERNAL_ERROR";
        const messageText = redactString(err?.message || "Gateway tool call failed", 320);
        const details = err instanceof GatewayError && err.details ? { ...err.details } : {};
        delete details.topLevel;
        return reply(
          toolJsonResult(
            {
              status: "error",
              code,
              message: messageText,
              ...details,
            },
            true,
          ),
        );
      } finally {
        reg?.cleanup();
      }
    }
    default:
      if (typeof method === "string" && method.startsWith("notifications/")) return null;
      return fail(-32601, `Method not found: ${method}`);
  }
}

function serveStdio({ gateway, callerContext = {} }) {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const requestRegistry = createRequestRegistry();
  const inFlight = new Set();
  let initPromise = null;
  let closing = false;

  const write = (response) => {
    if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
  };

  rl.on("line", (line) => {
    if (!line.trim() || closing) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }

    // Handle cancellation immediately without waiting behind any active tool calls.
    if (message?.method === "notifications/cancelled") {
      void handleMcpMessage(message, {
        gateway,
        callerContext,
        requestRegistry,
        sessionScope: "stdio",
      });
      return;
    }

    // Register cancellable requests immediately on receipt so cancellations during initialize abort queued calls before dispatch.
    const isCancellableMethod = message?.method === "tools/list" || message?.method === "tools/call";
    const preRegistered = isCancellableMethod && isScalarRpcId(message?.id)
      ? requestRegistry.register("stdio", message.id)
      : null;

    const run = async () => {
      try {
        if (message?.method !== "initialize" && initPromise) {
          await initPromise.catch(() => {});
        }
        if (closing || preRegistered?.signal.aborted) {
          return;
        }
        write(
          await handleMcpMessage(message, {
            gateway,
            callerContext,
            requestRegistry,
            sessionScope: "stdio",
            preRegistered,
          }),
        );
      } catch (err) {
        write({
          jsonrpc: "2.0",
          id: isValidJsonRpcId(message?.id) ? message.id : null,
          error: { code: -32603, message: redactString(err?.message || "Internal error") },
        });
      } finally {
        preRegistered?.cleanup();
      }
    };

    const task = run();
    if (message?.method === "initialize") {
      initPromise = task;
    }
    inFlight.add(task);
    void task.finally(() => inFlight.delete(task));
  });

  let closePromise = null;
  const closeGatewayOnce = () => {
    closePromise ??= gateway.close();
    return closePromise;
  };

  const shutdownOnEof = async () => {
    if (closing) return;
    closing = true;
    rl.close();
    await Promise.allSettled([...inFlight]);
    await closeGatewayOnce();
  };

  const shutdownOnSignal = async () => {
    closing = true;
    rl.close();
    requestRegistry.cancelAll();
    // Cancel active backend subprocesses/requests immediately on signal even if EOF drain already started.
    await closeGatewayOnce();
    await Promise.allSettled([...inFlight]);
  };

  rl.once("close", () => {
    void shutdownOnEof();
  });
  process.once("SIGINT", () => {
    void shutdownOnSignal().then(() => process.exit(0));
  });
  process.once("SIGTERM", () => {
    void shutdownOnSignal().then(() => process.exit(0));
  });
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw Object.assign(new Error("Request body too large"), { status: 413 });
    }
    chunks.push(chunk);
  }
  if (total === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("Invalid JSON body"), { status: 400 });
  }
}

function sendJson(res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

export async function startHttpServer({ gateway, config, env = process.env, host = "127.0.0.1", port = DEFAULT_HTTP_PORT, publicHosts = [], pinnedProfile = null, tokensFile = null } = {}) {
  if (!isLoopbackHostname(host)) {
    throw new GatewayError("HTTP_BIND_REFUSED", `HTTP host must be loopback (got "${host}")`);
  }
  const authenticate = createBearerAuthenticator({ env, profiles: config.profiles, pinnedProfile, tokensFile });
  const requestRegistry = createRequestRegistry();
  const sessions = new Map();
  let boundPort = port;

  const invalidateStaleAuthority = () => {
    for (const [sid, session] of sessions.entries()) {
      if (!authenticate.hasActiveBinding(session.clientId, session.profile)) {
        sessions.delete(sid);
      }
    }
    requestRegistry.cancelWhere((meta) => {
      if (!meta?.clientId || !meta?.pinnedProfile) return false;
      return !authenticate.hasActiveBinding(meta.clientId, meta.pinnedProfile);
    });
  };

  const MAX_SESSIONS_PER_CALLER = 8;

  const pruneSessions = (callerClientId = null) => {
    const cutoff = Date.now() - SESSION_IDLE_MS;
    for (const [sid, session] of sessions.entries()) {
      if (session.lastSeen < cutoff) sessions.delete(sid);
    }
    if (callerClientId) {
      const callerSids = [];
      for (const [sid, session] of sessions.entries()) {
        if (session.clientId === callerClientId) callerSids.push(sid);
      }
      while (callerSids.length >= MAX_SESSIONS_PER_CALLER) {
        const oldestCallerSid = callerSids.shift();
        if (!oldestCallerSid) break;
        sessions.delete(oldestCallerSid);
      }
    }
    while (sessions.size >= MAX_SESSIONS) {
      // Prefer evicting an idle session from a caller holding multiple sessions so noisy callers cannot evict single-session peers.
      const countsByCaller = new Map();
      for (const session of sessions.values()) {
        countsByCaller.set(session.clientId, (countsByCaller.get(session.clientId) ?? 0) + 1);
      }
      let victim = null;
      for (const [sid, session] of sessions.entries()) {
        if ((countsByCaller.get(session.clientId) ?? 0) > 1) {
          victim = sid;
          break;
        }
      }
      victim ??= sessions.keys().next().value;
      if (!victim) break;
      sessions.delete(victim);
    }
  };

  const server = createServer(async (req, res) => {
    try {
      const urlPath = (req.url || "/").split("?")[0];
      if (!isAllowedHostHeader(req.headers.host, { boundPort, publicHosts })) {
        sendJson(res, 403, { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Forbidden Host header" } });
        return;
      }

      if (req.method === "GET" && urlPath === "/health") {
        sendJson(res, 200, { ok: true, server: SERVER_INFO.name, version: SERVER_INFO.version });
        return;
      }

      if (urlPath !== "/mcp") {
        sendJson(res, 404, { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Not found" } });
        return;
      }

      let caller;
      try {
        caller = authenticate(req.headers);
      } catch (err) {
        sendJson(res, 401, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32001, message: redactString(err?.message || "Unauthorized") },
        });
        return;
      }

      const headerProfile = typeof req.headers["x-gateway-profile"] === "string" ? req.headers["x-gateway-profile"].trim() : "";
      if (headerProfile && headerProfile !== caller.profile) {
        sendJson(res, 403, {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32003,
            message: `X-Gateway-Profile "${headerProfile}" does not match token-bound profile "${caller.profile}"`,
          },
        });
        return;
      }

      if (req.method === "DELETE") {
        const sid = typeof req.headers["mcp-session-id"] === "string" ? req.headers["mcp-session-id"].trim() : "";
        const session = sid ? sessions.get(sid) : null;
        if (session && session.clientId === caller.clientId) {
          sessions.delete(sid);
        }
        res.writeHead(204, { "cache-control": "no-store" });
        res.end();
        return;
      }

      if (req.method !== "POST") {
        sendJson(res, 405, { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Method not allowed" } });
        return;
      }

      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, err.status || 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: err.message },
        });
        return;
      }
      if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.method !== "string" || !isValidJsonRpcId(body.id)) {
        sendJson(res, 400, {
          jsonrpc: "2.0",
          id: isValidJsonRpcId(body?.id) ? body.id : null,
          error: { code: -32600, message: "Invalid JSON-RPC request object" },
        });
        return;
      }

      // Revalidate caller token/profile after readJsonBody in case revocation or reassignment occurred during upload.
      let recheckedCaller;
      try {
        recheckedCaller = authenticate(req.headers);
        invalidateStaleAuthority();
        if (recheckedCaller.clientId !== caller.clientId || recheckedCaller.profile !== caller.profile) {
          throw new GatewayError("ACCESS_DENIED", "Caller authorization revoked or reassigned");
        }
      } catch (err) {
        const sidToDrop = typeof req.headers["mcp-session-id"] === "string" ? req.headers["mcp-session-id"].trim() : "";
        if (sidToDrop) sessions.delete(sidToDrop);
        sendJson(res, 401, {
          jsonrpc: "2.0",
          id: body.id ?? null,
          error: { code: -32001, message: redactString(err?.message || "Unauthorized") },
        });
        return;
      }

      const requestedSessionId = typeof req.headers["mcp-session-id"] === "string" ? req.headers["mcp-session-id"].trim() : "";
      let responseHeaders = {};
      if (body.method === "initialize") {
        pruneSessions(recheckedCaller.clientId);
        const newSid = randomUUID();
        sessions.set(newSid, {
          clientId: recheckedCaller.clientId,
          profile: recheckedCaller.profile,
          label: recheckedCaller.label,
          lastSeen: Date.now(),
        });
        responseHeaders["mcp-session-id"] = newSid;
      } else if (requestedSessionId) {
        const session = sessions.get(requestedSessionId);
        if (!session) {
          sendJson(res, 404, { jsonrpc: "2.0", id: body.id ?? null, error: { code: -32000, message: "Unknown MCP session" } });
          return;
        }
        if (session.clientId !== recheckedCaller.clientId || session.profile !== recheckedCaller.profile) {
          sendJson(res, 403, { jsonrpc: "2.0", id: body.id ?? null, error: { code: -32003, message: "Session belongs to another caller or binding" } });
          return;
        }
        session.lastSeen = Date.now();
        // Refresh insertion order to maintain accurate LRU eviction.
        sessions.delete(requestedSessionId);
        sessions.set(requestedSessionId, session);
        responseHeaders["mcp-session-id"] = requestedSessionId;
      }

      const sessionScope = requestedSessionId ? `${recheckedCaller.clientId}:${requestedSessionId}` : recheckedCaller.clientId;
      const assertAuthorized = () => {
        const latest = authenticate(req.headers);
        invalidateStaleAuthority();
        if (latest.clientId !== recheckedCaller.clientId || latest.profile !== recheckedCaller.profile) {
          throw new GatewayError("ACCESS_DENIED", "Caller authorization revoked or reassigned");
        }
        if (requestedSessionId) {
          const sess = sessions.get(requestedSessionId);
          if (!sess || sess.clientId !== latest.clientId || sess.profile !== latest.profile) {
            throw new GatewayError("ACCESS_DENIED", "MCP session invalidated after token change");
          }
        }
      };

      const disconnectController = new AbortController();
      const onResClose = () => {
        if (!res.writableFinished) {
          disconnectController.abort(new GatewayError("CANCELLED", "HTTP caller closed connection"));
        }
      };
      res.on("close", onResClose);

      let rpcResponse;
      try {
        rpcResponse = await handleMcpMessage(body, {
          gateway,
          callerContext: {
            pinnedProfile: recheckedCaller.profile,
            callerLabel: recheckedCaller.label,
            clientId: recheckedCaller.clientId,
            assertAuthorized,
          },
          requestRegistry,
          sessionScope,
          externalSignal: disconnectController.signal,
        });
      } finally {
        res.removeListener("close", onResClose);
      }

      if (disconnectController.signal.aborted || res.writableEnded) {
        return;
      }
      if (rpcResponse === null) {
        res.writeHead(202, { "cache-control": "no-store", ...responseHeaders });
        res.end();
        return;
      }
      sendJson(res, 200, rpcResponse, responseHeaders);
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32603, message: redactString(err?.message || "Internal server error") },
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      const addr = server.address();
      if (addr && typeof addr === "object") boundPort = addr.port;
      resolve();
    });
  });

  return {
    server,
    host,
    port: boundPort,
    url: `http://${host === "::1" ? "[::1]" : host}:${boundPort}/mcp`,
    reloadTokens: () => {
      authenticate.reload();
      invalidateStaleAuthority();
    },
    close: async () => {
      requestRegistry.cancelAll();
      // Abort active backend work first so in-flight HTTP handlers unblock before closing sockets.
      await gateway.close();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  env = configuredEnv(toolEnv(env));
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exitCode = 2;
    return;
  }

  const requestedProfile = (opts.profile ?? env?.AI_SHED_TOOL_GATEWAY_PROFILE ?? "").trim() || null;

  let config;
  try {
    config = resolveGatewayConfig({
      env,
      configPath: opts.configPath || undefined,
      excludeBackends: opts.excludeBackends,
      targetProfile: requestedProfile,
    });
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ status: "error", code: err.code || "INVALID_CONFIG", message: redactString(err.message), rawValueExposed: false }, null, 2)}\n`);
    process.exitCode = 1;
    return;
  }

  const transport = (opts.transport || env?.AI_SHED_TOOL_GATEWAY_TRANSPORT || "stdio").trim();
  if (transport !== "stdio" && transport !== "http") {
    process.stderr.write(`Invalid transport "${transport}"; expected stdio or http\n`);
    process.exitCode = 2;
    return;
  }

  let gateway;
  try {
    gateway = createToolGateway({
      config,
      pinnedProfile: requestedProfile,
      env,
    });
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ status: "error", code: err.code || "GATEWAY_INIT_FAILED", message: redactString(err.message), rawValueExposed: false }, null, 2)}\n`);
    process.exitCode = 1;
    return;
  }

  if (opts.check) {
    process.stdout.write(`${JSON.stringify({ ...gateway.readinessSummary(), transport }, null, 2)}\n`);
    await gateway.close();
    return;
  }

  if (transport === "http") {
    try {
      const httpSettings = resolveHttpSettings({ opts, env });
      const running = await startHttpServer({
        gateway,
        config,
        env,
        ...httpSettings,
        pinnedProfile: requestedProfile,
        tokensFile: opts.tokensFile,
      });
      process.stderr.write(`tool-gateway listening on ${running.url}\n`);
      const onSighup = () => {
        try {
          running.reloadTokens();
        } catch (err) {
          process.stderr.write(`tool-gateway SIGHUP token reload failed: ${redactString(err?.message || "invalid token config")}\n`);
        }
      };
      process.on("SIGHUP", onSighup);
      const shutdown = async () => {
        process.removeListener("SIGHUP", onSighup);
        await running.close();
        process.exit(0);
      };
      process.once("SIGINT", () => void shutdown());
      process.once("SIGTERM", () => void shutdown());
    } catch (err) {
      await gateway.close();
      process.stderr.write(`${JSON.stringify({ status: "error", code: err.code || "HTTP_START_FAILED", message: redactString(err.message) })}\n`);
      process.exitCode = 1;
    }
    return;
  }

  serveStdio({ gateway, callerContext: requestedProfile ? { pinnedProfile: requestedProfile } : {} });
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await main();
}
