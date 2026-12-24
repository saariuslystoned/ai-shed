import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, lstat, mkdir, open, realpath } from "node:fs/promises";
import path from "node:path";
import { TextDecoder } from "node:util";
import { CALLER_LABEL_PATTERN, verifyGrokbotReceiptCaller } from "../access-auth.mjs";
import { redactSensitive } from "../redaction.mjs";
import { BridgeError } from "../timeout.mjs";

export const GROKBOT_PREFIX = "/grokbot/";
export const GROKBOT_RECEIPTS_PATH = "/grokbot/receipts";
export const GROKBOT_RECEIPTS_FILE_ENV = "SAARIUS_ACP_GROKBOT_RECEIPTS_FILE";
export const MAX_GROKBOT_RECEIPT_BYTES = 16 * 1024;
export const GROKBOT_RECEIPT_SCHEMA = "ai-shed.grokbot-receipt.v1";

const REMOTE_REPOS_ROOT_ENV = "SAARIUS_ACP_REMOTE_REPOS_ROOT";
const SHED_STATE_DIR_ENV = "SAARIUS_ACP_SHED_STATE_DIR";
const DEFAULT_RECEIPTS_FILENAME = "grokbot-receipts.jsonl";

const BOT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ROUTINE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HOST_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const TARGET_REPO_PATTERN = /^([A-Za-z0-9_.-]{1,64})\/([A-Za-z0-9_.-]{1,100})$/;
const HEAD_SHA_PATTERN = /^[0-9a-f]{40}$/i;
const METRIC_KEY_PATTERN = /^[a-z0-9_]{1,48}$/;
const ISO_UTC_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;
const DISALLOWED_SUMMARY_CONTROLS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const DISALLOWED_SINGLE_LINE_CONTROLS = /[\x00-\x1f\x7f]/;

const ALLOWED_STATUSES = new Set(["ok", "warn", "error", "skipped"]);
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ALLOWED_TOP_LEVEL_KEYS = new Set([
  "bot",
  "routine",
  "status",
  "summary",
  "run_id",
  "observed_at",
  "host",
  "target_repo",
  "pr_number",
  "head_sha",
  "metrics",
  "untrusted_content",
]);
const MAX_SUMMARY_CHARS = 2_000;
const MAX_RAW_SUMMARY_CHARS = MAX_GROKBOT_RECEIPT_BYTES;
const MAX_METRICS_KEYS = 16;
const MAX_METRIC_STRING_CHARS = 256;
const MAX_PR_NUMBER = 1_000_000;

const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });

function invalidReceipt(message) {
  return new BridgeError("GROKBOT_RECEIPT_INVALID", message);
}

function unsafePathError() {
  return new BridgeError("GROKBOT_RECEIPTS_PATH_UNSAFE", "receipt store path is unsafe");
}

function resolveExplicitReceiptsFile(rawPath, envName = GROKBOT_RECEIPTS_FILE_ENV) {
  const trimmed = String(rawPath ?? "").trim();
  if (
    !trimmed
    || !path.isAbsolute(trimmed)
    || trimmed.endsWith("/")
    || trimmed.endsWith(path.sep)
  ) {
    throw new BridgeError("GROKBOT_RECEIPTS_FILE_INVALID", `${envName} must be an absolute file path`);
  }
  const resolved = path.resolve(trimmed);
  const base = path.basename(resolved);
  if (!base || base === "." || base === ".." || resolved === path.parse(resolved).root) {
    throw new BridgeError("GROKBOT_RECEIPTS_FILE_INVALID", `${envName} must be an absolute file path`);
  }
  return resolved;
}

export function resolveGrokbotReceiptsFile(env = process.env) {
  const configuredFile = env?.[GROKBOT_RECEIPTS_FILE_ENV]?.trim();
  if (configuredFile) {
    return resolveExplicitReceiptsFile(configuredFile, GROKBOT_RECEIPTS_FILE_ENV);
  }
  const stateDir = env?.[SHED_STATE_DIR_ENV]?.trim();
  if (stateDir) {
    if (!path.isAbsolute(stateDir)) {
      throw new BridgeError("SHED_STATE_DIR_INVALID", `${SHED_STATE_DIR_ENV} must be an absolute directory path`);
    }
    return path.join(path.resolve(stateDir), DEFAULT_RECEIPTS_FILENAME);
  }
  const reposRoot = env?.[REMOTE_REPOS_ROOT_ENV]?.trim();
  if (!reposRoot || !path.isAbsolute(reposRoot)) {
    throw new BridgeError(
      "REMOTE_REPOS_ROOT_REQUIRED",
      `${REMOTE_REPOS_ROOT_ENV} must be an absolute directory holding <owner>/<repo> clones`,
    );
  }
  return path.join(path.resolve(reposRoot), ".ai-shed", DEFAULT_RECEIPTS_FILENAME);
}

function isPlainJsonObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  if (Object.getPrototypeOf(value) !== Object.prototype) return false;
  if (Object.getOwnPropertySymbols(value).length > 0) return false;
  return true;
}

function validateObservedAt(value) {
  if (typeof value !== "string") {
    throw invalidReceipt("observed_at must be an ISO-8601 UTC timestamp");
  }
  const match = ISO_UTC_PATTERN.exec(value);
  if (!match) {
    throw invalidReceipt("observed_at must match YYYY-MM-DDTHH:MM:SS(.sss)Z");
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (second > 59) {
    throw invalidReceipt("observed_at has an out-of-range second");
  }
  const parsedMs = Date.parse(value);
  if (!Number.isFinite(parsedMs)) {
    throw invalidReceipt("observed_at could not be parsed");
  }
  const date = new Date(parsedMs);
  if (
    date.getUTCFullYear() !== year
    || date.getUTCMonth() + 1 !== month
    || date.getUTCDate() !== day
    || date.getUTCHours() !== hour
    || date.getUTCMinutes() !== minute
    || date.getUTCSeconds() !== second
  ) {
    throw invalidReceipt("observed_at is not a valid calendar UTC timestamp");
  }
  return value;
}

function validateMetrics(metrics) {
  if (!isPlainJsonObject(metrics)) {
    throw invalidReceipt("metrics must be a plain JSON object");
  }
  const keys = Object.getOwnPropertyNames(metrics);
  if (keys.length > MAX_METRICS_KEYS) {
    throw invalidReceipt(`metrics must have at most ${MAX_METRICS_KEYS} keys`);
  }
  const clean = {};
  for (const key of keys) {
    if (FORBIDDEN_OBJECT_KEYS.has(key) || !METRIC_KEY_PATTERN.test(key)) {
      throw invalidReceipt("metrics contains an invalid key");
    }
    const val = metrics[key];
    if (typeof val === "boolean") {
      clean[key] = val;
    } else if (typeof val === "number") {
      if (!Number.isFinite(val)) {
        throw invalidReceipt(`metrics.${key} must be a finite number`);
      }
      clean[key] = Object.is(val, -0) ? 0 : val;
    } else if (typeof val === "string") {
      if (val.length > MAX_METRIC_STRING_CHARS || DISALLOWED_SINGLE_LINE_CONTROLS.test(val)) {
        throw invalidReceipt(`metrics.${key} must be a single-line safe string up to ${MAX_METRIC_STRING_CHARS} chars`);
      }
      clean[key] = redactSensitive(val);
    } else {
      throw invalidReceipt(`metrics.${key} must be a boolean, finite number, or safe string`);
    }
  }
  return clean;
}

export function validateGrokbotReceipt(payload) {
  if (!isPlainJsonObject(payload)) {
    throw invalidReceipt("receipt body must be a JSON object");
  }
  const keys = Object.getOwnPropertyNames(payload);
  for (const key of keys) {
    if (FORBIDDEN_OBJECT_KEYS.has(key) || !ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      throw invalidReceipt(`unknown or forbidden receipt field: ${key.slice(0, 64)}`);
    }
  }

  const { bot, routine, status, summary: rawSummary } = payload;
  if (typeof bot !== "string" || !BOT_PATTERN.test(bot)) {
    throw invalidReceipt("bot must match /^[a-z0-9][a-z0-9._-]{0,63}$/");
  }
  if (typeof routine !== "string" || !ROUTINE_PATTERN.test(routine)) {
    throw invalidReceipt("routine must match /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/");
  }
  if (typeof status !== "string" || !ALLOWED_STATUSES.has(status)) {
    throw invalidReceipt("status must be ok, warn, error, or skipped");
  }
  if (typeof rawSummary !== "string" || rawSummary.length > MAX_RAW_SUMMARY_CHARS) {
    throw invalidReceipt(`summary must be a string of 1..${MAX_SUMMARY_CHARS} chars`);
  }
  const normalizedSummary = rawSummary.replace(/\r\n?/g, "\n");
  if (DISALLOWED_SUMMARY_CONTROLS.test(normalizedSummary)) {
    throw invalidReceipt("summary must not contain NUL or control characters");
  }
  const trimmedSummary = normalizedSummary.trim();
  if (trimmedSummary.length < 1 || trimmedSummary.length > MAX_SUMMARY_CHARS) {
    throw invalidReceipt(`summary must be 1..${MAX_SUMMARY_CHARS} chars after trim`);
  }
  const summary = redactSensitive(trimmedSummary);

  const optional = {};
  if (Object.hasOwn(payload, "run_id")) {
    if (typeof payload.run_id !== "string" || !RUN_ID_PATTERN.test(payload.run_id)) {
      throw invalidReceipt("run_id must match /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/");
    }
    optional.run_id = payload.run_id;
  }
  if (Object.hasOwn(payload, "observed_at")) {
    optional.observed_at = validateObservedAt(payload.observed_at);
  }
  if (Object.hasOwn(payload, "host")) {
    if (typeof payload.host !== "string" || !HOST_PATTERN.test(payload.host)) {
      throw invalidReceipt("host must match /^[a-z0-9][a-z0-9._-]{0,63}$/");
    }
    optional.host = payload.host;
  }
  if (Object.hasOwn(payload, "target_repo")) {
    if (typeof payload.target_repo !== "string") {
      throw invalidReceipt("target_repo must be <owner>/<repo>");
    }
    const repoMatch = TARGET_REPO_PATTERN.exec(payload.target_repo);
    if (
      !repoMatch
      || repoMatch[1] === "."
      || repoMatch[1] === ".."
      || repoMatch[2] === "."
      || repoMatch[2] === ".."
    ) {
      throw invalidReceipt("target_repo must match <owner>/<repo>");
    }
    optional.target_repo = payload.target_repo;
  }
  if (Object.hasOwn(payload, "pr_number")) {
    if (
      typeof payload.pr_number !== "number"
      || !Number.isInteger(payload.pr_number)
      || payload.pr_number < 1
      || payload.pr_number > MAX_PR_NUMBER
    ) {
      throw invalidReceipt(`pr_number must be an integer between 1 and ${MAX_PR_NUMBER}`);
    }
    optional.pr_number = payload.pr_number;
  }
  if (Object.hasOwn(payload, "head_sha")) {
    if (typeof payload.head_sha !== "string" || !HEAD_SHA_PATTERN.test(payload.head_sha)) {
      throw invalidReceipt("head_sha must be a 40-character hex SHA");
    }
    optional.head_sha = payload.head_sha.toLowerCase();
  }
  if (Object.hasOwn(payload, "metrics")) {
    optional.metrics = validateMetrics(payload.metrics);
  }
  if (Object.hasOwn(payload, "untrusted_content")) {
    if (typeof payload.untrusted_content !== "boolean") {
      throw invalidReceipt("untrusted_content must be a boolean");
    }
    optional.untrusted_content = payload.untrusted_content;
  }

  return { bot, routine, status, summary, optional };
}

async function assertNoSymlinkAncestors(dirPath) {
  let cursor = path.resolve(dirPath);
  for (;;) {
    try {
      const stats = await lstat(cursor);
      if (stats.isSymbolicLink() || !stats.isDirectory()) {
        throw unsafePathError();
      }
    } catch (error) {
      if (error?.code === "GROKBOT_RECEIPTS_PATH_UNSAFE") throw error;
      if (error?.code === "ELOOP" || error?.code === "ENOTDIR") {
        throw unsafePathError();
      }
      if (error?.code !== "ENOENT") throw error;
    }
    const next = path.dirname(cursor);
    if (next === cursor) break;
    cursor = next;
  }
}

async function ensureSafeParentDir(parentDir) {
  const normalizedParent = path.resolve(parentDir);
  await assertNoSymlinkAncestors(normalizedParent);
  let parentExists = false;
  try {
    const existing = await lstat(normalizedParent);
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw unsafePathError();
    }
    parentExists = true;
  } catch (error) {
    if (error?.code === "GROKBOT_RECEIPTS_PATH_UNSAFE") throw error;
    if (error?.code !== "ENOENT") throw error;
  }

  if (!parentExists) {
    await mkdir(normalizedParent, { recursive: true, mode: 0o700 });
  }
  await assertNoSymlinkAncestors(normalizedParent);
  const verified = await lstat(normalizedParent);
  if (verified.isSymbolicLink() || !verified.isDirectory()) {
    throw unsafePathError();
  }
  const canonicalParent = await realpath(normalizedParent);
  if (canonicalParent !== normalizedParent) {
    throw unsafePathError();
  }
  if ((verified.mode & 0o777) !== 0o700) {
    await chmod(normalizedParent, 0o700);
  }
}

async function appendLineHardened(targetFile, line) {
  const parentDir = path.dirname(targetFile);
  await ensureSafeParentDir(parentDir);

  try {
    const existing = await lstat(targetFile);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw unsafePathError();
    }
  } catch (error) {
    if (error?.code === "GROKBOT_RECEIPTS_PATH_UNSAFE") throw error;
    if (error?.code !== "ENOENT") throw error;
  }

  const flags =
    fsConstants.O_CREAT
    | fsConstants.O_APPEND
    | fsConstants.O_WRONLY
    | (fsConstants.O_NOFOLLOW ?? 0);

  let handle;
  try {
    handle = await open(targetFile, flags, 0o600);
  } catch (error) {
    if (error?.code === "ELOOP" || error?.code === "EFTYPE" || error?.code === "EISDIR") {
      throw unsafePathError();
    }
    throw error;
  }

  try {
    const openedStat = await handle.stat();
    if (!openedStat.isFile() || openedStat.nlink > 1) {
      throw unsafePathError();
    }
    if ((openedStat.mode & 0o777) !== 0o600) {
      await handle.chmod(0o600);
    }
    const bytes = Buffer.from(line, "utf8");
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset);
      if (bytesWritten <= 0) {
        throw new Error("short receipt write");
      }
      offset += bytesWritten;
    }
  } finally {
    await handle.close();
  }
}

function resolveIsoNow(now) {
  const raw = typeof now === "function" ? now() : new Date();
  const date = raw instanceof Date ? raw : new Date(raw);
  if (!Number.isFinite(date.getTime())) {
    throw new BridgeError("GROKBOT_RECEIPT_CLOCK_INVALID", "receipt clock returned an invalid timestamp");
  }
  return date.toISOString();
}

export function createGrokbotReceiptStore({ env = process.env, filePath, now = () => new Date() } = {}) {
  const targetFile = filePath !== undefined
    ? resolveExplicitReceiptsFile(filePath, "filePath")
    : resolveGrokbotReceiptsFile(env);

  let queue = Promise.resolve();
  const enqueue = (task) => {
    const next = queue.then(task, task);
    queue = next.catch(() => {});
    return next;
  };

  async function append(payload, caller, { authorize } = {}) {
    const initialLabel = typeof caller === "string" ? caller : caller?.label;
    if (typeof initialLabel !== "string" || !CALLER_LABEL_PATTERN.test(initialLabel)) {
      throw new BridgeError("GROKBOT_RECEIPT_CALLER_INVALID", "receipt caller label is invalid");
    }
    const validated = validateGrokbotReceipt(payload);
    return enqueue(async () => {
      let activeCaller = caller;
      if (typeof authorize === "function") {
        activeCaller = await authorize();
      } else if (
        typeof caller === "object"
        && caller !== null
        && typeof caller.clientId === "string"
        && caller.clientId.startsWith("tailnet-grokbot-receipt-sha256:")
      ) {
        activeCaller = verifyGrokbotReceiptCaller(caller, { env });
      }
      const activeLabel = typeof activeCaller === "string" ? activeCaller : activeCaller?.label;
      if (typeof activeLabel !== "string" || !CALLER_LABEL_PATTERN.test(activeLabel)) {
        throw new BridgeError("GROKBOT_RECEIPT_CALLER_INVALID", "receipt caller label is invalid");
      }
      if (
        activeLabel !== initialLabel
        || (
          typeof caller === "object"
          && caller?.clientId !== undefined
          && typeof activeCaller === "object"
          && activeCaller?.clientId !== undefined
          && activeCaller.clientId !== caller.clientId
        )
      ) {
        throw new BridgeError("ACCESS_DENIED", "receipt caller authority changed before append", {
          reason: "reassigned_caller",
        });
      }
      const record = {
        schema: GROKBOT_RECEIPT_SCHEMA,
        receipt_id: randomUUID(),
        received_at: resolveIsoNow(now),
        caller: activeLabel,
        bot: validated.bot,
        routine: validated.routine,
        status: validated.status,
        summary: validated.summary,
        ...validated.optional,
      };
      const serialized = `${JSON.stringify(record)}\n`;
      await appendLineHardened(targetFile, serialized);
      return record;
    });
  }

  return {
    filePath: targetFile,
    append,
    record: append,
  };
}

function receiptHeaders(extra = {}) {
  return {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store, private, max-age=0",
    pragma: "no-cache",
    "cdn-cache-control": "no-store",
    "cloudflare-cdn-cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extra,
  };
}

function sendReceiptJson(req, res, status, body, extraHeaders = {}) {
  res.writeHead(status, receiptHeaders(extraHeaders));
  res.end(req.method === "HEAD" ? undefined : JSON.stringify(body));
}

function sendReceiptError(req, res, status, code, message, extraHeaders = {}) {
  return sendReceiptJson(req, res, status, { ok: false, error: { code, message } }, extraHeaders);
}

function isAcceptedJsonContentType(headerValue) {
  if (typeof headerValue !== "string" || !headerValue.trim()) return false;
  const parts = headerValue.split(";");
  const mediaType = parts[0].trim().toLowerCase();
  if (mediaType !== "application/json") return false;
  let seenCharset = false;
  for (let i = 1; i < parts.length; i += 1) {
    const param = parts[i].trim();
    if (!param) return false;
    const eq = param.indexOf("=");
    if (eq <= 0) return false;
    const name = param.slice(0, eq).trim().toLowerCase();
    const rawVal = param.slice(eq + 1).trim();
    const unquoted = rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2
      ? rawVal.slice(1, -1)
      : rawVal;
    if (name !== "charset" || seenCharset || unquoted.toLowerCase() !== "utf-8") {
      return false;
    }
    seenCharset = true;
  }
  return true;
}

async function readBoundedReceiptJson(req) {
  const declaredLength = req.headers["content-length"];
  if (declaredLength !== undefined) {
    const trimmed = String(declaredLength).trim();
    if (!/^\d+$/.test(trimmed)) {
      throw Object.assign(new Error("invalid content-length"), { status: 400, code: "INVALID_JSON" });
    }
    if (Number(trimmed) > MAX_GROKBOT_RECEIPT_BYTES) {
      throw Object.assign(new Error("receipt body exceeds 16384 bytes"), { status: 413, code: "PAYLOAD_TOO_LARGE" });
    }
  }

  const chunks = [];
  let size = 0;
  const iterable = typeof req.iterator === "function" ? req.iterator({ destroyOnReturn: false }) : req;
  for await (const chunk of iterable) {
    size += chunk.length;
    if (size > MAX_GROKBOT_RECEIPT_BYTES) {
      req.pause?.();
      throw Object.assign(new Error("receipt body exceeds 16384 bytes"), { status: 413, code: "PAYLOAD_TOO_LARGE" });
    }
    chunks.push(chunk);
  }
  if (size === 0) {
    throw Object.assign(new Error("receipt body is required"), { status: 400, code: "INVALID_JSON" });
  }
  let text;
  try {
    text = utf8FatalDecoder.decode(Buffer.concat(chunks));
  } catch {
    throw Object.assign(new Error("receipt body must be valid UTF-8"), { status: 400, code: "INVALID_JSON" });
  }
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error("invalid JSON"), { status: 400, code: "INVALID_JSON" });
  }
}

export async function handleGrokbotReceipts(
  req,
  res,
  url,
  { grokbotReceiptAuthenticate, recordGrokbotReceipt, bridge, log = (line) => process.stderr.write(`${line}\n`) } = {},
) {
  if (typeof grokbotReceiptAuthenticate !== "function" || typeof recordGrokbotReceipt !== "function") {
    return sendReceiptError(req, res, 404, "NOT_FOUND", "not found");
  }

  const rawUrl = String(req.url ?? "/");
  const qIndex = rawUrl.indexOf("?");
  const rawPath = qIndex >= 0 ? rawUrl.slice(0, qIndex) : rawUrl;
  if (rawPath !== GROKBOT_RECEIPTS_PATH || url.pathname !== GROKBOT_RECEIPTS_PATH) {
    return sendReceiptError(req, res, 404, "NOT_FOUND", "not found");
  }
  if (qIndex >= 0 || url.search) {
    return sendReceiptError(req, res, 400, "QUERY_NOT_ALLOWED", "query string not allowed");
  }
  if (req.method !== "POST") {
    return sendReceiptError(req, res, 405, "METHOD_NOT_ALLOWED", "method not allowed", { allow: "POST" });
  }

  let caller;
  try {
    caller = await grokbotReceiptAuthenticate(req.headers);
  } catch (error) {
    const unavailable = error?.code === "ACCESS_UNAVAILABLE";
    log(JSON.stringify({
      status: "grokbot_receipt_access_denied",
      code: error?.code ?? "ERROR",
      reason: error?.details?.reason ?? null,
    }));
    return sendReceiptError(
      req,
      res,
      unavailable ? 503 : 401,
      unavailable ? "ACCESS_UNAVAILABLE" : "ACCESS_DENIED",
      unavailable ? "auth unavailable" : "unauthorized",
    );
  }

  if (!isAcceptedJsonContentType(req.headers["content-type"])) {
    return sendReceiptError(req, res, 415, "UNSUPPORTED_MEDIA_TYPE", "content-type must be application/json");
  }

  let body;
  try {
    body = await readBoundedReceiptJson(req);
  } catch (error) {
    if (error?.status === 413) {
      res.once("finish", () => {
        if (req.complete) return;
        res.socket?.end();
        const destroyTimer = setTimeout(() => req.destroy(), 250);
        destroyTimer.unref?.();
        req.once("end", () => clearTimeout(destroyTimer));
        req.once("close", () => clearTimeout(destroyTimer));
      });
      return sendReceiptError(req, res, 413, "PAYLOAD_TOO_LARGE", "receipt body exceeds 16384 bytes", {
        connection: "close",
      });
    }
    return sendReceiptError(req, res, 400, error?.code ?? "INVALID_JSON", error?.message ?? "invalid JSON");
  }

  try {
    validateGrokbotReceipt(body);
    const authorize = async () => {
      const currentCaller = await grokbotReceiptAuthenticate(req.headers);
      if (
        (caller?.clientId !== undefined && currentCaller?.clientId !== caller.clientId)
        || (caller?.label !== undefined && currentCaller?.label !== caller.label)
      ) {
        throw new BridgeError("ACCESS_DENIED", "receipt caller authority changed before append", {
          reason: "reassigned_caller",
        });
      }
      return currentCaller;
    };
    const saved = await recordGrokbotReceipt(body, caller, { authorize });
    return sendReceiptJson(req, res, 201, {
      ok: true,
      schema: GROKBOT_RECEIPT_SCHEMA,
      receipt_id: saved.receipt_id,
      received_at: saved.received_at,
      caller: saved.caller ?? caller.label,
    });
  } catch (error) {
    if (error?.code === "ACCESS_DENIED" || error?.code === "ACCESS_UNAVAILABLE") {
      const unavailable = error.code === "ACCESS_UNAVAILABLE";
      log(JSON.stringify({
        status: "grokbot_receipt_access_denied",
        code: error.code,
        reason: error?.details?.reason ?? null,
        phase: "deferred_append",
      }));
      return sendReceiptError(
        req,
        res,
        unavailable ? 503 : 401,
        unavailable ? "ACCESS_UNAVAILABLE" : "ACCESS_DENIED",
        unavailable ? "auth unavailable" : "unauthorized",
      );
    }
    if (error?.code === "GROKBOT_RECEIPT_INVALID") {
      return sendReceiptError(req, res, 400, "GROKBOT_RECEIPT_INVALID", error.message);
    }
    const code = error?.code === "GROKBOT_RECEIPTS_PATH_UNSAFE"
      ? "GROKBOT_RECEIPTS_PATH_UNSAFE"
      : "GROKBOT_RECEIPT_WRITE_FAILED";
    log(JSON.stringify({ status: "error", bridge, code }));
    return sendReceiptError(req, res, 500, code, "receipt could not be recorded");
  }
}
