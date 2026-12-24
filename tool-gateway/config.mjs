import { configuredEnv } from "../acp-runtime/owner-config.mjs";
import { toolEnv } from "../acp-runtime/tool-env.mjs";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_TIMEOUT_MS = 30_000;
export const MAX_TIMEOUT_MS = 300_000;
export const MIN_TIMEOUT_MS = 250;
export const MAX_EAGER_TOOLS = 5;
export const DEFAULT_DEBUG_BUFFER_SIZE = 100;
export const DEFAULT_PROFILE_ID = "readonly";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export class GatewayError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "GatewayError";
    this.code = code;
    this.details = details;
  }
}

export function resolveReposRoot(env = process.env) {
  const configured = typeof env?.AI_SHED_REPOS_ROOT === "string" ? env.AI_SHED_REPOS_ROOT.trim() : "";
  if (configured) return path.resolve(configured);
  return path.join(os.homedir(), "Developer", "repos");
}

export function isLoopbackHostname(hostname) {
  return LOOPBACK_HOSTS.has(String(hostname ?? "").toLowerCase());
}

export function sanitizeUrlForDisplay(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl ?? ""));
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return "[invalid-url]";
  }
}

export function validateBackendUrl(rawUrl, { allowInsecureHttp = false } = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl ?? ""));
  } catch {
    throw new GatewayError("INVALID_CONFIG", `Invalid backend URL: ${rawUrl}`);
  }
  if (parsed.protocol === "https:") return parsed.toString();
  if (parsed.protocol === "http:" && (isLoopbackHostname(parsed.hostname) || allowInsecureHttp)) {
    return parsed.toString();
  }
  throw new GatewayError(
    "INSECURE_URL_REFUSED",
    `Backend URL must use https:// or loopback http:// (got ${parsed.protocol}//${parsed.hostname})`,
  );
}

function parseCommandSpec(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("[")) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new GatewayError("INVALID_CONFIG", "Command JSON array is malformed");
    }
    if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((part) => typeof part === "string" && part.length > 0)) {
      throw new GatewayError("INVALID_CONFIG", "Command JSON array must be non-empty strings");
    }
    return { command: parsed[0], args: parsed.slice(1) };
  }
  const parts = trimmed.split(/\s+/).filter(Boolean);
  return { command: parts[0], args: parts.slice(1) };
}

function externalBackend({
  id,
  description,
  urlEnv,
  cmdEnv,
  authEnv,
  readOnlyTools = [],
  mutatingTools = [],
  timeoutMs = DEFAULT_TIMEOUT_MS,
  env = process.env,
}) {
  const rawUrl = String(env?.[urlEnv] ?? "").trim();
  const rawCmd = String(env?.[cmdEnv] ?? "").trim();
  if (rawUrl) {
    return {
      id,
      description,
      transport: "http",
      url: validateBackendUrl(rawUrl),
      authEnv,
      enabled: true,
      readOnlyTools,
      mutatingTools,
      timeoutMs,
      source: `env:${urlEnv}`,
    };
  }
  if (rawCmd) {
    const parsed = parseCommandSpec(rawCmd);
    return {
      id,
      description,
      transport: "stdio",
      command: parsed.command,
      args: parsed.args,
      passEnv: authEnv ? [authEnv] : [],
      enabled: true,
      readOnlyTools,
      mutatingTools,
      timeoutMs,
      source: `env:${cmdEnv}`,
    };
  }
  return {
    id,
    description,
    transport: "http",
    url: null,
    authEnv,
    enabled: false,
    disabledReason: `Unconfigured (set ${urlEnv} or ${cmdEnv})`,
    readOnlyTools,
    mutatingTools,
    timeoutMs,
    source: "builtin-template",
  };
}

export function buildDefaultBackends({ env = process.env, pluginRoot = PLUGIN_ROOT } = {}) {
  const nodeExec = process.execPath;
  return {
    "decision-switch": {
      id: "decision-switch",
      description: "Decision switch evaluator (Jev/local Kev, OpenAI Decisions, Cloudflare Clef)",
      transport: "stdio",
      command: nodeExec,
      args: [path.join(pluginRoot, "decision-switch", "server.mjs")],
      cwd: pluginRoot,
      passEnv: [
        "DECISION_DISABLED",
        "DECISION_PROVIDER",
        "DECISION_TIMEOUT_MS",
        "JEV_DISABLED",
        "JEV_KEYCHAIN_SERVICE",
        "JEV_MODEL",
        "JEV_TIMEOUT_MS",
        "TYPESAFE_API_KEY",
        "TYPESAFE_BASE_URL",
        "OPENAI_API_KEY",
        "OPENAI_DECISION_MODEL",
        "CLOUDFLARE_ACCOUNT_ID",
        "CLOUDFLARE_API_TOKEN",
        "CLOUDFLARE_AUTH_TOKEN",
      ],
      readOnlyTools: ["decision_status", "jev_status", "decision_evaluate"],
      enabled: true,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      source: "ai-shed",
    },
    "stitch-mcp": {
      id: "stitch-mcp",
      description: "Google Stitch MCP bridge and screen upload/download tools",
      transport: "stdio",
      command: nodeExec,
      args: [path.join(pluginRoot, "stitch-mcp", "server.mjs")],
      cwd: pluginRoot,
      passEnv: ["AI_SHED_CONFIG_DIR", "SAARIUS_ACP_CONFIG_DIR", "STITCH_DISABLED", "STITCH_API_KEY", "STITCH_BASE_URL", "STITCH_KEYCHAIN_SERVICE", "STITCH_TIMEOUT_MS"],
      readOnlyTools: ["stitch_status", "get_project", "list_projects", "list_screens", "get_screen", "list_design_systems"],
      mutatingTools: ["stitch_upload_file", "stitch_download_screen", "create_project", "update_project", "delete_project"],
      enabled: true,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      source: "ai-shed",
    },
    "notebooklm-mcp": {
      id: "notebooklm-mcp",
      description: "Read-gated Google NotebookLM MCP server",
      transport: "stdio",
      command: nodeExec,
      args: [path.join(pluginRoot, "notebooklm-mcp", "server.mjs")],
      cwd: pluginRoot,
      passEnv: [
        "AI_SHED_NOTEBOOKLM_DISABLED",
        "AI_SHED_NOTEBOOKLM_ENABLE_ASK",
        "AI_SHED_NOTEBOOKLM_ALLOWED_IDS",
        "AI_SHED_NOTEBOOKLM_BASE_URL",
        "AI_SHED_NOTEBOOKLM_PROFILE",
        "AI_SHED_NOTEBOOKLM_STORAGE_STATE",
        "AI_SHED_NOTEBOOKLM_TIMEOUT_MS",
      ],
      readOnlyTools: [
        "notebooklm_status",
        "notebook_list",
        "notebook_get",
        "source_list",
        "source_read",
        "notebook_search_passages",
        "quota_status",
        "notebook_ask",
      ],
      enabled: true,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      source: "ai-shed",
    },
    "gemini-tools": {
      id: "gemini-tools",
      description: "Zero-key-exposure Gemini CLI multimodal and Deep Research MCP server",
      transport: "stdio",
      command: nodeExec,
      args: [path.join(pluginRoot, "gemini-tools", "server.mjs")],
      cwd: pluginRoot,
      passEnv: [
        "GEMINI_TOOLS_DISABLED",
        "GEMINI_TOOLS_DISABLED_SCOPES",
        "GEMINI_TOOLS_SCOPES",
        "GEMINI_TOOLS_ALLOW_4K_IMAGE",
        "GEMINI_TOOLS_ALLOW_4K_VIDEO",
        "GEMINI_TOOLS_ENABLE_MEDIA_AV",
        "GEMINI_TOOLS_ENABLE_DEEP_RESEARCH_MAX",
        "GEMINI_API_KEY",
        "GEMINI_TOOLS_API_KEY_FILE",
        "GEMINI_TOOLS_KEYCHAIN_SERVICE",
        "GEMINI_TOOLS_KEYCHAIN_ACCOUNT",
        "GEMINI_API_BIN",
        "GEMINI_TOOLS_OUTPUT_DIR",
        "GEMINI_TOOLS_ALLOWED_INPUT_DIRS",
        "GEMINI_TOOLS_MAX_INPUT_BYTES",
        "GEMINI_TOOLS_TIMEOUT_MS",
        "SHED_ENV_FILE",
        "SAARIUS_SHED_ENV_FILE",
        "DOTENV_CONFIG_PATH",
        "ENV_FILE",
      ],
      enabled: true,
      timeoutMs: 120_000,
      source: "ai-shed",
    },
    "gcp-cloudshell-acp": {
      id: "gcp-cloudshell-acp",
      description: "Google Cloud Shell Antigravity ACP bridge",
      transport: "stdio",
      command: nodeExec,
      args: [path.join(pluginRoot, "gcp-cloudshell-acp", "server.mjs")],
      cwd: pluginRoot,
      passEnv: [
        "AI_SHED_CONFIG_DIR", "SAARIUS_ACP_CONFIG_DIR",
        "SAARIUS_ACP_PERMISSION_MODE",
        "SAARIUS_ACP_TIMEOUT_MS",
        "GCP_CLOUDSHELL_ALLOWED_PROJECTS",
        "GCP_CLOUDSHELL_PROJECT",
        "GCLOUD_EXECUTABLE",
      ],
      readOnlyTools: ["gcp_cloudshell_acp_readiness", "gcp_cloudshell_acp_status", "gcp_cloudshell_acp_result", "gcp_cloudshell_plan"],
      enabled: true,
      timeoutMs: 60_000,
      source: "ai-shed",
    },
    "cursor-acp": {
      id: "cursor-acp",
      description: "Cursor ACP delegation broker",
      transport: "stdio",
      command: nodeExec,
      args: [path.join(pluginRoot, "acp-runtime", "launcher.mjs"), "cursor-acp"],
      cwd: pluginRoot,
      passEnv: ["AI_SHED_CONFIG_DIR", "SAARIUS_ACP_CONFIG_DIR", "SAARIUS_ACP_PERMISSION_MODE", "SAARIUS_ACP_TIMEOUT_MS", "SAARIUS_ACP_HOP_ARGV", "CURSOR_AGENT_EXECUTABLE"],
      readOnlyTools: ["cursor_acp_readiness", "cursor_acp_status", "cursor_acp_result"],
      enabled: true,
      timeoutMs: 60_000,
      source: "ai-shed",
    },
    "antigravity-acp": {
      id: "antigravity-acp",
      description: "Antigravity ACP delegation broker",
      transport: "stdio",
      command: nodeExec,
      args: [path.join(pluginRoot, "acp-runtime", "launcher.mjs"), "antigravity-acp"],
      cwd: pluginRoot,
      passEnv: ["AI_SHED_CONFIG_DIR", "SAARIUS_ACP_CONFIG_DIR", "SAARIUS_ACP_PERMISSION_MODE", "SAARIUS_ACP_TIMEOUT_MS", "SAARIUS_ACP_HOP_ARGV"],
      readOnlyTools: ["antigravity_acp_readiness", "antigravity_acp_status", "antigravity_acp_result"],
      enabled: true,
      timeoutMs: 60_000,
      source: "ai-shed",
    },
    "grok-acp": {
      id: "grok-acp",
      description: "Grok CLI ACP delegation broker",
      transport: "stdio",
      command: nodeExec,
      args: [path.join(pluginRoot, "acp-runtime", "launcher.mjs"), "grok-acp"],
      cwd: pluginRoot,
      passEnv: ["AI_SHED_CONFIG_DIR", "SAARIUS_ACP_CONFIG_DIR", "SAARIUS_ACP_PERMISSION_MODE", "SAARIUS_ACP_TIMEOUT_MS", "SAARIUS_ACP_HOP_ARGV", "GROK_EXECUTABLE"],
      readOnlyTools: ["grok_acp_readiness", "grok_acp_status", "grok_acp_result"],
      enabled: true,
      timeoutMs: 60_000,
      source: "ai-shed",
    },
    "muse-acp": {
      id: "muse-acp",
      description: "Muse ACP delegation broker",
      transport: "stdio",
      command: nodeExec,
      args: [path.join(pluginRoot, "acp-runtime", "launcher.mjs"), "muse-acp"],
      cwd: pluginRoot,
      passEnv: ["AI_SHED_CONFIG_DIR", "SAARIUS_ACP_CONFIG_DIR", "SAARIUS_ACP_PERMISSION_MODE", "SAARIUS_ACP_TIMEOUT_MS", "SAARIUS_ACP_HOP_ARGV"],
      readOnlyTools: ["muse_acp_readiness", "muse_acp_status", "muse_acp_result"],
      enabled: true,
      timeoutMs: 60_000,
      source: "ai-shed",
    },
    "okf-recall": externalBackend({
      id: "okf-recall",
      description: "Local OKF knowledge & recall search backend",
      urlEnv: "AI_SHED_OKF_MCP_URL",
      cmdEnv: "AI_SHED_OKF_MCP_CMD",
      authEnv: "AI_SHED_OKF_MCP_TOKEN",
      readOnlyTools: ["okf_search", "okf_read", "okf_list", "recall_search", "recall_get", "knowledge_search"],
      env,
    }),
    "ai-shed-memory": externalBackend({
      id: "ai-shed-memory",
      description: "Local memory & conversation archive backend",
      urlEnv: "AI_SHED_MEMORY_MCP_URL",
      cmdEnv: "AI_SHED_MEMORY_MCP_CMD",
      authEnv: "AI_SHED_MEMORY_MCP_TOKEN",
      readOnlyTools: ["memory_search", "memory_get", "memory_list", "conversation_search"],
      env,
    }),
    "api-oracle": externalBackend({
      id: "api-oracle",
      description: "Local API Oracle backend",
      urlEnv: "AI_SHED_API_ORACLE_MCP_URL",
      cmdEnv: "AI_SHED_API_ORACLE_MCP_CMD",
      authEnv: "AI_SHED_API_ORACLE_MCP_TOKEN",
      readOnlyTools: ["oracle_status", "oracle_lessons", "oracle_brief", "oracle_search"],
      env,
    }),
    unifi: externalBackend({
      id: "unifi",
      description: "Local UniFi network telemetry & control backend",
      urlEnv: "AI_SHED_UNIFI_MCP_URL",
      cmdEnv: "AI_SHED_UNIFI_MCP_CMD",
      authEnv: "AI_SHED_UNIFI_MCP_TOKEN",
      readOnlyTools: ["unifi_health", "unifi_devices", "unifi_clients", "unifi_routes", "unifi_dns_list"],
      env,
    }),
    "docs-guide": externalBackend({
      id: "docs-guide",
      description: "Read-only documentation expert backend",
      urlEnv: "AI_SHED_DOCS_GUIDE_MCP_URL",
      cmdEnv: "AI_SHED_DOCS_GUIDE_MCP_CMD",
      authEnv: "AI_SHED_DOCS_GUIDE_MCP_TOKEN",
      readOnlyTools: ["docs_guide_ask", "docs_guide_search"],
      env,
    }),
  };
}

// Generic profiles; replace or remove individual entries in the owner overlay.
export function buildDefaultProfiles() {
  return {
    readonly: {
      id: "readonly",
      schema: "ai-shed.agent-profile.v1",
      description: "Fail-closed read-only operator/research profile",
      mutatesRepos: false,
      readOnly: true,
      denyMutations: true,
      allowedBackends: [
        "decision-switch",
        "notebooklm-mcp",
        "okf-recall",
        "ai-shed-memory",
        "api-oracle",
        "docs-guide",
        "unifi",
      ],
      allowTools: ["*"],
      denyTools: [],
      eagerTools: [],
    },
    "docs-guide": {
      id: "docs-guide",
      schema: "ai-shed.agent-profile.v1",
      description: "Read-only documentation expert (mutates_repos: false)",
      mutatesRepos: false,
      readOnly: true,
      denyMutations: true,
      allowedBackends: ["docs-guide", "okf-recall", "notebooklm-mcp"],
      allowTools: ["*"],
      denyTools: [],
      eagerTools: [],
    },
    developer: {
      id: "developer",
      schema: "ai-shed.agent-profile.v1",
      description: "Development worker profile",
      mutatesRepos: true,
      readOnly: false,
      denyMutations: false,
      allowedBackends: [
        "okf-recall",
        "api-oracle",
        "decision-switch",
        "stitch-mcp",
        "notebooklm-mcp",
        "gemini-tools",
        "docs-guide",
      ],
      allowTools: ["*"],
      denyTools: [],
      eagerTools: [],
    },
    operator: {
      id: "operator",
      schema: "ai-shed.agent-profile.v1",
      description: "Operator multi-device coding coworker profile",
      mutatesRepos: true,
      readOnly: false,
      denyMutations: false,
      allowedBackends: [
        "okf-recall",
        "ai-shed-memory",
        "api-oracle",
        "decision-switch",
        "stitch-mcp",
        "notebooklm-mcp",
        "gemini-tools",
        "gcp-cloudshell-acp",
        "unifi",
        "docs-guide",
        "cursor-acp",
        "antigravity-acp",
        "grok-acp",
        "muse-acp",
      ],
      allowTools: ["*"],
      denyTools: [],
      eagerTools: [],
    },
  };
}

function normalizePatternList(raw, fieldName) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string" && item.trim().length > 0)) {
    throw new GatewayError("INVALID_CONFIG", `${fieldName} must be an array of non-empty strings`);
  }
  return raw.map((item) => item.trim());
}

function normalizeEagerTools(raw) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new GatewayError("INVALID_CONFIG", "eagerTools must be an array");
  }
  if (raw.length > MAX_EAGER_TOOLS) {
    throw new GatewayError("INVALID_CONFIG", `eagerTools exceeds cap (${MAX_EAGER_TOOLS})`);
  }
  return raw.map((item) => {
    if (typeof item === "string") {
      const idx = item.indexOf(":");
      if (idx <= 0 || idx === item.length - 1) {
        throw new GatewayError("INVALID_CONFIG", `eagerTools string entry must be "<backend>:<tool>" (got "${item}")`);
      }
      return { backend: item.slice(0, idx).trim(), tool: item.slice(idx + 1).trim() };
    }
    if (item && typeof item === "object" && typeof item.backend === "string" && typeof item.tool === "string") {
      return {
        backend: item.backend.trim(),
        tool: item.tool.trim(),
        alias: typeof item.alias === "string" && item.alias.trim() ? item.alias.trim() : undefined,
      };
    }
    throw new GatewayError("INVALID_CONFIG", "eagerTools entries must be '<backend>:<tool>' or { backend, tool }");
  });
}

function assertOptionalBoolean(value, fieldName) {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new GatewayError("INVALID_CONFIG", `${fieldName} must be a boolean`);
  }
  return value;
}

function normalizeProfile(id, raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new GatewayError("INVALID_CONFIG", `Profile "${id}" must be an object`);
  }
  const camelMutates = assertOptionalBoolean(raw.mutatesRepos, `profiles.${id}.mutatesRepos`);
  const snakeMutates = assertOptionalBoolean(raw.mutates_repos, `profiles.${id}.mutates_repos`);
  if (camelMutates !== undefined && snakeMutates !== undefined && camelMutates !== snakeMutates) {
    throw new GatewayError("INVALID_CONFIG", `Profile "${id}" has conflicting mutatesRepos and mutates_repos values`);
  }
  const mutatesRepos = camelMutates !== undefined ? camelMutates : snakeMutates;

  const explicitReadOnly = assertOptionalBoolean(raw.readOnly, `profiles.${id}.readOnly`);
  const explicitDenyMutations = assertOptionalBoolean(raw.denyMutations, `profiles.${id}.denyMutations`);
  if (explicitReadOnly !== undefined && explicitDenyMutations !== undefined && explicitReadOnly !== explicitDenyMutations) {
    throw new GatewayError("INVALID_CONFIG", `Profile "${id}" has conflicting readOnly and denyMutations values`);
  }
  if (mutatesRepos === false && (explicitReadOnly === false || explicitDenyMutations === false)) {
    throw new GatewayError("INVALID_CONFIG", `Profile "${id}" conflicts between mutates_repos=false and writable readOnly/denyMutations flags`);
  }

  const readOnly = explicitReadOnly ?? explicitDenyMutations ?? (mutatesRepos === false);
  const denyMutations = explicitDenyMutations ?? readOnly;

  const allowedBackends = normalizePatternList(raw.allowedBackends ?? raw.allowed_backends ?? [], `profiles.${id}.allowedBackends`);
  if (!allowedBackends) {
    throw new GatewayError("INVALID_CONFIG", `profiles.${id}.allowedBackends must be an array`);
  }

  return {
    id,
    schema: typeof raw.schema === "string" ? raw.schema : "ai-shed.agent-profile.v1",
    description: typeof raw.description === "string" ? raw.description : "",
    mutatesRepos: mutatesRepos === undefined ? !readOnly : mutatesRepos,
    readOnly,
    denyMutations,
    allowedBackends,
    allowTools: normalizePatternList(raw.allowTools ?? raw.allow_tools, `profiles.${id}.allowTools`) ?? ["*"],
    denyTools: normalizePatternList(raw.denyTools ?? raw.deny_tools, `profiles.${id}.denyTools`) ?? [],
    eagerTools: normalizeEagerTools(raw.eagerTools ?? raw.eager_tools),
  };
}

function normalizeBackend(id, raw, { reposRoot }) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new GatewayError("INVALID_CONFIG", `Backend "${id}" must be an object`);
  }
  const transport = raw.transport === "http" ? "http" : "stdio";
  const enabled = raw.enabled !== false;
  const timeoutMs = raw.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    throw new GatewayError("INVALID_CONFIG", `Backend "${id}" timeoutMs must be ${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS}`);
  }

  const base = {
    id,
    description: typeof raw.description === "string" ? raw.description : "",
    transport,
    enabled,
    disabledReason: typeof raw.disabledReason === "string" ? raw.disabledReason : undefined,
    allowTools: normalizePatternList(raw.allowTools, `backends.${id}.allowTools`),
    denyTools: normalizePatternList(raw.denyTools, `backends.${id}.denyTools`),
    readOnlyTools: normalizePatternList(raw.readOnlyTools, `backends.${id}.readOnlyTools`) ?? [],
    mutatingTools: normalizePatternList(raw.mutatingTools, `backends.${id}.mutatingTools`) ?? [],
    timeoutMs,
    failureThreshold: raw.failureThreshold,
    cooldownMs: raw.cooldownMs,
    toolsTtlMs: raw.toolsTtlMs,
    source: typeof raw.source === "string" ? raw.source : "config",
  };

  if (transport === "http") {
    const allowInsecureHttp = assertOptionalBoolean(raw.allowInsecureHttp, `backends.${id}.allowInsecureHttp`);
    const url = raw.url ? validateBackendUrl(raw.url, { allowInsecureHttp: allowInsecureHttp === true }) : null;
    if (enabled && !url) {
      throw new GatewayError("INVALID_CONFIG", `Enabled HTTP backend "${id}" requires a url`);
    }
    return {
      ...base,
      url,
      authEnv: typeof raw.authEnv === "string" ? raw.authEnv : undefined,
      headers: raw.headers && typeof raw.headers === "object" ? { ...raw.headers } : undefined,
      headersEnv: raw.headersEnv && typeof raw.headersEnv === "object" ? { ...raw.headersEnv } : undefined,
    };
  }

  if (enabled && (typeof raw.command !== "string" || !raw.command.trim())) {
    throw new GatewayError("INVALID_CONFIG", `Enabled stdio backend "${id}" requires a command`);
  }
  const replaceTokens = (value) =>
    typeof value === "string" ? value.replace(/\$\{AI_SHED_REPOS_ROOT\}/g, reposRoot) : value;

  return {
    ...base,
    command: replaceTokens(raw.command),
    args: Array.isArray(raw.args) ? raw.args.map((arg) => replaceTokens(String(arg))) : [],
    cwd: raw.cwd ? replaceTokens(String(raw.cwd)) : undefined,
    env: raw.env && typeof raw.env === "object" ? { ...raw.env } : undefined,
    passEnv: Array.isArray(raw.passEnv) ? raw.passEnv.map(String) : [],
  };
}

export function resolveGatewayConfig({
  env = process.env,
  configPath,
  overlay,
  excludeBackends = [],
  targetProfile: requestedTargetProfile = null,
  pluginRoot = PLUGIN_ROOT,
} = {}) {
  env = configuredEnv(toolEnv(env));
  const reposRoot = resolveReposRoot(env);
  const resolvedConfigPath = configPath || (typeof env?.AI_SHED_TOOL_GATEWAY_CONFIG === "string" ? env.AI_SHED_TOOL_GATEWAY_CONFIG.trim() : "");
  let loadedOverlay = overlay ?? null;
  if (!loadedOverlay && resolvedConfigPath) {
    let rawText;
    try {
      rawText = readFileSync(resolvedConfigPath, "utf8");
    } catch (error) {
      throw new GatewayError("CONFIG_READ_FAILED", `Unable to read gateway config: ${error.message}`);
    }
    try {
      loadedOverlay = JSON.parse(rawText);
    } catch {
      throw new GatewayError("INVALID_CONFIG", "Gateway config file is not valid JSON");
    }
  }

  if (loadedOverlay !== null && (typeof loadedOverlay !== "object" || Array.isArray(loadedOverlay))) {
    throw new GatewayError("INVALID_CONFIG", "Gateway config overlay must be a JSON object");
  }

  const backends = buildDefaultBackends({ env, pluginRoot });
  const profiles = buildDefaultProfiles();

  if (loadedOverlay?.backends && typeof loadedOverlay.backends === "object") {
    for (const [id, rawBackend] of Object.entries(loadedOverlay.backends)) {
      if (rawBackend === null) {
        delete backends[id];
      } else {
        backends[id] = normalizeBackend(id, rawBackend, { reposRoot });
      }
    }
  }

  if (loadedOverlay?.profiles && typeof loadedOverlay.profiles === "object") {
    for (const [id, rawProfile] of Object.entries(loadedOverlay.profiles)) {
      if (rawProfile === null) {
        delete profiles[id];
      } else {
        profiles[id] = normalizeProfile(id, rawProfile);
      }
    }
  }

  const defaultProfile =
    typeof loadedOverlay?.defaultProfile === "string" && loadedOverlay.defaultProfile.trim()
      ? loadedOverlay.defaultProfile.trim()
      : DEFAULT_PROFILE_ID;

  const debugBufferSize = Number.isInteger(loadedOverlay?.debugBufferSize) && loadedOverlay.debugBufferSize > 0
    ? Math.min(loadedOverlay.debugBufferSize, 1000)
    : DEFAULT_DEBUG_BUFFER_SIZE;

  const targetProfile =
    (typeof requestedTargetProfile === "string" && requestedTargetProfile.trim()) ||
    (typeof env?.AI_SHED_TOOL_GATEWAY_PROFILE === "string" && env.AI_SHED_TOOL_GATEWAY_PROFILE.trim()) ||
    defaultProfile;
  const eagerToolsOverride = typeof env?.AI_SHED_TOOL_GATEWAY_EAGER_TOOLS === "string"
    ? env.AI_SHED_TOOL_GATEWAY_EAGER_TOOLS.split(",").map((s) => s.trim()).filter(Boolean)
    : null;
  if (eagerToolsOverride && eagerToolsOverride.length > 0 && profiles[targetProfile]) {
    profiles[targetProfile] = {
      ...profiles[targetProfile],
      eagerTools: normalizeEagerTools(eagerToolsOverride),
    };
  }

  const excludedSet = new Set();
  const addExcludes = (items) => {
    for (const raw of items) {
      for (const part of String(raw ?? "").split(/[,\s]+/)) {
        const trimmed = part.trim();
        if (trimmed) excludedSet.add(trimmed);
      }
    }
  };
  if (typeof env?.AI_SHED_TOOL_GATEWAY_EXCLUDE_BACKENDS === "string") {
    addExcludes([env.AI_SHED_TOOL_GATEWAY_EXCLUDE_BACKENDS]);
  }
  if (Array.isArray(loadedOverlay?.excludeBackends)) {
    addExcludes(loadedOverlay.excludeBackends);
  }
  if (Array.isArray(excludeBackends)) {
    addExcludes(excludeBackends);
  }

  if (excludedSet.size > 0) {
    for (const excludedId of excludedSet) {
      delete backends[excludedId];
    }
    for (const [profileId, profile] of Object.entries(profiles)) {
      profiles[profileId] = {
        ...profile,
        allowedBackends: profile.allowedBackends.filter((id) => !excludedSet.has(id)),
        eagerTools: (profile.eagerTools ?? []).filter((entry) => !excludedSet.has(entry.backend)),
      };
    }
  }

  return {
    pluginRoot,
    reposRoot,
    defaultProfile,
    debugBufferSize,
    excludedBackends: [...excludedSet],
    backends,
    profiles,
  };
}
