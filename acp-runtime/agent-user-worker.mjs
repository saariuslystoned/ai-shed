#!/usr/bin/env node

import { workerCatalog } from "./shed/model-catalog.mjs";
import { createInterface } from "node:readline";
import { redactSensitive } from "./redaction.mjs";
import { BridgeError } from "./timeout.mjs";
import { promptStartedDelivery } from "./job-text.mjs";
import { unlockAgentKeychain } from "./agent-user.mjs";

// Keep stdout exclusively for NDJSON RPC messages; any stray console or
// dependency output goes to stderr.
const writeRpcStdout = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr);

const WORKER_CLOSE_TIMEOUT_MS = 4_000;

const HARNESS_LOADERS = Object.freeze({
  antigravity: async () => (await import("../antigravity-acp/broker.mjs")).AntigravityAcpBroker,
  muse: async () => (await import("../muse-acp/broker.mjs")).MuseAcpBroker,
  "grok-build": async () => (await import("../grok-acp/broker.mjs")).GrokAcpBroker,
  codex: async () => (await import("./shed/codex-harness.mjs")).CodexAcpBroker,
  claude: async () => (await import("./shed/claude-harness.mjs")).ClaudeCodeBroker,
});

function send(payload) {
  writeRpcStdout(`${JSON.stringify(payload)}\n`);
}

function serializeError(error) {
  return {
    code: typeof error?.code === "string" && error.code ? error.code : "BRIDGE_ERROR",
    message: redactSensitive(String(error?.message ?? error ?? "Broker worker error")),
    ...(error?.details && typeof error.details === "object" ? { details: error.details } : {}),
  };
}

const harness = String(process.argv[2] ?? "").trim().toLowerCase();
const customBrokerModule = process.argv[3] === "--broker-module" ? String(process.argv[4] ?? "").trim() : "";

let broker = null;
let initPromise = null;
// Keychain-backed vendor logins (muse, agy) need the agent's login keychain
// unlocked before a broker starts; absent files are a no-op.
let keychainStatus = null;
const keychainReady = unlockAgentKeychain().then(
  (status) => {
    keychainStatus = status;
    if (status.status === "failed") {
      process.stderr.write(`agent-user worker: login keychain unlock failed: ${status.message}\n`);
    }
  },
  (error) => {
    keychainStatus = { status: "failed", message: redactSensitive(String(error?.message ?? error)) };
    process.stderr.write(`agent-user worker: login keychain unlock failed: ${keychainStatus.message}\n`);
  },
);

async function ensureBroker() {
  if (broker) return broker;
  if (!initPromise) {
    initPromise = (async () => {
      await keychainReady;
      let BrokerClass;
      if (customBrokerModule) {
        const mod = await import(customBrokerModule);
        BrokerClass = mod.TestBroker ?? mod.default;
      } else {
        const loader = HARNESS_LOADERS[harness];
        if (!loader) {
          throw new BridgeError("HARNESS_INVALID", `Unsupported agent-user worker harness "${harness}"`);
        }
        BrokerClass = await loader();
      }
      const instance = await new BrokerClass({ processEnv: process.env }).init();
      if (typeof instance.addEventObserver === "function") {
        instance.addEventObserver((jobId, event) => {
          send({ type: "event", jobId, event });
        });
      }
      broker = instance;
      return instance;
    })();
    initPromise.catch(() => {
      initPromise = null;
    });
  }
  return initPromise;
}

// Answers on acceptance with the delivery known so far; when the steer
// turn's prompt starts later, the shed hears it as a `steer_reached` event
// on this job (or `steer_delivery_failed`). No boundary: reached is absent,
// which the shed reports as unknown.
async function handleSteerViaRuntime(b, { jobId, taskId, instruction, steerId } = {}) {
  const active = b?.active?.get?.(jobId);
  const runtime = b?.runtime ?? (typeof b?.ensureRuntime === "function" ? b.ensureRuntime() : null);
  if (active?.handle && typeof runtime?.startTurn === "function") {
    const turn = runtime.startTurn({
      handle: active.handle,
      text: instruction,
      mode: "steer",
      requestId: `${jobId}:steer:${Date.now()}`,
      timeoutMs: 120_000,
    });
    const delivery = await promptStartedDelivery(turn?.promptStarted);
    if (delivery.reached === null) return { steered: true };
    if (delivery.reached === true) return { steered: true, reached: true, reached_at: delivery.reachedAt };
    delivery.later.then(
      (at) => send({ type: "event", jobId, event: { type: "steer_reached", steerId, at } }),
      (error) => send({ type: "event", jobId, event: { type: "steer_delivery_failed", steerId, error: serializeError(error) } }),
    );
    return { steered: true, reached: false };
  }
  throw new BridgeError(
    "STEER_UNAVAILABLE",
    `Unable to steer running task ${taskId ?? jobId}: active ACP session does not expose a steer handler`,
    { ...(taskId ? { taskId } : {}) },
  );
}

const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isSessionId = (value) => typeof value === "string" && SESSION_ID_PATTERN.test(value);

// The shed's session viewer keys on the ACP backend session id. A broker
// reports it from delegate(); when that reply lacks it (or it is only known
// later), read it from the job's live ACP handle or the runtime's session
// status, so agent-user tasks get the same /s/<id> link and transcript as the
// direct-broker path. Best effort: never fails the RPC.
async function backendSessionIdFor(b, jobId, reported) {
  if (isSessionId(reported)) return reported;
  try {
    const handle = b?.active?.get?.(jobId)?.handle ?? b?.jobs?.get?.(jobId)?.handle;
    if (isSessionId(handle?.backendSessionId)) return handle.backendSessionId;
    const runtime = b?.runtime ?? null;
    if (handle && typeof runtime?.getStatus === "function") {
      const status = await runtime.getStatus({ handle });
      if (isSessionId(status?.backendSessionId)) return status.backendSessionId;
    }
  } catch {
    // unknown here; the next result() call tries again
  }
  return undefined;
}

async function withSessionId(b, jobId, res) {
  if (!res || typeof res !== "object" || !jobId) return res;
  const id = await backendSessionIdFor(b, jobId, res.backendSessionId);
  return id ? { ...res, backendSessionId: id } : res;
}

async function dispatch(method, params = {}) {
  if (method === "init") {
    const b = await ensureBroker();
    return {
      ok: true,
      harness,
      user: process.env.USER ?? null,
      uid: process.getuid?.() ?? null,
      canListModels: typeof b.discover === "function" || typeof b.codexCatalog === "function",
      hasVerifyModel: typeof b?.verifyModel === "function",
      keychain: keychainStatus,
      ...(Array.isArray(b?.advertisedModels) ? { advertisedModels: b.advertisedModels } : {}),
    };
  }
  if (method === "close") {
    const exitTimer = setTimeout(() => process.exit(0), WORKER_CLOSE_TIMEOUT_MS);
    exitTimer.unref?.();
    try {
      await broker?.close?.();
    } finally {
      clearTimeout(exitTimer);
    }
    return { closed: true };
  }
  const b = await ensureBroker();
  switch (method) {
    case "catalog":
      return workerCatalog(b);
    case "delegate": {
      const res = await b.delegate(params);
      return withSessionId(b, res?.jobId, res);
    }
    case "result":
      return withSessionId(b, params?.jobId, await b.result(params));
    case "cancel":
      return b.cancel(params);
    case "steer":
      if (typeof b.steer === "function") return b.steer(params);
      if (typeof b.steerSession === "function") return b.steerSession(params);
      return handleSteerViaRuntime(b, params);
    case "steerViaRuntime":
      return handleSteerViaRuntime(b, params);
    default:
      throw new BridgeError("UNKNOWN_METHOD", `Unknown worker method "${method}"`);
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  const trimmed = String(line ?? "").trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const id = req?.id;
  if (id === undefined) return;
  Promise.resolve()
    .then(() => dispatch(req.method, req.params))
    .then(
      (result) => {
        send({ id, ok: true, result });
        if (req.method === "close") {
          setImmediate(() => process.exit(0));
        }
      },
      (error) => {
        send({ id, ok: false, error: serializeError(error) });
      },
    );
});

rl.on("close", () => {
  const exitTimer = setTimeout(() => process.exit(0), WORKER_CLOSE_TIMEOUT_MS);
  exitTimer.unref?.();
  Promise.resolve(broker?.close?.())
    .catch(() => {})
    .finally(() => {
      clearTimeout(exitTimer);
      process.exit(0);
    });
});
