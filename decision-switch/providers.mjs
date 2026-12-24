// Provider-specific routing and wire codecs. No network, secrets lookup, policy,
// retries, or fallback here. Add a provider with route + validate/encode/decode.
// Verified API references (2026-11-01) are linked in README.md.
export const OPENAI_ENDPOINT = "https://api.openai.com/v1/decisions";
export const OPENAI_MODEL = "gpt-6-luna";
const OPENAI_SNAPSHOT_MODEL = /^gpt-6-luna-\d{4}-\d{2}-\d{2}$/;
const CLOUDFLARE_CLEF_ID = "@cf/cloudflare/clef";
const CLOUDFLARE_ROOT = "https://api.cloudflare.com/client/v4/accounts";
const CLEF_MAX_BYTES = 32 * 1024; // conservative text-only bound, not a token counter
const record = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const probability = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
const text = (v) => typeof v === "string" ? v : v === undefined ? "" : JSON.stringify(v);

export function resolveProviderRoute(provider, env, timeoutMs) {
  if (provider === "openai-decisions") {
    if (env.OPENAI_DECISION_MODEL && env.OPENAI_DECISION_MODEL.trim() !== OPENAI_MODEL) {
      return { kind: "none", reason: "not-configured", note: "This Decisions adapter supports gpt-6-luna only." };
    }
    const apiKey = env.OPENAI_API_KEY?.trim();
    if (!apiKey) return { kind: "none", reason: "credentials-unavailable" };
    return { kind: provider, endpoint: OPENAI_ENDPOINT, model: OPENAI_MODEL, apiKey, keySource: "env", timeoutMs };
  }
  if (provider === "cloudflare-clef") {
    const account = env.CLOUDFLARE_ACCOUNT_ID?.trim();
    if (!account || !/^[a-fA-F0-9]{32}$/.test(account)) {
      return { kind: "none", reason: "not-configured", note: "CLOUDFLARE_ACCOUNT_ID must be a 32-character account ID." };
    }
    const apiKey = env.CLOUDFLARE_API_TOKEN?.trim() || env.CLOUDFLARE_AUTH_TOKEN?.trim();
    if (!apiKey) return { kind: "none", reason: "credentials-unavailable" };
    return { kind: provider, endpoint: `${CLOUDFLARE_ROOT}/${account}/ai/run/@cf/cloudflare/clef`, model: "clef", apiKey, keySource: "env", timeoutMs };
  }
  return { kind: "none", reason: "not-configured", note: "Unknown DECISION_PROVIDER; choose jev, openai-decisions, or cloudflare-clef." };
}

export function encodeOpenAI(batch, model) {
  return {
    model,
    input: text(batch.state),
    questions: Object.entries(batch.questions).map(([name, q]) => {
      let instructions = text(q.instructions);
      if (q.type === "boolean") {
        if (q.criteria) {
          if (q.criteria.true !== undefined) instructions += `\nTrue criterion: ${text(q.criteria.true)}`;
          if (q.criteria.false !== undefined) instructions += `\nFalse criterion: ${text(q.criteria.false)}`;
        }
        return { name, type: "predicate", instructions };
      }
      if (q.type === "choice") return {
        name, type: "choice", instructions,
        choices: Object.entries(q.criteria).map(([value, description]) => ({ value, description: text(description) })),
      };
      return {
        name, type: "score", instructions,
        levels: q.criteria.map((description, index) => ({ label: String(index), description: text(description) })),
      };
    }),
  };
}

export function decodeOpenAI(payload, batch) {
  if (!record(payload) || typeof payload.model !== "string" || !payload.model || payload.model.length > 256 || !Array.isArray(payload.answers)) return null;
  const entries = Object.entries(batch.questions);
  if (payload.answers.length !== entries.length) return null;
  const byName = new Map();
  for (const a of payload.answers) {
    if (!record(a) || typeof a.name !== "string" || byName.has(a.name)) return null;
    byName.set(a.name, a);
  }
  const answers = [];
  let refused = false;
  for (const [name, q] of entries) {
    const a = byName.get(name);
    if (!a) return null;
    if (a.type === "refusal") { refused = true; continue; }
    if (q.type === "boolean") {
      if (a.type !== "predicate" || !probability(a.probability)) return null;
      answers.push([name, { type: "boolean", probabilityTrue: a.probability }]);
      continue;
    }
    if (a.type !== q.type || !Array.isArray(a.probabilities) || !probability(a.confidence)) return null;
    const labels = q.type === "choice" ? Object.keys(q.criteria) : q.criteria.map((_, i) => String(i));
    const distribution = new Map();
    for (const item of a.probabilities) {
      if (!record(item)) return null;
      const label = item[q.type === "choice" ? "value" : "label"];
      if (!labels.includes(label) || distribution.has(label) || !probability(item.probability)) return null;
      if (q.type === "score" && item.value !== Number(label)) return null;
      distribution.set(label, item.probability);
    }
    const sumTol = Math.min(0.25, Math.max(0.015, labels.length * 0.005 + 1e-6));
    if (distribution.size !== labels.length || Math.abs([...distribution.values()].reduce((sum, p) => sum + p, 0) - 1) > sumTol) return null;
    if (q.type === "choice") {
      if (!distribution.has(a.choice) || distribution.get(a.choice) + 0.01 + 1e-6 < Math.max(...distribution.values())) return null;
      answers.push([name, { type: "choice", choice: a.choice, confidence: a.confidence, probabilities: Object.fromEntries(distribution) }]);
    } else {
      const scoreTol = 0.01 + 0.005 * ((labels.length * (labels.length - 1)) / 2) + 1e-6;
      if (!Number.isFinite(a.score) || a.score < 0 || a.score > labels.length - 1) return null;
      if (Math.abs(a.score - labels.reduce((sum, label, i) => sum + i * distribution.get(label), 0)) > scoreTol) return null;
      answers.push([name, { type: "score", score: a.score, confidence: a.confidence, probabilities: labels.map((l) => distribution.get(l)) }]);
    }
  }
  // The legacy success contract promises all answers. Do not return a false
  // boolean or introduce a new answer type older consumers could misinterpret.
  if (refused) return { failure: "provider-refusal" };
  let usage;
  if (payload.usage !== undefined) {
    const u = payload.usage;
    if (!record(u) || !Number.isInteger(u.input_tokens) || u.input_tokens < 0 || !Number.isInteger(u.output_tokens) || u.output_tokens < 0) return null;
    usage = { inputTokens: u.input_tokens, outputTokens: u.output_tokens };
  }
  return { model: payload.model, answers: Object.fromEntries(answers), ...(usage ? { usage } : {}) };
}

export function providerAdapter(kind, systemOne) {
  if (kind === "openai-decisions") return {
    judge: "openai",
    acceptModel: (returned, expected) => returned === expected || (expected === OPENAI_MODEL && OPENAI_SNAPSHOT_MODEL.test(returned)),
    validate: (batch) => {
      if (Object.values(batch.questions).some((q) => q.instructions == null || (typeof q.instructions === "string" && !q.instructions.trim()))) return "OpenAI requires explicit non-empty question instructions in this adapter.";
      return Object.values(batch.questions).some((q) => q.type === "choice" && Object.keys(q.criteria).length > 255) ? "OpenAI supports at most 255 choice options." : null;
    },
    encode: encodeOpenAI, decode: decodeOpenAI,
  };
  if (kind === "cloudflare-clef") return {
    judge: "clef",
    acceptModel: (returned, expected) => returned === expected || returned === CLOUDFLARE_CLEF_ID,
    validate: (batch) => {
      const ids = Object.keys(batch.questions);
      if (ids.length > 64 || ids.some((id) => !/^[A-Za-z0-9_.-]{1,100}$/.test(id))) return "Clef accepts at most 64 questions with 1–100 letter/digit/underscore/dot/hyphen IDs.";
      if (Object.values(batch.questions).some((q) => q.instructions == null || (typeof q.instructions === "string" && !q.instructions.trim()))) return "Clef requires non-empty instructions for every question.";
      if (Object.values(batch.questions).some((q) => q.type === "choice" && (Object.keys(q.criteria).length > 255 || Object.keys(q.criteria).some((label) => !label)))) return "Clef requires 2–255 non-empty choice labels.";
      if (batch.state === null || Buffer.byteLength(JSON.stringify(batch)) > CLEF_MAX_BYTES) return "Clef requires non-null text/JSON and at most 32 KiB in this conservative text-only adapter; shorten evidence rather than truncating it.";
      return null;
    },
    encode: systemOne.toWire,
    decode: (payload, batch) => {
      if (!record(payload) || typeof payload.success !== "boolean") return null;
      if (!payload.success) return { failure: "provider-error" };
      if (!Array.isArray(payload.errors) || payload.errors.length) return null;
      const result = payload.result;
      if (!record(result) || typeof result.model !== "string" || !result.model || result.model.length > 256 || !record(result.usage)) return null;
      if (![result.usage.input_tokens, result.usage.output_tokens].every((n) => Number.isInteger(n) && n >= 0)) return null;
      for (const [id, q] of Object.entries(batch.questions)) {
        if (q.type !== "score") continue;
        const legend = result.answers?.[id]?.legend;
        if (!record(legend) || Object.keys(legend).length !== q.criteria.length || q.criteria.some((v, i) => JSON.stringify(legend[i]) !== JSON.stringify(v))) return null;
      }
      return systemOne.fromWire(result, batch);
    },
  };
  return null;
}
