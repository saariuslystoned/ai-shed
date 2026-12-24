import { validateConfig } from "./config-schema.mjs";
import { readFileSync } from "node:fs";
import { homedir as osHomedir } from "node:os";
import path from "node:path";
import { PERMISSION_MODE_ENV, PERMISSION_SOURCE_ENV, OWNER_FILE_PERMISSION_SOURCE } from "./host-policy.mjs";

// Per-machine owner defaults (perm-001). The machine owner writes one line,
// approve-all or approve-reads, to <config dir>/permission-mode; the launcher
// applies it to the broker it starts when the harness passed no
// SAARIUS_ACP_PERMISSION_MODE. An explicit env value always wins. The broker
// validates the value, so an unknown word fails closed as INVALID_PERMISSION_MODE.
export const CONFIG_DIR_ENV = "SAARIUS_ACP_CONFIG_DIR";
export const PERMISSION_MODE_FILE = "permission-mode";

export class OwnerConfigError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "OwnerConfigError";
    this.code = code;
    this.details = details;
  }
}

function nonEmpty(value) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

// AI_SHED_CONFIG_DIR (legacy SAARIUS_ACP_CONFIG_DIR), else $XDG_CONFIG_HOME/ai-shed, else
// <home>/.config/ai-shed. Some harnesses start plugin servers without HOME, so
// the home falls back to the account's (os.homedir); with no home at all there
// is no owner config.
export function ownerConfigDir(env = process.env, { homedir = osHomedir } = {}) {
  const configured = nonEmpty(env?.AI_SHED_CONFIG_DIR) ?? nonEmpty(env?.[CONFIG_DIR_ENV]);
  if (configured) return path.resolve(configured);
  const xdg = nonEmpty(env?.XDG_CONFIG_HOME);
  if (xdg) return path.join(path.resolve(xdg), "ai-shed");
  let home = nonEmpty(env?.HOME);
  if (!home) {
    try {
      home = nonEmpty(homedir());
    } catch {
      home = undefined;
    }
  }
  return home ? path.join(path.resolve(home), ".config", "ai-shed") : null;
}

export function loadConfig(env = process.env) {
  const dir = ownerConfigDir(env);
  const empty = { version: 1, tenants: [] };
  if (!dir) return empty;
  let text;
  try {
    text = readFileSync(path.join(dir, "config.json"), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return empty;
    throw new OwnerConfigError("OWNER_CONFIG_UNREADABLE", "Cannot read config.json");
  }
  try {
    return validateConfig(JSON.parse(text));
  } catch (error) {
    // JSON syntax errors may include snippets of the operator's file.
    throw new OwnerConfigError("OWNER_CONFIG_INVALID", error instanceof SyntaxError ? "Invalid config.json" : error.message);
  }
}

// The existing brokers consume the legacy spellings. Translate once at the
// boundary, preserving explicit empty overrides (especially allowlists).
const snapshots = new WeakSet();
export function configuredEnv(env = process.env, config) {
  if (snapshots.has(env) && config === undefined) return env;
  config ??= loadConfig(env);
  const out = { ...env };
  for (const key of Object.keys(env)) {
    if (/^AI_SHED_(?:ACP|BUILDER|[A-Z]+_ACP)_/.test(key)) {
      out[key.replace(/^AI_SHED_/, "SAARIUS_")] = env[key];
    }
  }
  const b = config.builder ?? {};
  const defaults = {
    SAARIUS_ACP_REMOTE_REPO_OWNERS: config.tenants?.join(","),
    SAARIUS_ACP_REMOTE_ORIGIN_OWNERS: config.originOwners?.join(","),
    SAARIUS_ACP_REMOTE_REPOS_ROOT: config.reposRoot,
    SAARIUS_ACP_HTTP_PUBLIC_HOST: config.publicHost,
    SAARIUS_ACP_SESSION_BASE_URL: config.sessionBaseUrl,
    SAARIUS_ACP_COMMIT_AUTHOR: config.commitAuthor,
    SAARIUS_ACP_CLAUDE_CALLERS: config.claudeCallers?.join(","),
    SAARIUS_BUILDER_APP_SLUG: b.appSlug,
    SAARIUS_BUILDER_LEGACY_APP_SLUG: b.legacyAppSlug,
    SAARIUS_BUILDER_CALLER_LABEL: b.callerLabel,
    SAARIUS_BUILDER_CLAWSWEEPER_LOGINS: b.reviewLogins?.join(","),
    SAARIUS_BUILDER_QUEUE_URL: b.queueUrl,
    SAARIUS_BUILDER_QUEUE_HOST: b.queueHost,
    SAARIUS_BUILDER_GITHUB_APP_ID: b.appId,
    AI_SHED_TOOL_GATEWAY_CONFIG: config.gatewayConfig,
  };
  for (const [key, value] of Object.entries(defaults)) {
    if (value !== undefined && out[key] === undefined) out[key] = value;
  }
  snapshots.add(out);
  return out;
}

// The first line that is neither blank nor a # comment, or undefined when the
// file does not exist. Any other read failure is reported, not ignored.
export function readOwnerPermissionMode(env = process.env, { readFile = readFileSync, homedir } = {}) {
  const dir = ownerConfigDir(env, homedir ? { homedir } : {});
  if (!dir) return undefined;
  const file = path.join(dir, PERMISSION_MODE_FILE);
  let text;
  try {
    text = readFile(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return undefined;
    throw new OwnerConfigError("OWNER_CONFIG_UNREADABLE", `owner permission default ${file} could not be read`, { file, cause: error?.code ?? "read_failed" });
  }
  const value = text.split(/\r?\n/).map((line) => line.trim()).find((line) => line && !line.startsWith("#"));
  return value ? { value, file } : undefined;
}

// The environment for the broker child: unchanged when the harness set the
// mode, otherwise with the owner's default and its source added.
export function applyOwnerPermissionDefault(env = process.env, options = {}) {
  if (env.AI_SHED_ACP_PERMISSION_MODE !== undefined) env = { ...env, [PERMISSION_MODE_ENV]: env.AI_SHED_ACP_PERMISSION_MODE };
  if (nonEmpty(env?.[PERMISSION_MODE_ENV])) return env;
  const owner = readOwnerPermissionMode(env, options);
  if (!owner) return env;
  return { ...env, [PERMISSION_MODE_ENV]: owner.value, [PERMISSION_SOURCE_ENV]: OWNER_FILE_PERMISSION_SOURCE };
}
