import { execFile as execFileCallback } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { redactText } from "../acp-runtime/redaction.mjs";

// Dependency-free wrapper around the official `gemini-api` CLI.
// Resolves GEMINI_API_KEY solely inside the allowlisted child-process env,
// validates all inputs and output paths, enforces cost-bearing scope gates,
// and redacts every stdout/stderr/error surface before returning to callers.

export const DEFAULT_BINARY = "gemini-api";
export const DEFAULT_KEYCHAIN_SERVICE = "api-oracle";
export const DEFAULT_KEYCHAIN_ACCOUNT = "GEMINI_API_KEY";
export const DEFAULT_RESEARCH_AGENT = "deep-research-preview-04-2026";
export const MAX_RESEARCH_AGENT = "deep-research-max-preview-04-2026";
export const DEFAULT_VIDEO_MODEL = "gemini-omni-1.2-flash";

export const ALLOWED_RESEARCH_AGENTS = Object.freeze([
  DEFAULT_RESEARCH_AGENT,
  MAX_RESEARCH_AGENT,
]);
export const ALLOWED_IMAGE_SIZES = Object.freeze(["512", "1K", "2K", "4K"]);
export const ALLOWED_IMAGE_MIME_TYPES = Object.freeze([
  "image/png",
  "image/jpeg",
]);
export const ALLOWED_TRANSCRIBE_FORMATS = Object.freeze(["md", "text", "json", "srt"]);
export const ALLOWED_VIDEO_RESOLUTIONS = Object.freeze(["360p", "720p", "1080p", "4k"]);

export const DEFAULT_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
export const MAX_PROMPT_CHARS = 32_000;
export const MAX_SYSTEM_CHARS = 16_000;
export const MAX_TTS_CHARS = 16_000;
export const MAX_STYLE_CHARS = 500;
export const MAX_SCHEMA_BYTES = 64 * 1024;
export const MAX_INPUTS = 16;
export const MAX_KEY_FILE_BYTES = 4096;
export const DEFAULT_MAX_INPUT_BYTES = 20 * 1024 * 1024;
export const MAX_ALLOWED_INPUT_BYTES = 50 * 1024 * 1024;

export const TIMEOUTS_MS = Object.freeze({
  readiness: 10_000,
  keychain: 3_000,
  image: 120_000,
  analyze: 120_000,
  transcribe: 180_000,
  tts: 120_000,
  videoAsync: 60_000,
  videoResume: 15 * 60_000 + 30_000,
  videoResumeFloor: 300_000,
  videoPollMax: 15 * 60_000,
  videoPollGrace: 30_000,
  maxOverride: 600_000,
  maxVideoResumeOverride: 30 * 60_000,
  researchStart: 60_000,
  researchStatus: 30_000,
});

const TERMINAL_INTERACTION_STATES = new Set([
  "completed",
  "failed",
  "cancelled",
  "canceled",
  "incomplete",
  "budget_exceeded",
]);

const NON_COMPLETED_TERMINAL_STATES = new Set([
  "failed",
  "cancelled",
  "canceled",
  "incomplete",
  "budget_exceeded",
]);

const SENSITIVE_HOME_SUBPATHS = Object.freeze([
  ".ssh",
  ".gnupg",
  ".aws",
  path.join(".config", "gemini-api"),
  path.join("Shed", "shed.env"),
]);

const BROKER_ENV_FILE_VARS = Object.freeze([
  "SHED_ENV_FILE",
  "SAARIUS_SHED_ENV_FILE",
  "DOTENV_CONFIG_PATH",
  "ENV_FILE",
]);

const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
]);

const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{2,255}$/;
const FILE_URI_RE = /^files\/[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;
const ASPECT_RATIO_RE = /^\d{1,2}:\d{1,2}$/;
const MIME_TYPE_RE = /^[A-Za-z0-9.+_-]+\/[A-Za-z0-9.+_-]+$/;
const SAFE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const VOICE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const LANGUAGE_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const MULTI_SPEAKER_RE = /^[A-Za-z0-9 _-]{1,40}=[A-Za-z0-9_-]{1,64}(?:,[A-Za-z0-9 _-]{1,40}=[A-Za-z0-9_-]{1,64}){1,3}$/;
const GO_DURATION_RE = /^(?:\d+(?:\.\d+)?(?:ms|s|m))+$/;
const KEYCHAIN_LABEL_RE = /^[^-\x00\r\n][^\x00\r\n]{0,255}$/;

const CHILD_ENV_PASSTHROUGH = Object.freeze([
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TZ",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "GEMINI_API_VERSION",
  "GEMINI_API_REVISION",
  "GEMINI_USER_PROJECT",
]);

export function scrubText(value, secrets = []) {
  let text = String(value ?? "");
  for (const raw of secrets) {
    if (typeof raw !== "string" || raw.length < 4) continue;
    text = text.split(raw).join("[redacted]");
    const encoded = encodeURIComponent(raw);
    if (encoded !== raw) {
      text = text.split(encoded).join("[redacted]");
    }
  }
  return redactText(text);
}

export function scrubValue(value, secrets = []) {
  if (typeof value === "string") return scrubText(value, secrets);
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, secrets));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = scrubValue(v, secrets);
    }
    return out;
  }
  return value;
}

export function errorPayload(code, message, extra = {}, secrets = []) {
  const payload = {
    status: "error",
    code,
    message: scrubText(message, secrets),
    ...scrubValue(extra, secrets),
  };
  return payload;
}

function defaultExecFile(file, args, options) {
  return new Promise((resolve) => {
    execFileCallback(file, args, options, (error, stdout, stderr) => {
      resolve({
        error: error || null,
        exitCode: error ? (typeof error.code === "number" ? error.code : null) : 0,
        errorCode: error && typeof error.code === "string" ? error.code : null,
        killed: Boolean(error?.killed),
        signal: error?.signal || null,
        stdout: String(stdout ?? ""),
        stderr: String(stderr ?? ""),
      });
    });
  });
}

function buildSearchPath(env = process.env) {
  const segments = [];
  const rawPath = typeof env.PATH === "string" ? env.PATH : "";
  for (const part of rawPath.split(path.delimiter)) {
    if (part) segments.push(part);
  }
  if (typeof env.HOME === "string" && env.HOME.trim()) {
    const localBin = path.join(env.HOME.trim(), ".local", "bin");
    if (!segments.includes(localBin)) segments.push(localBin);
  }
  for (const fallback of ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]) {
    if (!segments.includes(fallback)) segments.push(fallback);
  }
  return segments.join(path.delimiter);
}

export function buildChildEnv(env = process.env, { apiKey = null } = {}) {
  const child = Object.create(null);
  child.PATH = buildSearchPath(env);
  for (const key of CHILD_ENV_PASSTHROUGH) {
    const val = env[key];
    if (typeof val === "string" && val.length > 0 && !val.includes("\0")) {
      child[key] = val;
    }
  }
  child.NO_COLOR = "1";
  // Pin keyring off so gemini-api 0.5.0 never falls back to an unrelated OS keychain entry or interactive prompt.
  child.GEMINI_NO_KEYRING = "true";
  if (typeof apiKey === "string" && apiKey.length > 0) {
    child.GEMINI_API_KEY = apiKey;
  }
  return child;
}

export function resolveBinary(env = process.env, { cwd = process.cwd() } = {}) {
  const configured = typeof env.GEMINI_API_BIN === "string" ? env.GEMINI_API_BIN.trim() : "";
  if (configured) {
    if (configured.includes("\0") || /[\r\n]/.test(configured)) {
      return { ok: false, error: "GEMINI_API_BIN contains invalid control characters." };
    }
    const hasPathSep = configured.includes("/") || configured.includes(path.sep);
    const resolvedBin = hasPathSep && !path.isAbsolute(configured) ? path.resolve(cwd, configured) : configured;
    return { ok: true, bin: resolvedBin, source: "env" };
  }
  return { ok: true, bin: DEFAULT_BINARY, source: "path" };
}

function parseScopeSet(raw) {
  const scopes = new Set();
  if (typeof raw !== "string" || !raw.trim()) return scopes;
  for (const token of raw.split(",")) {
    const normalized = token.trim().toLowerCase();
    if (normalized) scopes.add(normalized);
  }
  return scopes;
}

export function resolveScopePolicy(env = process.env) {
  const optedIn = parseScopeSet(env.GEMINI_TOOLS_SCOPES);
  const disabled = parseScopeSet(env.GEMINI_TOOLS_DISABLED_SCOPES);
  const allowAll = optedIn.has("all");
  const enableMediaAv = env.GEMINI_TOOLS_ENABLE_MEDIA_AV === "1" || optedIn.has("media_av") || allowAll;

  // Deny-first policy helper: GEMINI_TOOLS_DISABLED_SCOPES=all or any matching
  // capability alias always overrides enable flags and GEMINI_TOOLS_SCOPES.
  const evaluate = (aliases, allowedWhenNotDisabled) => {
    if (disabled.has("all") || aliases.some((alias) => disabled.has(alias))) {
      return { enabled: false, reason: "explicit_disabled" };
    }
    return allowedWhenNotDisabled
      ? { enabled: true, reason: null }
      : { enabled: false, reason: "opt_in_required" };
  };

  const image = evaluate(["image"], true);
  const analyze = evaluate(["analyze"], true);
  const transcribe = evaluate(["transcribe"], true);
  const research = evaluate(["research", "deep_research"], true);
  const tts = evaluate(["tts", "media_av"], enableMediaAv || optedIn.has("tts"));
  const video = evaluate(["video", "media_av"], enableMediaAv || optedIn.has("video"));
  const deepResearchMax = evaluate(
    ["deep_research_max", "research_max", "research", "deep_research"],
    research.enabled &&
      (env.GEMINI_TOOLS_ENABLE_DEEP_RESEARCH_MAX === "1" ||
        optedIn.has("deep_research_max") ||
        optedIn.has("research_max") ||
        allowAll),
  );
  const image4k = evaluate(
    ["image_4k", "image"],
    image.enabled && (env.GEMINI_TOOLS_ALLOW_4K_IMAGE === "1" || optedIn.has("image_4k") || allowAll),
  );
  const video4k = evaluate(
    ["video_4k", "video", "media_av"],
    video.enabled && (env.GEMINI_TOOLS_ALLOW_4K_VIDEO === "1" || optedIn.has("video_4k") || allowAll),
  );

  return {
    image: image.enabled,
    analyze: analyze.enabled,
    transcribe: transcribe.enabled,
    research: research.enabled,
    tts: tts.enabled,
    video: video.enabled,
    deepResearchMax: deepResearchMax.enabled,
    image4k: image4k.enabled,
    video4k: video4k.enabled,
    maxImageSize: image4k.enabled ? "4K" : "2K",
    maxVideoResolution: video4k.enabled ? "4k" : "1080p",
    denialReasons: {
      image: image.reason,
      analyze: analyze.reason,
      transcribe: transcribe.reason,
      research: research.reason,
      tts: tts.reason,
      video: video.reason,
      deepResearchMax: deepResearchMax.reason,
      image4k: image4k.reason,
      video4k: video4k.reason,
    },
  };
}

/** macOS Keychain lookup; returns undefined on non-macOS or when item is missing. */
export async function readKeychainSecret(
  service = DEFAULT_KEYCHAIN_SERVICE,
  account = DEFAULT_KEYCHAIN_ACCOUNT,
  { platform = process.platform, execImpl = defaultExecFile, env = process.env } = {},
) {
  if (platform !== "darwin") return undefined;
  if (!KEYCHAIN_LABEL_RE.test(service)) return undefined;
  if (account && !KEYCHAIN_LABEL_RE.test(account)) return undefined;
  const args = account
    ? ["find-generic-password", "-s", service, "-a", account, "-w"]
    : ["find-generic-password", "-s", service, "-w"];
  const res = await execImpl("/usr/bin/security", args, {
    timeout: TIMEOUTS_MS.keychain,
    maxBuffer: 16 * 1024,
    env: {
      PATH: "/usr/bin:/bin",
      ...(env.HOME ? { HOME: env.HOME } : {}),
    },
  });
  if (res.error || res.exitCode !== 0) return undefined;
  const value = res.stdout.trim();
  return value || undefined;
}

/** Read an explicit 0600 non-symlink API key file using O_NOFOLLOW + fstat. */
export async function readApiKeyFile(filePath, { platform = process.platform } = {}) {
  if (typeof filePath !== "string" || !filePath.trim() || filePath.includes("\0")) {
    return { ok: false, reason: "api-key-file-invalid", detail: "GEMINI_TOOLS_API_KEY_FILE must be a non-empty file path." };
  }
  const trimmed = filePath.trim();
  if (!path.isAbsolute(trimmed)) {
    return { ok: false, reason: "api-key-file-invalid", detail: "GEMINI_TOOLS_API_KEY_FILE must be an absolute path." };
  }
  let lst;
  try {
    lst = await fs.lstat(trimmed);
  } catch (err) {
    const code = err?.code || "ENOENT";
    return { ok: false, reason: "api-key-file-unreadable", detail: `API key file could not be inspected (${code}).` };
  }
  if (lst.isSymbolicLink()) {
    return { ok: false, reason: "api-key-file-symlink", detail: "GEMINI_TOOLS_API_KEY_FILE must not be a symlink." };
  }
  if (!lst.isFile()) {
    return { ok: false, reason: "api-key-file-not-regular", detail: "GEMINI_TOOLS_API_KEY_FILE must be a regular file." };
  }
  if (platform !== "win32" && (lst.mode & 0o777) !== 0o600) {
    return { ok: false, reason: "api-key-file-insecure", detail: "GEMINI_TOOLS_API_KEY_FILE must have mode 0600." };
  }
  if (lst.size > MAX_KEY_FILE_BYTES) {
    return { ok: false, reason: "api-key-file-too-large", detail: "GEMINI_TOOLS_API_KEY_FILE exceeds 4096 bytes." };
  }
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  let handle;
  try {
    handle = await fs.open(trimmed, openFlags);
    const st = await handle.stat();
    if (!st.isFile()) {
      return { ok: false, reason: "api-key-file-not-regular", detail: "GEMINI_TOOLS_API_KEY_FILE must be a regular file." };
    }
    if (platform !== "win32" && (st.mode & 0o777) !== 0o600) {
      return { ok: false, reason: "api-key-file-insecure", detail: "GEMINI_TOOLS_API_KEY_FILE must have mode 0600." };
    }
    if (st.size > MAX_KEY_FILE_BYTES) {
      return { ok: false, reason: "api-key-file-too-large", detail: "GEMINI_TOOLS_API_KEY_FILE exceeds 4096 bytes." };
    }
    const content = await handle.readFile({ encoding: "utf8" });
    const value = content.trim();
    if (!value) {
      return { ok: false, reason: "api-key-file-empty", detail: "GEMINI_TOOLS_API_KEY_FILE is empty." };
    }
    if (/[\s\0]/.test(value)) {
      return { ok: false, reason: "api-key-file-invalid", detail: "GEMINI_TOOLS_API_KEY_FILE must contain a single key with no whitespace." };
    }
    return { ok: true, apiKey: value };
  } catch (err) {
    if (err?.code === "ELOOP") {
      return { ok: false, reason: "api-key-file-symlink", detail: "GEMINI_TOOLS_API_KEY_FILE must not be a symlink." };
    }
    return { ok: false, reason: "api-key-file-unreadable", detail: `API key file could not be read (${err?.code || "ERR"}).` };
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Resolve GEMINI_API_KEY from broker-owned sources only:
 *   1. GEMINI_TOOLS_API_KEY_FILE (strict 0600 regular file, not symlink) — fails closed if set & invalid
 *   2. GEMINI_API_KEY (broker service env, e.g. ~/Shed/shed.env)
 *   3. macOS Keychain via `security find-generic-password`
 */
export async function resolveCredentials(env = process.env, deps = {}) {
  if (env.GEMINI_TOOLS_DISABLED === "1") {
    return { present: false, source: "disabled", reason: "disabled", apiKey: null };
  }

  const keyFile = typeof env.GEMINI_TOOLS_API_KEY_FILE === "string" ? env.GEMINI_TOOLS_API_KEY_FILE.trim() : "";
  if (keyFile) {
    const reader = deps.readApiKeyFileImpl ?? readApiKeyFile;
    const loaded = await reader(keyFile, { platform: deps.platform ?? process.platform });
    if (!loaded.ok) {
      return { present: false, source: "file", reason: loaded.reason, detail: loaded.detail, apiKey: null };
    }
    return { present: true, source: "file", apiKey: loaded.apiKey };
  }

  const envKey = typeof env.GEMINI_API_KEY === "string" ? env.GEMINI_API_KEY.trim() : "";
  if (envKey) {
    if (/[\s\0]/.test(envKey)) {
      return { present: false, source: "env", reason: "env-key-invalid", detail: "GEMINI_API_KEY contains whitespace or NUL bytes.", apiKey: null };
    }
    return { present: true, source: "env", apiKey: envKey };
  }

  const customService = typeof env.GEMINI_TOOLS_KEYCHAIN_SERVICE === "string" ? env.GEMINI_TOOLS_KEYCHAIN_SERVICE.trim() : "";
  const service = customService || DEFAULT_KEYCHAIN_SERVICE;
  const hasExplicitAccount = typeof env.GEMINI_TOOLS_KEYCHAIN_ACCOUNT === "string";
  const account = hasExplicitAccount
    ? env.GEMINI_TOOLS_KEYCHAIN_ACCOUNT.trim()
    : (customService ? "" : DEFAULT_KEYCHAIN_ACCOUNT);

  const keychainReader = deps.readKeychainImpl ?? readKeychainSecret;
  const keychainKey = await keychainReader(service, account, {
    platform: deps.platform ?? process.platform,
    execImpl: deps.execImpl ?? defaultExecFile,
    env,
  });
  if (keychainKey && !/[\s\0]/.test(keychainKey)) {
    return { present: true, source: "keychain", keychainService: service, ...(account ? { keychainAccount: account } : {}), apiKey: keychainKey };
  }

  return {
    present: false,
    source: "none",
    reason: "credentials-unavailable",
    detail:
      "No GEMINI_API_KEY found in GEMINI_TOOLS_API_KEY_FILE (mode 0600), broker GEMINI_API_KEY env, or macOS Keychain.",
    apiKey: null,
  };
}

export function describeCredentials(creds) {
  const summary = {
    present: Boolean(creds?.present),
    source: creds?.source || "none",
  };
  if (creds?.reason) summary.reason = creds.reason;
  if (creds?.detail) summary.detail = creds.detail;
  if (creds?.keychainService) summary.keychainService = creds.keychainService;
  if (creds?.keychainAccount) summary.keychainAccount = creds.keychainAccount;
  return summary;
}

export function resolveOutputRoot(env = process.env) {
  const configured = typeof env.GEMINI_TOOLS_OUTPUT_DIR === "string" ? env.GEMINI_TOOLS_OUTPUT_DIR.trim() : "";
  if (configured) {
    if (configured.includes("\0") || /[\r\n]/.test(configured)) {
      return {
        ok: false,
        code: "UNTRUSTED_OUTPUT_ROOT",
        error: "GEMINI_TOOLS_OUTPUT_DIR contains invalid control characters.",
      };
    }
    if (!path.isAbsolute(configured)) {
      return {
        ok: false,
        code: "UNTRUSTED_OUTPUT_ROOT",
        error: "GEMINI_TOOLS_OUTPUT_DIR must be an absolute path.",
      };
    }
    return { ok: true, dir: path.resolve(configured), source: "env" };
  }

  // Default to a private per-user broker-owned directory, never a predictable shared /tmp path.
  const envHome = typeof env.HOME === "string" ? env.HOME.trim() : "";
  const homeDir = envHome && path.isAbsolute(envHome) && !envHome.includes("\0")
    ? envHome
    : os.homedir();
  if (!homeDir || !path.isAbsolute(homeDir)) {
    return {
      ok: false,
      code: "UNTRUSTED_OUTPUT_ROOT",
      error: "Cannot determine private per-user output root; set GEMINI_TOOLS_OUTPUT_DIR to a private 0700 directory.",
    };
  }
  return {
    ok: true,
    dir: path.resolve(homeDir, ".cache", "ai-shed", "gemini-tools"),
    source: "default",
  };
}

function checkTrustedDirectoryStat(st, { label = "Output root", platform = process.platform, uid = null } = {}) {
  if (st.isSymbolicLink()) {
    return { ok: false, code: "UNTRUSTED_OUTPUT_ROOT", error: `${label} must not be a symbolic link.` };
  }
  if (!st.isDirectory()) {
    return { ok: false, code: "UNTRUSTED_OUTPUT_ROOT", error: `${label} must be a directory.` };
  }
  if (platform !== "win32") {
    if (uid !== null && typeof st.uid === "number" && st.uid !== uid) {
      return { ok: false, code: "UNTRUSTED_OUTPUT_ROOT", error: `${label} is not owned by the current user.` };
    }
    if ((st.mode & 0o077) !== 0) {
      return {
        ok: false,
        code: "UNTRUSTED_OUTPUT_ROOT",
        error: `${label} must be owner-only (mode 0700); group/other permissions are not allowed.`,
      };
    }
  }
  return { ok: true };
}

function checkTrustedAncestorStat(st, { label = "Output root ancestor", platform = process.platform, uid = null } = {}) {
  if (st.isSymbolicLink()) {
    // Allow root-owned OS symlinks (e.g. /var -> /private/var on macOS), reject user-owned symlinks.
    if (platform !== "win32" && st.uid !== 0) {
      return {
        ok: false,
        code: "UNTRUSTED_OUTPUT_ROOT",
        error: `${label} must not be a user-owned symbolic link.`,
      };
    }
    return { ok: true };
  }
  if (!st.isDirectory()) {
    return {
      ok: false,
      code: "UNTRUSTED_OUTPUT_ROOT",
      error: `${label} exists and is not a directory.`,
    };
  }
  if (platform !== "win32") {
    const isRootOwned = st.uid === 0;
    const isSticky = (st.mode & 0o1000) !== 0;
    if (!isRootOwned && uid !== null && typeof st.uid === "number" && st.uid !== uid) {
      return {
        ok: false,
        code: "UNTRUSTED_OUTPUT_ROOT",
        error: `${label} is owned by another local user.`,
      };
    }
    if ((st.mode & 0o022) !== 0 && !isSticky) {
      return {
        ok: false,
        code: "UNTRUSTED_OUTPUT_ROOT",
        error: `${label} is group- or world-writable without sticky bit.`,
      };
    }
  }
  return { ok: true };
}

/**
 * Walk every ancestor of `startPath` from `dirname(startPath)` up to `/` and verify
 * none is a user-owned symlink, foreign non-root directory, or non-sticky writable directory.
 */
async function validatePathAncestors(
  startPath,
  { fsImpl = fs, platform = process.platform, uid = null, includeSelf = false } = {},
) {
  let cursor = includeSelf ? path.resolve(startPath) : path.dirname(path.resolve(startPath));
  const visited = new Set();
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    let st;
    try {
      st = await fsImpl.lstat(cursor);
    } catch (err) {
      return {
        ok: false,
        code: "UNTRUSTED_OUTPUT_ROOT",
        error: `Output root ancestor could not be inspected (${err?.code || "ERR"}).`,
      };
    }
    const check = checkTrustedAncestorStat(st, { label: "Output root ancestor", platform, uid });
    if (!check.ok) return check;
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return { ok: true };
}

/**
 * Inspect an existing output root (and its complete canonical ancestry) without creating directories.
 * Returns { ok: true, exists: boolean } or { ok: false, code: "UNTRUSTED_OUTPUT_ROOT", error }.
 */
export async function inspectOutputRoot(
  rootPath,
  {
    fsImpl = fs,
    platform = process.platform,
    uid = typeof process.getuid === "function" ? process.getuid() : null,
  } = {},
) {
  const normalized = path.resolve(rootPath);
  let lst;
  try {
    lst = await fsImpl.lstat(normalized);
  } catch (err) {
    if (err?.code === "ENOENT") {
      // Even when the leaf does not exist yet, verify deepest existing ancestor and its canonical ancestry.
      let cursor = path.dirname(normalized);
      while (true) {
        try {
          await fsImpl.lstat(cursor);
          const lexAnc = await validatePathAncestors(cursor, { fsImpl, platform, uid, includeSelf: true });
          if (!lexAnc.ok) return lexAnc;
          const realCursor = await fsImpl.realpath(cursor);
          const realAnc = await validatePathAncestors(realCursor, { fsImpl, platform, uid, includeSelf: true });
          if (!realAnc.ok) return realAnc;
          return { ok: true, exists: false };
        } catch (ancErr) {
          if (ancErr?.code !== "ENOENT") {
            return {
              ok: false,
              code: "UNTRUSTED_OUTPUT_ROOT",
              error: `Output root ancestor could not be inspected (${ancErr?.code || "ERR"}).`,
            };
          }
          const parent = path.dirname(cursor);
          if (parent === cursor) return { ok: true, exists: false };
          cursor = parent;
        }
      }
    }
    return {
      ok: false,
      code: "UNTRUSTED_OUTPUT_ROOT",
      error: `Output root could not be inspected (${err?.code || "ERR"}).`,
    };
  }
  const check = checkTrustedDirectoryStat(lst, { label: "Output root", platform, uid });
  if (!check.ok) return check;
  const lexAnc = await validatePathAncestors(normalized, { fsImpl, platform, uid, includeSelf: false });
  if (!lexAnc.ok) return lexAnc;
  let realRoot;
  try {
    realRoot = await fsImpl.realpath(normalized);
  } catch (err) {
    return {
      ok: false,
      code: "UNTRUSTED_OUTPUT_ROOT",
      error: `Output root could not be canonicalized (${err?.code || "ERR"}).`,
    };
  }
  const realAnc = await validatePathAncestors(realRoot, { fsImpl, platform, uid, includeSelf: false });
  if (!realAnc.ok) return realAnc;
  return { ok: true, exists: true };
}

/**
 * Verify (or privately create with mode 0700) the output root and its complete canonical
 * ancestry before trusting it. Rejects symlinks, non-directories, foreign-UID ownership,
 * non-0700 leaf roots, and non-sticky group/world-writable ancestors.
 */
export async function ensureTrustedOutputRoot(
  rootPath,
  {
    fsImpl = fs,
    platform = process.platform,
    uid = typeof process.getuid === "function" ? process.getuid() : null,
  } = {},
) {
  if (typeof rootPath !== "string" || !rootPath || !path.isAbsolute(rootPath) || rootPath.includes("\0")) {
    return { ok: false, code: "UNTRUSTED_OUTPUT_ROOT", error: "Output root must be an absolute path." };
  }

  const normalized = path.resolve(rootPath);
  // Walk upward to find the deepest existing path component and the missing suffix to create.
  const missing = [];
  let cursor = normalized;
  let existingStat = null;
  while (true) {
    try {
      existingStat = await fsImpl.lstat(cursor);
      break;
    } catch (err) {
      if (err?.code !== "ENOENT") {
        return {
          ok: false,
          code: "UNTRUSTED_OUTPUT_ROOT",
          error: `Output root could not be inspected (${err?.code || "ERR"}).`,
        };
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return { ok: false, code: "UNTRUSTED_OUTPUT_ROOT", error: "Output root filesystem anchor does not exist." };
      }
      missing.unshift(cursor);
      cursor = parent;
    }
  }

  if (missing.length === 0) {
    // Root already exists: must pass strict symlink, directory, UID, and 0700 checks plus full ancestor walk.
    const check = checkTrustedDirectoryStat(existingStat, { label: "Output root", platform, uid });
    if (!check.ok) return check;
    const lexAnc = await validatePathAncestors(normalized, { fsImpl, platform, uid, includeSelf: false });
    if (!lexAnc.ok) return lexAnc;
  } else {
    // Validate the deepest existing ancestor and its complete ancestry before creating missing directories.
    const ancCheck = checkTrustedAncestorStat(existingStat, { label: "Output root ancestor", platform, uid });
    if (!ancCheck.ok) return ancCheck;
    const lexAnc = await validatePathAncestors(cursor, { fsImpl, platform, uid, includeSelf: false });
    if (!lexAnc.ok) return lexAnc;
    try {
      const realCursor = await fsImpl.realpath(cursor);
      const realAnc = await validatePathAncestors(realCursor, { fsImpl, platform, uid, includeSelf: true });
      if (!realAnc.ok) return realAnc;
    } catch (err) {
      return {
        ok: false,
        code: "UNTRUSTED_OUTPUT_ROOT",
        error: `Output root ancestor could not be canonicalized (${err?.code || "ERR"}).`,
      };
    }

    // Create missing segments one-by-one (no recursive adopt), tighten to 0700, and verify each via lstat.
    for (const segPath of missing) {
      try {
        await fsImpl.mkdir(segPath, { mode: 0o700 });
        if (platform !== "win32" && typeof fsImpl.chmod === "function") {
          await fsImpl.chmod(segPath, 0o700);
        }
      } catch (err) {
        if (err?.code !== "EEXIST") {
          return {
            ok: false,
            code: "UNTRUSTED_OUTPUT_ROOT",
            error: `Output root could not be created (${err?.code || "ERR"}).`,
          };
        }
      }
      let segStat;
      try {
        segStat = await fsImpl.lstat(segPath);
      } catch (err) {
        return {
          ok: false,
          code: "UNTRUSTED_OUTPUT_ROOT",
          error: `Created output root could not be verified (${err?.code || "ERR"}).`,
        };
      }
      const segCheck = checkTrustedDirectoryStat(segStat, { label: "Output root", platform, uid });
      if (!segCheck.ok) return segCheck;
    }
  }

  // Resolve realpath and verify the final canonical directory AND every canonical ancestor up to `/`.
  let realRoot;
  try {
    realRoot = await fsImpl.realpath(normalized);
    const finalStat = await fsImpl.lstat(realRoot);
    const finalCheck = checkTrustedDirectoryStat(finalStat, { label: "Output root", platform, uid });
    if (!finalCheck.ok) return finalCheck;
    const realAnc = await validatePathAncestors(realRoot, { fsImpl, platform, uid, includeSelf: false });
    if (!realAnc.ok) return realAnc;
  } catch (err) {
    return {
      ok: false,
      code: "UNTRUSTED_OUTPUT_ROOT",
      error: `Output root could not be canonicalized (${err?.code || "ERR"}).`,
    };
  }

  return { ok: true, realRoot };
}

function isWithinRoot(rootPath, candidatePath) {
  const rel = path.relative(rootPath, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function hasTraversalSegment(rawPath) {
  return rawPath.split(/[\\/]+/).some((seg) => seg === "..");
}

function normalizedExtensionCandidates(fullTarget, normalizedExtensions = []) {
  const candidates = new Set([fullTarget]);
  const dir = path.dirname(fullTarget);
  const base = path.basename(fullTarget);
  const ext = path.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  for (const rawExt of normalizedExtensions) {
    if (!rawExt) continue;
    const normExt = rawExt.startsWith(".") ? rawExt : `.${rawExt}`;
    // Extension-replaced candidate (e.g. out.mp3 -> out.wav, hero.png -> hero.jpg).
    candidates.add(path.join(dir, `${stem}${normExt}`));
    // Extension-appended candidate for unknown extensions (e.g. hero.v2 -> hero.v2.png).
    if (!base.toLowerCase().endsWith(normExt.toLowerCase())) {
      candidates.add(path.join(dir, `${base}${normExt}`));
    }
  }
  return [...candidates];
}

/**
 * Resolve a safe output file path strictly inside a verified trusted output root,
 * defending against untrusted roots, `..` traversal, out-of-root paths, symlink escapes,
 * and silent replacement of existing artifacts (including CLI-normalized extensions).
 */
export async function resolveSafeOutputTarget(
  {
    outputDir,
    filename,
    overwrite = false,
    artifactKind = "artifact",
    defaultExtension = "",
    normalizedExtensions = [],
  } = {},
  env = process.env,
  deps = {},
) {
  const fsImpl = deps.fsImpl ?? fs;
  const platform = deps.platform ?? process.platform;
  const uid = deps.uid !== undefined ? deps.uid : (typeof process.getuid === "function" ? process.getuid() : null);

  if (typeof overwrite !== "boolean") {
    return { ok: false, code: "VALIDATION_ERROR", error: "overwrite must be a boolean." };
  }

  const rootSpec = resolveOutputRoot(env);
  if (!rootSpec.ok) return rootSpec;

  const trusted = await ensureTrustedOutputRoot(rootSpec.dir, { fsImpl, platform, uid });
  if (!trusted.ok) return trusted;
  const { realRoot } = trusted;

  let targetDir = realRoot;
  if (outputDir !== undefined && outputDir !== null && outputDir !== "") {
    if (typeof outputDir !== "string" || outputDir.includes("\0") || /[\r\n]/.test(outputDir)) {
      return { ok: false, error: "outputDir must be a valid path string without control characters." };
    }
    const trimmedDir = outputDir.trim();
    if (!trimmedDir) {
      return { ok: false, error: "outputDir must not be blank." };
    }
    if (hasTraversalSegment(trimmedDir)) {
      return { ok: false, error: "outputDir must not contain '..' path traversal segments." };
    }
    const candidate = path.isAbsolute(trimmedDir)
      ? path.resolve(trimmedDir)
      : path.resolve(realRoot, trimmedDir);

    // Check against both configured root and resolved realRoot (handles macOS /var -> /private/var).
    if (!isWithinRoot(realRoot, candidate) && !isWithinRoot(rootSpec.dir, candidate)) {
      return { ok: false, error: "outputDir must stay within the configured output directory root." };
    }
    const relFromRoot = isWithinRoot(realRoot, candidate)
      ? path.relative(realRoot, candidate)
      : path.relative(rootSpec.dir, candidate);
    const normalizedCandidate = path.resolve(realRoot, relFromRoot);
    if (!isWithinRoot(realRoot, normalizedCandidate)) {
      return { ok: false, error: "outputDir must stay within the configured output directory root." };
    }

    // Walk segments so symlinks inside root cannot redirect outside realRoot.
    const segments = relFromRoot ? relFromRoot.split(path.sep).filter(Boolean) : [];
    let current = realRoot;
    for (const seg of segments) {
      current = path.join(current, seg);
      try {
        const lst = await fsImpl.lstat(current);
        const segCheck = checkTrustedDirectoryStat(lst, { label: "outputDir component", platform, uid });
        if (!segCheck.ok) {
          return { ok: false, error: segCheck.error };
        }
      } catch (err) {
        if (err?.code === "ENOENT") {
          await fsImpl.mkdir(current, { mode: 0o700 });
          if (platform !== "win32" && typeof fsImpl.chmod === "function") {
            await fsImpl.chmod(current, 0o700);
          }
        } else {
          return { ok: false, error: `outputDir could not be prepared (${err?.code || "ERR"}).` };
        }
      }
    }
    const realTargetDir = await fsImpl.realpath(current);
    if (!isWithinRoot(realRoot, realTargetDir)) {
      return { ok: false, error: "Resolved outputDir escaped the configured output root." };
    }
    targetDir = realTargetDir;
  }

  let trimmedName;
  if (filename === undefined || filename === null || filename === "") {
    const ext = defaultExtension ? (defaultExtension.startsWith(".") ? defaultExtension : `.${defaultExtension}`) : "";
    trimmedName = `gemini-${artifactKind}-${Date.now()}-${randomUUID().slice(0, 8)}${ext}`;
  } else {
    if (typeof filename !== "string" || filename.includes("\0")) {
      return { ok: false, error: "filename must be a valid string." };
    }
    trimmedName = filename.trim();
    if (
      !SAFE_FILENAME_RE.test(trimmedName) ||
      trimmedName === "." ||
      trimmedName === ".." ||
      trimmedName.includes("/") ||
      trimmedName.includes("\\")
    ) {
      return {
        ok: false,
        error: "filename must be a single safe filename matching /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.",
      };
    }
  }

  const fullTarget = path.join(targetDir, trimmedName);
  if (!isWithinRoot(realRoot, fullTarget)) {
    return { ok: false, error: "Resolved output file path escaped the configured output root." };
  }

  const candidates = normalizedExtensionCandidates(fullTarget, normalizedExtensions);
  for (const candidatePath of candidates) {
    if (!isWithinRoot(realRoot, candidatePath)) {
      return { ok: false, error: "Resolved output file path escaped the configured output root." };
    }
    try {
      const lst = await fsImpl.lstat(candidatePath);
      if (lst.isSymbolicLink()) {
        return { ok: false, error: "Output file target must not be a symbolic link." };
      }
      if (lst.isDirectory()) {
        return { ok: false, error: "Output file target is an existing directory." };
      }
      if (!overwrite) {
        return {
          ok: false,
          code: "ARTIFACT_EXISTS",
          error: `Artifact already exists at ${path.basename(candidatePath)}; pass overwrite: true or choose a new filename.`,
        };
      }
    } catch (err) {
      if (err?.code !== "ENOENT") {
        return { ok: false, error: `Output file target could not be checked (${err?.code || "ERR"}).` };
      }
    }
  }
  return {
    ok: true,
    outPath: fullTarget,
    basename: trimmedName,
    candidates,
    outputDir: targetDir,
    outputRoot: realRoot,
  };
}

async function createPrivateStagingDir(parentDir, { fsImpl = fs, platform = process.platform } = {}) {
  const dir = await fsImpl.mkdtemp(path.join(parentDir, ".stage-"));
  if (platform !== "win32" && typeof fsImpl.chmod === "function") {
    await fsImpl.chmod(dir, 0o700);
  }
  return await fsImpl.realpath(dir);
}

function extensionForImageMime(mimeType) {
  if (typeof mimeType !== "string") return null;
  const normalized = mimeType.trim().toLowerCase().split(";")[0].trim();
  if (normalized === "image/jpeg" || normalized === "image/jpg") return ".jpg";
  if (normalized === "image/webp") return ".webp";
  if (normalized === "image/png") return ".png";
  return null;
}

async function detectImageExtensionFromMagic(filePath, fsImpl = fs) {
  let handle;
  try {
    handle = await fsImpl.open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const buf = Buffer.alloc(12);
    const { bytesRead } = await handle.read(buf, 0, 12, 0);
    if (bytesRead >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return ".jpg";
    if (bytesRead >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return ".png";
    if (bytesRead >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") {
      return ".webp";
    }
  } catch {
    // Fall back cleanly if file cannot be sniffed.
  } finally {
    await handle?.close().catch(() => {});
  }
  return null;
}

function applyAutoImageExtension(filename, ext) {
  if (!ext) return filename;
  const currentExt = path.extname(filename);
  const stem = currentExt ? filename.slice(0, -currentExt.length) : filename;
  return `${stem}${ext}`;
}

/**
 * Publish a staged artifact from `stagingDir` into `targetDir` atomically:
 * - When `overwrite` is false: atomic hard-link (`fs.link`) fails with `EEXIST` -> `ARTIFACT_EXISTS`
 *   without touching any existing file, then unlinks the staged entry.
 * - When `overwrite` is true: verifies destination is not a symlink/directory, then atomically `fs.rename`s.
 */
async function publishStagedArtifact(
  stagedReportedPath,
  {
    targetDir,
    realRoot,
    stagingDir,
    overwrite = false,
    autoNamedImage = false,
    returnedMimeType = null,
    fsImpl = fs,
    platform = process.platform,
    isMockedExec = false,
  },
) {
  if (typeof stagedReportedPath !== "string" || !stagedReportedPath.trim()) {
    return isMockedExec
      ? { ok: true, finalPath: null }
      : { ok: false, code: "INVALID_RESPONSE", error: "gemini-api did not report a written artifact path." };
  }

  const candidateStaged = path.isAbsolute(stagedReportedPath)
    ? path.resolve(stagedReportedPath)
    : path.resolve(stagingDir, stagedReportedPath);

  let stagedStat;
  try {
    stagedStat = await fsImpl.lstat(candidateStaged);
  } catch (err) {
    if (err?.code === "ENOENT" && isMockedExec) {
      // Mocked unit tests that return synthetic JSON without touching disk map cleanly to targetDir.
      let fallbackName = path.basename(candidateStaged);
      if (autoNamedImage) {
        fallbackName = applyAutoImageExtension(fallbackName, extensionForImageMime(returnedMimeType));
      }
      if (isWithinRoot(stagingDir, candidateStaged) && SAFE_FILENAME_RE.test(fallbackName)) {
        return { ok: true, finalPath: path.join(targetDir, fallbackName) };
      }
      return { ok: true, finalPath: stagedReportedPath };
    }
    return {
      ok: false,
      code: "INVALID_RESPONSE",
      error: `Staged artifact could not be inspected (${err?.code || "ERR"}).`,
    };
  }

  if (stagedStat.isSymbolicLink() || !stagedStat.isFile()) {
    return { ok: false, code: "INVALID_RESPONSE", error: "Staged artifact must be a regular non-symlink file." };
  }

  const realStaged = await fsImpl.realpath(candidateStaged);
  if (!isWithinRoot(stagingDir, realStaged)) {
    return { ok: false, code: "INVALID_RESPONSE", error: "CLI wrote artifact outside the per-invocation staging directory." };
  }

  let finalName = path.basename(realStaged);
  if (autoNamedImage) {
    const matchedExt =
      extensionForImageMime(returnedMimeType) ??
      (await detectImageExtensionFromMagic(realStaged, fsImpl));
    if (matchedExt) {
      finalName = applyAutoImageExtension(finalName, matchedExt);
    }
  }
  if (!SAFE_FILENAME_RE.test(finalName)) {
    return { ok: false, code: "INVALID_RESPONSE", error: "CLI produced an unsafe artifact filename." };
  }

  const finalPath = path.join(targetDir, finalName);
  if (!isWithinRoot(realRoot, finalPath)) {
    return { ok: false, code: "UNTRUSTED_OUTPUT_ROOT", error: "Final artifact path escaped the trusted output root." };
  }

  try {
    const existing = await fsImpl.lstat(finalPath);
    if (existing.isSymbolicLink()) {
      return { ok: false, code: "VALIDATION_ERROR", error: "Output file target must not be a symbolic link." };
    }
    if (existing.isDirectory()) {
      return { ok: false, code: "VALIDATION_ERROR", error: "Output file target is an existing directory." };
    }
  } catch (err) {
    if (err?.code !== "ENOENT") {
      return { ok: false, code: "VALIDATION_ERROR", error: `Final artifact destination could not be checked (${err?.code || "ERR"}).` };
    }
  }

  if (!overwrite) {
    try {
      await fsImpl.link(realStaged, finalPath);
    } catch (err) {
      if (err?.code === "EEXIST") {
        return {
          ok: false,
          code: "ARTIFACT_EXISTS",
          error: `Artifact already exists at ${finalName}; pass overwrite: true or choose a new filename.`,
        };
      }
      return {
        ok: false,
        code: "CLI_ERROR",
        error: `Failed to publish staged artifact (${err?.code || "ERR"}).`,
      };
    }
    await fsImpl.unlink(realStaged).catch(() => {});
  } else {
    await fsImpl.rename(realStaged, finalPath);
  }

  if (platform !== "win32" && typeof fsImpl.chmod === "function") {
    await fsImpl.chmod(finalPath, 0o600).catch(() => {});
  }

  return { ok: true, finalPath };
}

function validateStringField(value, name, { required = false, maxChars = MAX_PROMPT_CHARS } = {}) {
  if (value === undefined || value === null) {
    return required ? { ok: false, error: `${name} is required.` } : { ok: true, value: undefined };
  }
  if (typeof value !== "string") {
    return { ok: false, error: `${name} must be a string.` };
  }
  if (value.includes("\0")) {
    return { ok: false, error: `${name} must not contain NUL bytes.` };
  }
  const trimmed = value.trim();
  if (required && !trimmed) {
    return { ok: false, error: `${name} must be a non-empty string.` };
  }
  if (!trimmed) {
    return { ok: true, value: undefined };
  }
  if (trimmed.length > maxChars) {
    return { ok: false, error: `${name} exceeds maximum length of ${maxChars} characters.` };
  }
  return { ok: true, value: trimmed };
}

function validateModel(model) {
  if (model === undefined || model === null || model === "") return { ok: true, value: undefined };
  if (typeof model !== "string" || !MODEL_ID_RE.test(model.trim())) {
    return { ok: false, error: "model must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/." };
  }
  return { ok: true, value: model.trim() };
}

function validateRunId(runId, fieldName = "runId") {
  if (typeof runId !== "string" || !RUN_ID_RE.test(runId.trim())) {
    return {
      ok: false,
      error: `${fieldName} must be a valid Gemini interaction ID matching /^[A-Za-z0-9][A-Za-z0-9_-]{2,255}$/.`,
    };
  }
  return { ok: true, value: runId.trim() };
}

async function canonicalizePathWithExistingAncestor(targetPath, fsImpl = fs) {
  const resolved = path.resolve(targetPath);
  const tail = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = await fsImpl.realpath(cursor);
      return tail.length ? path.join(real, ...tail) : real;
    } catch (err) {
      if (err?.code !== "ENOENT") return resolved;
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      tail.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
}

async function inspectAllowedInputRoot(
  rootPath,
  {
    fsImpl = fs,
    platform = process.platform,
    uid = typeof process.getuid === "function" ? process.getuid() : null,
  } = {},
) {
  const normalized = path.resolve(rootPath);
  let lst;
  try {
    lst = await fsImpl.lstat(normalized);
  } catch (err) {
    if (err?.code === "ENOENT") {
      // Even if a configured root does not exist yet, validate its deepest existing lexical and canonical ancestry.
      let cursor = path.dirname(normalized);
      while (true) {
        try {
          await fsImpl.lstat(cursor);
          const lexAnc = await validatePathAncestors(cursor, { fsImpl, platform, uid, includeSelf: true });
          if (!lexAnc.ok) return { ok: false, code: "ATTACHMENT_OUTSIDE_ALLOWED_ROOT", error: lexAnc.error };
          const realCursor = await fsImpl.realpath(cursor);
          const realAnc = await validatePathAncestors(realCursor, { fsImpl, platform, uid, includeSelf: true });
          if (!realAnc.ok) return { ok: false, code: "ATTACHMENT_OUTSIDE_ALLOWED_ROOT", error: realAnc.error };
          return { ok: true, exists: false, realRoot: await canonicalizePathWithExistingAncestor(normalized, fsImpl) };
        } catch (ancErr) {
          if (ancErr?.code !== "ENOENT") {
            return {
              ok: false,
              code: "ATTACHMENT_OUTSIDE_ALLOWED_ROOT",
              error: `Configured attachment root ancestor could not be inspected (${ancErr?.code || "ERR"}).`,
            };
          }
          const parent = path.dirname(cursor);
          if (parent === cursor) return { ok: true, exists: false, realRoot: normalized };
          cursor = parent;
        }
      }
    }
    return {
      ok: false,
      code: "ATTACHMENT_OUTSIDE_ALLOWED_ROOT",
      error: `Configured attachment root could not be inspected (${err?.code || "ERR"}).`,
    };
  }
  if (lst.isSymbolicLink()) {
    return {
      ok: false,
      code: "ATTACHMENT_OUTSIDE_ALLOWED_ROOT",
      error: "Configured attachment root must not be a symbolic link.",
    };
  }
  if (!lst.isDirectory()) {
    return {
      ok: false,
      code: "ATTACHMENT_OUTSIDE_ALLOWED_ROOT",
      error: "Configured attachment root must be a directory.",
    };
  }
  if (platform !== "win32") {
    if (uid !== null && typeof lst.uid === "number" && lst.uid !== uid) {
      return {
        ok: false,
        code: "ATTACHMENT_OUTSIDE_ALLOWED_ROOT",
        error: "Configured attachment root is not owned by the current user.",
      };
    }
    if ((lst.mode & 0o022) !== 0) {
      return {
        ok: false,
        code: "ATTACHMENT_OUTSIDE_ALLOWED_ROOT",
        error: "Configured attachment root must not be group- or world-writable.",
      };
    }
  }
  const lexAnc = await validatePathAncestors(normalized, { fsImpl, platform, uid, includeSelf: false });
  if (!lexAnc.ok) {
    return { ok: false, code: "ATTACHMENT_OUTSIDE_ALLOWED_ROOT", error: lexAnc.error };
  }
  let realRoot;
  try {
    realRoot = await fsImpl.realpath(normalized);
  } catch (err) {
    return {
      ok: false,
      code: "ATTACHMENT_OUTSIDE_ALLOWED_ROOT",
      error: `Configured attachment root could not be canonicalized (${err?.code || "ERR"}).`,
    };
  }
  const realAnc = await validatePathAncestors(realRoot, { fsImpl, platform, uid, includeSelf: false });
  if (!realAnc.ok) {
    return { ok: false, code: "ATTACHMENT_OUTSIDE_ALLOWED_ROOT", error: realAnc.error };
  }
  return { ok: true, exists: true, realRoot };
}

export async function resolveAllowedInputDirs(
  env = process.env,
  {
    cwd = process.cwd(),
    fsImpl = fs,
    platform = process.platform,
    uid = typeof process.getuid === "function" ? process.getuid() : null,
  } = {},
) {
  const raw = typeof env.GEMINI_TOOLS_ALLOWED_INPUT_DIRS === "string" ? env.GEMINI_TOOLS_ALLOWED_INPUT_DIRS.trim() : "";
  const verifiedPairs = [];
  if (raw) {
    const rawCandidates = [];
    for (const part of raw.split(path.delimiter)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      if (trimmed.includes("\0") || /[\r\n]/.test(trimmed)) {
        return {
          ok: false,
          code: "CONFIG_ERROR",
          error: "GEMINI_TOOLS_ALLOWED_INPUT_DIRS contains invalid control characters.",
        };
      }
      if (!path.isAbsolute(trimmed)) {
        return {
          ok: false,
          code: "CONFIG_ERROR",
          error: "GEMINI_TOOLS_ALLOWED_INPUT_DIRS entries must be absolute paths.",
        };
      }
      rawCandidates.push(path.resolve(trimmed));
    }
    if (rawCandidates.length === 0) {
      return { ok: false, code: "CONFIG_ERROR", error: "GEMINI_TOOLS_ALLOWED_INPUT_DIRS contains no valid directories." };
    }
    // Validate each explicitly configured root and its lexical ancestors BEFORE following symlinks.
    for (const dir of rawCandidates) {
      const trust = await inspectAllowedInputRoot(dir, { fsImpl, platform, uid });
      if (!trust.ok) return trust;
      verifiedPairs.push({ dir, canonical: trust.realRoot });
    }
  } else {
    // Default ONLY to the private output root (never process.cwd()); require explicit
    // GEMINI_TOOLS_ALLOWED_INPUT_DIRS for any other directory, and validate output-root trust
    // before ever canonicalizing so a symlinked/untrusted output root can never authorize another directory.
    const outRoot = resolveOutputRoot(env);
    if (!outRoot.ok) {
      return {
        ok: false,
        code: "ATTACHMENT_OUTSIDE_ALLOWED_ROOT",
        error: outRoot.error,
      };
    }
    const trust = await inspectOutputRoot(outRoot.dir, { fsImpl, platform, uid });
    if (!trust.ok) {
      return {
        ok: false,
        code: "ATTACHMENT_OUTSIDE_ALLOWED_ROOT",
        error: trust.error || "Default attachment output root failed trust verification.",
      };
    }
    const canonical = await canonicalizePathWithExistingAncestor(outRoot.dir, fsImpl);
    verifiedPairs.push({ dir: outRoot.dir, canonical });
  }

  const dirs = [];
  const canonicalDirs = [];
  const seen = new Set();
  const seenCanonical = new Set();
  for (const { dir, canonical } of verifiedPairs) {
    if (!seenCanonical.has(canonical)) {
      seenCanonical.add(canonical);
      canonicalDirs.push(canonical);
    }
    for (const entry of [dir, canonical]) {
      if (!seen.has(entry)) {
        seen.add(entry);
        dirs.push(entry);
      }
    }
  }
  // Longest canonical root first so we always anchor checks at the deepest authorized root.
  canonicalDirs.sort((a, b) => b.length - a.length);
  return { ok: true, dirs, canonicalDirs };
}

function isSensitiveEnvBasename(candidate) {
  const base = path.basename(candidate).toLowerCase();
  return (
    base === ".env" ||
    base === "shed.env" ||
    base.startsWith(".env.") ||
    base.endsWith(".env") ||
    /\.env\.[^/\\]+$/.test(base)
  );
}

function isSensitivePath(candidate, { blockedDirs, blockedFiles }) {
  return (
    isSensitiveEnvBasename(candidate) ||
    blockedFiles.some((f) => candidate === f) ||
    blockedDirs.some((d) => isWithinRoot(d, candidate))
  );
}

/**
 * Verify a local attachment path's complete directory ancestry and component chain:
 * 1. Canonical path is inside an authorized root and outside all blocked sensitive paths.
 * 2. Every ancestor above the matched canonical authorized root satisfies trusted ancestor rules
 *    (root or current UID, no user-owned symlinks, no non-sticky group/world-writable dirs).
 * 3. Every directory AT or BELOW the matched canonical authorized root down to `dirname(srcPath)`
 *    is a real non-symlink directory owned by the current user with no group/other write bits
 *    (`(mode & 0o022) === 0`), preventing another local user from swapping an intermediate directory.
 * 4. The final component is a regular non-symlink file, and `realpath(srcPath)` stays inside
 *    authorized roots and outside blocked sensitive paths.
 */
async function verifyLocalAttachmentChain(
  srcPath,
  {
    fieldName = "Local attachment",
    allowedDirs,
    canonicalDirs,
    blockedDirs,
    blockedFiles,
    fsImpl = fs,
    platform = process.platform,
    uid = typeof process.getuid === "function" ? process.getuid() : null,
  },
) {
  const resolved = path.resolve(srcPath);
  if (isSensitivePath(resolved, { blockedDirs, blockedFiles })) {
    return {
      ok: false,
      code: "ATTACHMENT_OUTSIDE_ALLOWED_ROOT",
      error: `${fieldName} references a protected sensitive path and cannot be attached.`,
    };
  }

  const roots = canonicalDirs && canonicalDirs.length ? canonicalDirs : allowedDirs;
  const matchedRoot = roots.find((root) => isWithinRoot(root, resolved));
  if (!matchedRoot) {
    return {
      ok: false,
      code: "ATTACHMENT_OUTSIDE_ALLOWED_ROOT",
      error: `${fieldName} resolves outside the authorized local attachment roots (configure GEMINI_TOOLS_ALLOWED_INPUT_DIRS).`,
    };
  }

  // Verify every ancestor strictly ABOVE matchedRoot up to `/`.
  const aboveCheck = await validatePathAncestors(matchedRoot, {
    fsImpl,
    platform,
    uid,
    includeSelf: false,
  });
  if (!aboveCheck.ok) {
    return {
      ok: false,
      code: "ATTACHMENT_OUTSIDE_ALLOWED_ROOT",
      error: `${fieldName} ancestor is untrusted: ${aboveCheck.error}`,
    };
  }

  // Verify matchedRoot itself AND every intermediate directory component down to dirname(resolved)
  // is a non-symlink directory owned by the broker user with no group/other write bits.
  const relDir = path.relative(matchedRoot, path.dirname(resolved));
  const dirSegments = relDir ? relDir.split(path.sep).filter(Boolean) : [];
  const dirsToCheck = [matchedRoot];
  let cursor = matchedRoot;
  for (const seg of dirSegments) {
    if (seg === "..") {
      return {
        ok: false,
        code: "ATTACHMENT_OUTSIDE_ALLOWED_ROOT",
        error: `${fieldName} traverses outside the authorized root.`,
      };
    }
    cursor = path.join(cursor, seg);
    dirsToCheck.push(cursor);
  }

  for (const dirPath of dirsToCheck) {
    let dirStat;
    try {
      dirStat = await fsImpl.lstat(dirPath);
    } catch (err) {
      return {
        ok: false,
        code: "ATTACHMENT_OUTSIDE_ALLOWED_ROOT",
        error: `${fieldName} directory could not be inspected (${err?.code || "ERR"}).`,
      };
    }
    if (dirStat.isSymbolicLink()) {
      return {
        ok: false,
        code: "ATTACHMENT_OUTSIDE_ALLOWED_ROOT",
        error: `${fieldName} path traverses a symbolic link inside the authorized root.`,
      };
    }
    if (!dirStat.isDirectory()) {
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        error: `${fieldName} parent component is not a directory.`,
      };
    }
    if (platform !== "win32") {
      if (uid !== null && typeof dirStat.uid === "number" && dirStat.uid !== uid) {
        return {
          ok: false,
          code: "ATTACHMENT_OUTSIDE_ALLOWED_ROOT",
          error: `${fieldName} directory is not owned by the current user.`,
        };
      }
      if ((dirStat.mode & 0o022) !== 0) {
        return {
          ok: false,
          code: "ATTACHMENT_OUTSIDE_ALLOWED_ROOT",
          error: `${fieldName} directory must not be group- or world-writable.`,
        };
      }
    }
  }

  // Final file component must be a regular non-symlink file.
  let fileStat;
  try {
    fileStat = await fsImpl.lstat(resolved);
  } catch (err) {
    return {
      ok: false,
      code: "VALIDATION_ERROR",
      error: `${fieldName} could not be inspected (${err?.code || "ERR"}).`,
    };
  }
  if (fileStat.isSymbolicLink()) {
    return {
      ok: false,
      code: "ATTACHMENT_OUTSIDE_ALLOWED_ROOT",
      error: `${fieldName} must not be a symbolic link.`,
    };
  }
  if (!fileStat.isFile()) {
    return {
      ok: false,
      code: "VALIDATION_ERROR",
      error: `${fieldName} must refer to a regular file.`,
    };
  }

  // Confirm realpath(resolved) still lies within allowedDirs and outside blocked paths.
  let realFile;
  try {
    realFile = await fsImpl.realpath(resolved);
  } catch (err) {
    return {
      ok: false,
      code: "VALIDATION_ERROR",
      error: `${fieldName} could not be canonicalized (${err?.code || "ERR"}).`,
    };
  }
  if (isSensitivePath(realFile, { blockedDirs, blockedFiles })) {
    return {
      ok: false,
      code: "ATTACHMENT_OUTSIDE_ALLOWED_ROOT",
      error: `${fieldName} references a protected sensitive path and cannot be attached.`,
    };
  }
  if (!allowedDirs.some((root) => isWithinRoot(root, realFile))) {
    return {
      ok: false,
      code: "ATTACHMENT_OUTSIDE_ALLOWED_ROOT",
      error: `${fieldName} resolves outside the authorized local attachment roots (configure GEMINI_TOOLS_ALLOWED_INPUT_DIRS).`,
    };
  }

  return { ok: true, stat: fileStat, realPath: realFile, matchedRoot };
}

async function resolveBlockedSensitivePaths(env = process.env, { cwd = process.cwd(), fsImpl = fs } = {}) {
  const blockedDirs = [];
  const blockedFiles = [];
  const envHome = typeof env.HOME === "string" ? env.HOME.trim() : "";
  const homeDir = envHome && path.isAbsolute(envHome) && !envHome.includes("\0") ? envHome : os.homedir();
  if (homeDir && path.isAbsolute(homeDir)) {
    for (const rel of SENSITIVE_HOME_SUBPATHS) {
      const p = path.resolve(homeDir, rel);
      blockedDirs.push(p);
      const canonical = await canonicalizePathWithExistingAncestor(p, fsImpl);
      if (canonical !== p) blockedDirs.push(canonical);
    }
  }
  const keyFile = typeof env.GEMINI_TOOLS_API_KEY_FILE === "string" ? env.GEMINI_TOOLS_API_KEY_FILE.trim() : "";
  if (keyFile && path.isAbsolute(keyFile) && !keyFile.includes("\0")) {
    const resolvedKey = path.resolve(keyFile);
    blockedFiles.push(resolvedKey);
    const canonicalKey = await canonicalizePathWithExistingAncestor(resolvedKey, fsImpl);
    if (canonicalKey !== resolvedKey) blockedFiles.push(canonicalKey);
  }
  for (const envVar of BROKER_ENV_FILE_VARS) {
    const rawEnvPath = typeof env[envVar] === "string" ? env[envVar].trim() : "";
    if (!rawEnvPath || rawEnvPath.includes("\0")) continue;
    const resolvedEnv = path.isAbsolute(rawEnvPath) ? path.resolve(rawEnvPath) : path.resolve(cwd, rawEnvPath);
    blockedFiles.push(resolvedEnv);
    const canonicalEnv = await canonicalizePathWithExistingAncestor(resolvedEnv, fsImpl);
    if (canonicalEnv !== resolvedEnv) blockedFiles.push(canonicalEnv);
  }
  return { blockedDirs, blockedFiles };
}

export async function validateMediaInput(
  raw,
  {
    allowYouTube = true,
    fieldName = "input",
    env = process.env,
    cwd = process.cwd(),
    fsImpl = fs,
    platform = process.platform,
    uid = typeof process.getuid === "function" ? process.getuid() : null,
  } = {},
) {
  if (typeof raw !== "string" || !raw.trim()) {
    return { ok: false, code: "VALIDATION_ERROR", error: `${fieldName} must be a non-empty string.` };
  }
  if (raw.includes("\0") || /[\r\n]/.test(raw)) {
    return { ok: false, code: "VALIDATION_ERROR", error: `${fieldName} must not contain control characters or NUL bytes.` };
  }
  const value = raw.trim();
  if (value.length > 4096) {
    return { ok: false, code: "VALIDATION_ERROR", error: `${fieldName} exceeds maximum length of 4096 characters.` };
  }
  if (FILE_URI_RE.test(value) && !value.includes("..")) {
    return { ok: true, kind: "uri", value };
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) {
    let parsed;
    try {
      parsed = new URL(value);
    } catch {
      return { ok: false, code: "VALIDATION_ERROR", error: `${fieldName} is not a valid URL.` };
    }
    if (parsed.protocol !== "https:" || !YOUTUBE_HOSTS.has(parsed.hostname.toLowerCase())) {
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        error: `${fieldName} URL must be an https:// YouTube URL, files/<id>, or local file path.`,
      };
    }
    if (!allowYouTube) {
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        error: `${fieldName} does not accept YouTube URLs for transcribe; pass a local file path or files/<id>.`,
      };
    }
    return { ok: true, kind: "uri", value: parsed.toString() };
  }
  // Guard against leading dash flag injection on local relative paths.
  if (value.startsWith("-")) {
    return {
      ok: false,
      code: "VALIDATION_ERROR",
      error: `${fieldName} local path must not start with '-'. Use an absolute or './' path.`,
    };
  }

  // Enforce local attachment allowlist, sensitive-path blocklist, and trusted ancestor chain.
  const allowedSpec = await resolveAllowedInputDirs(env, { cwd, fsImpl, platform, uid });
  if (!allowedSpec.ok) return allowedSpec;

  const absPath = path.isAbsolute(value) ? path.resolve(value) : path.resolve(cwd, value);
  const canonicalPath = await canonicalizePathWithExistingAncestor(absPath, fsImpl);
  const { blockedDirs, blockedFiles } = await resolveBlockedSensitivePaths(env, { cwd, fsImpl });

  for (const candidate of [absPath, canonicalPath]) {
    if (isSensitivePath(candidate, { blockedDirs, blockedFiles })) {
      return {
        ok: false,
        code: "ATTACHMENT_OUTSIDE_ALLOWED_ROOT",
        error: `${fieldName} references a protected sensitive path and cannot be attached.`,
      };
    }
  }

  const chainCheck = await verifyLocalAttachmentChain(canonicalPath, {
    fieldName,
    allowedDirs: allowedSpec.dirs,
    canonicalDirs: allowedSpec.canonicalDirs,
    blockedDirs,
    blockedFiles,
    fsImpl,
    platform,
    uid,
  });
  if (!chainCheck.ok) return chainCheck;

  return { ok: true, kind: "local", value: chainCheck.realPath };
}

async function validateInputList(
  inputs,
  {
    required = false,
    allowYouTube = true,
    fieldName = "inputs",
    env = process.env,
    cwd = process.cwd(),
    fsImpl = fs,
    platform = process.platform,
    uid = typeof process.getuid === "function" ? process.getuid() : null,
  } = {},
) {
  if (inputs === undefined || inputs === null) {
    return required ? { ok: false, code: "VALIDATION_ERROR", error: `${fieldName} must be a non-empty array.` } : { ok: true, items: [], value: [] };
  }
  if (!Array.isArray(inputs)) {
    return { ok: false, code: "VALIDATION_ERROR", error: `${fieldName} must be an array of strings.` };
  }
  if (required && inputs.length === 0) {
    return { ok: false, code: "VALIDATION_ERROR", error: `${fieldName} must contain at least one input.` };
  }
  if (inputs.length > MAX_INPUTS) {
    return { ok: false, code: "VALIDATION_ERROR", error: `${fieldName} may contain at most ${MAX_INPUTS} items.` };
  }
  const items = [];
  for (let i = 0; i < inputs.length; i += 1) {
    const check = await validateMediaInput(inputs[i], {
      allowYouTube,
      fieldName: `${fieldName}[${i}]`,
      env,
      cwd,
      fsImpl,
      platform,
      uid,
    });
    if (!check.ok) return check;
    items.push({ kind: check.kind, value: check.value });
  }
  return { ok: true, items, value: items.map((item) => item.value) };
}

function clampMaxInputBytes(env = process.env) {
  const parsed = Number(env.GEMINI_TOOLS_MAX_INPUT_BYTES);
  if (!Number.isInteger(parsed) || parsed < 1024) return DEFAULT_MAX_INPUT_BYTES;
  return Math.min(parsed, MAX_ALLOWED_INPUT_BYTES);
}

/**
 * Bind local attachment authorization (complete ancestor chain, canonical root containment,
 * and sensitive-path blocklist) directly to the opened FD before copying a single byte into
 * `<stagingDir>/.inputs/<index>-<safeBasename>` (mode 0600, preserving extension).
 */
export async function stageAuthorizedInputs(
  inputItems,
  stagingDir,
  {
    env = process.env,
    cwd = process.cwd(),
    fsImpl = fs,
    platform = process.platform,
    uid = typeof process.getuid === "function" ? process.getuid() : null,
  } = {},
) {
  if (!Array.isArray(inputItems) || inputItems.length === 0) {
    return { ok: true, values: [] };
  }
  const hasLocal = inputItems.some((item) => item?.kind === "local");
  let allowedSpec = null;
  let blockedDirs = [];
  let blockedFiles = [];
  if (hasLocal) {
    allowedSpec = await resolveAllowedInputDirs(env, { cwd, fsImpl, platform, uid });
    if (!allowedSpec.ok) return allowedSpec;
    ({ blockedDirs, blockedFiles } = await resolveBlockedSensitivePaths(env, { cwd, fsImpl }));
  }

  const maxBytes = clampMaxInputBytes(env);
  const values = [];
  let inputsDir = null;

  for (let i = 0; i < inputItems.length; i += 1) {
    const item = inputItems[i];
    if (item.kind !== "local") {
      values.push(item.value);
      continue;
    }

    if (!inputsDir) {
      inputsDir = path.join(stagingDir, ".inputs");
      await fsImpl.mkdir(inputsDir, { mode: 0o700 });
      if (platform !== "win32" && typeof fsImpl.chmod === "function") {
        await fsImpl.chmod(inputsDir, 0o700);
      }
    }

    const srcPath = path.resolve(item.value);
    // Pre-open full ancestor + no-intermediate-symlink + allowed-root + blocklist verification.
    const preCheck = await verifyLocalAttachmentChain(srcPath, {
      fieldName: "Local attachment",
      allowedDirs: allowedSpec.dirs,
      canonicalDirs: allowedSpec.canonicalDirs,
      blockedDirs,
      blockedFiles,
      fsImpl,
      platform,
      uid,
    });
    if (!preCheck.ok) return preCheck;
    const lst = preCheck.stat;
    if (lst.size > maxBytes) {
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        error: `Local attachment exceeds maximum allowed size of ${maxBytes} bytes.`,
      };
    }

    const rawExt = path.extname(srcPath);
    const safeExt = /^\.[A-Za-z0-9]{1,16}$/.test(rawExt) ? rawExt : "";
    const rawStem = path.basename(srcPath, rawExt).replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 64) || "input";
    const stagedPath = path.join(inputsDir, `${i}-${rawStem}${safeExt}`);

    const readFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
    const writeFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
    let inHandle;
    let outHandle;
    try {
      inHandle = await fsImpl.open(srcPath, readFlags);
      const st = await inHandle.stat();
      if (!st.isFile()) {
        return {
          ok: false,
          code: "VALIDATION_ERROR",
          error: "Local attachment must be a regular file.",
        };
      }
      if (
        typeof lst.dev === "number" &&
        typeof st.dev === "number" &&
        typeof lst.ino === "number" &&
        typeof st.ino === "number" &&
        (st.dev !== lst.dev || st.ino !== lst.ino)
      ) {
        return {
          ok: false,
          code: "ATTACHMENT_OUTSIDE_ALLOWED_ROOT",
          error: "Local attachment changed identity before staging.",
        };
      }
      if (st.size > maxBytes) {
        return {
          ok: false,
          code: "VALIDATION_ERROR",
          error: `Local attachment exceeds maximum allowed size of ${maxBytes} bytes.`,
        };
      }

      // Post-open verification: re-verify the complete ancestor chain & realpath and confirm
      // the inode still matches the opened FD.
      const postCheck = await verifyLocalAttachmentChain(srcPath, {
        fieldName: "Local attachment",
        allowedDirs: allowedSpec.dirs,
        canonicalDirs: allowedSpec.canonicalDirs,
        blockedDirs,
        blockedFiles,
        fsImpl,
        platform,
        uid,
      });
      if (!postCheck.ok) return postCheck;
      if (
        typeof postCheck.stat.dev === "number" &&
        typeof st.dev === "number" &&
        typeof postCheck.stat.ino === "number" &&
        typeof st.ino === "number" &&
        (postCheck.stat.dev !== st.dev || postCheck.stat.ino !== st.ino)
      ) {
        return {
          ok: false,
          code: "ATTACHMENT_OUTSIDE_ALLOWED_ROOT",
          error: "Local attachment changed identity during open.",
        };
      }

      // On Linux (or when a Linux fsImpl is injected in tests), also verify the kernel-resolved
      // /proc/self/fd/<fd> target before reading a single byte.
      const verifyProcFd =
        platform === "linux" &&
        (process.platform === "linux" || fsImpl !== fs) &&
        typeof inHandle.fd === "number" &&
        typeof fsImpl.readlink === "function";
      if (verifyProcFd) {
        let fdTarget;
        try {
          fdTarget = await fsImpl.readlink(`/proc/self/fd/${inHandle.fd}`);
        } catch (err) {
          return {
            ok: false,
            code: "ATTACHMENT_OUTSIDE_ALLOWED_ROOT",
            error: `Opened attachment descriptor could not be verified (${err?.code || "ERR"}).`,
          };
        }
        if (
          typeof fdTarget !== "string" ||
          !path.isAbsolute(fdTarget) ||
          fdTarget.endsWith(" (deleted)") ||
          isSensitivePath(fdTarget, { blockedDirs, blockedFiles }) ||
          !allowedSpec.dirs.some((root) => isWithinRoot(root, fdTarget))
        ) {
          return {
            ok: false,
            code: "ATTACHMENT_OUTSIDE_ALLOWED_ROOT",
            error: "Opened attachment descriptor resolved outside authorized roots.",
          };
        }
      }

      outHandle = await fsImpl.open(stagedPath, writeFlags, 0o600);
      const buf = Buffer.allocUnsafe(64 * 1024);
      let totalBytes = 0;
      while (true) {
        const { bytesRead } = await inHandle.read(buf, 0, buf.length, null);
        if (bytesRead === 0) break;
        totalBytes += bytesRead;
        if (totalBytes > maxBytes) {
          return {
            ok: false,
            code: "VALIDATION_ERROR",
            error: `Local attachment exceeds maximum allowed size of ${maxBytes} bytes.`,
          };
        }
        let written = 0;
        while (written < bytesRead) {
          const res = await outHandle.write(buf, written, bytesRead - written, null);
          written += res.bytesWritten;
        }
      }
      if (platform !== "win32" && typeof outHandle.chmod === "function") {
        await outHandle.chmod(0o600);
      }
    } catch (err) {
      if (err?.code === "ELOOP") {
        return {
          ok: false,
          code: "ATTACHMENT_OUTSIDE_ALLOWED_ROOT",
          error: "Local attachment must not be a symbolic link.",
        };
      }
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        error: `Local attachment could not be staged (${err?.code || "ERR"}).`,
      };
    } finally {
      await inHandle?.close().catch(() => {});
      await outHandle?.close().catch(() => {});
    }

    values.push(stagedPath);
  }

  return { ok: true, values };
}

function clampTimeoutMs(defaultMs, env = process.env) {
  const raw = Number(env.GEMINI_TOOLS_TIMEOUT_MS);
  if (!Number.isInteger(raw) || raw < 1_000) return defaultMs;
  return Math.min(raw, TIMEOUTS_MS.maxOverride);
}

function parseGoDurationMs(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!GO_DURATION_RE.test(trimmed)) return null;
  let totalMs = 0;
  const tokenRe = /(\d+(?:\.\d+)?)(ms|s|m)/g;
  let match;
  while ((match = tokenRe.exec(trimmed)) !== null) {
    const value = Number(match[1]);
    if (!Number.isFinite(value) || value < 0) return null;
    const unit = match[2];
    if (unit === "ms") totalMs += value;
    else if (unit === "s") totalMs += value * 1_000;
    else if (unit === "m") totalMs += value * 60_000;
  }
  if (!Number.isFinite(totalMs) || totalMs <= 0) return null;
  return Math.ceil(totalMs);
}

function parseJsonOutput(stdout) {
  const trimmed = String(stdout ?? "").trim();
  if (!trimmed) return { ok: false, error: "empty stdout" };
  try {
    return { ok: true, data: JSON.parse(trimmed) };
  } catch {
    // Handle multi-line output where final non-empty line is a JSON object.
    const lines = trimmed.split("\n").map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (lines[i].startsWith("{") || lines[i].startsWith("[")) {
        try {
          return { ok: true, data: JSON.parse(lines[i]) };
        } catch {
          // continue scanning
        }
      }
    }
    return { ok: false, error: "stdout was not valid JSON" };
  }
}

function parseCliStderrError(stderr, secrets = []) {
  const trimmed = String(stderr ?? "").trim();
  if (!trimmed) return { message: "gemini-api command failed with no stderr output." };
  const parsed = parseJsonOutput(trimmed);
  if (parsed.ok && parsed.data && typeof parsed.data === "object") {
    const errObj = parsed.data.error && typeof parsed.data.error === "object" ? parsed.data.error : parsed.data;
    const message =
      errObj.message ||
      errObj.error ||
      errObj.detail ||
      trimmed;
    return {
      message: scrubText(message, secrets),
      ...(errObj.code ? { cliCode: scrubText(errObj.code, secrets) } : {}),
      ...(errObj.reason ? { cliReason: scrubText(errObj.reason, secrets) } : {}),
      ...(errObj.status ? { cliStatus: scrubText(errObj.status, secrets) } : {}),
    };
  }
  const singleLine = scrubText(trimmed, secrets).replace(/\s+/g, " ").trim();
  return { message: singleLine.length > 600 ? `${singleLine.slice(0, 599)}…` : singleLine };
}

export function extractInteractionText(payload) {
  if (!payload || typeof payload !== "object") return "";
  if (typeof payload.text === "string") return payload.text;
  if (typeof payload.answer === "string") return payload.answer;

  const chunks = [];
  if (Array.isArray(payload.steps)) {
    for (const step of payload.steps) {
      if (!step || typeof step !== "object") continue;
      if (step.type !== "model_output" && step.role !== "model") continue;
      if (Array.isArray(step.content)) {
        for (const part of step.content) {
          if (part && typeof part === "object" && part.type === "text" && typeof part.text === "string") {
            chunks.push(part.text);
          }
        }
      } else if (typeof step.text === "string") {
        chunks.push(step.text);
      }
    }
  }
  if (chunks.length > 0) return chunks.join("");

  if (Array.isArray(payload.outputs)) {
    for (const out of payload.outputs) {
      if (out && typeof out === "object" && out.type === "text" && typeof out.text === "string") {
        chunks.push(out.text);
      }
    }
  }
  return chunks.join("");
}

function summarizeInteractionErrors(errors) {
  if (!Array.isArray(errors) || errors.length === 0) return undefined;
  const parts = [];
  for (const entry of errors) {
    if (typeof entry === "string" && entry.trim()) {
      parts.push(entry.trim());
    } else if (entry && typeof entry === "object") {
      const code = typeof entry.code === "string" && entry.code.trim() ? entry.code.trim() : "";
      const msg =
        (typeof entry.message === "string" && entry.message.trim()) ||
        (typeof entry.detail === "string" && entry.detail.trim()) ||
        (typeof entry.error === "string" && entry.error.trim()) ||
        (typeof entry.reason === "string" && entry.reason.trim()) ||
        "";
      if (code && msg) parts.push(`${code}: ${msg}`);
      else if (msg) parts.push(msg);
      else if (code) parts.push(code);
      else parts.push(JSON.stringify(entry));
    }
  }
  return parts.length > 0 ? parts.join("; ") : undefined;
}

function scopeDisabledError(scope, toolName, enableEnv, enableScope, reason = "opt_in_required") {
  if (reason === "explicit_disabled") {
    return errorPayload(
      "SCOPE_DISABLED",
      `Tool ${toolName} (${scope}) is explicitly disabled by GEMINI_TOOLS_DISABLED_SCOPES. An operator must update GEMINI_TOOLS_DISABLED_SCOPES to allow it.`,
      { scope, tool: toolName, reason: "explicit_disabled" },
    );
  }
  return errorPayload(
    "SCOPE_DISABLED",
    `Tool ${toolName} (${scope}) is disabled by default due to higher per-call cost. Set ${enableEnv} or include "${enableScope}" in GEMINI_TOOLS_SCOPES to enable it.`,
    { scope, tool: toolName, reason: "opt_in_required", enableEnv, enableScope },
  );
}

/** Execute `gemini-api` with strict env allowlist, bounded buffers, timeout, and full secret scrubbing. */
export async function invokeGeminiCli(
  args,
  {
    env = process.env,
    execImpl = defaultExecFile,
    apiKey = null,
    cwd = undefined,
    brokerCwd = process.cwd(),
    timeoutMs = TIMEOUTS_MS.analyze,
    maxBuffer = DEFAULT_MAX_BUFFER_BYTES,
    allowNonZeroJsonStatuses = null,
    signal = undefined,
  } = {},
) {
  if (signal?.aborted) {
    return { ok: false, error: errorPayload("CANCELLED", "gemini-api command cancelled before start.") };
  }
  const binSpec = resolveBinary(env, { cwd: brokerCwd });
  if (!binSpec.ok) {
    return { ok: false, error: errorPayload("CONFIG_ERROR", binSpec.error) };
  }
  const secrets = apiKey ? [apiKey] : [];
  const childEnv = buildChildEnv(env, { apiKey });

  const res = await execImpl(binSpec.bin, args, {
    timeout: timeoutMs,
    maxBuffer,
    env: childEnv,
    ...(cwd ? { cwd } : {}),
    ...(signal ? { signal } : {}),
    windowsHide: true,
  });

  if (signal?.aborted || res.errorCode === "ABORT_ERR") {
    return {
      ok: false,
      error: errorPayload("CANCELLED", "gemini-api command cancelled.", {}, secrets),
    };
  }

  if (res.errorCode === "ENOENT") {
    return {
      ok: false,
      error: errorPayload(
        "BINARY_NOT_FOUND",
        `gemini-api CLI binary not found (${binSpec.bin}). Install gemini-api or set GEMINI_API_BIN.`,
        { binary: binSpec.bin },
        secrets,
      ),
    };
  }
  if (res.errorCode === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    return {
      ok: false,
      error: errorPayload(
        "OUTPUT_TOO_LARGE",
        `gemini-api output exceeded ${maxBuffer} byte buffer limit.`,
        { maxBufferBytes: maxBuffer },
        secrets,
      ),
    };
  }
  if (res.errorCode === "ETIMEDOUT" || (res.killed && res.signal === "SIGTERM")) {
    return {
      ok: false,
      error: errorPayload(
        "TIMEOUT",
        `gemini-api command timed out after ${timeoutMs} ms.`,
        { timeoutMs },
        secrets,
      ),
    };
  }

  if (res.exitCode !== 0 || res.error) {
    // In gemini-api 0.5.0, `agent status` writes the structured interaction JSON to stdout
    // and exits non-zero (exit 1) for terminal non-completed states (failed, cancelled, incomplete, budget_exceeded).
    if (allowNonZeroJsonStatuses && res.exitCode !== 2 && res.exitCode !== 3) {
      const parsedOnFail = parseJsonOutput(res.stdout);
      if (
        parsedOnFail.ok &&
        parsedOnFail.data &&
        typeof parsedOnFail.data === "object" &&
        typeof parsedOnFail.data.status === "string" &&
        allowNonZeroJsonStatuses.has(parsedOnFail.data.status)
      ) {
        return { ok: true, data: scrubValue(parsedOnFail.data, secrets), cliExitCode: res.exitCode };
      }
    }
    const parsedErr = parseCliStderrError(res.stderr || res.stdout || res.error?.message, secrets);
    let code = "CLI_ERROR";
    if (res.exitCode === 2) code = "CLI_VALIDATION_ERROR";
    else if (res.exitCode === 3) code = "AUTH_ERROR";
    else if (/429|rate[_ -]?limit|quota/i.test(parsedErr.message)) code = "RATE_LIMITED";
    return {
      ok: false,
      error: errorPayload(
        code,
        parsedErr.message,
        {
          exitCode: res.exitCode,
          ...(parsedErr.cliCode ? { cliCode: parsedErr.cliCode } : {}),
          ...(parsedErr.cliReason ? { cliReason: parsedErr.cliReason } : {}),
        },
        secrets,
      ),
    };
  }

  const parsed = parseJsonOutput(res.stdout);
  if (!parsed.ok) {
    return {
      ok: false,
      error: errorPayload(
        "INVALID_RESPONSE",
        `gemini-api returned non-JSON output: ${parsed.error}.`,
        { exitCode: 0 },
        secrets,
      ),
    };
  }

  return { ok: true, data: scrubValue(parsed.data, secrets) };
}

export function createGeminiToolsClient(deps = {}) {
  const env = deps.env ?? process.env;
  const isMockedExec = typeof deps.execImpl === "function";
  const execImpl = deps.execImpl ?? defaultExecFile;
  const platform = deps.platform ?? process.platform;
  const fsImpl = deps.fsImpl ?? fs;
  const cwd = deps.cwd ?? process.cwd();
  const uid = deps.uid !== undefined ? deps.uid : (typeof process.getuid === "function" ? process.getuid() : null);
  const readKeychainImpl = deps.readKeychainImpl;
  const readApiKeyFileImpl = deps.readApiKeyFileImpl;
  const outputDeps = { fsImpl, platform, uid };
  const inputDeps = { env, cwd, fsImpl, platform, uid };
  const inFlightReservations = new Set();

  function reserveCandidates(candidates) {
    for (const candidate of candidates) {
      if (inFlightReservations.has(candidate)) {
        return {
          ok: false,
          error: errorPayload(
            "ARTIFACT_EXISTS",
            "Another in-flight request is already writing to this target artifact; choose a distinct filename.",
          ),
        };
      }
    }
    for (const candidate of candidates) inFlightReservations.add(candidate);
    return {
      ok: true,
      release() {
        for (const candidate of candidates) inFlightReservations.delete(candidate);
      },
    };
  }

  async function withIsolatedInvocation(inputItems, fn) {
    const stagingDir = await createPrivateStagingDir(os.tmpdir(), { fsImpl, platform });
    try {
      const staged = await stageAuthorizedInputs(inputItems, stagingDir, { env, cwd, fsImpl, platform, uid });
      if (!staged.ok) return errorPayload(staged.code || "VALIDATION_ERROR", staged.error);
      const auth = await requireCredentials();
      if (!auth.ok) return auth.error;
      return await fn({ auth, stagingDir, stagedInputs: staged.values });
    } finally {
      await fsImpl.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function withStagedOutput(outTarget, overwrite, inputItems, fn) {
    const reservation = reserveCandidates(outTarget.candidates);
    if (!reservation.ok) return reservation.error;
    let stagingDir = null;
    try {
      stagingDir = await createPrivateStagingDir(outTarget.outputDir, { fsImpl, platform });
      const staged = await stageAuthorizedInputs(inputItems, stagingDir, { env, cwd, fsImpl, platform, uid });
      if (!staged.ok) return errorPayload(staged.code || "VALIDATION_ERROR", staged.error);
      const auth = await requireCredentials();
      if (!auth.ok) return auth.error;
      const stagedOutPath = path.join(stagingDir, outTarget.basename);
      const publish = (reportedPath, publishOpts = {}) =>
        publishStagedArtifact(reportedPath, {
          targetDir: outTarget.outputDir,
          realRoot: outTarget.outputRoot,
          stagingDir,
          overwrite,
          autoNamedImage: Boolean(publishOpts.autoNamedImage),
          returnedMimeType: publishOpts.returnedMimeType ?? null,
          fsImpl,
          platform,
          isMockedExec,
        });
      return await fn({ auth, stagingDir, stagedOutPath, stagedInputs: staged.values, publish });
    } finally {
      if (stagingDir) {
        await fsImpl.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      }
      reservation.release();
    }
  }

  function checkDisabled() {
    if (env.GEMINI_TOOLS_DISABLED === "1") {
      return errorPayload("DISABLED", "gemini-tools is disabled via GEMINI_TOOLS_DISABLED=1.", {
        credentialSource: "disabled",
        reason: "disabled",
      });
    }
    return null;
  }

  async function requireCredentials() {
    const creds = await resolveCredentials(env, { platform, execImpl, readKeychainImpl, readApiKeyFileImpl });
    if (creds.present) return { ok: true, creds };
    const code = creds.source === "disabled" ? "DISABLED" : "CREDENTIALS_UNAVAILABLE";
    return {
      ok: false,
      error: errorPayload(code, creds.detail || `Gemini credentials unavailable (${creds.reason || creds.source}).`, {
        credentialSource: creds.source,
        reason: creds.reason || "credentials-unavailable",
      }),
    };
  }

  async function readiness() {
    const binSpec = resolveBinary(env, { cwd });
    const scopes = resolveScopePolicy(env);
    const creds = await resolveCredentials(env, { platform, execImpl, readKeychainImpl, readApiKeyFileImpl });
    const outputSpec = resolveOutputRoot(env);
    const outputTrust = outputSpec.ok
      ? await inspectOutputRoot(outputSpec.dir, outputDeps)
      : { ok: false, code: outputSpec.code || "UNTRUSTED_OUTPUT_ROOT", error: outputSpec.error };

    const binaryReport = {
      configured: binSpec.ok ? binSpec.bin : null,
      source: binSpec.ok ? binSpec.source : "invalid",
      available: false,
      version: null,
      whoamiAvailable: false,
      apiVersion: null,
    };

    if (!binSpec.ok) {
      binaryReport.error = binSpec.error;
    } else {
      const childEnv = buildChildEnv(env, { apiKey: null });
      const verRes = await execImpl(binSpec.bin, ["--version"], {
        timeout: TIMEOUTS_MS.readiness,
        maxBuffer: 64 * 1024,
        env: childEnv,
        windowsHide: true,
      });
      if (!verRes.error && verRes.exitCode === 0) {
        binaryReport.available = true;
        binaryReport.version = scrubText(verRes.stdout.split("\n")[0]?.trim() || "");
        const whoRes = await execImpl(binSpec.bin, ["whoami", "--no-keyring", "--no-interactive", "-o", "json"], {
          timeout: TIMEOUTS_MS.readiness,
          maxBuffer: 64 * 1024,
          env: childEnv,
          windowsHide: true,
        });
        if (!whoRes.error && whoRes.exitCode === 0) {
          const parsedWho = parseJsonOutput(whoRes.stdout);
          if (parsedWho.ok && parsedWho.data && typeof parsedWho.data === "object") {
            binaryReport.whoamiAvailable = true;
            const apiVer = parsedWho.data?.global_parameters?.api_version?.value ??
              parsedWho.data?.global_parameters?.["api-version"]?.value ??
              null;
            if (typeof apiVer === "string" && apiVer) binaryReport.apiVersion = apiVer;
          }
        }
      } else {
        binaryReport.error =
          verRes.errorCode === "ENOENT"
            ? "binary-not-found"
            : scrubText(verRes.stderr || verRes.error?.message || "version-check-failed").slice(0, 200);
      }
    }

    const ready = Boolean(
      env.GEMINI_TOOLS_DISABLED !== "1" &&
      binaryReport.available &&
      creds.present &&
      outputSpec.ok &&
      outputTrust.ok,
    );

    return {
      status: "ok",
      ready,
      disabled: env.GEMINI_TOOLS_DISABLED === "1",
      binary: binaryReport,
      credentials: describeCredentials(creds),
      scopes,
      outputRoot: outputSpec.ok
        ? {
            source: outputSpec.source,
            configured: outputSpec.source === "env",
            trusted: outputTrust.ok,
            ...(outputTrust.ok ? {} : { error: outputTrust.error }),
          }
        : { trusted: false, error: outputSpec.error },
      rawValueExposed: false,
    };
  }

  async function image(args = {}, callOpts = {}) {
    const disabledErr = checkDisabled();
    if (disabledErr) return disabledErr;
    const scopes = resolveScopePolicy(env);
    if (!scopes.image) {
      return scopeDisabledError("image", "gemini_image", "GEMINI_TOOLS_SCOPES=image", "image", scopes.denialReasons.image);
    }

    const promptCheck = validateStringField(args.prompt, "prompt", { required: true, maxChars: MAX_PROMPT_CHARS });
    if (!promptCheck.ok) return errorPayload("VALIDATION_ERROR", promptCheck.error);

    const inputsCheck = await validateInputList(args.inputPaths, {
      required: false,
      allowYouTube: true,
      fieldName: "inputPaths",
      ...inputDeps,
    });
    if (!inputsCheck.ok) return errorPayload(inputsCheck.code || "VALIDATION_ERROR", inputsCheck.error);

    const modelCheck = validateModel(args.model);
    if (!modelCheck.ok) return errorPayload("VALIDATION_ERROR", modelCheck.error);

    let aspectRatio;
    if (args.aspectRatio !== undefined && args.aspectRatio !== null && args.aspectRatio !== "") {
      if (typeof args.aspectRatio !== "string" || !ASPECT_RATIO_RE.test(args.aspectRatio.trim())) {
        return errorPayload("VALIDATION_ERROR", "aspectRatio must match /^\\d{1,2}:\\d{1,2}$/ (e.g. '16:9', '1:1').");
      }
      aspectRatio = args.aspectRatio.trim();
    }

    let imageSize;
    if (args.imageSize !== undefined && args.imageSize !== null && args.imageSize !== "") {
      if (typeof args.imageSize !== "string" || !ALLOWED_IMAGE_SIZES.includes(args.imageSize.trim())) {
        return errorPayload("VALIDATION_ERROR", `imageSize must be one of: ${ALLOWED_IMAGE_SIZES.join(", ")}.`);
      }
      imageSize = args.imageSize.trim();
      if (imageSize === "4K" && !scopes.image4k) {
        return scopeDisabledError("image_4k", "gemini_image", "GEMINI_TOOLS_ALLOW_4K_IMAGE=1", "image_4k", scopes.denialReasons.image4k);
      }
    }

    let outputMimeType;
    if (args.outputMimeType !== undefined && args.outputMimeType !== null && args.outputMimeType !== "") {
      if (typeof args.outputMimeType !== "string" || !ALLOWED_IMAGE_MIME_TYPES.includes(args.outputMimeType.trim())) {
        return errorPayload("VALIDATION_ERROR", `outputMimeType must be one of: ${ALLOWED_IMAGE_MIME_TYPES.join(", ")}.`);
      }
      outputMimeType = args.outputMimeType.trim();
    }

    let previousInteractionId;
    if (args.previousInteractionId !== undefined && args.previousInteractionId !== null && args.previousInteractionId !== "") {
      const idCheck = validateRunId(args.previousInteractionId, "previousInteractionId");
      if (!idCheck.ok) return errorPayload("VALIDATION_ERROR", idCheck.error);
      previousInteractionId = idCheck.value;
    }

    const isAutoNamed = args.filename === undefined || args.filename === null || String(args.filename).trim() === "";
    const imageNormalizedExts =
      outputMimeType === "image/jpeg"
        ? [".jpg", ".jpeg"]
        : outputMimeType === "image/png"
          ? [".png"]
          : [".png", ".jpg", ".jpeg", ".webp"];
    // When both filename and outputMimeType are omitted, avoid forcing `.png` before knowing the returned format.
    const imageDefaultExt =
      outputMimeType === "image/jpeg"
        ? ".jpg"
        : outputMimeType === "image/png"
          ? ".png"
          : "";

    const outTarget = await resolveSafeOutputTarget(
      {
        outputDir: args.outputDir,
        filename: args.filename,
        overwrite: args.overwrite ?? false,
        artifactKind: "image",
        defaultExtension: imageDefaultExt,
        normalizedExtensions: imageNormalizedExts,
      },
      env,
      outputDeps,
    );
    if (!outTarget.ok) return errorPayload(outTarget.code || "VALIDATION_ERROR", outTarget.error);

    return withStagedOutput(
      outTarget,
      args.overwrite ?? false,
      inputsCheck.items,
      async ({ auth, stagingDir, stagedOutPath, stagedInputs, publish }) => {
        const cliArgs = ["image", "--no-keyring", "--no-interactive", "--agent-mode", "-o", "json"];
        for (const inputPath of stagedInputs) cliArgs.push("-i", inputPath);
      if (aspectRatio) cliArgs.push("--aspect-ratio", aspectRatio);
      if (imageSize) cliArgs.push("--image-size", imageSize);
      if (modelCheck.value) cliArgs.push("-m", modelCheck.value);
      if (outputMimeType) cliArgs.push("--output-mime-type", outputMimeType);
      if (previousInteractionId) cliArgs.push("--previous-interaction-id", previousInteractionId);
      cliArgs.push("--out", stagedOutPath);
      cliArgs.push("--", promptCheck.value);

      const res = await invokeGeminiCli(cliArgs, {
        env,
        execImpl,
        apiKey: auth.creds.apiKey,
        cwd: stagingDir,
        brokerCwd: cwd,
        timeoutMs: clampTimeoutMs(TIMEOUTS_MS.image, env),
        signal: callOpts?.signal,
      });
      if (!res.ok) return res.error;
      if (callOpts?.signal?.aborted) {
        return errorPayload("CANCELLED", "gemini_image cancelled before artifact publication.");
      }

      const d = res.data || {};
      const published = await publish(d.path, {
        autoNamedImage: isAutoNamed,
        returnedMimeType: d.mime_type ?? outputMimeType ?? null,
      });
      if (!published.ok) return errorPayload(published.code || "CLI_ERROR", published.error);

      return {
        status: "ok",
        kind: d.kind ?? "image",
        path: published.finalPath,
        sizeBytes: d.size_bytes ?? null,
        mimeType: d.mime_type ?? null,
        responseId: d.response_id ?? d.id ?? null,
        interactionStatus: d.status ?? "completed",
        ...(modelCheck.value ? { model: modelCheck.value } : {}),
        outputRoot: outTarget.outputRoot,
      };
    });
  }

  async function analyze(args = {}, callOpts = {}) {
    const disabledErr = checkDisabled();
    if (disabledErr) return disabledErr;
    const scopes = resolveScopePolicy(env);
    if (!scopes.analyze) {
      return scopeDisabledError("analyze", "gemini_analyze", "GEMINI_TOOLS_SCOPES=analyze", "analyze", scopes.denialReasons.analyze);
    }

    const questionCheck = validateStringField(args.question, "question", { required: true, maxChars: MAX_PROMPT_CHARS });
    if (!questionCheck.ok) return errorPayload("VALIDATION_ERROR", questionCheck.error);

    const inputsCheck = await validateInputList(args.inputs, {
      required: true,
      allowYouTube: true,
      fieldName: "inputs",
      ...inputDeps,
    });
    if (!inputsCheck.ok) return errorPayload(inputsCheck.code || "VALIDATION_ERROR", inputsCheck.error);

    const modelCheck = validateModel(args.model);
    if (!modelCheck.ok) return errorPayload("VALIDATION_ERROR", modelCheck.error);

    const systemCheck = validateStringField(args.system, "system", { required: false, maxChars: MAX_SYSTEM_CHARS });
    if (!systemCheck.ok) return errorPayload("VALIDATION_ERROR", systemCheck.error);

    let mimeType;
    if (args.mimeType !== undefined && args.mimeType !== null && args.mimeType !== "") {
      if (typeof args.mimeType !== "string" || !MIME_TYPE_RE.test(args.mimeType.trim())) {
        return errorPayload("VALIDATION_ERROR", "mimeType must be a valid MIME type (e.g. 'application/pdf').");
      }
      if (inputsCheck.value.length > 1) {
        return errorPayload("VALIDATION_ERROR", "mimeType override is only supported when passing a single input.");
      }
      mimeType = args.mimeType.trim();
    }

    let bodyJson = null;
    if (args.schema !== undefined && args.schema !== null) {
      if (typeof args.schema !== "object" || Array.isArray(args.schema)) {
        return errorPayload("VALIDATION_ERROR", "schema must be a JSON Schema object.");
      }
      try {
        bodyJson = JSON.stringify({
          response_format: {
            type: "text",
            mime_type: "application/json",
            schema: args.schema,
          },
          store: false,
        });
      } catch {
        return errorPayload("VALIDATION_ERROR", "schema must be serializable JSON.");
      }
      if (Buffer.byteLength(bodyJson, "utf8") > MAX_SCHEMA_BYTES) {
        return errorPayload("VALIDATION_ERROR", `schema body exceeds maximum size of ${MAX_SCHEMA_BYTES} bytes.`);
      }
    }

    // `gemini-api analyze` does not accept `--stream` or `--body` (it always runs unstored, non-streaming).
    // When a JSON output `schema` is requested, route through `generate --stream=false --body ...` with `store: false`,
    // which sends the identical Interactions API payload plus `response_format`.
    const useGenerate = Boolean(bodyJson);
    return withIsolatedInvocation(inputsCheck.items, async ({ auth, stagingDir, stagedInputs }) => {
      const cliArgs = useGenerate
        ? ["generate", "--stream=false", "--no-keyring", "--no-interactive", "--agent-mode", "-o", "json"]
        : ["analyze", "--no-keyring", "--no-interactive", "--agent-mode", "-o", "json"];

      for (const inputItem of stagedInputs) cliArgs.push("-i", inputItem);
      if (modelCheck.value) cliArgs.push("-m", modelCheck.value);
      if (systemCheck.value) cliArgs.push("--system", systemCheck.value);
      if (mimeType) cliArgs.push("--mime-type", mimeType);
      if (bodyJson) cliArgs.push("--body", bodyJson);
      cliArgs.push("--", questionCheck.value);

      const res = await invokeGeminiCli(cliArgs, {
        env,
        execImpl,
        apiKey: auth.creds.apiKey,
        cwd: stagingDir,
        brokerCwd: cwd,
        timeoutMs: clampTimeoutMs(TIMEOUTS_MS.analyze, env),
        signal: callOpts?.signal,
      });
      if (!res.ok) return res.error;

      const d = res.data || {};
      const text = extractInteractionText(d);
      let parsedJson;
      if (useGenerate && text) {
        try {
          parsedJson = JSON.parse(text);
        } catch {
          // Leave parsedJson undefined if model text was not strictly JSON.
        }
      }

      return {
        status: "ok",
        command: useGenerate ? "generate" : "analyze",
        interactionId: d.id ?? null,
        interactionStatus: d.status ?? "completed",
        model: d.model ?? modelCheck.value ?? null,
        text,
        ...(parsedJson !== undefined ? { parsedJson } : {}),
        ...(d.usage ? { usage: d.usage } : {}),
      };
    });
  }

  async function transcribe(args = {}, callOpts = {}) {
    const disabledErr = checkDisabled();
    if (disabledErr) return disabledErr;
    const scopes = resolveScopePolicy(env);
    if (!scopes.transcribe) {
      return scopeDisabledError("transcribe", "gemini_transcribe", "GEMINI_TOOLS_SCOPES=transcribe", "transcribe", scopes.denialReasons.transcribe);
    }

    const inputCheck = await validateMediaInput(args.input, {
      allowYouTube: false,
      fieldName: "input",
      ...inputDeps,
    });
    if (!inputCheck.ok) return errorPayload(inputCheck.code || "VALIDATION_ERROR", inputCheck.error);

    let format = "md";
    if (args.format !== undefined && args.format !== null && args.format !== "") {
      if (typeof args.format !== "string" || !ALLOWED_TRANSCRIBE_FORMATS.includes(args.format.trim())) {
        return errorPayload("VALIDATION_ERROR", `format must be one of: ${ALLOWED_TRANSCRIBE_FORMATS.join(", ")}.`);
      }
      format = args.format.trim();
    }

    const modelCheck = validateModel(args.model);
    if (!modelCheck.ok) return errorPayload("VALIDATION_ERROR", modelCheck.error);

    let mimeType;
    if (args.mimeType !== undefined && args.mimeType !== null && args.mimeType !== "") {
      if (typeof args.mimeType !== "string" || !MIME_TYPE_RE.test(args.mimeType.trim())) {
        return errorPayload("VALIDATION_ERROR", "mimeType must be a valid MIME type (e.g. 'audio/mp3').");
      }
      mimeType = args.mimeType.trim();
    }

    if (args.noSpeakers !== undefined && typeof args.noSpeakers !== "boolean") {
      return errorPayload("VALIDATION_ERROR", "noSpeakers must be a boolean.");
    }
    if (args.noTimestamps !== undefined && typeof args.noTimestamps !== "boolean") {
      return errorPayload("VALIDATION_ERROR", "noTimestamps must be a boolean.");
    }

    const transcribeExt = format === "text" ? ".txt" : `.${format}`;
    const outTarget = await resolveSafeOutputTarget(
      {
        outputDir: args.outputDir,
        filename: args.filename,
        overwrite: args.overwrite ?? false,
        artifactKind: "transcript",
        defaultExtension: transcribeExt,
        normalizedExtensions: [transcribeExt],
      },
      env,
      outputDeps,
    );
    if (!outTarget.ok) return errorPayload(outTarget.code || "VALIDATION_ERROR", outTarget.error);

    return withStagedOutput(
      outTarget,
      args.overwrite ?? false,
      [{ kind: inputCheck.kind, value: inputCheck.value }],
      async ({ auth, stagingDir, stagedOutPath, stagedInputs, publish }) => {
        const cliArgs = [
          "transcribe",
          "--no-keyring",
          "--no-interactive",
          "--agent-mode",
          "-o",
          "json",
          "-i",
          stagedInputs[0],
          "--format",
          format,
          "--out",
          stagedOutPath,
        ];
      if (args.noSpeakers) cliArgs.push("--no-speakers");
      if (args.noTimestamps) cliArgs.push("--no-timestamps");
      if (modelCheck.value) cliArgs.push("-m", modelCheck.value);
      if (mimeType) cliArgs.push("--mime-type", mimeType);

      const res = await invokeGeminiCli(cliArgs, {
        env,
        execImpl,
        apiKey: auth.creds.apiKey,
        cwd: stagingDir,
        brokerCwd: cwd,
        timeoutMs: clampTimeoutMs(TIMEOUTS_MS.transcribe, env),
        signal: callOpts?.signal,
      });
      if (!res.ok) return res.error;
      if (callOpts?.signal?.aborted) {
        return errorPayload("CANCELLED", "gemini_transcribe cancelled before artifact publication.");
      }

      const d = res.data || {};
      const results = [];
      if (Array.isArray(d.results)) {
        for (const item of d.results) {
          const published = await publish(item?.path);
          if (!published.ok) return errorPayload(published.code || "CLI_ERROR", published.error);
          results.push({
            input: item?.input ?? null,
            path: published.finalPath,
            sizeBytes: item?.size_bytes ?? null,
            model: item?.model ?? d.model ?? null,
            mimeType: item?.mime_type ?? null,
          });
        }
      }

      return {
        status: "ok",
        model: d.model ?? modelCheck.value ?? null,
        format: d.format ?? format,
        results,
        outputRoot: outTarget.outputRoot,
      };
    });
  }

  async function tts(args = {}, callOpts = {}) {
    const disabledErr = checkDisabled();
    if (disabledErr) return disabledErr;
    const scopes = resolveScopePolicy(env);
    if (!scopes.tts) {
      return scopeDisabledError("tts", "gemini_tts", "GEMINI_TOOLS_ENABLE_MEDIA_AV=1", "tts", scopes.denialReasons.tts);
    }

    const textCheck = validateStringField(args.text, "text", { required: true, maxChars: MAX_TTS_CHARS });
    if (!textCheck.ok) return errorPayload("VALIDATION_ERROR", textCheck.error);

    const modelCheck = validateModel(args.model);
    if (!modelCheck.ok) return errorPayload("VALIDATION_ERROR", modelCheck.error);

    let voice;
    if (args.voice !== undefined && args.voice !== null && args.voice !== "") {
      if (typeof args.voice !== "string" || !VOICE_RE.test(args.voice.trim())) {
        return errorPayload("VALIDATION_ERROR", "voice must match /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.");
      }
      voice = args.voice.trim();
    }

    let multiSpeaker;
    if (args.multiSpeaker !== undefined && args.multiSpeaker !== null && args.multiSpeaker !== "") {
      if (typeof args.multiSpeaker !== "string" || !MULTI_SPEAKER_RE.test(args.multiSpeaker.trim())) {
        return errorPayload("VALIDATION_ERROR", 'multiSpeaker must be a Speaker=Voice pair list (e.g. "Alice=Kore,Bob=Puck").');
      }
      multiSpeaker = args.multiSpeaker.trim();
    }
    if (voice && multiSpeaker) {
      return errorPayload("VALIDATION_ERROR", "Specify either voice or multiSpeaker, not both.");
    }

    let language;
    if (args.language !== undefined && args.language !== null && args.language !== "") {
      if (typeof args.language !== "string" || !LANGUAGE_RE.test(args.language.trim())) {
        return errorPayload("VALIDATION_ERROR", "language must be a valid BCP-47 tag (e.g. 'en-US').");
      }
      language = args.language.trim();
    }

    const styleCheck = validateStringField(args.style, "style", { required: false, maxChars: MAX_STYLE_CHARS });
    if (!styleCheck.ok) return errorPayload("VALIDATION_ERROR", styleCheck.error);

    const outTarget = await resolveSafeOutputTarget(
      {
        outputDir: args.outputDir,
        filename: args.filename,
        overwrite: args.overwrite ?? false,
        artifactKind: "tts",
        defaultExtension: ".wav",
        normalizedExtensions: [".wav"],
      },
      env,
      outputDeps,
    );
    if (!outTarget.ok) return errorPayload(outTarget.code || "VALIDATION_ERROR", outTarget.error);

    return withStagedOutput(outTarget, args.overwrite ?? false, [], async ({ auth, stagingDir, stagedOutPath, publish }) => {
      const cliArgs = ["tts", "--no-keyring", "--no-interactive", "--agent-mode", "-o", "json"];
      if (modelCheck.value) cliArgs.push("-m", modelCheck.value);
      if (voice) cliArgs.push("-v", voice);
      if (multiSpeaker) cliArgs.push("--multi-speaker", multiSpeaker);
      if (language) cliArgs.push("--language", language);
      if (styleCheck.value) cliArgs.push("--style", styleCheck.value);
      cliArgs.push("--out", stagedOutPath);
      cliArgs.push("--", textCheck.value);

      const res = await invokeGeminiCli(cliArgs, {
        env,
        execImpl,
        apiKey: auth.creds.apiKey,
        cwd: stagingDir,
        brokerCwd: cwd,
        timeoutMs: clampTimeoutMs(TIMEOUTS_MS.tts, env),
        signal: callOpts?.signal,
      });
      if (!res.ok) return res.error;
      if (callOpts?.signal?.aborted) {
        return errorPayload("CANCELLED", "gemini_tts cancelled before artifact publication.");
      }

      const d = res.data || {};
      const published = await publish(d.path);
      if (!published.ok) return errorPayload(published.code || "CLI_ERROR", published.error);

      return {
        status: "ok",
        model: d.model ?? modelCheck.value ?? null,
        path: published.finalPath,
        mimeType: d.mime_type ?? null,
        sizeBytes: d.size_bytes ?? null,
        sampleRate: d.sample_rate ?? null,
        channels: d.channels ?? null,
        outputRoot: outTarget.outputRoot,
      };
    });
  }

  async function video(args = {}, callOpts = {}) {
    const disabledErr = checkDisabled();
    if (disabledErr) return disabledErr;
    const scopes = resolveScopePolicy(env);
    if (!scopes.video) {
      return scopeDisabledError("video", "gemini_video", "GEMINI_TOOLS_ENABLE_MEDIA_AV=1", "video", scopes.denialReasons.video);
    }

    const hasPrompt = args.prompt !== undefined && args.prompt !== null && String(args.prompt).trim() !== "";
    const hasResume = args.resumeId !== undefined && args.resumeId !== null && String(args.resumeId).trim() !== "";
    if (hasPrompt === hasResume) {
      return errorPayload("VALIDATION_ERROR", "Provide exactly one of prompt (to start an async video job) or resumeId (to resume/download an existing job).");
    }

    if (hasResume) {
      const resumeCheck = validateRunId(args.resumeId, "resumeId");
      if (!resumeCheck.ok) return errorPayload("VALIDATION_ERROR", resumeCheck.error);

      let pollTimeout;
      let pollTimeoutMs = null;
      if (args.pollTimeout !== undefined && args.pollTimeout !== null && args.pollTimeout !== "") {
        const parsedMs = parseGoDurationMs(args.pollTimeout);
        if (parsedMs === null) {
          return errorPayload("VALIDATION_ERROR", "pollTimeout must be a positive Go duration (e.g. '30s', '3m').");
        }
        if (parsedMs > TIMEOUTS_MS.videoPollMax) {
          return errorPayload("VALIDATION_ERROR", "pollTimeout must not exceed 15m.");
        }
        pollTimeout = args.pollTimeout.trim();
        pollTimeoutMs = parsedMs;
      }

      const outTarget = await resolveSafeOutputTarget(
        {
          outputDir: args.outputDir,
          filename: args.filename,
          overwrite: args.overwrite ?? false,
          artifactKind: "video",
          defaultExtension: ".mp4",
          normalizedExtensions: [".mp4"],
        },
        env,
        outputDeps,
      );
      if (!outTarget.ok) return errorPayload(outTarget.code || "VALIDATION_ERROR", outTarget.error);

      const rawTimeoutOverride = Number(env.GEMINI_TOOLS_TIMEOUT_MS);
      const videoOverrideMs =
        Number.isInteger(rawTimeoutOverride) && rawTimeoutOverride >= 1_000
          ? Math.min(rawTimeoutOverride, TIMEOUTS_MS.maxVideoResumeOverride)
          : 0;
      const effectiveResumeTimeoutMs =
        pollTimeoutMs !== null
          ? Math.min(
              Math.max(clampTimeoutMs(TIMEOUTS_MS.videoResumeFloor, env), pollTimeoutMs + TIMEOUTS_MS.videoPollGrace),
              TIMEOUTS_MS.videoPollMax + TIMEOUTS_MS.videoPollGrace,
            )
          : Math.max(TIMEOUTS_MS.videoResume, videoOverrideMs);

      return withStagedOutput(outTarget, args.overwrite ?? false, [], async ({ auth, stagingDir, stagedOutPath, publish }) => {
        const cliArgs = [
          "video",
          "--no-keyring",
          "--no-interactive",
          "--agent-mode",
          "-o",
          "json",
          "--resume",
          resumeCheck.value,
          "--out",
          stagedOutPath,
        ];
        if (pollTimeout) cliArgs.push("--poll-timeout", pollTimeout);

        const res = await invokeGeminiCli(cliArgs, {
          env,
          execImpl,
          apiKey: auth.creds.apiKey,
          cwd: stagingDir,
          brokerCwd: cwd,
          timeoutMs: effectiveResumeTimeoutMs,
          signal: callOpts?.signal,
        });
        if (!res.ok) return res.error;
        if (callOpts?.signal?.aborted) {
          return errorPayload("CANCELLED", "gemini_video cancelled before artifact publication.");
        }

        const d = res.data || {};
        const published = await publish(d.path);
        if (!published.ok) return errorPayload(published.code || "CLI_ERROR", published.error);

        return {
          status: "ok",
          mode: "resume",
          jobId: d.response_id ?? d.id ?? resumeCheck.value,
          kind: d.kind ?? "video",
          path: published.finalPath,
          sizeBytes: d.size_bytes ?? null,
          mimeType: d.mime_type ?? null,
          interactionStatus: d.status ?? "completed",
          outputRoot: outTarget.outputRoot,
        };
      });
    }

    const promptCheck = validateStringField(args.prompt, "prompt", { required: true, maxChars: MAX_PROMPT_CHARS });
    if (!promptCheck.ok) return errorPayload("VALIDATION_ERROR", promptCheck.error);

    const inputsCheck = await validateInputList(args.inputPaths, {
      required: false,
      allowYouTube: true,
      fieldName: "inputPaths",
      ...inputDeps,
    });
    if (!inputsCheck.ok) return errorPayload(inputsCheck.code || "VALIDATION_ERROR", inputsCheck.error);

    const modelCheck = validateModel(args.model);
    if (!modelCheck.ok) return errorPayload("VALIDATION_ERROR", modelCheck.error);
    const model = modelCheck.value || DEFAULT_VIDEO_MODEL;

    let aspectRatio;
    if (args.aspectRatio !== undefined && args.aspectRatio !== null && args.aspectRatio !== "") {
      if (typeof args.aspectRatio !== "string" || !ASPECT_RATIO_RE.test(args.aspectRatio.trim())) {
        return errorPayload("VALIDATION_ERROR", "aspectRatio must match /^\\d{1,2}:\\d{1,2}$/ (e.g. '16:9', '9:16').");
      }
      aspectRatio = args.aspectRatio.trim();
    }

    let resolution;
    if (args.resolution !== undefined && args.resolution !== null && args.resolution !== "") {
      if (typeof args.resolution !== "string" || !ALLOWED_VIDEO_RESOLUTIONS.includes(args.resolution.trim())) {
        return errorPayload("VALIDATION_ERROR", `resolution must be one of: ${ALLOWED_VIDEO_RESOLUTIONS.join(", ")}.`);
      }
      resolution = args.resolution.trim();
      if (resolution === "4k" && !scopes.video4k) {
        return scopeDisabledError("video_4k", "gemini_video", "GEMINI_TOOLS_ALLOW_4K_VIDEO=1", "video_4k", scopes.denialReasons.video4k);
      }
    }

    let previousInteractionId;
    if (args.previousInteractionId !== undefined && args.previousInteractionId !== null && args.previousInteractionId !== "") {
      const idCheck = validateRunId(args.previousInteractionId, "previousInteractionId");
      if (!idCheck.ok) return errorPayload("VALIDATION_ERROR", idCheck.error);
      previousInteractionId = idCheck.value;
    }

    return withIsolatedInvocation(inputsCheck.items, async ({ auth, stagingDir, stagedInputs }) => {
      const cliArgs = ["video", "--async", "--no-keyring", "--no-interactive", "--agent-mode", "-o", "json", "-m", model];
      for (const inputPath of stagedInputs) cliArgs.push("-i", inputPath);
      if (aspectRatio) cliArgs.push("--aspect-ratio", aspectRatio);
      if (resolution) cliArgs.push("--resolution", resolution);
      if (previousInteractionId) cliArgs.push("--previous-interaction-id", previousInteractionId);
      cliArgs.push("--", promptCheck.value);

      const res = await invokeGeminiCli(cliArgs, {
        env,
        execImpl,
        apiKey: auth.creds.apiKey,
        cwd: stagingDir,
        brokerCwd: cwd,
        timeoutMs: clampTimeoutMs(TIMEOUTS_MS.videoAsync, env),
        signal: callOpts?.signal,
      });
      if (!res.ok) return res.error;

      const d = res.data || {};
      return {
        status: "ok",
        mode: "async",
        jobId: d.id ?? d.response_id ?? null,
        model,
        interactionStatus: d.status ?? "queued",
      };
    });
  }

  async function researchStart(args = {}, callOpts = {}) {
    const disabledErr = checkDisabled();
    if (disabledErr) return disabledErr;
    const scopes = resolveScopePolicy(env);
    if (!scopes.research) {
      return scopeDisabledError("research", "gemini_research_start", "GEMINI_TOOLS_SCOPES=research", "research", scopes.denialReasons.research);
    }

    const promptCheck = validateStringField(args.prompt, "prompt", { required: true, maxChars: MAX_PROMPT_CHARS });
    if (!promptCheck.ok) return errorPayload("VALIDATION_ERROR", promptCheck.error);

    let agent = DEFAULT_RESEARCH_AGENT;
    if (args.agent !== undefined && args.agent !== null && args.agent !== "") {
      if (typeof args.agent !== "string" || !ALLOWED_RESEARCH_AGENTS.includes(args.agent.trim())) {
        return errorPayload("VALIDATION_ERROR", `agent must be one of: ${ALLOWED_RESEARCH_AGENTS.join(", ")}.`);
      }
      agent = args.agent.trim();
    }

    if (agent === MAX_RESEARCH_AGENT && !scopes.deepResearchMax) {
      return scopeDisabledError(
        "deep_research_max",
        "gemini_research_start",
        "GEMINI_TOOLS_ENABLE_DEEP_RESEARCH_MAX=1",
        "deep_research_max",
        scopes.denialReasons.deepResearchMax,
      );
    }

    const inputsCheck = await validateInputList(args.inputPaths, {
      required: false,
      allowYouTube: true,
      fieldName: "inputPaths",
      ...inputDeps,
    });
    if (!inputsCheck.ok) return errorPayload(inputsCheck.code || "VALIDATION_ERROR", inputsCheck.error);

    let previousInteractionId;
    if (args.previousInteractionId !== undefined && args.previousInteractionId !== null && args.previousInteractionId !== "") {
      const idCheck = validateRunId(args.previousInteractionId, "previousInteractionId");
      if (!idCheck.ok) return errorPayload("VALIDATION_ERROR", idCheck.error);
      previousInteractionId = idCheck.value;
    }

    return withIsolatedInvocation(inputsCheck.items, async ({ auth, stagingDir, stagedInputs }) => {
      const cliArgs = [
        "agent",
        "run",
        "--agent",
        agent,
        "--background",
        "--no-keyring",
        "--no-interactive",
        "--agent-mode",
        "-o",
        "json",
      ];
      for (const inputPath of stagedInputs) cliArgs.push("-i", inputPath);
      if (previousInteractionId) cliArgs.push("--previous-interaction-id", previousInteractionId);
      cliArgs.push("--", promptCheck.value);

      const res = await invokeGeminiCli(cliArgs, {
        env,
        execImpl,
        apiKey: auth.creds.apiKey,
        cwd: stagingDir,
        brokerCwd: cwd,
        timeoutMs: clampTimeoutMs(TIMEOUTS_MS.researchStart, env),
        signal: callOpts?.signal,
      });
      if (!res.ok) return res.error;

      const d = res.data || {};
      return {
        status: "ok",
        runId: d.id ?? null,
        agent,
        interactionStatus: d.status ?? "queued",
        ...(d.usage ? { usage: d.usage } : {}),
      };
    });
  }

  async function researchStatus(args = {}, callOpts = {}) {
    const disabledErr = checkDisabled();
    if (disabledErr) return disabledErr;
    const scopes = resolveScopePolicy(env);
    if (!scopes.research) {
      return scopeDisabledError("research", "gemini_research_status", "GEMINI_TOOLS_SCOPES=research", "research", scopes.denialReasons.research);
    }

    const idCheck = validateRunId(args.runId, "runId");
    if (!idCheck.ok) return errorPayload("VALIDATION_ERROR", idCheck.error);

    if (args.includeInput !== undefined && typeof args.includeInput !== "boolean") {
      return errorPayload("VALIDATION_ERROR", "includeInput must be a boolean.");
    }

    return withIsolatedInvocation([], async ({ auth, stagingDir }) => {
      const cliArgs = [
        "agent",
        "status",
        "--id",
        idCheck.value,
        "--no-keyring",
        "--no-interactive",
        "--agent-mode",
        "-o",
        "json",
      ];
      if (args.includeInput) cliArgs.push("--include-input");

      const res = await invokeGeminiCli(cliArgs, {
        env,
        execImpl,
        apiKey: auth.creds.apiKey,
        cwd: stagingDir,
        brokerCwd: cwd,
        timeoutMs: clampTimeoutMs(TIMEOUTS_MS.researchStatus, env),
        allowNonZeroJsonStatuses: NON_COMPLETED_TERMINAL_STATES,
        signal: callOpts?.signal,
      });
      if (!res.ok) return res.error;

      const d = res.data || {};
      const interactionStatus = typeof d.status === "string" ? d.status : "unknown";
      const text = extractInteractionText(d);
      const upstreamErrors = Array.isArray(d.errors) && d.errors.length > 0 ? d.errors : undefined;
      const failureDetails =
        d.error ??
        d.failure ??
        d.status_details ??
        d.reason ??
        summarizeInteractionErrors(upstreamErrors);
      return {
        status: "ok",
        runId: d.id ?? idCheck.value,
        interactionStatus,
        terminal: TERMINAL_INTERACTION_STATES.has(interactionStatus),
        completed: interactionStatus === "completed",
        text,
        ...(args.includeInput === true && d.input !== undefined ? { input: d.input } : {}),
        ...(d.usage ? { usage: d.usage } : {}),
        ...(upstreamErrors !== undefined ? { errors: upstreamErrors } : {}),
        ...(failureDetails !== undefined ? { error: failureDetails } : {}),
      };
    });
  }

  return {
    readiness,
    image,
    analyze,
    transcribe,
    tts,
    video,
    researchStart,
    researchStatus,
  };
}
