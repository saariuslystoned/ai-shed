#!/usr/bin/env node
// Minimal dependency-free mock stdio MCP server for tool-gateway E2E tests.
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const mode = process.env.MOCK_BACKEND_MODE || "normal";
const pidFile = process.env.MOCK_BACKEND_PID_FILE || "";
const spawnLog = process.env.MOCK_BACKEND_SPAWN_LOG || "";

if (pidFile) {
  writeFileSync(pidFile, `${process.pid}\n`);
}
if (spawnLog) {
  writeFileSync(spawnLog, `${process.pid}\n`, { flag: "a" });
}

if (mode === "crash-on-start") {
  process.stderr.write("simulated startup crash Authorization: Bearer super-secret-token-123456\n");
  process.exit(1);
}

const TOOLS = [
  {
    name: "echo_read",
    description: "Read-only echo tool for progressive discovery testing.",
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["message"],
      properties: {
        message: { type: "string", description: "Message to echo back." },
        token: { type: "string", description: "Optional sensitive test field for redaction checks." },
      },
    },
  },
  {
    name: "mutate_item",
    description: "Mutating write tool that modifies state.",
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string" },
      },
    },
  },
  {
    name: "unannotated_op",
    description: "Tool without MCP annotations (must fail closed on readOnly profiles).",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string" },
      },
    },
  },
  {
    name: "slow_read",
    description: "Read-only tool that sleeps to test gateway timeout bounds.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        delayMs: { type: "integer" },
      },
    },
  },
  {
    name: "env_probe",
    description: "Reports selected env var presence (boolean only) to verify child env scrubbing.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      required: ["keys"],
      properties: {
        keys: { type: "array", items: { type: "string" } },
      },
    },
  },
];

// Add 15 extra tools to simulate large schema footprint (>15KB if loaded eagerly).
for (let i = 1; i <= 15; i++) {
  TOOLS.push({
    name: `bulk_schema_tool_${i}`,
    description: `Synthetic catalog tool #${i} with detailed schema documentation `.repeat(6),
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      required: ["query", "scope"],
      properties: {
        query: { type: "string", description: "Search query parameter ".repeat(10) },
        scope: { type: "string", description: "Scope identifier ".repeat(10) },
        filters: {
          type: "object",
          properties: {
            a: { type: "string", description: "Filter A ".repeat(8) },
            b: { type: "string", description: "Filter B ".repeat(8) },
          },
        },
      },
    },
  });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const write = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

rl.on("line", async (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = msg;
  if (method === "initialize") {
    write({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion || "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "mock-backend", version: "1.0.0" },
      },
    });
    return;
  }
  if (method === "notifications/initialized") return;
  if (method === "tools/list") {
    write({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    return;
  }
  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments ?? {};
    if (name === "echo_read") {
      write({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ echoed: args.message ?? "" }) }],
          structuredContent: { echoed: args.message ?? "" },
          isError: false,
        },
      });
      return;
    }
    if (name === "mutate_item") {
      write({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ mutated: args.id }) }],
          structuredContent: { mutated: args.id },
          isError: false,
        },
      });
      return;
    }
    if (name === "unannotated_op") {
      write({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ ran: args.target ?? "ok" }) }],
          isError: false,
        },
      });
      return;
    }
    if (name === "slow_read") {
      const delay = Number(args.delayMs ?? 2000);
      await new Promise((r) => setTimeout(r, delay));
      write({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "done" }], isError: false },
      });
      return;
    }
    if (name === "env_probe") {
      const keys = Array.isArray(args.keys) ? args.keys : [];
      const seen = Object.fromEntries(keys.map((k) => [k, Object.hasOwn(process.env, k)]));
      write({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(seen) }],
          structuredContent: seen,
          isError: false,
        },
      });
      return;
    }
    write({ jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool: ${name}` } });
    return;
  }
  if (id !== undefined && id !== null) {
    write({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
