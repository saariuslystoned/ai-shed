#!/usr/bin/env node
// Dependency-free stdio MCP server that connects Claude Code, Cursor, Codex,
// and Antigravity directly to Google's official Stitch MCP (https://stitch.googleapis.com/mcp)
// and REST endpoints for screen uploads and Loop plan retrieval and saves,
// with zero third-party npm packages.
//
//   node stitch-mcp/server.mjs              MCP server on stdio
//   node stitch-mcp/server.mjs --check      which route is set up (no network, no key)
//   node stitch-mcp/server.mjs --probe      list tools from stitch.googleapis.com/mcp to prove key
//   node stitch-mcp/server.mjs --sync-1pass one attended 1Password desktop-app batch -> Keychain + probe
//   node stitch-mcp/server.mjs --refresh-tools rewrite upstream-tools.json from Stitch's live tools/list

import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import {
  callUpstreamMcp,
  CANONICAL_1PASS_SELECTOR,
  DEFAULT_KEYCHAIN_SERVICE,
  describeRoute,
  downloadScreenAssets,
  findLoopSolutions,
  getLoopSolution,
  listLoopGoals,
  listLoopWorkspaces,
  resolveFrom1PasswordDesktop,
  resolveMcpVersion,
  resolveRoute,
  saveLoopPlan,
  unavailable,
  UPLOAD_DEVICE_TYPES,
  uploadFileToStitch,
  writeKeychainSecret,
} from "./client.mjs";

const SERVER_INFO = { name: "stitch-mcp", version: "0.1.0" };
const DEFAULT_PROTOCOL = "2025-06-18";

export const LOCAL_TOOLS = [
  {
    name: "stitch_status",
    description:
      "Report whether this machine has a Google Stitch API route configured (env or macOS Keychain) and which MCP version (v1 or v2) is active without touching the network or returning the key.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
  {
    name: "stitch_loop_list_workspaces",
    description:
      "List accessible Google Stitch Loop workspaces (read-only GET /v2alpha/workspaces). Returns compact workspace summaries without user PII.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        pageSize: { type: "integer", minimum: 1, maximum: 100, description: "Optional page size (default: 20, max: 100)." },
        pageToken: { type: "string", minLength: 1, description: "Optional pagination token from a prior call." },
      },
    },
  },
  {
    name: "stitch_loop_list_goals",
    description:
      "List Stitch Loop goals in a workspace (read-only GET /v2alpha/workspaces/{workspaceId}/goals), preserving live health, autonomyLevel, objective, and states fields.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["workspaceId"],
      properties: {
        workspaceId: { type: "string", description: "Canonical Stitch Loop workspace ID." },
        pageSize: { type: "integer", minimum: 1, maximum: 100, description: "Optional page size (default: 50, max: 100)." },
        pageToken: { type: "string", minLength: 1, description: "Optional pagination token from a prior call." },
      },
    },
  },
  {
    name: "stitch_loop_find_solutions",
    description:
      "List compact Stitch Loop solution cards in a workspace (read-only GET /v2alpha/workspaces/{workspaceId}/assessments) with optional client-side filtering by insightId or recommendedRank.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["workspaceId"],
      properties: {
        workspaceId: { type: "string", description: "Canonical Stitch Loop workspace ID." },
        insightId: { type: "string", minLength: 1, description: "Optional insight ID (bare or full resource name) to filter by." },
        recommendedRank: { type: "integer", minimum: 1, description: "Optional solutionSetInfo.recommendedRank filter (e.g. 1)." },
        pageSize: { type: "integer", minimum: 1, maximum: 100, description: "Optional page size (default: 50, max: 100)." },
        pageToken: { type: "string", minLength: 1, description: "Optional pagination token from a prior call." },
      },
    },
  },
  {
    name: "stitch_loop_get_solution",
    description:
      "Read one exact Stitch Loop solution option. Returns the full plan Markdown verbatim with its workspace, linked insights, and update time.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["workspaceId", "solutionId"],
      properties: {
        workspaceId: { type: "string", description: "Canonical Stitch Loop workspace ID." },
        solutionId: { type: "string", description: "Exact Stitch Loop solution option ID." },
      },
    },
  },
  {
    name: "stitch_loop_save_plan",
    description:
      "Replace the full plan Markdown for one exact Stitch Loop option. Verifies exact text by reading the saved plan back. Start is a separate action.",
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["workspaceId", "solutionId", "specMarkdown"],
      properties: {
        workspaceId: { type: "string", description: "Canonical Stitch Loop workspace ID." },
        solutionId: { type: "string", description: "Exact Stitch Loop solution option ID." },
        specMarkdown: { type: "string", minLength: 1, description: "Full replacement plan Markdown, including any trailing newline." },
        expectedUpdatedAt: {
          type: "string",
          minLength: 1,
          description: "Optional updatedAt value from stitch_loop_get_solution to check before saving.",
        },
      },
    },
  },
  {
    name: "stitch_upload_file",
    description:
      "Upload a local file (.html, .htm, .md, .png, .jpg, .jpeg, .webp) to a Google Stitch project via POST /v1/projects/{projectId}/screens:batchCreate. Base64-encodes the file in-process to avoid model output token limits.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["projectId", "filePath"],
      properties: {
        projectId: { type: "string", description: "Stitch project ID (e.g. '4044680601076201931')." },
        filePath: { type: "string", description: "Absolute path to the local .html, .md, or image file." },
        title: { type: "string", description: "Optional screen/document title (e.g. route path '/' or 'DESIGN.md')." },
        deviceType: {
          type: "string",
          enum: [...UPLOAD_DEVICE_TYPES],
          description: "Optional device type for the uploaded screen (defaults to DESKTOP for .html/.htm files).",
        },
        createScreenInstances: {
          type: "boolean",
          description: "Whether to create visible canvas screen instances (default: true).",
        },
      },
    },
  },
  {
    name: "stitch_download_screen",
    description:
      "Retrieve a Stitch screen via get_screen and download its HTML code and high-resolution screenshot (=w{width}) directly to a local directory in-process.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["projectId", "screenId", "outputDir"],
      properties: {
        projectId: { type: "string", description: "Stitch project ID." },
        screenId: { type: "string", description: "Stitch screen ID." },
        outputDir: { type: "string", description: "Local directory to write <slug>.html and <slug>.png." },
        slug: {
          type: "string",
          description: "Optional filename stem (alphanumeric, '.', '_', '-'). Defaults to screenId.",
        },
        width: {
          type: "integer",
          description: "Optional FIFE screenshot width in pixels (default: 2560).",
        },
      },
    },
  },
];

// Upstream Google Stitch MCP tools (https://stitch.googleapis.com/mcp) are served from Stitch's own
// tools/list. upstream-tools.json is a snapshot of that list, used only when Stitch cannot be reached;
// refresh it with --refresh-tools rather than editing schemas by hand.
const SNAPSHOT = new URL("./upstream-tools.json", import.meta.url);
export const UPSTREAM_TOOLS = JSON.parse(readFileSync(SNAPSHOT, "utf8")).tools;

const bareId = (value) => String(value ?? "").split("/").pop().trim();

// ai-shed additions on top of upstream tools; every other tool is served and forwarded as Stitch defines it.
const EXTENSIONS = {
  // Older prompts pass projectId/screenId, but live get_screen accepts only name and rejects extra fields.
  get_screen: {
    args: ({ projectId, screenId, ...rest }) =>
      rest.name || !projectId || !screenId
        ? rest
        : { ...rest, name: `projects/${bareId(projectId)}/screens/${bareId(screenId)}` },
  },
  // Plain DESIGN.md text is base64-encoded in-process so base64 never passes through model output.
  upload_design_md: {
    schema: (schema) => ({
      ...schema,
      properties: {
        ...schema.properties,
        designMd: { type: "string", description: "ai-shed: plain DESIGN.md text, encoded to designMdBase64 in-process." },
      },
      required: (schema.required ?? []).filter((key) => key !== "designMdBase64"),
    }),
    args: ({ designMd, ...rest }) =>
      typeof designMd === "string" ? { ...rest, designMdBase64: Buffer.from(designMd).toString("base64") } : rest,
  },
};

function withExtension(tool) {
  const schema = EXTENSIONS[tool.name]?.schema;
  return schema ? { ...tool, inputSchema: schema(tool.inputSchema ?? { type: "object" }) } : tool;
}

export const TOOLS = [...LOCAL_TOOLS, ...UPSTREAM_TOOLS.map(withExtension)];
const UPSTREAM_TOOL_NAMES = new Set(UPSTREAM_TOOLS.map((t) => t.name));
const LIVE_TIMEOUT_MS = 5_000;
const liveCache = {};

export function isAppOnlyTool(tool) {
  const visibility = tool?._meta?.ui?.visibility;
  return Array.isArray(visibility) && visibility.length > 0 && !visibility.includes("model") && visibility.includes("app");
}

export function partitionUpstreamTools(tools) {
  const modelTools = [];
  const appOnlyTools = [];
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (isAppOnlyTool(tool)) appOnlyTools.push(tool);
    else modelTools.push(tool);
  }
  return { modelTools, appOnlyTools };
}

export function clientSupportsMcpApps(capabilities) {
  if (!capabilities || typeof capabilities !== "object") return false;
  if (capabilities.extensions?.["io.modelcontextprotocol/ui"]) return true;
  if (capabilities.experimental?.["io.modelcontextprotocol/ui"]) return true;
  if (capabilities.ui?.mcpApps === true || capabilities.mcpApps === true) return true;
  return false;
}

function filterUpstreamTools(tools, allowAppTools) {
  return allowAppTools ? tools : tools.filter((tool) => !isAppOnlyTool(tool));
}

function isResourceUnsupported(upstream) {
  if (upstream.status === "rpc-error") {
    return (
      upstream.error.code === -32601 ||
      /method not found|not implemented|unsupported/i.test(upstream.error.message || "")
    );
  }
  return upstream.status === "unavailable" && (upstream.httpStatus === 404 || upstream.httpStatus === 405);
}

/** Stitch's live tool definitions, cached per endpoint on success; failed attempts are evicted for recovery. */
function liveUpstreamTools(resolved, fetchImpl, cache = liveCache) {
  if (resolved.kind === "none") return Promise.resolve(null);
  const key = resolved.endpoint || "default";
  if (!cache[key]) {
    const timeoutMs = Math.min(resolved.timeoutMs ?? LIVE_TIMEOUT_MS, LIVE_TIMEOUT_MS);
    const pending = callUpstreamMcp("tools/list", {}, { ...resolved, timeoutMs }, fetchImpl).then(
      (res) => {
        if (res.status === "ok" && Array.isArray(res.result?.tools) && res.result.tools.length) {
          return res.result.tools;
        }
        if (cache[key] === pending) delete cache[key];
        return null;
      },
      () => {
        if (cache[key] === pending) delete cache[key];
        return null;
      },
    );
    cache[key] = pending;
  }
  return cache[key];
}

function toolResult(payload) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: false,
  };
}

const LOCAL_HANDLERS = {
  stitch_status: (_args, resolved) => describeRoute(resolved),
  stitch_loop_list_workspaces: (args, resolved, fetchImpl) => listLoopWorkspaces(args, resolved, fetchImpl),
  stitch_loop_list_goals: (args, resolved, fetchImpl) => listLoopGoals(args, resolved, fetchImpl),
  stitch_loop_find_solutions: (args, resolved, fetchImpl) => findLoopSolutions(args, resolved, fetchImpl),
  stitch_loop_get_solution: (args, resolved, fetchImpl) => getLoopSolution(args, resolved, fetchImpl),
  stitch_loop_save_plan: (args, resolved, fetchImpl) => saveLoopPlan(args, resolved, fetchImpl),
  stitch_upload_file: (args, resolved, fetchImpl) => uploadFileToStitch(args, resolved, fetchImpl),
  stitch_download_screen: (args, resolved, fetchImpl) => downloadScreenAssets(args, resolved, fetchImpl),
};

function allowAppToolsFor(includeAppTools, session, resolved) {
  return includeAppTools !== undefined
    ? Boolean(includeAppTools)
    : Boolean(session?.appToolsEnabled || resolved?.includeAppTools);
}

async function forwardResourceList(method, emptyKey, params, resolved, fetchImpl, reply, fail) {
  if (resolved.kind === "none") return reply({ [emptyKey]: [] });
  const upstream = await callUpstreamMcp(method, params ?? {}, resolved, fetchImpl);
  if (upstream.status === "ok" && upstream.result && typeof upstream.result === "object") {
    return reply(upstream.result);
  }
  if (isResourceUnsupported(upstream)) return reply({ [emptyKey]: [] });
  return fail(
    -32000,
    upstream.guidance || upstream.error?.message || `Unable to run ${method}.`,
    { reason: upstream.reason || upstream.status, ...(upstream.httpStatus ? { httpStatus: upstream.httpStatus } : {}) },
  );
}

/** Handle one JSON-RPC message; returns the response object or null for notifications. */
export async function handle(message, deps = {}) {
  const { route = resolveRoute, fetchImpl, toolsCache, session, includeAppTools } = deps;
  const { id, method, params } = message ?? {};
  const isRequest = id !== undefined && id !== null;
  const reply = (result) => (isRequest ? { jsonrpc: "2.0", id, result } : null);
  const fail = (code, text, data) =>
    isRequest ? { jsonrpc: "2.0", id, error: { code, message: text, ...(data !== undefined ? { data } : {}) } } : null;

  switch (method) {
    case "initialize":
      if (session && typeof session === "object") {
        session.appToolsEnabled = clientSupportsMcpApps(params?.capabilities);
      }
      return reply({
        protocolVersion: params?.protocolVersion || DEFAULT_PROTOCOL,
        capabilities: { tools: {}, resources: {} },
        serverInfo: SERVER_INFO,
      });
    case "ping":
      return reply({});
    case "tools/list": {
      const resolved = await route();
      const allowAppTools = allowAppToolsFor(includeAppTools, session, resolved);
      const live = await liveUpstreamTools(resolved, fetchImpl, toolsCache);
      if (live) {
        const visible = filterUpstreamTools(live, allowAppTools);
        return reply({ tools: [...LOCAL_TOOLS, ...visible.map(withExtension)] });
      }
      return reply({ tools: resolveMcpVersion(resolved) === "v2" ? [...LOCAL_TOOLS] : TOOLS });
    }
    case "resources/list":
      return forwardResourceList("resources/list", "resources", params, await route(), fetchImpl, reply, fail);
    case "resources/templates/list":
      return forwardResourceList("resources/templates/list", "resourceTemplates", params, await route(), fetchImpl, reply, fail);
    case "resources/read": {
      const uri = typeof params?.uri === "string" ? params.uri.trim() : "";
      if (!uri || /[\r\n\0]/.test(uri)) {
        return fail(-32602, "Resource uri is required.");
      }
      const resolved = await route();
      if (resolved.kind === "none") {
        const u = unavailable(resolved.reason, resolved.note ? { note: resolved.note } : {});
        return fail(-32000, u.guidance, { reason: u.reason });
      }
      const upstream = await callUpstreamMcp("resources/read", { uri }, resolved, fetchImpl);
      if (upstream.status === "ok" && upstream.result && typeof upstream.result === "object") {
        return reply(upstream.result);
      }
      if (upstream.reason === "legacy-v1-project") {
        return fail(-32002, upstream.guidance, {
          reason: "legacy-v1-project",
          ...(upstream.httpStatus ? { httpStatus: upstream.httpStatus } : {}),
          provenance: upstream.provenance,
        });
      }
      if (upstream.status === "rpc-error") {
        return fail(upstream.error.code, upstream.error.message);
      }
      return fail(-32000, upstream.guidance || "Unable to read Stitch resource.", {
        reason: upstream.reason || upstream.status,
        ...(upstream.httpStatus ? { httpStatus: upstream.httpStatus } : {}),
      });
    }
    case "tools/call": {
      const name = params?.name;
      const args = params?.arguments ?? {};
      const resolved = await route();

      if (Object.hasOwn(LOCAL_HANDLERS, name)) {
        return reply(toolResult(await LOCAL_HANDLERS[name](args, resolved, fetchImpl)));
      }
      const allowAppTools = allowAppToolsFor(includeAppTools, session, resolved);
      const live = await liveUpstreamTools(resolved, fetchImpl, toolsCache);
      const matchedLive = live?.find((tool) => tool.name === name);
      if (matchedLive && isAppOnlyTool(matchedLive) && !allowAppTools) {
        return fail(-32602, `Tool "${name}" requires MCP App UI capability`);
      }
      const upstreamTool = Boolean(matchedLive) || (resolveMcpVersion(resolved) !== "v2" && UPSTREAM_TOOL_NAMES.has(name));
      if (upstreamTool) {
        const forwarded = EXTENSIONS[name]?.args?.(args) ?? args;
        const upstream = await callUpstreamMcp("tools/call", { name, arguments: forwarded }, resolved, fetchImpl);
        if (upstream.status === "ok" && upstream.result && typeof upstream.result === "object") {
          return reply(upstream.result);
        }
        if (upstream.status === "rpc-error") {
          return reply(
            toolResult({
              status: "error",
              error: upstream.error,
              provenance: upstream.provenance,
            }),
          );
        }
        return reply(toolResult(upstream));
      }
      return fail(-32602, `Unknown tool: ${name}`);
    }
    default:
      if (typeof method === "string" && method.startsWith("notifications/")) return null;
      return fail(-32601, `Method not found: ${method}`);
  }
}

function serve() {
  const session = { appToolsEnabled: false };
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const write = (response) => {
    if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
  };
  lines.on("line", async (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    try {
      write(await handle(message, { session }));
    } catch {
      write({ jsonrpc: "2.0", id: message?.id ?? null, error: { code: -32603, message: "Internal error" } });
    }
  });
}

async function runProbe(route) {
  const res = await callUpstreamMcp("tools/list", {}, route);
  if (res.status !== "ok") {
    return { status: "unavailable", reason: res.reason || res.status, provenance: res.provenance, rawValueExposed: false };
  }
  const tools = Array.isArray(res.result?.tools) ? res.result.tools : [];
  const { modelTools, appOnlyTools } = partitionUpstreamTools(tools);
  return {
    status: "ok",
    mcpVersion: resolveMcpVersion(route),
    upstreamToolCount: tools.length,
    modelVisibleToolCount: modelTools.length,
    appOnlyToolCount: appOnlyTools.length,
    upstreamTools: tools.map((t) => t.name),
    ...(appOnlyTools.length ? { appOnlyTools: appOnlyTools.map((t) => t.name) } : {}),
    provenance: res.provenance,
    rawValueExposed: false,
  };
}

async function main() {
  const arg = process.argv[2];
  if (arg === "--check") {
    const status = describeRoute(await resolveRoute());
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    process.exit(status.ready ? 0 : 1);
  } else if (arg === "--probe") {
    const route = await resolveRoute();
    const outcome = await runProbe(route);
    process.stdout.write(`${JSON.stringify(outcome, null, 2)}\n`);
    process.exit(outcome.status === "ok" ? 0 : 1);
  } else if (arg === "--sync-1pass") {
    try {
      const key = await resolveFrom1PasswordDesktop(CANONICAL_1PASS_SELECTOR);
      const service = process.env.STITCH_KEYCHAIN_SERVICE || DEFAULT_KEYCHAIN_SERVICE;
      const account = process.env.USER?.trim();
      if (!account) throw new Error("USER_REQUIRED");
      await writeKeychainSecret(service, account, key);
      const route = await resolveRoute();
      const probe = await runProbe(route);
      const report = {
        status: probe.status === "ok" ? "ok" : "probe-failed",
        capability: "ai-shed.stitch-mcp.keychain-sync",
        authMode: "desktop-app",
        selector: {
          vault: CANONICAL_1PASS_SELECTOR.vault,
          item: CANONICAL_1PASS_SELECTOR.item,
        },
        keychainService: service,
        keySource: route.keySource,
        probe,
        rawValueExposed: false,
      };
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      process.exit(probe.status === "ok" ? 0 : 1);
    } catch (err) {
      const code = err instanceof Error ? err.message : "SYNC_FAILED";
      process.stdout.write(
        `${JSON.stringify(
          {
            status: "failed",
            capability: "ai-shed.stitch-mcp.keychain-sync",
            authMode: "desktop-app",
            selector: {
              vault: CANONICAL_1PASS_SELECTOR.vault,
              item: CANONICAL_1PASS_SELECTOR.item,
            },
            reason: code,
            rawValueExposed: false,
          },
          null,
          2,
        )}\n`,
      );
      process.exit(1);
    }
  } else if (arg === "--refresh-tools") {
    const route = await resolveRoute();
    if (resolveMcpVersion(route) === "v2") {
      process.stderr.write("Refusing to overwrite V1 upstream-tools.json snapshot from a V2 route; unset STITCH_MCP_VERSION.\n");
      process.exit(1);
    }
    const res = await callUpstreamMcp("tools/list", {}, route);
    const tools = res.status === "ok" && Array.isArray(res.result?.tools) ? res.result.tools : [];
    if (!tools.length) {
      process.stderr.write(`Stitch tools/list unavailable: ${res.reason || res.status}\n`);
      process.exit(1);
    }
    const snapshot = tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
    writeFileSync(SNAPSHOT, `${JSON.stringify({ source: "https://stitch.googleapis.com/mcp tools/list", tools: snapshot }, null, 2)}\n`);
    process.stdout.write(`${JSON.stringify({ status: "ok", upstreamToolCount: snapshot.length, rawValueExposed: false })}\n`);
    process.exit(0);
  } else if (arg !== undefined) {
    process.stderr.write("Usage: node stitch-mcp/server.mjs [--check | --probe | --sync-1pass | --refresh-tools]\n");
    process.exit(2);
  } else {
    serve();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await main();
}
