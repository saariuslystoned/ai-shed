import { execFile } from "node:child_process";
import { resolveProviderRoute, providerAdapter } from "./providers.mjs";

// Same request and result contract as OpenClaw's core `decision_evaluate` tool,
// so a skill can call either one and read the answer the same way.
// Every failure is an `unavailable` result, never a thrown error: a missing or
// broken judge must not stop the caller's own fallback.

export const HOSTED_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
export const DEFAULT_KEYCHAIN_SERVICE = "typesafe-jev";
// Pinned to the model the OpenClaw Gateway picker uses, so every harness gets
// the same judge; a floating alias could change answers without notice.
export const DEFAULT_MODEL = "jev-1.13.0";
export const LOCAL_MODEL = "kev-latest";
// Same budget as OpenClaw's decision_evaluate; the TypeSafe plugin allows up to 60s.
export const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 60_000;
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_QUESTIONS = 256;
const LOOPBACK = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?\/?$/;

const GUIDANCE = {
  "provider-refusal": "The provider refused at least one question. No complete batch is available; apply the rubric by hand, not as a false answer.",
  "provider-error": "The provider reported a failure. Apply the rubric by hand; do not infer a negative answer.",
  disabled: "The selected judge is disabled. Apply the rubric by hand and report that it did not run.",
  "not-configured":
    "The selected provider has no valid route. Apply the rubric by hand and report that it did not run.",
  "credentials-unavailable":
    "The selected provider has no credential. Apply the rubric by hand and report that it did not run.",
  authentication: "The selected provider denied credentials or access. Apply the rubric by hand; ask the owner to check credentials, permissions, and account access.",
  "rate-limited": "The selected provider is rate limited. Apply the rubric by hand; do not loop on retries.",
  transport: "The selected judge could not be reached in time. Apply the rubric by hand and report that it did not run.",
  "unsupported-input": "The selected judge refused the input. Send one box per question with shorter state.",
  "invalid-response": "The selected judge returned an answer that did not match the questions. Apply the rubric by hand.",
};

export function unavailable(reason, extra = {}) {
  return { status: "unavailable", reason, guidance: GUIDANCE[reason], ...extra };
}

/** Pick a route from local settings only; never touches the network. */
export async function resolveRoute(env = process.env, readKeychain = keychainSecret) {
  if (env.DECISION_DISABLED === "1") return { kind: "none", reason: "disabled" };
  const provider = env.DECISION_PROVIDER?.trim() || "jev";
  if (provider !== "jev") return resolveProviderRoute(provider, env, clampTimeout(env.DECISION_TIMEOUT_MS));
  if (env.JEV_DISABLED === "1") return { kind: "none", reason: "disabled" };
  const timeoutMs = clampTimeout(env.DECISION_TIMEOUT_MS ?? env.JEV_TIMEOUT_MS);
  if (env.TYPESAFE_BASE_URL) {
    if (!LOOPBACK.test(env.TYPESAFE_BASE_URL.trim())) {
      return { kind: "none", reason: "not-configured", note: "TYPESAFE_BASE_URL must be a loopback origin." };
    }
    const origin = new URL(env.TYPESAFE_BASE_URL.trim()).origin;
    return { kind: "kev-local", endpoint: `${origin}/v1/systemone`, model: LOCAL_MODEL, timeoutMs };
  }
  let apiKey = env.TYPESAFE_API_KEY?.trim();
  let keySource = "env";
  if (!apiKey) {
    try { apiKey = await readKeychain(env.JEV_KEYCHAIN_SERVICE || DEFAULT_KEYCHAIN_SERVICE); } catch { return { kind: "none", reason: "credentials-unavailable" }; }
    keySource = "keychain";
  }
  if (!apiKey) return { kind: "none", reason: "credentials-unavailable" };
  return {
    kind: "typesafe-hosted",
    endpoint: HOSTED_ENDPOINT,
    model: env.JEV_MODEL?.trim() || DEFAULT_MODEL,
    apiKey,
    keySource,
    timeoutMs,
  };
}

/** macOS Keychain lookup; any other platform or a missing item is simply no key. */
export function keychainSecret(service) {
  if (process.platform !== "darwin") return Promise.resolve(undefined);
  return new Promise((resolve) => {
    execFile(
      "/usr/bin/security",
      ["find-generic-password", "-s", service, "-w"],
      { timeout: 3_000 },
      (error, stdout) => resolve(error ? undefined : stdout.trim() || undefined),
    );
  });
}

function clampTimeout(value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1_000) return DEFAULT_TIMEOUT_MS;
  return Math.min(parsed, MAX_TIMEOUT_MS);
}

// Text, a JSON object or array, or null (typeof null is "object").
const isEntry = (value) => typeof value === "string" || typeof value === "object";

/** Validate the OpenClaw-shaped batch; returns an error string or null. */
export function checkBatch(batch) {
  try { return checkSerializableBatch(batch); } catch { return "Input must be serializable JSON."; }
}

function checkSerializableBatch(batch) {
  if (!batch || typeof batch !== "object" || Array.isArray(batch)) return "Supply state and questions.";
  if (Object.keys(batch).some((key) => key !== "state" && key !== "questions")) {
    return "Only state and questions are accepted.";
  }
  if (!("state" in batch) || !isEntry(batch.state)) return "state must be text, a JSON object or array, or null.";
  const questions = batch.questions;
  if (!questions || typeof questions !== "object" || Array.isArray(questions)) {
    return "questions must be a map of question ids to questions.";
  }
  const entries = Object.entries(questions);
  if (entries.length < 1 || entries.length > MAX_QUESTIONS) return "Ask between 1 and 256 questions.";
  for (const [, q] of entries) {
    if (!q || typeof q !== "object" || Array.isArray(q)) return "Each question must be an object.";
    if (Object.keys(q).some((key) => !["type", "instructions", "criteria"].includes(key))) {
      return "Questions accept only type, instructions and criteria.";
    }
    if ("instructions" in q && !isEntry(q.instructions)) return "instructions must be text, JSON or null.";
    if (q.type === "choice") {
      const c = q.criteria;
      if (!c || typeof c !== "object" || Array.isArray(c) || Object.keys(c).length < 2) {
        return "A choice question needs at least two labels in criteria.";
      }
    } else if (q.type === "score") {
      if (!Array.isArray(q.criteria) || q.criteria.length < 2 || q.criteria.length > 10) {
        return "A score question needs 2 to 10 ordered levels in criteria.";
      }
    } else if (q.type === "boolean") {
      const c = q.criteria;
      if (c !== undefined && c !== null) {
        if (typeof c !== "object" || Array.isArray(c) || Object.keys(c).some((k) => k !== "true" && k !== "false")) {
          return "Boolean criteria may hold only true and false descriptions.";
        }
      }
    } else {
      return "type must be boolean, choice or score.";
    }
  }
  if (Buffer.byteLength(JSON.stringify(batch)) > MAX_JSON_BYTES) return "Input is over 1 MiB.";
  return null;
}

/** OpenClaw says boolean; TypeSafe's wire format says noul. */
export function toWire(batch, model) {
  const questions = Object.fromEntries(
    Object.entries(batch.questions).map(([id, q]) => [id, q.type === "boolean" ? { ...q, type: "noul" } : q]),
  );
  return { state: batch.state, questions, model };
}

const isProbability = (n) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1;

/** Map TypeSafe answers back to OpenClaw's shape; null when they do not match the questions. */
export function fromWire(response, batch) {
  if (!response || typeof response !== "object" || !response.answers || typeof response.answers !== "object") {
    return null;
  }
  if (response.model !== undefined && (typeof response.model !== "string" || response.model.length > 256 || !/^(@cf\/)?[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(response.model))) return null;
  if (response.usage !== undefined && (!response.usage || !Number.isInteger(response.usage.input_tokens) || response.usage.input_tokens < 0 || !Number.isInteger(response.usage.output_tokens) || response.usage.output_tokens < 0)) return null;
  const ids = Object.keys(batch.questions);
  if (Object.keys(response.answers).length !== ids.length) return null;
  const answers = Object.create(null);
  for (const id of ids) {
    const q = batch.questions[id];
    const a = response.answers[id];
    if (!a || typeof a !== "object") return null;
    if (q.type === "boolean") {
      if (a.type !== "noul" || !isProbability(a.noul)) return null;
      answers[id] = { type: "boolean", probabilityTrue: a.noul };
      continue;
    }
    if (a.type !== q.type || !a.probabilities || typeof a.probabilities !== "object" || Array.isArray(a.probabilities)) return null;
    if (!isProbability(a.confidence)) return null;
    const labels = q.type === "choice" ? Object.keys(q.criteria) : q.criteria.map((_, i) => String(i));
    const keys = Object.keys(a.probabilities);
    if (keys.length !== labels.length || labels.some((label) => !isProbability(a.probabilities[label]))) {
      return null;
    }
    const sumTol = Math.min(0.25, Math.max(0.015, labels.length * 0.005 + 1e-6));
    if (Math.abs(labels.reduce((sum, label) => sum + a.probabilities[label], 0) - 1) > sumTol) return null;
    if (q.type === "choice") {
      if (!labels.includes(a.choice) || a.probabilities[a.choice] + 0.01 + 1e-6 < Math.max(...Object.values(a.probabilities))) return null;
      answers[id] = { type: "choice", choice: a.choice, confidence: a.confidence, probabilities: a.probabilities };
    } else {
      const scoreTol = 0.01 + 0.005 * ((labels.length * (labels.length - 1)) / 2) + 1e-6;
      if (!Number.isFinite(a.score) || a.score < 0 || a.score > labels.length - 1) return null;
      if (Math.abs(a.score - labels.reduce((sum, label, i) => sum + i * a.probabilities[label], 0)) > scoreTol) return null;
      answers[id] = {
        type: "score",
        score: a.score,
        confidence: a.confidence,
        probabilities: labels.map((label) => a.probabilities[label]),
      };
    }
  }
  const usage = response.usage && {
    inputTokens: response.usage.input_tokens,
    outputTokens: response.usage.output_tokens,
  };
  return { model: response.model, answers, ...(usage ? { usage } : {}) };
}

function httpReason(status) {
  if (status === 401 || status === 403) return "authentication";
  if (status === 429) return "rate-limited";
  if (status === 400 || status === 413 || status === 422) return "unsupported-input";
  return "transport";
}

/** Read a bounded body without buffering an unbounded upstream response. */
async function boundedText(response, signal) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      if (signal.aborted) throw new Error("timeout");
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 4 * MAX_JSON_BYTES) {
        void reader.cancel().catch(() => {});
        throw new Error("oversize");
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    reader.releaseLock();
  }
}

/** Evaluate one batch. No retries or automatic cross-provider disclosure. */
export async function evaluate(batch, route, fetchImpl = globalThis.fetch) {
  const problem = checkBatch(batch);
  if (problem) return unavailable("unsupported-input", { note: problem });
  if (!route || route.kind === "none") return unavailable(route?.reason || "not-configured", route?.note ? { note: route.note } : {});
  const adapter = providerAdapter(route.kind, { toWire, fromWire }) ?? (["typesafe-hosted", "kev-local"].includes(route.kind) ? { judge: "jev", encode: toWire, decode: fromWire } : null);
  if (!adapter) return unavailable("not-configured");
  const provenance = { judge: adapter.judge, route: route.kind, model: route.model };
  const unsupported = adapter.validate?.(batch);
  if (unsupported) return unavailable("unsupported-input", { note: unsupported, provenance });
  const controller = new AbortController();
  const { signal } = controller;
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(unavailable("transport", { provenance, detail: "timeout" }));
    }, Math.min(route.timeoutMs > 0 ? route.timeoutMs : DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS));
  });
  const run = async () => {
    try {
      const response = await fetchImpl(route.endpoint, {
        method: "POST", redirect: "error", signal,
        headers: {
          Accept: "application/json", "Content-Type": "application/json",
          ...(route.apiKey ? { Authorization: `Bearer ${route.apiKey}` } : {}),
        },
        body: JSON.stringify(adapter.encode(batch, route.model)),
      });
      if (!response.ok) {
        void response.body?.cancel?.().catch(() => {});
        return unavailable(httpReason(response.status), { provenance, ...(response.status === 408 ? { detail: "timeout" } : {}) });
      }
      let text;
      try { text = await boundedText(response, signal); }
      catch { return unavailable(signal.aborted ? "transport" : "invalid-response", { provenance, ...(signal.aborted ? { detail: "timeout" } : {}) }); }
      if (route.apiKey && text.includes(route.apiKey)) return unavailable("invalid-response", { provenance });
      let result;
      try { result = adapter.decode(JSON.parse(text), batch, route.model); }
      catch { return unavailable("invalid-response", { provenance }); }
      if (!result) return unavailable("invalid-response", { provenance });
      if (result.failure) return unavailable(result.failure, { provenance });
      if (adapter.acceptModel && !adapter.acceptModel(result.model, route.model)) return unavailable("invalid-response", { provenance });
      return { status: "ok", result, provenance: { ...provenance, model: result.model ?? route.model } };
    } catch {
      return unavailable("transport", { provenance, ...(signal.aborted ? { detail: "timeout" } : {}) });
    }
  };
  try { return await Promise.race([run(), timeout]); }
  finally { clearTimeout(timer); }
}

/** What a caller needs to know about this machine's route, without the key. */
export function describeRoute(route) {
  if (route.kind === "none") return { ready: false, reason: route.reason, guidance: GUIDANCE[route.reason], ...(route.note ? { note: route.note } : {}) };
  return {
    ready: true,
    route: route.kind,
    model: route.model,
    timeoutMs: route.timeoutMs,
    ...(route.keySource ? { keySource: route.keySource } : {}),
  };
}
