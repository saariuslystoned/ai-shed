#!/usr/bin/env node
// Portable zero-dependency stdio-to-HTTP JSON-RPC 2.0 MCP bridge for ai-shed tool-gateway.
// Works identically across macOS and Linux (Omarchy) operator terminals without hardcoded paths.
//
//   AI_SHED_TOOL_GATEWAY_URL=https://worker-1.<tailnet>/mcp \
//   AI_SHED_TOOL_GATEWAY_TOKEN_CMD="/path/to/token-helper" \
//   node tool-gateway/client-proxy.mjs [--profile <name>] [--check]

import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { readSseJsonRpcResponse, parseSseJsonRpc } from "./backend-client.mjs";
import { toolEnv } from "../acp-runtime/tool-env.mjs";
import { GatewayError, sanitizeUrlForDisplay, validateBackendUrl } from "./config.mjs";
import { redactString } from "./redaction.mjs";

const DEFAULT_TIMEOUT_MS = 310_000;
const MAX_PROXY_TIMEOUT_MS = 360_000;
const TOKEN_CMD_TIMEOUT_MS = 10_000;
const TOKEN_CMD_MAX_BYTES = 64 * 1024;
const TOKEN_CMD_KILL_GRACE_MS = 250;
const IDEMPOTENT_METHODS = new Set(["initialize", "ping", "tools/list"]);
const RETRY_DELAYS_MS = [150, 400];

function killProcessTree(child, sig = "SIGTERM") {
  if (!child?.pid) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, sig);
      return;
    } catch {
      // Fallback to direct child signal if process group already exited.
    }
  }
  try {
    child.kill(sig);
  } catch {
    // Ignore already-exited child.
  }
}

function isProcessGroupAlive(pgid) {
  if (process.platform === "win32" || !pgid) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function reapProcessGroup(child, graceMs = TOKEN_CMD_KILL_GRACE_MS) {
  killProcessTree(child, "SIGTERM");
  if (process.platform === "win32" || !child?.pid) return;
  const pgid = child.pid;
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isProcessGroupAlive(pgid)) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  if (isProcessGroupAlive(pgid)) {
    killProcessTree(child, "SIGKILL");
    const killDeadline = Date.now() + 500;
    while (Date.now() < killDeadline && isProcessGroupAlive(pgid)) {
      await new Promise((r) => setTimeout(r, 20));
    }
  }
}

function defaultExecTokenCmd(file, args, options = {}) {
  const timeoutMs = options.timeout ?? TOKEN_CMD_TIMEOUT_MS;
  const maxBuffer = options.maxBuffer ?? TOKEN_CMD_MAX_BYTES;
  const signal = options.signal ?? null;

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error("The operation was aborted");
      err.name = "AbortError";
      reject(err);
      return;
    }

    const child = spawn(file, args, {
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });

    const stdoutChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let aborted = false;
    let timedOut = false;
    let overflowed = false;
    let reapPromise = null;

    const terminateChild = () => {
      reapPromise ??= reapProcessGroup(child, TOKEN_CMD_KILL_GRACE_MS);
    };

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      if (signal) signal.removeEventListener("abort", onAbort);
    };

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(value);
    };

    const onAbort = () => {
      aborted = true;
      terminateChild();
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminateChild();
    }, timeoutMs);
    timeoutTimer.unref?.();

    child.stdout?.on("data", (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBuffer) {
        overflowed = true;
        terminateChild();
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderrBytes += chunk.length;
      if (stderrBytes > maxBuffer) {
        overflowed = true;
        terminateChild();
      }
    });

    child.once("error", (err) => finish(err));
    child.once("close", async (code, sig) => {
      // Wait for process-group escalation (SIGTERM -> SIGKILL) even when the outer shell exits
      // before SIGTERM-resistant descendants with redirected stdio terminate.
      if (reapPromise) {
        await reapPromise.catch(() => {});
      }
      if (aborted) {
        const err = new Error("The operation was aborted");
        err.name = "AbortError";
        finish(err);
        return;
      }
      if (timedOut) {
        finish(new Error(`Token command timed out after ${timeoutMs}ms`));
        return;
      }
      if (overflowed) {
        finish(new Error("Token command output exceeded buffer limit"));
        return;
      }
      if (code !== 0) {
        finish(new Error(`Token command exited with ${sig ? `signal ${sig}` : `code ${code}`}`));
        return;
      }
      finish(null, { stdout: Buffer.concat(stdoutChunks).toString("utf8") });
    });
  });
}

export function parseProxyArgs(argv = []) {
  const opts = {
    check: false,
    url: null,
    profile: null,
    timeoutMs: null,
  };
  const takeValue = (flag, index) => {
    if (index + 1 >= argv.length) throw new GatewayError("INVALID_ARGS", `${flag} requires a value`);
    return argv[index + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") opts.check = true;
    else if (arg === "--url") opts.url = takeValue(arg, i++);
    else if (arg === "--profile") opts.profile = takeValue(arg, i++);
    else if (arg === "--timeout-ms") opts.timeoutMs = Number(takeValue(arg, i++));
    else throw new GatewayError("INVALID_ARGS", `Unknown argument: ${arg}`);
  }
  return opts;
}

export function resolveProxyConfig({ opts = {}, env = process.env } = {}) {
  env = toolEnv(env);
  const rawUrl = (opts.url ?? env?.AI_SHED_TOOL_GATEWAY_URL ?? "").trim();
  if (!rawUrl) {
    throw new GatewayError(
      "GATEWAY_URL_REQUIRED",
      "Set AI_SHED_TOOL_GATEWAY_URL (e.g. https://worker-1.<tailnet>/mcp or http://127.0.0.1:8766/mcp) or pass --url",
    );
  }
  const url = validateBackendUrl(rawUrl);
  const profile = (opts.profile ?? env?.AI_SHED_TOOL_GATEWAY_PROFILE ?? "").trim() || null;
  const tokenCmd = (env?.AI_SHED_TOOL_GATEWAY_TOKEN_CMD ?? "").trim() || null;
  const staticToken = (env?.AI_SHED_TOOL_GATEWAY_TOKEN ?? "").trim() || null;
  if (!tokenCmd && !staticToken) {
    throw new GatewayError(
      "GATEWAY_TOKEN_REQUIRED",
      "Fail-closed: set AI_SHED_TOOL_GATEWAY_TOKEN_CMD or AI_SHED_TOOL_GATEWAY_TOKEN",
    );
  }
  const timeoutRaw = opts.timeoutMs ?? (env?.AI_SHED_TOOL_GATEWAY_TIMEOUT_MS ? Number(env.AI_SHED_TOOL_GATEWAY_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS);
  const timeoutMs = Number.isInteger(timeoutRaw) && timeoutRaw >= 500 && timeoutRaw <= MAX_PROXY_TIMEOUT_MS ? timeoutRaw : DEFAULT_TIMEOUT_MS;
  return {
    url,
    profile,
    tokenCmd,
    tokenSource: tokenCmd ? "token-cmd" : "env",
    staticToken,
    timeoutMs,
  };
}

export function createTokenProvider(config, { execImpl = defaultExecTokenCmd, closeSignal = null } = {}) {
  let cached = config.staticToken || null;
  let active = null; // { promise, controller, waiters }
  const activeRuns = new Set();

  function abortActive(reason) {
    for (const runEntry of activeRuns) {
      runEntry.controller.abort(reason);
    }
  }

  const onProviderClose = () => {
    abortActive(new GatewayError("PROXY_CLOSED", "Client proxy is closed"));
  };
  if (closeSignal) {
    closeSignal.addEventListener("abort", onProviderClose, { once: true });
  }

  async function resolveToken({ forceRefresh = false, signal = null } = {}) {
    if (closeSignal?.aborted) {
      throw new GatewayError("PROXY_CLOSED", "Client proxy is closed");
    }
    if (signal?.aborted) {
      throw new GatewayError("CANCELLED", "Request cancelled before token resolution");
    }
    if (!forceRefresh && cached) return cached;
    if (config.staticToken && !config.tokenCmd) return config.staticToken;
    if (!config.tokenCmd) {
      throw new GatewayError("GATEWAY_TOKEN_REQUIRED", "No gateway Bearer token available");
    }
    if (forceRefresh || !active) {
      const shell = process.platform === "win32" ? "cmd" : "/bin/sh";
      const shellArgs = process.platform === "win32" ? ["/c", config.tokenCmd] : ["-c", config.tokenCmd];
      const cmdController = new AbortController();
      const runEntry = {
        controller: cmdController,
        waiters: 0,
        promise: null,
      };
      activeRuns.add(runEntry);
      runEntry.promise = execImpl(shell, shellArgs, {
        timeout: TOKEN_CMD_TIMEOUT_MS,
        maxBuffer: TOKEN_CMD_MAX_BYTES,
        encoding: "utf8",
        signal: cmdController.signal,
      })
        .then(({ stdout }) => {
          const token = String(stdout ?? "").trim();
          if (!token) {
            throw new GatewayError("TOKEN_CMD_EMPTY", "AI_SHED_TOOL_GATEWAY_TOKEN_CMD produced an empty token");
          }
          cached = token;
          return token;
        })
        .catch((err) => {
          cached = null;
          if (err instanceof GatewayError) throw err;
          if (closeSignal?.aborted) {
            throw new GatewayError("PROXY_CLOSED", "Client proxy is closed");
          }
          if (err?.name === "AbortError" || cmdController.signal.aborted) {
            throw new GatewayError("CANCELLED", "Token refresh cancelled");
          }
          throw new GatewayError("TOKEN_CMD_FAILED", `Token command failed: ${redactString(err?.message || "exit error")}`);
        })
        .finally(() => {
          activeRuns.delete(runEntry);
          if (active === runEntry) active = null;
        });
      active = runEntry;
    }

    const current = active;
    current.waiters += 1;

    if (!signal) {
      try {
        return await current.promise;
      } finally {
        current.waiters = Math.max(0, current.waiters - 1);
      }
    }

    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        current.waiters = Math.max(0, current.waiters - 1);
        if (current.waiters === 0) {
          current.controller.abort(new GatewayError("CANCELLED", "Token refresh cancelled"));
        }
        reject(new GatewayError("CANCELLED", "Token refresh cancelled"));
        return;
      }
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        current.waiters = Math.max(0, current.waiters - 1);
        if (current.waiters === 0) {
          current.controller.abort(new GatewayError("CANCELLED", "Token refresh cancelled"));
        }
        reject(new GatewayError("CANCELLED", "Token refresh cancelled"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      current.promise.then(
        (tok) => {
          if (settled) return;
          settled = true;
          current.waiters = Math.max(0, current.waiters - 1);
          signal.removeEventListener("abort", onAbort);
          resolve(tok);
        },
        (err) => {
          if (settled) return;
          settled = true;
          current.waiters = Math.max(0, current.waiters - 1);
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  async function close() {
    if (closeSignal) {
      closeSignal.removeEventListener("abort", onProviderClose);
    }
    const pending = [...activeRuns];
    if (pending.length === 0) return;
    for (const entry of pending) {
      entry.controller.abort(new GatewayError("PROXY_CLOSED", "Client proxy is closed"));
    }
    // Wait briefly for all child process trees to exit before returning from shutdown.
    let guardTimer = null;
    try {
      await Promise.race([
        Promise.allSettled(pending.map((entry) => entry.promise)),
        new Promise((resolve) => {
          guardTimer = setTimeout(resolve, 1_500);
          guardTimer.unref?.();
        }),
      ]);
    } finally {
      if (guardTimer) clearTimeout(guardTimer);
    }
  }

  return {
    getToken: (opts) => resolveToken({ forceRefresh: false, ...(opts ?? {}) }),
    refreshToken: (opts) => resolveToken({ forceRefresh: true, ...(opts ?? {}) }),
    peekToken: () => cached,
    invalidate: () => {
      cached = config.tokenCmd ? null : config.staticToken;
    },
    close,
  };
}

function isTransientNetworkError(err) {
  const code = err?.cause?.code || err?.code || "";
  if (["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"].includes(code)) {
    return true;
  }
  const msg = String(err?.message || "").toLowerCase();
  return msg.includes("fetch failed") || msg.includes("socket hang up") || msg.includes("network");
}

function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

export function createClientProxy({ config, fetchImpl = globalThis.fetch, execImpl = defaultExecTokenCmd } = {}) {
  const closeController = new AbortController();
  const tokenProvider = createTokenProvider(config, { execImpl, closeSignal: closeController.signal });
  let sessionId = null;
  let sessionGeneration = 0;
  let negotiatedProtocolVersion = null;
  let lastInitParams = null;
  let sawInitializedNotification = false;
  let nextInternalRpcId = 1;
  const activeControllers = new Set();
  const inFlightRequests = new Map();
  let closed = false;

  const requestKey = (id) => `${typeof id}:${String(id)}`;

  function effectiveTimeoutFor(message) {
    const requested = message?.method === "tools/call" ? message?.params?.arguments?.timeoutMs : undefined;
    if (Number.isInteger(requested) && requested > 0) {
      return Math.min(MAX_PROXY_TIMEOUT_MS, Math.max(config.timeoutMs, requested + 10_000));
    }
    return config.timeoutMs;
  }

  async function postOnce(message, { forceTokenRefresh = false, timeoutMs = config.timeoutMs, controller: externalController = null } = {}) {
    if (closed) {
      throw new GatewayError("PROXY_CLOSED", "Client proxy is closed");
    }
    const controller = externalController ?? new AbortController();
    const onCloseAbort = () => controller.abort(new GatewayError("PROXY_CLOSED", "Client proxy is closed"));
    closeController.signal.addEventListener("abort", onCloseAbort, { once: true });
    let timer = null;
    try {
      if (controller.signal.aborted || closed) {
        throw new GatewayError(closed ? "PROXY_CLOSED" : "CANCELLED", closed ? "Client proxy is closed" : "Request cancelled by caller");
      }
      const token = forceTokenRefresh
        ? await tokenProvider.refreshToken({ signal: controller.signal })
        : await tokenProvider.getToken({ signal: controller.signal });
      if (closed || controller.signal.aborted) {
        throw new GatewayError(closed ? "PROXY_CLOSED" : "CANCELLED", closed ? "Client proxy is closed" : "Request cancelled by caller");
      }
      const requestGen = sessionGeneration;
      const headers = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      };
      if (config.profile) headers["x-gateway-profile"] = config.profile;
      if (sessionId) headers["mcp-session-id"] = sessionId;
      if (message?.method !== "initialize" && negotiatedProtocolVersion) {
        headers["mcp-protocol-version"] = negotiatedProtocolVersion;
      }

      activeControllers.add(controller);
      timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
      timer.unref?.();

      const response = await fetchImpl(config.url, {
        method: "POST",
        headers,
        body: JSON.stringify(message),
        redirect: "manual",
        signal: controller.signal,
      });

      if (response.status >= 300 && response.status < 400) {
        throw new GatewayError("GATEWAY_REDIRECT_REFUSED", `Gateway attempted HTTP redirect (${response.status}); refused`);
      }

      const sid = response.headers?.get?.("mcp-session-id");
      if (message?.method === "initialize" && response.ok && sid && sessionGeneration === requestGen) {
        sessionId = sid;
      }
      const contentType = String(response.headers?.get?.("content-type") ?? "").toLowerCase();
      if (response.status === 202 || response.status === 204) {
        return { ok: response.ok, status: response.status, headers: response.headers, bodyText: "", rpc: null };
      }
      if (response.ok && contentType.includes("text/event-stream")) {
        const rpc = await readSseJsonRpcResponse(response, message?.id);
        if (message?.method === "initialize" && rpc?.result?.protocolVersion && sessionGeneration === requestGen) {
          negotiatedProtocolVersion = String(rpc.result.protocolVersion);
        }
        return { ok: response.ok, status: response.status, headers: response.headers, bodyText: "", rpc };
      }
      const bodyText = await response.text();
      if (message?.method === "initialize" && response.ok && bodyText) {
        try {
          const parsedInit = JSON.parse(bodyText);
          if (parsedInit?.result?.protocolVersion && sessionGeneration === requestGen) {
            negotiatedProtocolVersion = String(parsedInit.result.protocolVersion);
          }
        } catch {
          // Ignore non-JSON body; handled cleanly by caller.
        }
      }
      return {
        ok: response.ok,
        status: response.status,
        headers: response.headers,
        bodyText,
        rpc: null,
      };
    } catch (err) {
      if (err instanceof GatewayError) throw err;
      if (closed) throw new GatewayError("PROXY_CLOSED", "Client proxy is closed");
      if (controller.signal.aborted) {
        if (controller.signal.reason instanceof GatewayError && controller.signal.reason.code === "CANCELLED") {
          throw controller.signal.reason;
        }
        throw new GatewayError("GATEWAY_TIMEOUT", `Gateway request timed out after ${timeoutMs}ms`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
      activeControllers.delete(controller);
      closeController.signal.removeEventListener("abort", onCloseAbort);
    }
  }

  async function reinitializeSession({ signal = null } = {}) {
    if (closed || signal?.aborted) return false;
    sessionId = null;
    sessionGeneration += 1;
    const initController = new AbortController();
    const onAbort = () => initController.abort(signal?.reason);
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    try {
      const initRes = await postOnce(
        {
          jsonrpc: "2.0",
          id: `proxy-reinit-${nextInternalRpcId++}`,
          method: "initialize",
          params: lastInitParams ?? { protocolVersion: "2025-06-18" },
        },
        { timeoutMs: Math.min(config.timeoutMs, 15_000), controller: initController },
      );
      if (!initRes.ok || closed || signal?.aborted) return false;
      if (sawInitializedNotification) {
        await postOnce(
          { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
          { timeoutMs: Math.min(config.timeoutMs, 10_000), controller: initController },
        ).catch(() => {});
      }
      return !closed && !signal?.aborted;
    } finally {
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  }

  async function forward(message, { signal = null } = {}) {
    if (closed) {
      throw new GatewayError("PROXY_CLOSED", "Client proxy is closed");
    }
    if (signal?.aborted) {
      return null;
    }
    const isRequest = message && message.id !== undefined && message.id !== null;
    const method = message?.method;
    if (method === "notifications/cancelled") {
      const targetId = message?.params?.requestId;
      // Forward upstream cancellation immediately before aborting our local HTTP socket.
      const upstreamCancel = postOnce(message, { timeoutMs: Math.min(config.timeoutMs, 2_000) }).catch(() => {});
      if (targetId !== undefined && targetId !== null) {
        const key = requestKey(targetId);
        const entry = inFlightRequests.get(key);
        if (entry) {
          entry.cancelledByCaller = true;
          inFlightRequests.delete(key);
          entry.controller.abort(new GatewayError("CANCELLED", redactString(message?.params?.reason || "Cancelled by caller")));
        }
      }
      await upstreamCancel;
      return null;
    }

    if (method === "initialize") {
      lastInitParams = message?.params ?? { protocolVersion: "2025-06-18" };
    } else if (method === "notifications/initialized") {
      sawInitializedNotification = true;
    }

    const canRetryTransport = IDEMPOTENT_METHODS.has(method);
    const maxAttempts = canRetryTransport ? RETRY_DELAYS_MS.length + 1 : 1;
    const timeoutMs = effectiveTimeoutFor(message);
    const requestEntry = isRequest ? { controller: new AbortController(), cancelledByCaller: false } : null;
    const onExternalAbort = () => {
      if (requestEntry) {
        requestEntry.cancelledByCaller = true;
        requestEntry.controller.abort(signal?.reason);
      }
    };
    if (signal && requestEntry) {
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const reqKey = isRequest ? requestKey(message.id) : null;
    if (reqKey && requestEntry) {
      inFlightRequests.set(reqKey, requestEntry);
    }

    let response;
    let refreshedOnce = false;
    let reinitializedOnce = false;
    try {
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (requestEntry?.cancelledByCaller) return null;
        try {
          response = await postOnce(message, { forceTokenRefresh: false, timeoutMs, controller: requestEntry?.controller });
          if (response.status === 401 && config.tokenCmd && !refreshedOnce) {
            refreshedOnce = true;
            // Clear cached session bound to the old token digest before refreshing & re-initializing.
            sessionId = null;
            sessionGeneration += 1;
            await tokenProvider.refreshToken({ signal: requestEntry?.controller.signal ?? closeController.signal });
            if (closed || requestEntry?.cancelledByCaller || requestEntry?.controller.signal.aborted) {
              return null;
            }
            if (method !== "initialize" && lastInitParams !== null) {
              const recovered = await reinitializeSession({ signal: requestEntry?.controller.signal });
              if (closed || requestEntry?.cancelledByCaller || requestEntry?.controller.signal.aborted) {
                return null;
              }
              if (!recovered) {
                response = await postOnce(message, { forceTokenRefresh: false, timeoutMs, controller: requestEntry?.controller });
              } else {
                response = await postOnce(message, { forceTokenRefresh: false, timeoutMs, controller: requestEntry?.controller });
              }
            } else {
              response = await postOnce(message, { forceTokenRefresh: false, timeoutMs, controller: requestEntry?.controller });
            }
          }
          if (response.status === 404 && sessionId && method !== "initialize" && !reinitializedOnce) {
            reinitializedOnce = true;
            const recovered = await reinitializeSession({ signal: requestEntry?.controller.signal });
            if (closed || requestEntry?.cancelledByCaller || requestEntry?.controller.signal.aborted) {
              return null;
            }
            if (recovered) {
              response = await postOnce(message, { forceTokenRefresh: false, timeoutMs, controller: requestEntry?.controller });
            }
          }
          if (response.status >= 502 && response.status <= 504 && canRetryTransport && attempt + 1 < maxAttempts) {
            await sleep(RETRY_DELAYS_MS[attempt]);
            continue;
          }
          break;
        } catch (err) {
          if (requestEntry?.cancelledByCaller || (err instanceof GatewayError && err.code === "CANCELLED")) {
            return null;
          }
          if (err instanceof GatewayError) throw err;
          if (canRetryTransport && isTransientNetworkError(err) && attempt + 1 < maxAttempts) {
            await sleep(RETRY_DELAYS_MS[attempt]);
            continue;
          }
          throw new GatewayError("GATEWAY_UNREACHABLE", redactString(err?.message || "Gateway request failed"));
        }
      }
      if (requestEntry?.cancelledByCaller) return null;
    } finally {
      if (signal && requestEntry) signal.removeEventListener("abort", onExternalAbort);
      if (reqKey && inFlightRequests.get(reqKey) === requestEntry) {
        inFlightRequests.delete(reqKey);
      }
    }

    if (!response.ok) {
      let detail = `HTTP ${response.status}`;
      try {
        const parsed = JSON.parse(response.bodyText);
        if (parsed?.error?.message) detail = redactString(parsed.error.message, 200);
      } catch {
        // Ignore non-JSON error body.
      }
      if (!isRequest) return null;
      return {
        jsonrpc: "2.0",
        id: message.id,
        error: {
          code: response.status === 401 || response.status === 403 ? -32001 : -32000,
          message: detail,
        },
      };
    }

    if (!isRequest || response.status === 202 || response.status === 204) {
      return null;
    }

    const contentType = String(response.headers?.get?.("content-type") ?? "").toLowerCase();
    let rpc = response.rpc;
    if (!rpc) {
      const text = response.bodyText;
      if (contentType.includes("text/event-stream")) {
        rpc = parseSseJsonRpc(text, message.id);
      } else {
        try {
          rpc = JSON.parse(text);
        } catch {
          rpc = parseSseJsonRpc(text, message.id);
        }
      }
    }
    if (!rpc || typeof rpc !== "object") {
      return {
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32603, message: "Invalid JSON-RPC response from gateway" },
      };
    }
    return rpc;
  }

  let closePromise = null;
  async function close() {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      closed = true;
      sessionGeneration += 1;
      closeController.abort(new GatewayError("PROXY_CLOSED", "Client proxy is closed"));
      for (const entry of inFlightRequests.values()) {
        entry.cancelledByCaller = true;
        entry.controller.abort(new GatewayError("PROXY_CLOSED", "Client proxy is closed"));
      }
      inFlightRequests.clear();
      for (const controller of activeControllers) {
        controller.abort(new GatewayError("PROXY_CLOSED", "Client proxy is closed"));
      }
      activeControllers.clear();
      await tokenProvider.close();
      if (sessionId) {
        const sid = sessionId;
        sessionId = null;
        const token = tokenProvider.peekToken();
        if (token) {
          try {
            await fetchImpl(config.url, {
              method: "DELETE",
              headers: {
                authorization: `Bearer ${token}`,
                "mcp-session-id": sid,
                ...(config.profile ? { "x-gateway-profile": config.profile } : {}),
              },
              redirect: "manual",
              signal: AbortSignal.timeout(1_000),
            });
          } catch {
            // Best-effort session cleanup.
          }
        }
      }
    })();
    return closePromise;
  }

  return { forward, close, getSessionId: () => sessionId };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  let opts;
  try {
    opts = parseProxyArgs(argv);
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exitCode = 2;
    return;
  }

  let config;
  try {
    config = resolveProxyConfig({ opts, env });
  } catch (err) {
    process.stderr.write(`${JSON.stringify({ status: "error", code: err.code || "CONFIG_INVALID", message: redactString(err.message), rawValueExposed: false })}\n`);
    process.exitCode = 1;
    return;
  }

  if (opts.check) {
    process.stdout.write(
      `${JSON.stringify(
        {
          status: "ok",
          url: sanitizeUrlForDisplay(config.url),
          profile: config.profile,
          tokenSource: config.tokenSource,
          timeoutMs: config.timeoutMs,
          rawValueExposed: false,
        },
        null,
        2,
      )}\n`,
    );
    return;
  }

  const proxy = createClientProxy({ config });
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const inFlight = new Set();
  const queuedRequests = new Map();
  let initPromise = null;
  let shuttingDown = false;

  const queueKey = (id) => (typeof id === "string" || typeof id === "number" ? `${typeof id}:${String(id)}` : null);

  const write = (response) => {
    if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
  };

  rl.on("line", (line) => {
    if (!line.trim() || shuttingDown) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }

    // Handle cancellation out-of-band; abort queued calls locally before dispatch so they never launch upstream.
    if (message?.method === "notifications/cancelled") {
      const targetId = message?.params?.requestId;
      const targetKey = queueKey(targetId);
      const queued = targetKey ? queuedRequests.get(targetKey) : null;
      if (queued && !queued.dispatched) {
        queued.cancelled = true;
        queuedRequests.delete(targetKey);
        queued.controller.abort(new GatewayError("CANCELLED", redactString(message?.params?.reason || "Cancelled before dispatch")));
        return;
      }
      if (queued) {
        queued.cancelled = true;
      }
      const cancelTask = proxy.forward(message).catch(() => {});
      inFlight.add(cancelTask);
      void cancelTask.finally(() => inFlight.delete(cancelTask));
      return;
    }

    const qk = message?.method !== "initialize" ? queueKey(message?.id) : null;
    const queuedEntry = qk ? { controller: new AbortController(), cancelled: false, dispatched: false } : null;
    if (qk && queuedEntry) {
      queuedRequests.set(qk, queuedEntry);
    }

    const run = async () => {
      try {
        if (message?.method !== "initialize" && initPromise) {
          await initPromise.catch(() => {});
        }
        if (shuttingDown || queuedEntry?.cancelled || queuedEntry?.controller.signal.aborted) {
          return;
        }
        if (queuedEntry) queuedEntry.dispatched = true;
        write(await proxy.forward(message, { signal: queuedEntry?.controller.signal ?? null }));
      } catch (err) {
        if (queuedEntry?.cancelled) return;
        if (message && message.id !== undefined && message.id !== null) {
          write({
            jsonrpc: "2.0",
            id: message.id,
            error: {
              code: err instanceof GatewayError && err.code.includes("TOKEN") ? -32001 : -32000,
              message: redactString(err?.message || "Gateway proxy error"),
            },
          });
        }
      } finally {
        if (qk && queuedRequests.get(qk) === queuedEntry) {
          queuedRequests.delete(qk);
        }
      }
    };

    const task = run();
    if (message?.method === "initialize") {
      initPromise = task;
    }
    inFlight.add(task);
    void task.finally(() => inFlight.delete(task));
  });

  let closeProxyPromise = null;
  const closeProxyOnce = () => {
    closeProxyPromise ??= proxy.close();
    return closeProxyPromise;
  };

  const shutdownOnEof = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    rl.close();
    await Promise.allSettled([...inFlight]);
    await closeProxyOnce();
  };

  let signalShutdownPromise = null;
  const shutdownOnSignal = () => {
    signalShutdownPromise ??= (async () => {
      shuttingDown = true;
      rl.close();
      for (const [qk, entry] of queuedRequests.entries()) {
        entry.cancelled = true;
        queuedRequests.delete(qk);
        entry.controller.abort(new GatewayError("PROXY_CLOSED", "Client proxy shutting down"));
      }
      // Always abort active HTTP work and token-command subprocesses even if EOF draining already started.
      await closeProxyOnce();
      await Promise.allSettled([...inFlight]);
    })();
    return signalShutdownPromise;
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

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await main();
}
