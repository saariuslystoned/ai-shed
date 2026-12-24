#!/usr/bin/env node
// Dependency-free stdio MCP server for running live Antigravity CLI (`agy acp`)
// sessions inside Google Cloud Shell over raw non-PTY `gcloud cloud-shell ssh`
// stdio, alongside fail-closed `gcloud-mcp` command routing and offline bridge
// planners.
//
//   node gcp-cloudshell-acp/server.mjs            MCP server on stdio
//   node gcp-cloudshell-acp/server.mjs --check    offline local route/prereq/permission check (no network)
//   node gcp-cloudshell-acp/server.mjs --probe [--project <id>]
//                                                 operator-only live read-only ACP initialize+session/new+close handshake

import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { CloudShellAcpBroker } from "./acp-client.mjs";
import {
  BridgePolicyError,
  buildAgyAcpRemoteCommand,
  buildAgyRemoteControlCommand,
  buildAgyStreamJsonCommand,
  buildCloudShellFileUrl,
  buildCloudShellTunnelPlan,
  buildTmuxAgyCommand,
  classifyGcloudMcpRoute,
  planCdpBrowserFallback,
  scrubGcpText,
  validateSessionSlug,
  validateWebHost,
} from "./bridge.mjs";

const SERVER_INFO = { name: "gcp-cloudshell-acp", version: "0.2.7" };
const DEFAULT_PROTOCOL = "2025-06-18";

const READ_ONLY_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

export const TOOLS = Object.freeze([
  {
    name: "gcp_cloudshell_acp_readiness",
    description:
      "Inspect local gcloud prerequisite, configured default project/allowlist, permission mode (default approve-reads; break-glass approve-all), and 28m keepalive settings without network traffic. Set probe=true to execute a live read-only ACP initialize + session/new + session/close handshake against Cloud Shell `agy acp` (no prompt turn, no mutations).",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        project: {
          type: "string",
          description: "Optional GCP project ID (defaults to GCP_CLOUDSHELL_PROJECT).",
        },
        probe: {
          type: "boolean",
          description: "When true, runs a live read-only ACP initialize + session/new + session/close handshake.",
        },
        cwd: {
          type: "string",
          description: "Remote Cloud Shell working directory for session/new probe (default '/tmp').",
        },
        workspaceDir: {
          type: "string",
          description: "Optional remote Cloud Shell directory to pass via --add-dir.",
        },
        agent: {
          type: "string",
          description: "Optional agy --agent name.",
        },
        timeoutMs: {
          type: "integer",
          minimum: 5000,
          maximum: 3600000,
          description: "Probe timeout in milliseconds (default 60000).",
        },
      },
    },
  },
  {
    name: "gcp_cloudshell_acp_delegate",
    description:
      "Start a bounded live Antigravity CLI (`agy acp --process-per-session --sandbox --disable-telemetry`) session inside Google Cloud Shell over raw non-PTY `gcloud cloud-shell ssh` stdio with 28-minute AuthorizeEnvironment keepalive and host permission policy (fail-closed `approve-reads` default blocking all edits/exec; explicit break-glass `approve-all` matching `ai-shed`'s other ACP lanes, bounded by remote Cloud Shell GCP IAM with best-effort shell guardrails). Note: Cloud Shell `agy 1.5.0` auto-backgrounds `run_command` >10s (ending the turn early with `stopReason: 'end_turn'`), so long-running GCP LROs should use `--async` + fast polling or multi-turn `sessionId` resumption. Returns a jobId immediately (or after bounded waitMs up to 10s).",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["prompt"],
      properties: {
        prompt: {
          type: "string",
          description: "Bounded task prompt to run inside Cloud Shell.",
        },
        project: {
          type: "string",
          description: "Optional GCP launch project ID (validated and checked against GCP_CLOUDSHELL_ALLOWED_PROJECTS for host-side launch selection; does not narrow remote Cloud Shell account IAM).",
        },
        cwd: {
          type: "string",
          description: "Remote Cloud Shell working directory (absolute POSIX path or '~', default '/tmp').",
        },
        workspaceDir: {
          type: "string",
          description: "Optional remote Cloud Shell directory to expose via --add-dir.",
        },
        model: {
          type: "string",
          description: "Optional exact advertised Cloud Shell ACP model ID (e.g. 'gemini-4-neon-high').",
        },
        mode: {
          type: "string",
          description: "Optional ACP session mode ('plan', 'default', or break-glass 'accept-edits').",
        },
        agent: {
          type: "string",
          description: "Optional agy --agent name.",
        },
        sessionId: {
          type: "string",
          description:
            "Optional existing Cloud Shell ACP session ID to resume via session/load. Prior-turn updates replayed during session/load are isolated from the new job's output/toolCalls and counted in telemetry.replayedUpdates.",
        },
        authorizeSession: {
          type: "boolean",
          description: "Pass --authorize-session and run 28m keepalive (default true).",
        },
        timeoutMs: {
          type: "integer",
          minimum: 5000,
          maximum: 3600000,
          description: "End-to-end job timeout in milliseconds (default 600000).",
        },
        waitMs: {
          type: "integer",
          minimum: 0,
          maximum: 10000,
          description: "Optional initial wait up to 10000 ms before returning compact job status.",
        },
      },
    },
  },
  {
    name: "gcp_cloudshell_acp_status",
    description:
      "Read compact scrubbed status, telemetry, keepalive counts, and recent tool summaries for a Cloud Shell ACP job, with optional bounded waitMs up to 10s.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["jobId"],
      properties: {
        jobId: { type: "string", description: "Job ID returned by gcp_cloudshell_acp_delegate." },
        waitMs: {
          type: "integer",
          minimum: 0,
          maximum: 10000,
          description: "Optional wait up to 10000 ms for completion.",
        },
      },
    },
  },
  {
    name: "gcp_cloudshell_acp_result",
    description:
      "Read the bounded, secret-scrubbed output (`untrusted_content: true`), stopReason, sessionId, toolCalls, and permissionDecisions for a Cloud Shell ACP job, with optional bounded waitMs up to 300s.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["jobId"],
      properties: {
        jobId: { type: "string", description: "Job ID returned by gcp_cloudshell_acp_delegate." },
        waitMs: {
          type: "integer",
          minimum: 0,
          maximum: 300000,
          description: "Optional wait up to 300000 ms for completion.",
        },
      },
    },
  },
  {
    name: "gcp_cloudshell_acp_cancel",
    description:
      "Send ACP session/cancel and cleanly terminate the gcloud cloud-shell ssh process group for an active Cloud Shell ACP job.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["jobId"],
      properties: {
        jobId: { type: "string", description: "Job ID returned by gcp_cloudshell_acp_delegate." },
        reason: { type: "string", description: "Optional cancellation reason." },
      },
    },
  },
  {
    name: "gcp_cloudshell_route_gcloud",
    description:
      "Pure offline fail-closed classifier for a gcloud command argv against @google-cloud/gcloud-mcp's exact 10-command default_deny list, secret-exposure blocklist, credential/endpoint override guards, and verified read-only allowlist.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["args"],
      properties: {
        args: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description: "gcloud argument vector (e.g. ['projects', 'list', '--format=json'] or ['cloud-shell', 'ssh']).",
        },
      },
    },
  },
  {
    name: "gcp_cloudshell_plan",
    description:
      "Pure offline planner for Cloud Shell rails without touching network or credentials: 'acp' (raw non-PTY stdio), 'stream' (NDJSON / optional isolated named tmux co-pilot), 'remote-control', 'file' (port-8080 file/ls sidecar URL), or 'cdp' (new-tab-only isolated agent fallback).",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["rail"],
      properties: {
        rail: {
          type: "string",
          enum: ["acp", "stream", "remote-control", "file", "cdp"],
          description: "Bridge rail to plan.",
        },
        webHost: { type: "string", description: "Cloud Shell webHost (*.cloudshell.dev), required for acp/stream/remote-control/file." },
        project: { type: "string", description: "Optional GCP project ID." },
        workspaceDir: { type: "string", description: "Optional remote workspace directory for acp (--add-dir)." },
        agent: { type: "string", description: "Optional agy --agent name for acp." },
        prompt: { type: "string", description: "Prompt string for stream rail (unless bidirectional=true)." },
        bidirectional: { type: "boolean", description: "Enable bidirectional stream-json mode (raw stdio only, incompatible with tmux)." },
        mode: { type: "string", enum: ["plan", "accept-edits", "auto"], description: "agy mode for stream rail (default 'plan')." },
        effort: { type: "string", enum: ["low", "medium", "high", "xhigh", "max"], description: "agy effort for stream rail (default 'high')." },
        model: { type: "string", description: "Optional agy --model override for stream rail." },
        tmux: { type: "boolean", description: "Wrap stream run in detached isolated tmux session ai-shed-agy-<slug>." },
        slug: { type: "string", description: "Isolated slug for tmux or remote-control (refuses 0, cloudshell, default, main)." },
        outputLog: { type: "string", description: "Remote NDJSON output capture path when tmux=true." },
        action: { type: "string", enum: ["start", "status", "stop"], description: "Action for remote-control rail (default 'start')." },
        op: { type: "string", enum: ["file", "ls"], description: "Operation for file rail." },
        path: { type: "string", description: "Remote path inside Cloud Shell VM for file rail." },
        cdpEndpoint: { type: "string", description: "Loopback CDP endpoint for cdp rail (default 'http://127.0.0.1:9223')." },
        authuser: { type: "integer", minimum: 0, maximum: 10, description: "Google authuser index for cdp rail (default 1)." },
      },
    },
  },
]);

function toolResult(payload) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    isError: false,
  };
}

function toolError(error) {
  const payload = error instanceof BridgePolicyError
    ? { status: "error", error: { code: error.code, message: scrubGcpText(error.message), details: error.details } }
    : { status: "error", error: { code: error?.code ?? "BRIDGE_ERROR", message: scrubGcpText(error?.message ?? String(error)) } };
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    isError: true,
  };
}

export function executePlanTool(args = {}) {
  const rail = args.rail;
  if (rail === "acp") {
    const remote = buildAgyAcpRemoteCommand({
      projectId: args.project ?? null,
      workspaceDir: args.workspaceDir ?? "~",
      agent: args.agent ?? null,
    });
    return buildCloudShellTunnelPlan({
      webHost: args.webHost,
      remoteCommand: remote,
      projectId: args.project ?? null,
      requestTty: false,
    });
  }
  if (rail === "stream") {
    if (args.bidirectional && args.tmux) {
      throw new BridgePolicyError(
        "INVALID_COMBINATION",
        "bidirectional stream-json requires raw SSH stdio and cannot be combined with detached tmux",
      );
    }
    const inner = buildAgyStreamJsonCommand({
      prompt: args.prompt ?? null,
      projectId: args.project ?? null,
      mode: args.mode ?? "plan",
      effort: args.effort ?? "high",
      model: args.model ?? null,
      bidirectionalNdjson: Boolean(args.bidirectional),
    });
    let remote = inner;
    let extra = {};
    if (args.tmux) {
      const cleanSlug = validateSessionSlug(args.slug ?? "stream-worker");
      const logPath = args.outputLog ?? `/tmp/ai-shed-agy-${cleanSlug}.ndjson`;
      remote = buildTmuxAgyCommand({
        slug: cleanSlug,
        innerCommand: inner,
        detach: true,
        outputLogPath: logPath,
      });
      extra = {
        tmux_session: `ai-shed-agy-${cleanSlug}`,
        output_log_path: logPath,
        output_log_file_url: buildCloudShellFileUrl(args.webHost, { operation: "file", remotePath: logPath }),
      };
    }
    const plan = buildCloudShellTunnelPlan({
      webHost: args.webHost,
      remoteCommand: remote,
      projectId: args.project ?? null,
      requestTty: false,
    });
    return { ...plan, ...extra };
  }
  if (rail === "remote-control") {
    const remote = buildAgyRemoteControlCommand({
      slug: args.slug ?? "remote-worker",
      action: args.action ?? "start",
      projectId: args.project ?? null,
    });
    return buildCloudShellTunnelPlan({
      webHost: args.webHost,
      remoteCommand: remote,
      projectId: args.project ?? null,
      requestTty: false,
    });
  }
  if (rail === "file") {
    const url = buildCloudShellFileUrl(args.webHost, { operation: args.op, remotePath: args.path });
    return {
      web_host: validateWebHost(args.webHost),
      operation: args.op,
      path: args.path,
      url,
    };
  }
  if (rail === "cdp") {
    return planCdpBrowserFallback({
      cdpEndpoint: args.cdpEndpoint ?? "http://127.0.0.1:9223",
      authuser: args.authuser ?? 1,
    });
  }
  throw new BridgePolicyError("INVALID_RAIL", `Unsupported plan rail: ${JSON.stringify(rail)}`);
}

export function createServerHandler(deps = {}) {
  const broker = deps.broker ?? new CloudShellAcpBroker({ env: deps.env ?? process.env });

  const dispatch = async (message) => {
    if (!message || typeof message !== "object" || message.jsonrpc !== "2.0") {
      return { jsonrpc: "2.0", id: message?.id ?? null, error: { code: -32600, message: "Invalid Request" } };
    }
    const { id, method, params } = message;
    const isNotification = id === undefined;
    const reply = (result) => (isNotification ? null : { jsonrpc: "2.0", id, result });
    const fail = (code, errMessage) => (isNotification ? null : { jsonrpc: "2.0", id, error: { code, message: errMessage } });

    switch (method) {
      case "initialize":
        return reply({
          protocolVersion: params?.protocolVersion ?? DEFAULT_PROTOCOL,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        });
      case "notifications/initialized":
        return null;
      case "ping":
        return reply({});
      case "tools/list":
        return reply({ tools: TOOLS });
      case "tools/call": {
        const name = params?.name;
        const rawArgs = params?.arguments;
        if (rawArgs !== undefined && (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs))) {
          return fail(-32602, "Tool arguments must be a JSON object");
        }
        const args = rawArgs ?? {};
        try {
          switch (name) {
            case "gcp_cloudshell_acp_readiness":
              return reply(toolResult(await broker.readiness(args)));
            case "gcp_cloudshell_acp_delegate":
              return reply(toolResult(await broker.delegate(args)));
            case "gcp_cloudshell_acp_status":
              return reply(toolResult(await broker.status(args)));
            case "gcp_cloudshell_acp_result":
              return reply(toolResult(await broker.result(args)));
            case "gcp_cloudshell_acp_cancel":
              return reply(toolResult(await broker.cancel(args)));
            case "gcp_cloudshell_route_gcloud":
              return reply(toolResult(classifyGcloudMcpRoute(args?.args)));
            case "gcp_cloudshell_plan":
              return reply(toolResult(executePlanTool(args)));
            default:
              return fail(-32602, `Unknown tool: ${name}`);
          }
        } catch (error) {
          return reply(toolError(error));
        }
      }
      default:
        if (typeof method === "string" && method.startsWith("notifications/")) return null;
        return fail(-32601, `Method not found: ${method}`);
    }
  };

  dispatch.broker = broker;
  return dispatch;
}

export async function handle(message, deps = {}) {
  return createServerHandler(deps)(message);
}

function serve(env = process.env) {
  const dispatch = createServerHandler({ env });
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const inFlight = new Set();
  const write = (response) => {
    if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
  };
  lines.on("line", (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    const p = (async () => {
      try {
        write(await dispatch(message));
      } catch {
        write({ jsonrpc: "2.0", id: message?.id ?? null, error: { code: -32603, message: "Internal error" } });
      }
    })();
    inFlight.add(p);
    p.finally(() => inFlight.delete(p));
  });
  const shutdown = () => {
    void dispatch.broker.shutdown().finally(() => process.exit(0));
  };
  lines.on("close", () => {
    void Promise.allSettled([...inFlight]).finally(() => dispatch.broker.shutdown());
  });
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

function parseFlagValue(argv, flag) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === flag && i + 1 < argv.length) return argv[i + 1];
    if (argv[i].startsWith(`${flag}=`)) return argv[i].slice(flag.length + 1);
  }
  return null;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  if (argv.includes("--check")) {
    const broker = new CloudShellAcpBroker({ env });
    const status = await broker.checkLocal();
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    return;
  }
  if (argv.includes("--probe")) {
    const broker = new CloudShellAcpBroker({ env });
    const project = parseFlagValue(argv, "--project");
    const status = await broker.readiness({ project, probe: true });
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    if (!status.probe?.ok) process.exitCode = 1;
    return;
  }
  serve(env);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main();
}
