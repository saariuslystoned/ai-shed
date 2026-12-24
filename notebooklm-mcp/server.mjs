#!/usr/bin/env node
// Dependency-free stdio MCP server for Google NotebookLM with a strict two-tier
// capability boundary:
//   - Default `observe` mode (7 tools): read-only RPCs only; zero server-persisted
//     chat mutations and zero structural/destructive/sharing/Studio/Connected-Apps tools.
//   - Opt-in `query` mode (`AI_SHED_NOTEBOOKLM_ENABLE_ASK=1`, 8 tools): adds `notebook_ask`
//     using the 9-slot `GenerateFreeFormStreamed` wire contract (`laWbsf`), plus optional
//     detached in-process task polling (`detach: true` / `taskId`).
//
//   node notebooklm-mcp/server.mjs           MCP server on stdio
//   node notebooklm-mcp/server.mjs --check   report local session route & mode (no network)

import { toolEnv } from "../acp-runtime/tool-env.mjs";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { createNotebookLMRuntime, describeRoute, resolveRoute } from "./client.mjs";

const SERVER_INFO = { name: "notebooklm-mcp", version: "0.2.6" };
const DEFAULT_PROTOCOL = "2025-06-18";

const READ_ONLY_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
});

export const OBSERVE_TOOLS = Object.freeze([
  {
    name: "notebooklm_status",
    description:
      "Report local NotebookLM session route, capability mode (`observe` vs `query`), and allowlist state without touching the network or exposing cookies, tokens, or host paths.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: "notebook_list",
    description:
      "List accessible NotebookLM notebooks (`wXbhsf`). When `AI_SHED_NOTEBOOKLM_ALLOWED_IDS` is configured, returns only allowlisted notebooks. Returned titles are marked `untrusted_content: true`.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: "notebook_get",
    description:
      "Inspect a single NotebookLM notebook (`rLM1Ne`), including indexed source summaries and read-only Connected Apps preferences (`EEr8Nb`). Enforces `AI_SHED_NOTEBOOKLM_ALLOWED_IDS`.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["notebookId"],
      properties: {
        notebookId: {
          type: "string",
          description: "Target NotebookLM notebook UUID.",
        },
      },
    },
  },
  {
    name: "source_list",
    description:
      "List indexed sources and status metadata for a NotebookLM notebook (`rLM1Ne`). Enforces `AI_SHED_NOTEBOOKLM_ALLOWED_IDS`.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["notebookId"],
      properties: {
        notebookId: {
          type: "string",
          description: "Target NotebookLM notebook UUID.",
        },
      },
    },
  },
  {
    name: "source_read",
    description:
      "Read full indexed text (`hizoJc`) and optional summary/keywords guide (`tr032e`) for a single source inside a NotebookLM notebook. Returned text is marked `untrusted_content: true`.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["notebookId", "sourceId"],
      properties: {
        notebookId: {
          type: "string",
          description: "Target NotebookLM notebook UUID.",
        },
        sourceId: {
          type: "string",
          description: "Target source UUID within the notebook.",
        },
        includeGuide: {
          type: "boolean",
          description: "Include AI summary and keywords from `tr032e` (default: true).",
        },
        maxChars: {
          type: "integer",
          minimum: 256,
          maximum: 200000,
          description: "Maximum characters of source text to return (default: 50000).",
        },
      },
    },
  },
  {
    name: "notebook_search_passages",
    description:
      "Retrieve grounded source passages (`ASU5Oe` / `RetrieveRelevantChunks`) matching a query without creating server-persisted chat turns. Preferred read-only retrieval path.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["notebookId", "query"],
      properties: {
        notebookId: {
          type: "string",
          description: "Target NotebookLM notebook UUID.",
        },
        query: {
          type: "string",
          description: "Search query for passage retrieval.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          description: "Maximum passages to return (default: 10, max: 50).",
        },
        sourceIds: {
          type: "array",
          items: { type: "string" },
          description: "Optional subset of source UUIDs to search within.",
        },
      },
    },
  },
  {
    name: "quota_status",
    description:
      "Read NotebookLM quota summary (`EylDcb`) for the active browser profile.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  },
]);

export const ASK_TOOL = Object.freeze({
  name: "notebook_ask",
  description:
    "Ask a grounded question against a NotebookLM notebook using the 9-slot `GenerateFreeFormStreamed` RPC (`laWbsf`). " +
    "Persists server-side chat history on the target notebook and is registered only when `AI_SHED_NOTEBOOKLM_ENABLE_ASK=1`. " +
    "Supports synchronous calls or detached polling (`detach: true` followed by `taskId`).",
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      notebookId: {
        type: "string",
        description: "Target NotebookLM notebook UUID (required unless polling an existing `taskId`).",
      },
      question: {
        type: "string",
        description: "Grounded question to submit (required unless polling an existing `taskId`).",
      },
      sourceIds: {
        type: "array",
        items: { type: "string" },
        description: "Optional subset of source UUIDs to ground the answer on (defaults to all notebook sources).",
      },
      conversationId: {
        type: "string",
        description: "Optional conversation thread UUID belonging to `notebookId` (verified via `hPTbtc` before querying).",
      },
      reuseLatestThread: {
        type: "boolean",
        description: "When true and `conversationId` is omitted, looks up the latest chat thread via `hPTbtc` before querying.",
      },
      detach: {
        type: "boolean",
        description: "Start the query in the background and return `{ task: { taskId, state: 'running' } }` immediately.",
      },
      taskId: {
        type: "string",
        description: "Poll an in-process detached query started earlier in this MCP session.",
      },
    },
  },
});

export function getToolsForEnv(env = process.env) {
  env = toolEnv(env);
  if (env?.AI_SHED_NOTEBOOKLM_ENABLE_ASK === "1") {
    return [...OBSERVE_TOOLS, ASK_TOOL];
  }
  return [...OBSERVE_TOOLS];
}

function toolResult(payload) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: false,
  };
}

export function createServerHandler(deps = {}) {
  const env = toolEnv(deps.env || process.env);
  const routeResolver = deps.route || (() => resolveRoute(env, deps.routeOptions));
  const runtime = deps.runtime || createNotebookLMRuntime({ fetchImpl: deps.fetchImpl });

  return async function handle(message) {
    const { id, method, params } = message ?? {};
    const isRequest = id !== undefined && id !== null;
    const reply = (result) => (isRequest ? { jsonrpc: "2.0", id, result } : null);
    const fail = (code, text) => (isRequest ? { jsonrpc: "2.0", id, error: { code, message: text } } : null);

    switch (method) {
      case "initialize":
        return reply({
          protocolVersion: params?.protocolVersion || DEFAULT_PROTOCOL,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        });
      case "ping":
        return reply({});
      case "tools/list":
        return reply({ tools: getToolsForEnv(env) });
      case "tools/call": {
        const name = params?.name;
        const args = params?.arguments ?? {};
        const currentRoute = await routeResolver();

        switch (name) {
          case "notebooklm_status":
            return reply(toolResult(describeRoute(currentRoute)));
          case "notebook_list":
            return reply(toolResult(await runtime.listNotebooks(currentRoute, deps.fetchImpl)));
          case "notebook_get":
            return reply(toolResult(await runtime.getNotebook(currentRoute, args, deps.fetchImpl)));
          case "source_list":
            return reply(toolResult(await runtime.listSources(currentRoute, args, deps.fetchImpl)));
          case "source_read":
            return reply(toolResult(await runtime.readSource(currentRoute, args, deps.fetchImpl)));
          case "notebook_search_passages":
            return reply(toolResult(await runtime.searchPassages(currentRoute, args, deps.fetchImpl)));
          case "quota_status":
            return reply(toolResult(await runtime.getQuotaStatus(currentRoute, deps.fetchImpl)));
          case "notebook_ask":
            if (env?.AI_SHED_NOTEBOOKLM_ENABLE_ASK !== "1") {
              return fail(
                -32602,
                "Unknown tool: notebook_ask (disabled in default observe mode; set AI_SHED_NOTEBOOKLM_ENABLE_ASK=1)",
              );
            }
            return reply(toolResult(await runtime.askNotebook(currentRoute, args, deps.fetchImpl)));
          default:
            return fail(-32602, `Unknown tool: ${name}`);
        }
      }
      default:
        if (typeof method === "string" && method.startsWith("notifications/")) return null;
        return fail(-32601, `Method not found: ${method}`);
    }
  };
}

export async function handle(message, deps = {}) {
  return createServerHandler(deps)(message);
}

function serve() {
  const dispatch = createServerHandler();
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
      write(await dispatch(message));
    } catch {
      write({ jsonrpc: "2.0", id: message?.id ?? null, error: { code: -32603, message: "Internal error" } });
    }
  });
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  if (argv.includes("--check")) {
    const route = await resolveRoute(env);
    process.stdout.write(`${JSON.stringify(describeRoute(route), null, 2)}\n`);
    return;
  }
  serve();
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main();
}
