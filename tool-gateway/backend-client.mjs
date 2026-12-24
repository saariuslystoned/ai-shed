import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { CircuitBreaker } from "./circuit-breaker.mjs";
import { DEFAULT_TIMEOUT_MS, GatewayError, MAX_TIMEOUT_MS, MIN_TIMEOUT_MS } from "./config.mjs";
import { redactString } from "./redaction.mjs";

const SAFE_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "NODE_ENV",
  "TERM",
  "SystemRoot",
  "COMSPEC",
]);

const PROTOCOL_VERSION = "2025-06-18";
const CLIENT_INFO = { name: "ai-shed-tool-gateway", version: "0.2.9" };
const MAX_STDERR_BYTES = 4_096;
const MAX_TOOL_PAGES = 16;

export function buildChildEnv(backend, parentEnv = process.env) {
  const out = {};
  for (const key of SAFE_ENV_KEYS) {
    if (typeof parentEnv[key] === "string") out[key] = parentEnv[key];
  }
  for (const key of backend.passEnv ?? []) {
    if (typeof parentEnv[key] === "string") out[key] = parentEnv[key];
  }
  if (backend.env && typeof backend.env === "object") {
    for (const [key, value] of Object.entries(backend.env)) {
      if (value === null || value === undefined) delete out[key];
      else out[key] = String(value);
    }
  }
  return out;
}

export function clampTimeoutMs(requested, fallback = DEFAULT_TIMEOUT_MS) {
  const base = Number.isFinite(requested) ? Math.trunc(requested) : fallback;
  return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, base));
}

function isJsonRpcResponse(msg) {
  return Boolean(
    msg &&
    typeof msg === "object" &&
    !Array.isArray(msg) &&
    typeof msg.method !== "string" &&
    ("result" in msg || "error" in msg),
  );
}

function makeCancelledError(signal, fallback = "Caller cancelled request") {
  const reason = signal?.reason;
  const text = reason instanceof Error ? reason.message : typeof reason === "string" ? reason : fallback;
  return new GatewayError("CANCELLED", redactString(text || fallback));
}

async function raceWithBudget(promise, { timeoutMs, signal, backendId, operation } = {}) {
  if (signal?.aborted) {
    throw makeCancelledError(signal);
  }
  if (timeoutMs === undefined && !signal) {
    return promise;
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(makeCancelledError(signal));
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new GatewayError("BACKEND_TIMEOUT", `Backend "${backendId}" timed out on ${operation} after ${timeoutMs}ms`));
      }, Math.max(1, timeoutMs));
      timer.unref?.();
    }
    promise.then(
      (val) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

export function parseSseJsonRpc(bodyText, expectedId, { onNotification, onRequest } = {}) {
  const blocks = String(bodyText ?? "").split(/\r?\n\r?\n/);
  let fallback = null;
  for (const block of blocks) {
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const payloadText = dataLines.join("\n").trim();
    if (!payloadText || payloadText === "[DONE]") continue;
    let parsed;
    try {
      parsed = JSON.parse(payloadText);
    } catch {
      continue;
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof parsed.method === "string") {
      if (parsed.id === undefined || parsed.id === null) {
        onNotification?.(parsed);
      } else {
        onRequest?.(parsed);
      }
      continue;
    }
    if (isJsonRpcResponse(parsed)) {
      if (expectedId !== undefined) {
        if (parsed.id === expectedId) return parsed;
      } else {
        fallback = parsed;
      }
    }
  }
  return expectedId !== undefined ? null : fallback;
}

export async function readSseJsonRpcResponse(response, expectedId, { onNotification, onRequest } = {}) {
  if (!response?.body || typeof response.body.getReader !== "function") {
    return parseSseJsonRpc(await response.text(), expectedId, { onNotification, onRequest });
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let fallback = null;

  const extractBlock = (block) => {
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return null;
    const payloadText = dataLines.join("\n").trim();
    if (!payloadText || payloadText === "[DONE]") return null;
    try {
      const parsed = JSON.parse(payloadText);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      return null;
    }
    return null;
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (value) buffer += decoder.decode(value, { stream: !done });
      else if (done) buffer += decoder.decode();

      for (let sep = buffer.search(/\r?\n\r?\n/); sep !== -1; sep = buffer.search(/\r?\n\r?\n/)) {
        const match = /\r?\n\r?\n/.exec(buffer.slice(sep));
        const sepLen = match ? match[0].length : 2;
        const block = buffer.slice(0, sep);
        buffer = buffer.slice(sep + sepLen);
        const parsed = extractBlock(block);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof parsed.method === "string") {
          if (parsed.id === undefined || parsed.id === null) {
            onNotification?.(parsed);
          } else {
            onRequest?.(parsed);
          }
          continue;
        }
        if (isJsonRpcResponse(parsed)) {
          if (expectedId !== undefined) {
            if (parsed.id === expectedId) {
              await reader.cancel().catch(() => {});
              return parsed;
            }
          } else {
            fallback = parsed;
          }
        }
      }

      if (done) {
        if (buffer.trim()) {
          const parsed = extractBlock(buffer);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof parsed.method === "string") {
            if (parsed.id === undefined || parsed.id === null) {
              onNotification?.(parsed);
            } else {
              onRequest?.(parsed);
            }
          } else if (isJsonRpcResponse(parsed)) {
            if (expectedId !== undefined) {
              if (parsed.id === expectedId) return parsed;
            } else {
              fallback = parsed;
            }
          }
        }
        return expectedId !== undefined ? null : fallback;
      }
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  }
}

export class BackendClient {
  constructor(backend, { env = process.env, fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
    this.backend = backend;
    this.env = env;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.breaker = new CircuitBreaker({
      failureThreshold: backend.failureThreshold,
      cooldownMs: backend.cooldownMs,
      now,
    });
    this.connected = false;
    this.closed = false;
    this.connectPromise = null;
    this.tools = [];
    this.toolsByName = new Map();
    this.toolsStale = false;
    this.toolsFetchedAt = 0;
    this.toolsTtlMs = Number.isInteger(backend.toolsTtlMs) && backend.toolsTtlMs >= 0 ? backend.toolsTtlMs : 30_000;
    this.lastConnectedAt = null;
    this.lastError = null;

    // Stdio state
    this.child = null;
    this.activePgid = null;
    this._terminatingStdio = false;
    this._pgidCleanupPromise = null;
    this.rl = null;
    this.nextRpcId = 1;
    this.pending = new Map();
    this.stderrRing = "";

    // Streamable HTTP state
    this.sessionId = null;
    this.protocolVersion = null;
    this.activeControllers = new Set();
  }

  status() {
    const breaker = this.breaker.snapshot();
    let health = "idle";
    if (this.backend.enabled === false) health = "disabled";
    else if (breaker.state === "open") health = "open_circuit";
    else if (this.connected) health = "ready";
    else if (breaker.consecutiveFailures > 0) health = "degraded";
    return {
      id: this.backend.id,
      transport: this.backend.transport,
      enabled: this.backend.enabled !== false,
      disabledReason: this.backend.disabledReason,
      connected: this.connected,
      health,
      circuit: breaker,
      toolCount: this.connected ? this.tools.length : null,
      lastConnectedAt: this.lastConnectedAt,
      lastError: this.lastError,
    };
  }

  _isTransportConnected() {
    if (!this.connected) return false;
    if (this.backend.transport === "http") return true;
    return Boolean(this.child && this.child.exitCode === null && !this.child.killed);
  }

  async _ensureTransportConnected({ timeoutMs, signal } = {}) {
    if (this.closed) {
      throw new GatewayError("BACKEND_CLOSED", `Backend "${this.backend.id}" is closed`);
    }
    if (signal?.aborted) {
      throw makeCancelledError(signal);
    }
    if (this._isTransportConnected()) return;
    this.connected = false;
    if (!this.connectPromise) {
      this.connectPromise = this._connectOnce().finally(() => {
        this.connectPromise = null;
      });
    }
    if (timeoutMs !== undefined || signal) {
      await raceWithBudget(this.connectPromise, {
        timeoutMs,
        signal,
        backendId: this.backend.id,
        operation: "connect",
      });
      return;
    }
    return this.connectPromise;
  }

  async _runWithBreaker(fn, { timeoutMs, signal, countTimeoutFailure = true, resetFailuresOnSuccess = true } = {}) {
    if (this.closed) {
      throw new GatewayError("BACKEND_CLOSED", `Backend "${this.backend.id}" is closed`);
    }
    if (this.backend.enabled === false) {
      throw new GatewayError(
        "BACKEND_DISABLED",
        this.backend.disabledReason || `Backend "${this.backend.id}" is disabled`,
      );
    }
    if (signal?.aborted) {
      throw makeCancelledError(signal);
    }

    const gate = this.breaker.canAttempt();
    if (!gate.allowed) {
      throw new GatewayError(
        "CIRCUIT_OPEN",
        `Backend "${this.backend.id}" circuit breaker is ${gate.state}; retry after ${gate.retryAfterMs}ms`,
        { backend: this.backend.id, retryAfterMs: gate.retryAfterMs, circuitState: gate.state },
      );
    }

    const startMs = this.now();
    let handshakeCompleted = this._isTransportConnected();
    try {
      await this._ensureTransportConnected({ timeoutMs, signal });
      handshakeCompleted = true;
      if (signal?.aborted) {
        throw makeCancelledError(signal);
      }
      let remainingTimeoutMs = timeoutMs;
      if (timeoutMs !== undefined) {
        const elapsed = Math.max(0, this.now() - startMs);
        if (elapsed >= timeoutMs) {
          throw new GatewayError(
            "BACKEND_TIMEOUT",
            `Backend "${this.backend.id}" timed out after ${timeoutMs}ms`,
          );
        }
        remainingTimeoutMs = Math.max(1, timeoutMs - elapsed);
      }
      const result = await fn({ remainingTimeoutMs, signal, gate });
      if (resetFailuresOnSuccess || gate.state === "half-open") {
        this.breaker.recordSuccess();
      }
      this.lastError = null;
      this.lastConnectedAt ??= this.now();
      return result;
    } catch (err) {
      if (err instanceof GatewayError && err.code === "CANCELLED") {
        // Caller cancellation is not a backend fault and must not trip the circuit breaker.
        if (gate.state === "half-open") {
          this.breaker.halfOpenProbeInFlight = false;
        }
        throw err;
      }
      if (err instanceof GatewayError && err.code === "BACKEND_RPC_ERROR" && handshakeCompleted) {
        // Application-level JSON-RPC errors on an established backend (-32602 invalid params, etc.) do not fault the circuit;
        // errors during initialize/initial discovery count as backend failures below.
        if (resetFailuresOnSuccess || gate.state === "half-open") {
          this.breaker.recordSuccess();
        }
        this.lastError = null;
        throw err;
      }
      const gwErr = err instanceof GatewayError
        ? err
        : new GatewayError("BACKEND_CALL_FAILED", redactString(err?.message || "Backend request failed"));
      this.lastError = { code: gwErr.code, message: redactString(gwErr.message) };
      if (gwErr.code === "BACKEND_SESSION_EXPIRED") {
        this.connected = false;
        this.sessionId = null;
      } else if (
        this.backend.transport === "stdio" &&
        gwErr.code !== "BACKEND_TIMEOUT" &&
        gwErr.code !== "BACKEND_REDIRECT_REFUSED"
      ) {
        await this._terminateStdio();
      }
      // Do not trip shared breaker on a caller-shortened deadline (< backend.timeoutMs).
      if (gwErr.code !== "BACKEND_TIMEOUT" || countTimeoutFailure) {
        this.breaker.recordFailure(gwErr.code);
      } else if (gate.state === "half-open") {
        // Release half-open probe slot without counting a caller-shortened deadline as a backend fault.
        this.breaker.halfOpenProbeInFlight = false;
      }
      throw gwErr;
    }
  }

  async ensureConnected({ timeoutMs, signal } = {}) {
    const wasConnected = this._isTransportConnected();
    return this._runWithBreaker(
      async ({ remainingTimeoutMs, gate }) => {
        // A half-open probe must perform actual backend I/O rather than succeeding on cached state.
        if (wasConnected && (gate.state === "half-open" || this._catalogNeedsRefresh())) {
          const budget = remainingTimeoutMs ?? clampTimeoutMs(this.backend.timeoutMs, DEFAULT_TIMEOUT_MS);
          if (this.backend.transport === "http") await this._refreshToolsHttp(budget, signal);
          else await this._refreshToolsStdio(budget, signal);
        }
        return this.tools;
      },
      { timeoutMs, signal, resetFailuresOnSuccess: true },
    );
  }

  async _connectOnce() {
    const connectTimeout = clampTimeoutMs(this.backend.timeoutMs, DEFAULT_TIMEOUT_MS);
    if (this.backend.transport === "http") {
      this.sessionId = null;
      this.protocolVersion = null;
      const initResult = await this._httpRequest(
        "initialize",
        {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: CLIENT_INFO,
        },
        { timeoutMs: connectTimeout, expectResponse: true },
      );
      this.protocolVersion = typeof initResult?.protocolVersion === "string" && initResult.protocolVersion.trim()
        ? initResult.protocolVersion.trim()
        : PROTOCOL_VERSION;
      await this._httpRequest("notifications/initialized", {}, { timeoutMs: Math.min(connectTimeout, 5_000), expectResponse: false });
      await this._refreshToolsHttp(connectTimeout);
      this.connected = true;
      return;
    }

    await this._spawnStdio();
    try {
      await this._stdioRequest(
        "initialize",
        {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: CLIENT_INFO,
        },
        connectTimeout,
      );
      this._stdioNotify("notifications/initialized", {});
      await this._refreshToolsStdio(connectTimeout);
      this.connected = true;
    } catch (err) {
      await this._terminateStdio();
      throw err;
    }
  }

  async _refreshToolsStdio(timeoutMs, signal) {
    const collected = [];
    const deadlineAt = this.now() + timeoutMs;
    let cursor;
    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      const remaining = Math.max(1, deadlineAt - this.now());
      const params = cursor ? { cursor } : {};
      const result = await this._stdioRequest("tools/list", params, remaining, { signal });
      if (Array.isArray(result?.tools)) collected.push(...result.tools);
      cursor = typeof result?.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
      if (!cursor) break;
    }
    this._setTools(collected);
  }

  async _refreshToolsHttp(timeoutMs, signal) {
    const collected = [];
    const deadlineAt = this.now() + timeoutMs;
    let cursor;
    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      const remaining = Math.max(1, deadlineAt - this.now());
      const params = cursor ? { cursor } : {};
      const result = await this._httpRequest("tools/list", params, { timeoutMs: remaining, expectResponse: true, signal });
      if (Array.isArray(result?.tools)) collected.push(...result.tools);
      cursor = typeof result?.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
      if (!cursor) break;
    }
    this._setTools(collected);
  }

  _setTools(rawTools) {
    this.tools = rawTools.filter((tool) => tool && typeof tool.name === "string");
    this.toolsByName = new Map(this.tools.map((tool) => [tool.name, tool]));
    this.toolsStale = false;
    this.toolsFetchedAt = this.now();
  }

  _catalogNeedsRefresh() {
    if (this.toolsStale) return true;
    return this.now() - this.toolsFetchedAt >= this.toolsTtlMs;
  }

  async listTools({ timeoutMs, signal, countTimeoutFailure = true, forceRefresh = false } = {}) {
    if (this.closed) {
      throw new GatewayError("BACKEND_CLOSED", `Backend "${this.backend.id}" is closed`);
    }
    if (this.backend.enabled === false) {
      throw new GatewayError(
        "BACKEND_DISABLED",
        this.backend.disabledReason || `Backend "${this.backend.id}" is disabled`,
      );
    }
    if (signal?.aborted) {
      throw makeCancelledError(signal);
    }
    const connected = this._isTransportConnected();
    if (connected && !forceRefresh && this.breaker.state === "closed" && !this._catalogNeedsRefresh()) {
      return this.tools;
    }
    const backendDeadline = clampTimeoutMs(this.backend.timeoutMs, DEFAULT_TIMEOUT_MS);
    const effectiveTimeout = timeoutMs !== undefined
      ? Math.max(1, Math.min(MAX_TIMEOUT_MS, Math.trunc(timeoutMs)))
      : backendDeadline;
    return this._runWithBreaker(
      async ({ remainingTimeoutMs, gate }) => {
        if (connected && (forceRefresh || gate.state === "half-open" || this._catalogNeedsRefresh())) {
          const budget = remainingTimeoutMs ?? effectiveTimeout;
          if (this.backend.transport === "http") await this._refreshToolsHttp(budget, signal);
          else await this._refreshToolsStdio(budget, signal);
        }
        return this.tools;
      },
      {
        timeoutMs: effectiveTimeout,
        signal,
        countTimeoutFailure,
        resetFailuresOnSuccess: !connected,
      },
    );
  }

  async callTool(toolName, args = {}, { timeoutMs, signal, countTimeoutFailure, enforceExactTimeout = false } = {}) {
    const backendDeadline = clampTimeoutMs(this.backend.timeoutMs, DEFAULT_TIMEOUT_MS);
    const effectiveTimeout = enforceExactTimeout && Number.isFinite(timeoutMs)
      ? Math.max(1, Math.min(MAX_TIMEOUT_MS, Math.trunc(timeoutMs)))
      : clampTimeoutMs(timeoutMs, backendDeadline);
    const resolvedCountFailure = countTimeoutFailure ?? (effectiveTimeout >= backendDeadline);
    return this._runWithBreaker(
      async ({ remainingTimeoutMs }) => {
        const callBudget = remainingTimeoutMs ?? effectiveTimeout;
        if (this.backend.transport === "http") {
          return this._httpRequest(
            "tools/call",
            { name: toolName, arguments: args ?? {} },
            { timeoutMs: callBudget, expectResponse: true, signal },
          );
        }
        return this._stdioRequest(
          "tools/call",
          { name: toolName, arguments: args ?? {} },
          callBudget,
          { signal },
        );
      },
      { timeoutMs: effectiveTimeout, signal, countTimeoutFailure: resolvedCountFailure },
    );
  }

  async _spawnStdio() {
    await this._terminateStdio();
    this.stderrRing = "";
    const childEnv = buildChildEnv(this.backend, this.env);
    let child;
    try {
      child = spawn(this.backend.command, this.backend.args ?? [], {
        cwd: this.backend.cwd,
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
        // Isolate each stdio backend into its own POSIX process group so shutdown cleans up descendants too.
        detached: process.platform !== "win32",
      });
    } catch (error) {
      throw new GatewayError("BACKEND_SPAWN_FAILED", redactString(error.message));
    }

    this.child = child;
    const spawnedPgid = process.platform !== "win32" && typeof child.pid === "number" && child.pid > 1 ? child.pid : null;
    this.activePgid = spawnedPgid;
    this._terminatingStdio = false;
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.rl = rl;

    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (typeof msg?.method === "string") {
        if (msg.method === "notifications/tools/list_changed") {
          this.toolsStale = true;
          return;
        }
        if (msg.id !== undefined && msg.id !== null) {
          // Respond to backend-initiated JSON-RPC requests (e.g. ping) without colliding with pending outbound request IDs.
          if (child.stdin && !child.stdin.destroyed) {
            const response = msg.method === "ping"
              ? { jsonrpc: "2.0", id: msg.id, result: {} }
              : { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } };
            try {
              child.stdin.write(`${JSON.stringify(response)}\n`);
            } catch {
              // Ignore write failure on closing child.
            }
          }
        }
        return;
      }
      if (isJsonRpcResponse(msg) && msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(
            new GatewayError(
              "BACKEND_RPC_ERROR",
              redactString(msg.error.message || "Backend RPC error"),
              { rpcCode: msg.error.code },
            ),
          );
        } else {
          entry.resolve(msg.result);
        }
      }
    });

    child.stderr?.on("data", (chunk) => {
      const next = this.stderrRing + chunk.toString("utf8");
      this.stderrRing = next.length > MAX_STDERR_BYTES ? next.slice(-MAX_STDERR_BYTES) : next;
    });

    const rejectAllPending = (code, reason) => {
      this.connected = false;
      for (const [id, entry] of this.pending.entries()) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(new GatewayError(code, reason));
      }
    };

    child.stdin?.on("error", (err) => {
      rejectAllPending("BACKEND_WRITE_FAILED", redactString(err?.message || "Backend stdin error"));
    });

    child.once("error", (err) => {
      rejectAllPending("BACKEND_SPAWN_FAILED", redactString(err.message));
    });

    child.once("exit", (code, signal) => {
      const tail = this.stderrRing.trim() ? ` (${redactString(this.stderrRing.trim(), 160)})` : "";
      rejectAllPending(
        "BACKEND_EXITED",
        `Backend "${this.backend.id}" exited (code=${code ?? "null"}, signal=${signal ?? "null"})${tail}`,
      );
      if (this.child === child) {
        this.child = null;
      }
      if (this.rl === rl) {
        rl.close();
        this.rl = null;
      }
      if (!this._terminatingStdio && spawnedPgid && this.activePgid === spawnedPgid) {
        this._pgidCleanupPromise = this._killProcessGroup(spawnedPgid).finally(() => {
          if (this.activePgid === spawnedPgid) this.activePgid = null;
        });
      }
    });
  }

  _isProcessGroupAlive(pgid) {
    if (!pgid) return false;
    try {
      process.kill(-pgid, 0);
      return true;
    } catch {
      return false;
    }
  }

  async _killProcessGroup(pgid) {
    if (!this._isProcessGroupAlive(pgid)) return;
    try {
      process.kill(-pgid, "SIGTERM");
    } catch {
      return;
    }
    await new Promise((r) => setTimeout(r, 150));
    if (this._isProcessGroupAlive(pgid)) {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {
        // Group exited between check and signal.
      }
    }
  }

  _stdioNotify(method, params) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) return;
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  _stdioRequest(method, params, timeoutMs, { signal } = {}) {
    if (signal?.aborted) {
      return Promise.reject(makeCancelledError(signal));
    }
    const child = this.child;
    if (!child || !child.stdin || child.stdin.destroyed || child.exitCode !== null) {
      return Promise.reject(new GatewayError("BACKEND_NOT_RUNNING", `Backend "${this.backend.id}" process is not running`));
    }
    const id = this.nextRpcId++;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          cleanup();
          this._stdioNotify("notifications/cancelled", { requestId: id, reason: "cancelled" });
          reject(makeCancelledError(signal));
        }
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          cleanup();
          // Notify backend of per-request cancellation without tearing down concurrent callers' work.
          this._stdioNotify("notifications/cancelled", { requestId: id, reason: "timeout" });
          reject(new GatewayError("BACKEND_TIMEOUT", `Backend "${this.backend.id}" timed out on ${method} after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (value) => {
          cleanup();
          resolve(value);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
        timer,
      });
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      } catch (err) {
        this.pending.delete(id);
        cleanup();
        reject(new GatewayError("BACKEND_WRITE_FAILED", redactString(err.message)));
      }
    });
  }

  async _terminateStdio() {
    this._terminatingStdio = true;
    this.connected = false;
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(new GatewayError("BACKEND_CLOSED", `Backend "${this.backend.id}" closed`));
    }
    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }
    const child = this.child;
    const pgid = this.activePgid ?? (process.platform !== "win32" && typeof child?.pid === "number" && child.pid > 1 ? child.pid : null);
    this.child = null;

    if (!child) {
      if (this._pgidCleanupPromise) {
        await this._pgidCleanupPromise;
        this._pgidCleanupPromise = null;
      }
      if (pgid) {
        await this._killProcessGroup(pgid);
        if (this.activePgid === pgid) this.activePgid = null;
      }
      return;
    }

    const signalTree = (sig) => {
      if (pgid) {
        try {
          process.kill(-pgid, sig);
        } catch {
          // Process group may already have exited.
        }
      }
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill(sig);
        } catch {
          // Child already exited.
        }
      }
    };

    try {
      child.stdin?.end();
    } catch {
      // Ignore already-closed stdin.
    }

    if (child.exitCode !== null || child.signalCode !== null) {
      if (pgid) {
        await this._killProcessGroup(pgid);
        if (this.activePgid === pgid) this.activePgid = null;
      }
      return;
    }

    await new Promise((resolve) => {
      let settled = false;
      let killTimer;
      let hardTimer;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        clearTimeout(hardTimer);
        if (this.activePgid === pgid) this.activePgid = null;
        resolve();
      };
      child.once("exit", () => {
        // Ensure any descendants in the backend process group that outlived the leader are also stopped.
        if (this._isProcessGroupAlive(pgid)) {
          signalTree("SIGTERM");
          setTimeout(() => {
            if (this._isProcessGroupAlive(pgid)) signalTree("SIGKILL");
            done();
          }, 100).unref?.();
        } else {
          done();
        }
      });
      signalTree("SIGTERM");
      killTimer = setTimeout(() => {
        signalTree("SIGKILL");
      }, 600);
      killTimer.unref?.();
      hardTimer = setTimeout(() => {
        signalTree("SIGKILL");
        done();
      }, 1_500);
      hardTimer.unref?.();
    });
  }

  _buildHttpHeaders() {
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (this.backend.headers && typeof this.backend.headers === "object") {
      for (const [k, v] of Object.entries(this.backend.headers)) {
        headers[k.toLowerCase()] = String(v);
      }
    }
    if (this.backend.headersEnv && typeof this.backend.headersEnv === "object") {
      for (const [headerName, envVar] of Object.entries(this.backend.headersEnv)) {
        const val = this.env?.[envVar];
        if (typeof val === "string" && val.trim()) {
          headers[headerName.toLowerCase()] = val.trim();
        }
      }
    }
    if (this.backend.authEnv) {
      const token = this.env?.[this.backend.authEnv];
      if (typeof token === "string" && token.trim()) {
        headers.authorization = `Bearer ${token.trim()}`;
      }
    }
    if (this.sessionId) {
      headers["mcp-session-id"] = this.sessionId;
    }
    if (this.protocolVersion) {
      headers["mcp-protocol-version"] = this.protocolVersion;
    }
    return headers;
  }

  async _httpRequest(method, params, { timeoutMs, expectResponse, signal } = {}) {
    if (!this.backend.url) {
      throw new GatewayError("BACKEND_DISABLED", `Backend "${this.backend.id}" has no URL`);
    }
    if (signal?.aborted) {
      throw makeCancelledError(signal);
    }
    const id = expectResponse ? this.nextRpcId++ : undefined;
    const payload = expectResponse
      ? { jsonrpc: "2.0", id, method, params }
      : { jsonrpc: "2.0", method, params };

    const controller = new AbortController();
    this.activeControllers.add(controller);
    let abortCause = null;
    const onExternalAbort = () => {
      abortCause = "cancelled";
      controller.abort(signal?.reason);
    };
    if (signal) {
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const timer = setTimeout(() => {
      abortCause = "timeout";
      controller.abort(new Error("timeout"));
    }, timeoutMs);
    timer.unref?.();

    try {
      let response;
      try {
        response = await this.fetchImpl(this.backend.url, {
          method: "POST",
          headers: this._buildHttpHeaders(),
          body: JSON.stringify(payload),
          redirect: "manual",
          signal: controller.signal,
        });

        if (response.status >= 300 && response.status < 400) {
          throw new GatewayError(
            "BACKEND_REDIRECT_REFUSED",
            `Backend "${this.backend.id}" attempted HTTP redirect (${response.status}); refused to forward credentials`,
          );
        }

        const returnedSession = response.headers?.get?.("mcp-session-id");
        if (returnedSession) {
          this.sessionId = returnedSession;
        }

        if (response.status === 401 || response.status === 403) {
          throw new GatewayError("BACKEND_AUTH_DENIED", `Backend "${this.backend.id}" refused auth (${response.status})`);
        }
        if (response.status === 404 && this.sessionId) {
          throw new GatewayError("BACKEND_SESSION_EXPIRED", `Backend "${this.backend.id}" session expired (404)`);
        }
        if (!response.ok) {
          throw new GatewayError("BACKEND_HTTP_ERROR", `Backend "${this.backend.id}" HTTP ${response.status}`);
        }

        if (!expectResponse || response.status === 202 || response.status === 204) {
          return {};
        }

        const contentType = String(response.headers?.get?.("content-type") ?? "").toLowerCase();
        const onNotification = (msg) => {
          if (msg?.method === "notifications/tools/list_changed") {
            this.toolsStale = true;
          }
        };
        const onRequest = (msg) => {
          if (msg?.method === "ping" && msg.id !== undefined && msg.id !== null) {
            void this.fetchImpl(this.backend.url, {
              method: "POST",
              headers: this._buildHttpHeaders(),
              body: JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }),
              redirect: "manual",
              signal: AbortSignal.timeout(2_000),
            }).catch(() => {});
          }
        };
        let rpc;
        if (contentType.includes("text/event-stream")) {
          rpc = await readSseJsonRpcResponse(response, id, { onNotification, onRequest });
        } else {
          const text = await response.text();
          try {
            rpc = JSON.parse(text);
          } catch {
            rpc = parseSseJsonRpc(text, id, { onNotification, onRequest });
          }
        }
        if (!isJsonRpcResponse(rpc) || (id !== undefined && rpc.id !== id)) {
          throw new GatewayError(
            "BACKEND_INVALID_RESPONSE",
            `Backend "${this.backend.id}" returned invalid or mismatched JSON-RPC response`,
          );
        }
        if (rpc.error) {
          throw new GatewayError(
            "BACKEND_RPC_ERROR",
            redactString(rpc.error.message || "Backend RPC error"),
            { rpcCode: rpc.error.code },
          );
        }
        return rpc.result;
      } catch (err) {
        if (err instanceof GatewayError) throw err;
        const isCancelled = abortCause === "cancelled" || Boolean(signal?.aborted);
        const isTimeout = !isCancelled && controller.signal.aborted;
        if ((isCancelled || isTimeout) && expectResponse && id !== undefined) {
          // Best-effort bounded cancellation notice so HTTP servers can abort slow/mutating work.
          void this.fetchImpl(this.backend.url, {
            method: "POST",
            headers: this._buildHttpHeaders(),
            body: JSON.stringify({
              jsonrpc: "2.0",
              method: "notifications/cancelled",
              params: { requestId: id, reason: isCancelled ? "cancelled" : "timeout" },
            }),
            redirect: "manual",
            signal: AbortSignal.timeout(1_000),
          }).catch(() => {});
        }
        if (isCancelled) {
          throw makeCancelledError(signal);
        }
        throw new GatewayError(
          isTimeout ? "BACKEND_TIMEOUT" : "BACKEND_UNAVAILABLE",
          redactString(isTimeout ? `HTTP timeout after ${timeoutMs}ms on ${method}` : err?.message || "HTTP fetch failed"),
        );
      }
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onExternalAbort);
      this.activeControllers.delete(controller);
    }
  }

  async close() {
    this.closed = true;
    if (this.backend.transport === "stdio") {
      await this._terminateStdio();
      return;
    }
    this.connected = false;
    for (const controller of this.activeControllers) {
      controller.abort();
    }
    this.activeControllers.clear();
    if (this.sessionId && this.backend.url) {
      const sid = this.sessionId;
      this.sessionId = null;
      try {
        const headers = this._buildHttpHeaders();
        headers["mcp-session-id"] = sid;
        await this.fetchImpl(this.backend.url, {
          method: "DELETE",
          headers,
          redirect: "manual",
          signal: AbortSignal.timeout(1_000),
        });
      } catch {
        // Best-effort session teardown.
      }
    }
  }
}
