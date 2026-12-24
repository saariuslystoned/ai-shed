import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { loadConfig } from "../acp-runtime/owner-config.mjs";

// Zero-dependency Stitch MCP + REST client for ai-shed.
// Speaks Streamable HTTP JSON-RPC to https://stitch.googleapis.com/mcp and
// REST requests to the hosted Stitch API for uploads and Loop solutions.
// Never throws on tool execution and never echoes the API key in outputs or errors.

export const HOSTED_MCP_ENDPOINT = "https://stitch.googleapis.com/mcp";
export const HOSTED_MCP_V2_ENDPOINT = "https://stitch.googleapis.com/mcp/v2";
export const DEFAULT_KEYCHAIN_SERVICE = "google-stitch";
export const DEFAULT_TIMEOUT_MS = 180_000;
const MAX_TIMEOUT_MS = 300_000;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 64 * 1024;
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

export const UPLOAD_DEVICE_TYPES = Object.freeze(["DESKTOP", "MOBILE", "TABLET", "AGNOSTIC"]);

export const CANONICAL_1PASS_SELECTOR = Object.freeze({
  ...loadConfig().stitch,
  fieldCandidates: ["mcp_key", "credential", "api_key", "apiKey", "password", "token"],
});

const SUPPORTED_UPLOAD_MIME_TYPES = Object.freeze({
  ".html": "text/html",
  ".htm": "text/html",
  ".md": "text/markdown",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
});

const GUIDANCE = {
  disabled: "STITCH_DISABLED is set. Unset STITCH_DISABLED to use Google Stitch.",
  "not-configured": "Invalid STITCH_BASE_URL or STITCH_MCP_VERSION configuration.",
  "credentials-unavailable":
    "No Stitch API key in STITCH_API_KEY or macOS Keychain ('google-stitch'). Run `node stitch-mcp/server.mjs --sync-1pass` to sync from 1Password.",
  authentication:
    "Google Stitch rejected the API key or denied access to the target project. Check key/project ownership or re-sync.",
  "rate-limited": "Google Stitch is rate limited (HTTP 429). Wait before retrying.",
  "not-found": "Google Stitch could not find that Loop resource in the workspace.",
  "legacy-v1-project":
    "This Stitch project is a legacy V1 project and does not support Canvas V2 operations. Upgrade the project in the Stitch web UI (https://stitch.withgoogle.com), create a new Canvas V2 project, or use STITCH_MCP_VERSION=v1.",
  "revision-mismatch": "The saved Loop solution no longer matches the supplied update time. Read the plan again before editing.",
  "save-in-progress": "Another save for this Loop solution is in progress in this process.",
  transport: "Google Stitch could not be reached in time.",
  "unsupported-input": "Invalid arguments supplied to Stitch tool.",
  "invalid-response": "Google Stitch returned an unexpected or malformed response.",
};

export function unavailable(reason, extra = {}) {
  return { status: "unavailable", reason, guidance: GUIDANCE[reason] || GUIDANCE.transport, ...extra };
}

function clampTimeout(value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1_000) return DEFAULT_TIMEOUT_MS;
  return Math.min(parsed, MAX_TIMEOUT_MS);
}

/** Pick a route from local settings only; never touches the network. */
export async function resolveRoute(env = process.env, readKeychain = keychainSecret) {
  if (env.STITCH_DISABLED === "1") return { kind: "none", reason: "disabled" };
  const timeoutMs = clampTimeout(env.STITCH_TIMEOUT_MS);
  const rawVersion = env.STITCH_MCP_VERSION?.trim().toLowerCase();
  if (rawVersion && rawVersion !== "v1" && rawVersion !== "v2") {
    return { kind: "none", reason: "not-configured", note: "STITCH_MCP_VERSION must be 'v1' or 'v2'." };
  }
  const rawUrl = env.STITCH_BASE_URL?.trim() || (rawVersion === "v2" ? HOSTED_MCP_V2_ENDPOINT : HOSTED_MCP_ENDPOINT);
  let endpoint;
  let mcpVersion;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
      return { kind: "none", reason: "not-configured", note: "STITCH_BASE_URL must use https (or loopback http for tests)." };
    }
    endpoint = parsed.toString();
    mcpVersion = /\/mcp\/v2\/?$/.test(parsed.pathname) ? "v2" : (rawVersion || "v1");
  } catch {
    return { kind: "none", reason: "not-configured", note: "STITCH_BASE_URL is not a valid URL." };
  }

  let apiKey = env.STITCH_API_KEY?.trim();
  let keySource = "env";
  if (!apiKey) {
    apiKey = await readKeychain(env.STITCH_KEYCHAIN_SERVICE || DEFAULT_KEYCHAIN_SERVICE);
    keySource = "keychain";
  }
  if (!apiKey) return { kind: "none", reason: "credentials-unavailable" };

  const includeAppTools =
    env.STITCH_INCLUDE_APP_TOOLS === "1" || env.STITCH_INCLUDE_APP_TOOLS?.trim().toLowerCase() === "true";
  const restBaseUrl = endpoint.replace(/\/mcp(?:\/v2)?\/?$/, "").replace(/\/$/, "");
  return {
    kind: "stitch-hosted",
    endpoint,
    mcpVersion,
    restBaseUrl,
    apiKey,
    keySource,
    timeoutMs,
    ...(includeAppTools ? { includeAppTools: true } : {}),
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

function quoteSecurityArg(value) {
  return `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * Store a single-line secret in macOS Keychain via `security -i` stdin so the
 * secret never appears in subprocess argv (`ps` / process inspection).
 */
export function writeKeychainSecret(service, account, secret, spawnImpl = spawn) {
  if (process.platform !== "darwin") {
    return Promise.reject(new Error("macOS Keychain is only available on darwin"));
  }
  if (!service || !account || !secret || /[\r\n\0]/.test(`${service}${account}${secret}`)) {
    return Promise.reject(new Error("KEYCHAIN_INVALID_INPUT"));
  }
  return new Promise((resolve, reject) => {
    const child = spawnImpl("/usr/bin/security", ["-i"], {
      stdio: ["pipe", "ignore", "ignore"],
    });
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error("KEYCHAIN_WRITE_TIMEOUT"));
    }, 5_000);
    child.on("error", () => finish(new Error("KEYCHAIN_WRITE_FAILED")));
    child.on("close", (code) => {
      if (code === 0) finish(null);
      else finish(new Error("KEYCHAIN_WRITE_FAILED"));
    });
    const line = `add-generic-password -U -s ${quoteSecurityArg(service)} -a ${quoteSecurityArg(account)} -w ${quoteSecurityArg(secret)}\n`;
    child.stdin.on("error", () => {});
    child.stdin.end(line, "utf8");
  });
}

/**
 * Resolve the canonical Stitch API key from 1Password Desktop App in a single
 * fixed `op item get` invocation. Rejects ambient OP_SERVICE_ACCOUNT_TOKEN / OP_SESSION_*
 * to enforce desktop-app mode.
 */
export function resolveFrom1PasswordDesktop(
  selector = CANONICAL_1PASS_SELECTOR,
  env = process.env,
  execFileImpl = execFile,
) {
  const ambientOp = Object.keys(env).filter((k) => k.startsWith("OP_"));
  if (ambientOp.length > 0) {
    return Promise.reject(new Error(`AMBIENT_OP_ENV_REFUSED:${ambientOp.join(",")}`));
  }
  if (!selector.account || !selector.item || !selector.vault) return Promise.reject(new Error("STITCH_SELECTOR_REQUIRED"));
  const cleanEnv = {
    HOME: env.HOME || "",
    USER: env.USER || "",
    LOGNAME: env.LOGNAME || env.USER || "",
    PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    TMPDIR: env.TMPDIR || "/tmp",
    LC_ALL: "C",
  };
  return new Promise((resolve, reject) => {
    execFileImpl(
      "/opt/homebrew/bin/op",
      [
        "item",
        "get",
        selector.item,
        "--account",
        selector.account,
        "--vault",
        selector.vault,
        "--format",
        "json",
      ],
      { env: cleanEnv, timeout: 60_000, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          reject(new Error("OP_DESKTOP_READ_FAILED"));
          return;
        }
        try {
          const item = JSON.parse(stdout);
          const fields = Array.isArray(item?.fields) ? item.fields : [];
          let candidate;
          for (const wanted of selector.fieldCandidates) {
            const match = fields.find(
              (f) =>
                typeof f?.value === "string" &&
                f.value.trim().length > 0 &&
                (f.label?.toLowerCase() === wanted.toLowerCase() || f.id?.toLowerCase() === wanted.toLowerCase()),
            );
            if (match) {
              candidate = match.value.trim();
              break;
            }
          }
          if (!candidate) {
            const concealed = fields.filter(
              (f) => f?.type === "CONCEALED" && typeof f?.value === "string" && f.value.trim().length > 0,
            );
            if (concealed.length === 1) {
              candidate = concealed[0].value.trim();
            }
          }
          if (!candidate || /[\r\n\0]/.test(candidate)) {
            reject(new Error("OP_ITEM_FIELD_MISSING_OR_INVALID"));
            return;
          }
          resolve(candidate);
        } catch {
          reject(new Error("OP_ITEM_PARSE_FAILED"));
        }
      },
    );
  });
}

function isLegacyV1ProjectMessage(text) {
  return typeof text === "string" && /requires a stitch canvas project/i.test(text);
}

export function resolveMcpVersion(route) {
  if (route?.mcpVersion === "v2" || route?.mcpVersion === "v1") return route.mcpVersion;
  return /\/mcp\/v2\/?$/.test(route?.endpoint || "") ? "v2" : "v1";
}

/** What a caller needs to know about this machine's route, without the key. */
export function describeRoute(route) {
  if (route.kind === "none") {
    return {
      ready: false,
      reason: route.reason,
      guidance: GUIDANCE[route.reason] || GUIDANCE.transport,
      ...(route.note ? { note: route.note } : {}),
    };
  }
  return {
    ready: true,
    route: route.kind,
    endpoint: route.endpoint,
    mcpVersion: resolveMcpVersion(route),
    timeoutMs: route.timeoutMs,
    keySource: route.keySource,
  };
}

function httpReason(status) {
  if (status === 401 || status === 403) return "authentication";
  if (status === 429) return "rate-limited";
  if (status === 400 || status === 413 || status === 422) return "unsupported-input";
  return "transport";
}

const MAX_ASSET_REDIRECTS = 4;

async function readLimitedBody(response, maxBytes) {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const buf = Buffer.from(await response.arrayBuffer());
    return buf.byteLength > maxBytes ? { overflow: true } : { buf };
  }
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const bytes = Buffer.from(value);
      total += bytes.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { overflow: true };
      }
      chunks.push(bytes);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
  return { buf: Buffer.concat(chunks) };
}

async function fetchAsset(fetchImpl, url, signal) {
  let current = url;
  for (let hop = 0; hop <= MAX_ASSET_REDIRECTS; hop += 1) {
    const response = await fetchImpl(current, { redirect: "manual", signal });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel?.().catch(() => {});
      if (hop === MAX_ASSET_REDIRECTS) return { reason: "invalid-response" };
      let next;
      try {
        next = new URL(response.headers?.get?.("location"), current);
      } catch {
        return { reason: "invalid-response" };
      }
      if (next.protocol !== "https:") return { reason: "invalid-response" };
      current = next.href;
      continue;
    }
    return { response };
  }
  return { reason: "invalid-response" };
}

function parseMcpWireBody(text, contentType = "") {
  if (contentType.includes("text/event-stream")) {
    const dataLines = [];
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        const payload = line.slice(5).trim();
        if (payload) dataLines.push(payload);
      }
    }
    if (dataLines.length === 0) return null;
    for (let i = dataLines.length - 1; i >= 0; i--) {
      try {
        const parsed = JSON.parse(dataLines[i]);
        if (parsed && (parsed.result !== undefined || parsed.error !== undefined)) {
          return parsed;
        }
      } catch {
        // continue
      }
    }
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const LOOP_ID = /^[A-Za-z0-9_-]+$/;
const loopSavesInFlight = new Set();

function loopAssessmentTarget(args, route) {
  const { workspaceId, solutionId } = args ?? {};
  if (![workspaceId, solutionId].every((id) => typeof id === "string" && LOOP_ID.test(id))) {
    return unavailable("unsupported-input");
  }
  if (route.kind === "none") {
    return unavailable(route.reason, route.note ? { note: route.note } : {});
  }

  const resourceName = `workspaces/${workspaceId}/assessments/${solutionId}`;
  const endpoint = `${route.restBaseUrl}/v2alpha/${resourceName}`;
  return {
    status: "ok",
    workspaceId,
    solutionId,
    resourceName,
    provenance: { service: "google-stitch", route: route.kind, endpoint },
  };
}

async function requestLoopAssessment(target, route, fetchImpl, body) {
  const { workspaceId, solutionId, provenance } = target;
  const saving = body !== undefined;
  const endpoint = saving ? `${provenance.endpoint}?updateMask=spec.specMarkdown` : provenance.endpoint;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), route.timeoutMs);
  try {
    const response = await fetchImpl(endpoint, {
      method: saving ? "PATCH" : "GET",
      redirect: "error",
      cache: "no-store",
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        "X-Goog-Api-Key": route.apiKey,
        ...(saving ? { "Content-Type": "application/json" } : {}),
      },
      body,
    });
    if (!response.ok || saving) {
      await response.body?.cancel?.().catch(() => {});
      if (response.ok) return { status: "ok" };
      const reason = response.status === 404 ? "not-found" : httpReason(response.status);
      return unavailable(reason, { httpStatus: response.status, provenance });
    }
    const limited = await readLimitedBody(response, MAX_RESPONSE_BYTES);
    if (limited.overflow) return unavailable("invalid-response", { provenance });
    const text = limited.buf.toString("utf8");
    if (route.apiKey && text.includes(route.apiKey)) {
      return unavailable("invalid-response", { provenance });
    }

    let assessment;
    try {
      assessment = JSON.parse(text);
    } catch {
      return unavailable("invalid-response", { provenance });
    }
    const nameParts = typeof assessment?.name === "string" ? assessment.name.split("/") : [];
    const returnedWorkspace = nameParts.at(-4) === "workspaces" ? nameParts.at(-3) : undefined;
    const specMarkdown = assessment?.spec?.specMarkdown;
    if (
      (nameParts.at(-1) ?? assessment?.id) !== solutionId ||
      (returnedWorkspace !== undefined && returnedWorkspace !== workspaceId) ||
      typeof specMarkdown !== "string" ||
      !specMarkdown.trim()
    ) {
      return unavailable("invalid-response", { provenance });
    }

    return { status: "ok", assessment };
  } catch {
    return unavailable("transport", { provenance });
  } finally {
    clearTimeout(timer);
  }
}

function insightReference(insight) {
  return typeof insight === "string" ? insight : insight?.name ?? insight?.id ?? insight?.insightId;
}

function extractInsightMetadata(rawInsights) {
  const list = Array.isArray(rawInsights) ? rawInsights : [];
  const insights = [];
  const insightIds = [];
  const etags = {};
  for (const item of list) {
    const ref = insightReference(item);
    if (typeof ref !== "string" || !ref.trim()) continue;
    const trimmed = ref.trim();
    insights.push(trimmed);
    const id = trimmed.split("/").at(-1);
    if (id && LOOP_ID.test(id)) {
      insightIds.push(id);
      if (item && typeof item === "object" && typeof item.etag === "string" && item.etag.trim()) {
        etags[id] = item.etag.trim();
      }
    }
  }
  return {
    insights,
    insightIds,
    insightEtags: Object.keys(etags).length > 0 ? etags : null,
  };
}

function normalizeComparisonAxis(axis) {
  if (!axis || typeof axis !== "object" || Array.isArray(axis)) return null;
  const out = {};
  if (typeof axis.level === "string" && axis.level.trim()) out.level = axis.level;
  if (typeof axis.justification === "string" && axis.justification.trim()) out.justification = axis.justification;
  return Object.keys(out).length > 0 ? out : null;
}

/** Normalize Assessment.comparisonData across both flat {value,scope,risk} and live {axes:[...]} shapes. */
export function normalizeComparisonData(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  const ingest = (entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
    for (const [key, val] of Object.entries(entry)) {
      if (key === "axes") continue;
      const axis = normalizeComparisonAxis(val);
      if (axis) out[key] = axis;
    }
  };
  if (Array.isArray(raw.axes)) {
    for (const entry of raw.axes) ingest(entry);
  }
  ingest(raw);
  return Object.keys(out).length > 0 ? out : null;
}

function normalizeArtifacts(rawArtifacts) {
  if (!Array.isArray(rawArtifacts)) return null;
  const normalized = [];
  for (const item of rawArtifacts) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const out = {};
    for (const key of ["name", "id", "type", "title", "uri", "url"]) {
      if (typeof item[key] === "string" && item[key].trim()) out[key] = item[key];
    }
    if (item.pullRequest && typeof item.pullRequest === "object" && !Array.isArray(item.pullRequest)) {
      const pr = {};
      for (const key of ["url", "title", "baseRef", "headRef"]) {
        if (typeof item.pullRequest[key] === "string" && item.pullRequest[key].trim()) {
          pr[key] = item.pullRequest[key];
        }
      }
      if (Object.keys(pr).length > 0) out.pullRequest = pr;
    }
    if (Object.keys(out).length > 0) normalized.push(out);
  }
  return normalized.length > 0 ? normalized : null;
}

function normalizeSolutionSetInfo(raw, { includeEmpty = false } = {}) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null;
  if (!src && !includeEmpty) return null;
  const out = {
    recommendedRank: typeof src?.recommendedRank === "number" ? src.recommendedRank : null,
  };
  for (const key of ["generationId", "solutionSetId", "groupId"]) {
    if (typeof src?.[key] === "string" && src[key].trim()) out[key] = src[key];
  }
  if (typeof src?.isPrimary === "boolean") out.isPrimary = src.isPrimary;
  return out;
}

function buildLoopListUrl(baseEndpoint, args, defaultPageSize) {
  const { pageSize, pageToken } = args ?? {};
  let size = defaultPageSize;
  if (pageSize !== undefined) {
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
      return unavailable("unsupported-input", { note: "pageSize must be an integer between 1 and 100." });
    }
    size = pageSize;
  }
  const params = new URLSearchParams({ pageSize: String(size) });
  if (pageToken !== undefined) {
    if (typeof pageToken !== "string" || !pageToken.trim() || /[\r\n\0]/.test(pageToken)) {
      return unavailable("unsupported-input", { note: "pageToken must be a non-empty string." });
    }
    params.set("pageToken", pageToken.trim());
  }
  return { status: "ok", url: `${baseEndpoint}?${params.toString()}` };
}

/** Strict GET-only helper for read-only /v2alpha Loop discovery endpoints. */
async function requestLoopGet(url, route, fetchImpl) {
  const provenance = { service: "google-stitch", route: route.kind, endpoint: url };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), route.timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      redirect: "error",
      cache: "no-store",
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        "X-Goog-Api-Key": route.apiKey,
      },
    });
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      const reason = response.status === 404 ? "not-found" : httpReason(response.status);
      return unavailable(reason, { httpStatus: response.status, provenance });
    }
    const limited = await readLimitedBody(response, MAX_RESPONSE_BYTES);
    if (limited.overflow) return unavailable("invalid-response", { provenance });
    const text = limited.buf.toString("utf8");
    if (route.apiKey && text.includes(route.apiKey)) {
      return unavailable("invalid-response", { provenance });
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return unavailable("invalid-response", { provenance });
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return unavailable("invalid-response", { provenance });
    }
    return { status: "ok", data, provenance };
  } catch {
    return unavailable("transport", { provenance });
  } finally {
    clearTimeout(timer);
  }
}

/** List Loop workspaces (read-only GET /v2alpha/workspaces). */
export async function listLoopWorkspaces(args, route, fetchImpl = globalThis.fetch) {
  if (args !== undefined && (typeof args !== "object" || args === null || Array.isArray(args))) {
    return unavailable("unsupported-input");
  }
  const built = buildLoopListUrl(`${route?.restBaseUrl ?? ""}/v2alpha/workspaces`, args, 20);
  if (built.status !== "ok") return built;
  if (route.kind === "none") {
    return unavailable(route.reason, route.note ? { note: route.note } : {});
  }
  const result = await requestLoopGet(built.url, route, fetchImpl);
  if (result.status !== "ok") return result;

  const rawWorkspaces = Array.isArray(result.data.workspaces) ? result.data.workspaces : [];
  const workspaces = rawWorkspaces
    .filter((ws) => ws && typeof ws === "object")
    .map((ws) => ({
      name: typeof ws.name === "string" ? ws.name : null,
      displayName: typeof ws.displayName === "string" ? ws.displayName : null,
      organization: typeof ws.organization === "string" ? ws.organization : null,
      repositoryCount: Array.isArray(ws.repositories) ? ws.repositories.length : 0,
      userCount: Array.isArray(ws.users) ? ws.users.length : 0,
    }));

  return {
    status: "ok",
    workspaces,
    nextPageToken: typeof result.data.nextPageToken === "string" && result.data.nextPageToken ? result.data.nextPageToken : null,
    provenance: result.provenance,
  };
}

/** List Loop goals in a workspace (read-only GET /v2alpha/workspaces/{w}/goals). */
export async function listLoopGoals(args, route, fetchImpl = globalThis.fetch) {
  const { workspaceId } = args ?? {};
  if (typeof workspaceId !== "string" || !LOOP_ID.test(workspaceId)) {
    return unavailable("unsupported-input", { note: "workspaceId must be a bare Stitch Loop workspace ID." });
  }
  const built = buildLoopListUrl(`${route?.restBaseUrl ?? ""}/v2alpha/workspaces/${workspaceId}/goals`, args, 50);
  if (built.status !== "ok") return built;
  if (route.kind === "none") {
    return unavailable(route.reason, route.note ? { note: route.note } : {});
  }
  const result = await requestLoopGet(built.url, route, fetchImpl);
  if (result.status !== "ok") return result;

  const rawGoals = Array.isArray(result.data.goals) ? result.data.goals : [];
  const goals = rawGoals
    .filter((g) => g && typeof g === "object")
    .map((g) => ({
      name: typeof g.name === "string" ? g.name : null,
      title: typeof g.title === "string" ? g.title : null,
      objective: typeof g.objective === "string" ? g.objective : null,
      health: typeof g.health === "number" || typeof g.health === "string" ? g.health : null,
      healthReason: typeof g.healthReason === "string" ? g.healthReason : null,
      autonomyLevel: typeof g.autonomyLevel === "string" ? g.autonomyLevel : null,
      states: Array.isArray(g.states) ? g.states : (g.states && typeof g.states === "object" ? g.states : null),
    }));

  return {
    status: "ok",
    workspaceId,
    goals,
    nextPageToken: typeof result.data.nextPageToken === "string" && result.data.nextPageToken ? result.data.nextPageToken : null,
    provenance: result.provenance,
  };
}

/** List compact Loop solution cards in a workspace (read-only GET /v2alpha/workspaces/{w}/assessments). */
export async function findLoopSolutions(args, route, fetchImpl = globalThis.fetch) {
  const { workspaceId, insightId, recommendedRank } = args ?? {};
  if (typeof workspaceId !== "string" || !LOOP_ID.test(workspaceId)) {
    return unavailable("unsupported-input", { note: "workspaceId must be a bare Stitch Loop workspace ID." });
  }
  let wantedInsightId;
  if (insightId !== undefined) {
    if (typeof insightId !== "string" || !insightId.trim()) {
      return unavailable("unsupported-input", { note: "insightId must be a non-empty string." });
    }
    const candidate = insightId.trim().split("/").at(-1);
    if (!candidate || !LOOP_ID.test(candidate)) {
      return unavailable("unsupported-input", { note: "insightId must be a valid Stitch Loop insight ID." });
    }
    wantedInsightId = candidate;
  }
  if (recommendedRank !== undefined && (!Number.isInteger(recommendedRank) || recommendedRank < 1)) {
    return unavailable("unsupported-input", { note: "recommendedRank must be a positive integer." });
  }
  const built = buildLoopListUrl(`${route?.restBaseUrl ?? ""}/v2alpha/workspaces/${workspaceId}/assessments`, args, 50);
  if (built.status !== "ok") return built;
  if (route.kind === "none") {
    return unavailable(route.reason, route.note ? { note: route.note } : {});
  }
  const result = await requestLoopGet(built.url, route, fetchImpl);
  if (result.status !== "ok") return result;

  const rawAssessments = Array.isArray(result.data.assessments) ? result.data.assessments : [];
  const solutions = [];
  for (const a of rawAssessments) {
    if (!a || typeof a !== "object") continue;
    const { insights, insightIds, insightEtags } = extractInsightMetadata(a.insights);
    const solutionSetInfo = normalizeSolutionSetInfo(a.solutionSetInfo, { includeEmpty: true });
    if (wantedInsightId && !insightIds.includes(wantedInsightId)) continue;
    if (recommendedRank !== undefined && solutionSetInfo.recommendedRank !== recommendedRank) continue;

    const comparisonData = normalizeComparisonData(a.comparisonData);
    const artifacts = normalizeArtifacts(a.artifacts);
    const specMarkdown = typeof a?.spec?.specMarkdown === "string" ? a.spec.specMarkdown : "";
    solutions.push({
      name: typeof a.name === "string" ? a.name : null,
      title: typeof a.title === "string" ? a.title : null,
      spec: {
        summary: typeof a?.spec?.summary === "string" ? a.spec.summary : null,
      },
      insights,
      solutionSetInfo,
      taskCreated: typeof a.taskCreated === "boolean" ? a.taskCreated : false,
      specMarkdownBytes: Buffer.byteLength(specMarkdown, "utf8"),
      ...(comparisonData ? { comparisonData } : {}),
      ...(insightEtags ? { insightEtags } : {}),
      ...(artifacts ? { artifacts } : {}),
    });
  }

  return {
    status: "ok",
    workspaceId,
    solutions,
    nextPageToken: typeof result.data.nextPageToken === "string" && result.data.nextPageToken ? result.data.nextPageToken : null,
    provenance: result.provenance,
  };
}

/** Read one Loop solution without changing it. The service calls solutions assessments. */
export async function getLoopSolution(args, route, fetchImpl = globalThis.fetch) {
  const target = loopAssessmentTarget(args, route);
  if (target.status !== "ok") return target;
  const result = await requestLoopAssessment(target, route, fetchImpl);
  if (result.status !== "ok") return result;

  const { assessment } = result;
  const { insightIds, insightEtags } = extractInsightMetadata(assessment.insights);
  const comparisonData = normalizeComparisonData(assessment.comparisonData);
  const artifacts = normalizeArtifacts(assessment.artifacts);
  const solutionSetInfo = normalizeSolutionSetInfo(assessment.solutionSetInfo);
  return {
    status: "ok",
    workspaceId: target.workspaceId,
    solutionId: target.solutionId,
    title: typeof assessment.title === "string" ? assessment.title : null,
    specMarkdown: assessment.spec.specMarkdown,
    insightIds,
    updatedAt: typeof assessment.updateTime === "string" ? assessment.updateTime : null,
    ...(comparisonData ? { comparisonData } : {}),
    ...(insightEtags ? { insightEtags } : {}),
    ...(solutionSetInfo ? { solutionSetInfo } : {}),
    ...(typeof assessment.taskCreated === "boolean" ? { taskCreated: assessment.taskCreated } : {}),
    ...(artifacts ? { artifacts } : {}),
    provenance: target.provenance,
  };
}

function unverifiedLoopSave(result, stage, identity) {
  const { reason, httpStatus } = result;
  return {
    status: "unverified",
    reason,
    stage,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    guidance: "Read the current Loop plan before retrying. The save may have taken effect.",
    ...identity,
  };
}

/** Replace one plan's Markdown and prove the stored text with a separate GET. */
export async function saveLoopPlan(args, route, fetchImpl = globalThis.fetch) {
  const target = loopAssessmentTarget(args, route);
  if (target.status !== "ok") return target;
  const { specMarkdown, expectedUpdatedAt } = args;
  if (
    typeof specMarkdown !== "string" || !specMarkdown.trim() ||
    Buffer.byteLength(specMarkdown, "utf8") > MAX_RESPONSE_BYTES ||
    (route.apiKey && specMarkdown.includes(route.apiKey)) ||
    (expectedUpdatedAt !== undefined && (typeof expectedUpdatedAt !== "string" || !expectedUpdatedAt.trim()))
  ) {
    return unavailable("unsupported-input");
  }

  const { workspaceId, solutionId, resourceName, provenance } = target;
  const identity = { workspaceId, solutionId, provenance };
  const saveError = (reason) => unavailable(reason, { stage: "pre-read", ...identity });
  const verified = (assessment, changed) => ({
    status: "ok",
    changed,
    updatedAt: typeof assessment.updateTime === "string" ? assessment.updateTime : null,
    ...identity,
  });

  if (loopSavesInFlight.has(provenance.endpoint)) return saveError("save-in-progress");
  loopSavesInFlight.add(provenance.endpoint);
  try {
    const before = await requestLoopAssessment(target, route, fetchImpl);
    if (before.status !== "ok") return { ...before, ...identity, stage: "pre-read" };
    const { assessment } = before;
    if (assessment.name !== resourceName) return saveError("invalid-response");
    if (expectedUpdatedAt !== undefined && assessment.updateTime !== expectedUpdatedAt) return saveError("revision-mismatch");
    if (assessment.spec.specMarkdown === specMarkdown) return verified(assessment, false);

    const body = JSON.stringify({ spec: { specMarkdown } });
    if (Buffer.byteLength(body, "utf8") > MAX_RESPONSE_BYTES) return saveError("unsupported-input");

    const patched = await requestLoopAssessment(target, route, fetchImpl, body);
    if (patched.status !== "ok") {
      const { httpStatus } = patched;
      if (httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408) {
        return { ...patched, ...identity, stage: "patch" };
      }
      return unverifiedLoopSave(patched, "patch", identity);
    }

    const readback = await requestLoopAssessment(target, route, fetchImpl);
    if (readback.status !== "ok") return unverifiedLoopSave(readback, "readback", identity);
    if (readback.assessment.name !== resourceName) {
      return unverifiedLoopSave({ reason: "invalid-response" }, "readback", identity);
    }
    if (readback.assessment.spec.specMarkdown !== specMarkdown) {
      return unverifiedLoopSave({ reason: "plan-mismatch" }, "readback", identity);
    }
    return verified(readback.assessment, true);
  } finally {
    loopSavesInFlight.delete(provenance.endpoint);
  }
}

/** Send one JSON-RPC request to the upstream Stitch MCP endpoint. */
export async function callUpstreamMcp(method, params, route, fetchImpl = globalThis.fetch) {
  if (route.kind === "none") {
    return unavailable(route.reason, route.note ? { note: route.note } : {});
  }
  const provenance = { service: "google-stitch", route: route.kind, endpoint: route.endpoint };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), route.timeoutMs);
  try {
    const response = await fetchImpl(route.endpoint, {
      method: "POST",
      redirect: "error",
      signal: controller.signal,
      headers: {
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        "X-Goog-Api-Key": route.apiKey,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: params ?? {},
      }),
    });
    if (!response.ok) {
      if (response.status === 400) {
        const limitedErr = await readLimitedBody(response, MAX_ERROR_BODY_BYTES);
        if (!limitedErr.overflow && isLegacyV1ProjectMessage(limitedErr.buf.toString("utf8"))) {
          return unavailable("legacy-v1-project", { httpStatus: 400, provenance });
        }
      } else {
        await response.body?.cancel?.().catch(() => {});
      }
      return unavailable(httpReason(response.status), { httpStatus: response.status, provenance });
    }
    const limited = await readLimitedBody(response, MAX_RESPONSE_BYTES);
    if (limited.overflow) return unavailable("invalid-response", { provenance });
    const text = limited.buf.toString("utf8");
    if (route.apiKey && text.includes(route.apiKey)) {
      return unavailable("invalid-response", { provenance });
    }
    const contentType = response.headers?.get?.("content-type") || "";
    const rpc = parseMcpWireBody(text, contentType);
    if (!rpc || typeof rpc !== "object") {
      return unavailable("invalid-response", { provenance });
    }
    if (rpc.error) {
      const message = String(rpc.error.message || "Upstream Stitch MCP error");
      if (isLegacyV1ProjectMessage(message)) {
        return unavailable("legacy-v1-project", { provenance });
      }
      return {
        status: "rpc-error",
        error: {
          code: typeof rpc.error.code === "number" ? rpc.error.code : -32603,
          message,
        },
        provenance,
      };
    }
    if (
      rpc.result?.isError === true &&
      Array.isArray(rpc.result.content) &&
      rpc.result.content.some((item) => item?.type === "text" && isLegacyV1ProjectMessage(item.text))
    ) {
      return unavailable("legacy-v1-project", { provenance });
    }
    return { status: "ok", result: rpc.result, provenance };
  } catch {
    return unavailable("transport", { provenance });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Upload a local file (.html, .md, .png, .jpg, .webp) to a Stitch project via
 * POST /v1/projects/{projectId}/screens:batchCreate.
 * Encodes base64 in-process so model output token limits are never hit.
 */
export async function uploadFileToStitch(args, route, fetchImpl = globalThis.fetch) {
  if (!args || typeof args !== "object") {
    return unavailable("unsupported-input", { note: "Arguments must be an object." });
  }
  const projectId = String(args.projectId || "").replace(/^projects\//, "").trim();
  const filePath = typeof args.filePath === "string" ? args.filePath.trim() : "";
  if (!projectId || !/^[A-Za-z0-9_-]+$/.test(projectId)) {
    return unavailable("unsupported-input", { note: "projectId is required and must be a bare Stitch project ID." });
  }
  if (!filePath) {
    return unavailable("unsupported-input", { note: "filePath is required." });
  }
  const ext = path.extname(filePath).toLowerCase();
  const mimeType = SUPPORTED_UPLOAD_MIME_TYPES[ext];
  if (!mimeType) {
    return unavailable("unsupported-input", {
      note: `Unsupported extension "${ext}". Supported: ${Object.keys(SUPPORTED_UPLOAD_MIME_TYPES).join(", ")}`,
    });
  }
  if (args.deviceType !== undefined && (typeof args.deviceType !== "string" || !UPLOAD_DEVICE_TYPES.includes(args.deviceType))) {
    return unavailable("unsupported-input", {
      note: `Unsupported deviceType. Expected one of: ${UPLOAD_DEVICE_TYPES.join(", ")}.`,
    });
  }
  if (route.kind === "none") {
    return unavailable(route.reason, route.note ? { note: route.note } : {});
  }

  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch {
    return unavailable("unsupported-input", { note: `File not found: ${filePath}` });
  }
  if (!stat.isFile() || stat.size > MAX_UPLOAD_BYTES) {
    return unavailable("unsupported-input", { note: `File must be a regular file under ${MAX_UPLOAD_BYTES} bytes.` });
  }

  let fileContentBase64;
  try {
    fileContentBase64 = await fs.readFile(filePath, { encoding: "base64" });
  } catch {
    return unavailable("unsupported-input", { note: `Unable to read file: ${filePath}` });
  }
  const fileObj = { fileContentBase64, mimeType };
  const isHtml = mimeType === "text/html";
  const isDoc = isHtml || mimeType === "text/markdown";
  const deviceType = args.deviceType ?? (isHtml ? "DESKTOP" : undefined);

  const screen = {
    screenType: isDoc ? "DOCUMENT" : "IMAGE",
    isCreatedByClient: true,
    ...(deviceType ? { deviceType } : {}),
    ...(args.title ? { title: String(args.title) } : {}),
    ...(isDoc ? { htmlCode: fileObj } : { screenshot: fileObj }),
  };

  const payload = {
    parent: `projects/${projectId}`,
    requests: [{ screen }],
    createScreenInstances: args.createScreenInstances ?? true,
  };

  const url = `${route.restBaseUrl}/v1/projects/${projectId}/screens:batchCreate`;
  const provenance = { service: "google-stitch", route: route.kind, endpoint: url };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), route.timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      redirect: "error",
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-Goog-Api-Key": route.apiKey,
      },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      return unavailable(httpReason(response.status), { httpStatus: response.status, provenance });
    }
    const limited = await readLimitedBody(response, MAX_RESPONSE_BYTES);
    if (limited.overflow) return unavailable("invalid-response", { provenance });
    const text = limited.buf.toString("utf8");
    if (route.apiKey && text.includes(route.apiKey)) {
      return unavailable("invalid-response", { provenance });
    }
    const parsed = JSON.parse(text);
    return {
      status: "ok",
      projectId,
      filePath,
      mimeType,
      results: parsed?.results ?? [],
      provenance,
    };
  } catch {
    return unavailable("transport", { provenance });
  } finally {
    clearTimeout(timer);
  }
}

function extractToolPayload(mcpResult) {
  if (!mcpResult || typeof mcpResult !== "object") return null;
  if (mcpResult.structuredContent && typeof mcpResult.structuredContent === "object") {
    return mcpResult.structuredContent;
  }
  const textItem = Array.isArray(mcpResult.content)
    ? mcpResult.content.find((c) => c?.type === "text" && typeof c.text === "string")
    : undefined;
  if (textItem) {
    try {
      return JSON.parse(textItem.text);
    } catch {
      return null;
    }
  }
  return mcpResult;
}

/**
 * Retrieve a Stitch screen via `get_screen` and download its HTML and/or screenshot
 * to a local directory in-process. Appends `=w{width}` to FIFE screenshot URLs so
 * full-resolution images are fetched instead of low-res thumbnails.
 */
export async function downloadScreenAssets(args, route, fetchImpl = globalThis.fetch) {
  if (!args || typeof args !== "object") {
    return unavailable("unsupported-input", { note: "Arguments must be an object." });
  }
  const projectId = String(args.projectId || "").replace(/^projects\//, "").trim();
  const screenId = String(args.screenId || "").replace(/^projects\/[^/]+\/screens\//, "").trim();
  const outputDir = typeof args.outputDir === "string" ? args.outputDir.trim() : "";
  const slug = typeof args.slug === "string" && args.slug.trim() ? args.slug.trim() : screenId;

  if (!projectId || !screenId || !outputDir) {
    return unavailable("unsupported-input", {
      note: "projectId, screenId, and outputDir are required.",
    });
  }
  if (!/^[A-Za-z0-9._-]+$/.test(slug)) {
    return unavailable("unsupported-input", {
      note: "slug must contain only alphanumeric characters, dots, underscores, or hyphens.",
    });
  }

  const screenCall = await callUpstreamMcp(
    "tools/call",
    {
      name: "get_screen",
      arguments: {
        name: `projects/${projectId}/screens/${screenId}`,
      },
    },
    route,
    fetchImpl,
  );
  if (screenCall.status !== "ok") return screenCall;

  const screenData = extractToolPayload(screenCall.result);
  if (!screenData || typeof screenData !== "object") {
    return unavailable("invalid-response", { note: "Could not parse get_screen payload." });
  }

  try {
    await fs.mkdir(outputDir, { recursive: true });
  } catch {
    return unavailable("unsupported-input", { note: `Unable to create output directory: ${outputDir}` });
  }
  const saved = {};
  const provenance = screenCall.provenance;

  async function consumeAssetWithTimeout(url, mode) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), route.timeoutMs);
    try {
      const fetched = await fetchAsset(fetchImpl, url, controller.signal);
      if (fetched.reason) return { ok: false, reason: fetched.reason };
      const resp = fetched.response;
      if (!resp.ok) {
        await resp.body?.cancel?.().catch(() => {});
        return { ok: false, status: resp.status };
      }
      const limited = await readLimitedBody(resp, MAX_RESPONSE_BYTES);
      if (limited.overflow) return { ok: false, reason: "invalid-response" };
      if (mode === "text") return { ok: true, text: limited.buf.toString("utf8") };
      return { ok: true, buf: limited.buf };
    } finally {
      clearTimeout(timer);
    }
  }

  const htmlUrl = screenData?.htmlCode?.downloadUrl;
  if (htmlUrl !== undefined) {
    if (typeof htmlUrl !== "string" || !htmlUrl.startsWith("https://")) {
      return unavailable("invalid-response", { note: "Invalid htmlCode.downloadUrl.", provenance });
    }
    try {
      const htmlFetched = await consumeAssetWithTimeout(htmlUrl, "text");
      if (!htmlFetched.ok) {
        const reason = htmlFetched.reason ?? httpReason(htmlFetched.status);
        return unavailable(reason, {
          ...(Number.isInteger(htmlFetched.status) ? { httpStatus: htmlFetched.status } : {}),
          provenance,
        });
      }
      const htmlText = htmlFetched.text;
      const htmlPath = path.join(outputDir, `${slug}.html`);
      await fs.writeFile(htmlPath, htmlText, "utf8");
      saved.htmlPath = htmlPath;
      saved.htmlBytes = Buffer.byteLength(htmlText);
    } catch {
      return unavailable("transport", { provenance });
    }
  }

  const rawImageUrl = screenData?.screenshot?.downloadUrl;
  if (rawImageUrl !== undefined) {
    if (typeof rawImageUrl !== "string" || !rawImageUrl.startsWith("https://")) {
      return unavailable("invalid-response", { note: "Invalid screenshot.downloadUrl.", provenance });
    }
    const width =
      Number(args.width) > 0
        ? Number(args.width)
        : Number(screenData?.width) > 0
          ? Number(screenData.width)
          : 2560;
    const imageUrl = rawImageUrl.includes("googleusercontent.com")
      ? /=[ws]\d+([a-z0-9-]*)$/i.test(rawImageUrl)
        ? rawImageUrl.replace(/=[ws]\d+([a-z0-9-]*)$/i, `=w${width}$1`)
        : `${rawImageUrl}=w${width}`
      : rawImageUrl;
    try {
      const imgFetched = await consumeAssetWithTimeout(imageUrl, "bytes");
      if (!imgFetched.ok) {
        const reason = imgFetched.reason ?? httpReason(imgFetched.status);
        return unavailable(reason, {
          ...(Number.isInteger(imgFetched.status) ? { httpStatus: imgFetched.status } : {}),
          provenance,
        });
      }
      const buf = imgFetched.buf;
      const imagePath = path.join(outputDir, `${slug}.png`);
      await fs.writeFile(imagePath, buf);
      saved.screenshotPath = imagePath;
      saved.screenshotBytes = buf.byteLength;
    } catch {
      return unavailable("transport", { provenance });
    }
  }

  return {
    status: "ok",
    projectId,
    screenId,
    title: screenData.title || null,
    saved,
    provenance,
  };
}
