#!/usr/bin/env node
// Dependency-free stdio MCP server wrapping the official `gemini-api` CLI
// (`--agent-mode --no-interactive -o json`) so harnesses connected to ai-shed
// can invoke Gemini multimodal and Deep Research capabilities without exposing
// GEMINI_API_KEY into worker shells.
//
//   node gemini-tools/server.mjs           MCP server on stdio
//   node gemini-tools/server.mjs --check   local readiness check (no network, no key value)

import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import {
  ALLOWED_IMAGE_MIME_TYPES,
  ALLOWED_IMAGE_SIZES,
  ALLOWED_RESEARCH_AGENTS,
  ALLOWED_TRANSCRIBE_FORMATS,
  ALLOWED_VIDEO_RESOLUTIONS,
  createGeminiToolsClient,
  errorPayload,
} from "./client.mjs";

const SERVER_INFO = { name: "gemini-tools", version: "0.2.8" };
const DEFAULT_PROTOCOL = "2025-06-18";

const READ_ONLY_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
});

export const TOOLS = Object.freeze([
  {
    name: "gemini_tools_readiness",
    description:
      "Check `gemini-api` binary availability, CLI version and `whoami` status, credential presence (boolean + source name only, never printing key values), and active scope policy without touching the network.",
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
    name: "gemini_image",
    description:
      "Generate or edit an image via `gemini-api image --no-interactive --agent-mode -o json` and save it under the bounded output directory. Image sizes up to 2K are enabled by default; 4K requires GEMINI_TOOLS_ALLOW_4K_IMAGE=1 or scope `image_4k`.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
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
          description: "Image generation or editing prompt.",
        },
        inputPaths: {
          type: "array",
          items: { type: "string" },
          description: "Optional reference inputs (local paths, files/<id> URIs, or YouTube URLs).",
        },
        aspectRatio: {
          type: "string",
          description: "Optional output aspect ratio (e.g. '1:1', '16:9', '4:3').",
        },
        imageSize: {
          type: "string",
          enum: [...ALLOWED_IMAGE_SIZES],
          description: "Optional output image size (512, 1K, 2K; 4K requires explicit elevation).",
        },
        model: {
          type: "string",
          description: "Optional image model override (defaults to CLI preset gemini-nano-banana-2.1).",
        },
        outputMimeType: {
          type: "string",
          enum: [...ALLOWED_IMAGE_MIME_TYPES],
          description: "Optional output image MIME type (image/png, image/jpeg).",
        },
        previousInteractionId: {
          type: "string",
          description: "Optional prior interaction ID to edit a previously generated image.",
        },
        outputDir: {
          type: "string",
          description: "Optional subdirectory inside the configured output root (no '..' traversal).",
        },
        filename: {
          type: "string",
          description: "Optional safe single-segment filename inside outputDir (e.g. 'hero.png').",
        },
        overwrite: {
          type: "boolean",
          description: "Allow replacing an existing artifact at the target or CLI-normalized extension path (default: false).",
        },
      },
    },
  },
  {
    name: "gemini_analyze",
    description:
      "Analyze one or more local files, `files/<id>` URIs, or YouTube URLs via `gemini-api analyze` (or `gemini-api generate --stream=false --body ...` with `store: false` when a JSON output `schema` is supplied).",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["question", "inputs"],
      properties: {
        question: {
          type: "string",
          description: "Question or instruction to run against the supplied inputs.",
        },
        inputs: {
          type: "array",
          minItems: 1,
          items: { type: "string" },
          description: "One or more local paths, files/<id> URIs, or https:// YouTube URLs.",
        },
        model: {
          type: "string",
          description: "Optional model override (defaults to CLI preset gemini-4-hydrogen).",
        },
        system: {
          type: "string",
          description: "Optional system instruction to steer the analysis.",
        },
        mimeType: {
          type: "string",
          description: "Optional MIME type override (supported only when inputs has a single item).",
        },
        schema: {
          type: "object",
          description: "Optional JSON Schema constraining structured JSON output via `--body` (`store: false`).",
        },
      },
    },
  },
  {
    name: "gemini_transcribe",
    description:
      "Transcribe an audio or video local file or `files/<id>` URI via `gemini-api transcribe --no-interactive --agent-mode -o json` and write the transcript under the bounded output directory.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["input"],
      properties: {
        input: {
          type: "string",
          description: "Local audio/video path or files/<id> URI (YouTube URLs are not supported by transcribe).",
        },
        format: {
          type: "string",
          enum: [...ALLOWED_TRANSCRIBE_FORMATS],
          description: "Transcript format: md (default), text, json, or srt.",
        },
        noSpeakers: {
          type: "boolean",
          description: "Disable speaker labels (--no-speakers).",
        },
        noTimestamps: {
          type: "boolean",
          description: "Disable timestamps (--no-timestamps; ignored for srt).",
        },
        model: {
          type: "string",
          description: "Optional transcription model override.",
        },
        mimeType: {
          type: "string",
          description: "Optional MIME type override.",
        },
        outputDir: {
          type: "string",
          description: "Optional subdirectory inside the configured output root.",
        },
        filename: {
          type: "string",
          description: "Optional safe single-segment filename inside outputDir.",
        },
        overwrite: {
          type: "boolean",
          description: "Allow replacing an existing artifact at the target or CLI-normalized extension path (default: false).",
        },
      },
    },
  },
  {
    name: "gemini_tts",
    description:
      "Synthesize speech (24 kHz WAV) via `gemini-api tts`. Disabled by default due to higher per-call cost; enable with GEMINI_TOOLS_ENABLE_MEDIA_AV=1 or scope `tts` in GEMINI_TOOLS_SCOPES.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["text"],
      properties: {
        text: {
          type: "string",
          description: "Verbatim text to speak.",
        },
        voice: {
          type: "string",
          description: "Optional single-speaker voice name or voice_<id> (e.g. Kore, Puck).",
        },
        multiSpeaker: {
          type: "string",
          description: "Optional multi-speaker map, e.g. 'Alice=Kore,Bob=Puck' (mutually exclusive with voice).",
        },
        language: {
          type: "string",
          description: "Optional BCP-47 language hint (e.g. 'en-US').",
        },
        style: {
          type: "string",
          description: "Optional delivery style direction.",
        },
        model: {
          type: "string",
          description: "Optional TTS model override.",
        },
        outputDir: {
          type: "string",
          description: "Optional subdirectory inside the configured output root.",
        },
        filename: {
          type: "string",
          description: "Optional safe single-segment filename inside outputDir.",
        },
        overwrite: {
          type: "boolean",
          description: "Allow replacing an existing artifact at the target or CLI-normalized extension path (default: false).",
        },
      },
    },
  },
  {
    name: "gemini_video",
    description:
      "Start an async video generation job (`prompt`, returns jobId via `gemini-api video --async`) or resume/download an existing job (`resumeId`, via `gemini-api video --resume`). Disabled by default due to higher per-call cost; enable with GEMINI_TOOLS_ENABLE_MEDIA_AV=1 or scope `video` in GEMINI_TOOLS_SCOPES.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        prompt: {
          type: "string",
          description: "Video generation prompt (starts an async job; mutually exclusive with resumeId).",
        },
        resumeId: {
          type: "string",
          description: "Existing video job/interaction ID to resume and download (mutually exclusive with prompt).",
        },
        inputPaths: {
          type: "array",
          items: { type: "string" },
          description: "Optional reference inputs for prompt mode.",
        },
        aspectRatio: {
          type: "string",
          description: "Optional output aspect ratio (e.g. '16:9', '9:16').",
        },
        resolution: {
          type: "string",
          enum: [...ALLOWED_VIDEO_RESOLUTIONS],
          description: "Optional output resolution (360p, 720p, 1080p; 4k requires GEMINI_TOOLS_ALLOW_4K_VIDEO=1).",
        },
        model: {
          type: "string",
          description: "Optional video model override (defaults to gemini-omni-1.2-flash).",
        },
        previousInteractionId: {
          type: "string",
          description: "Optional prior interaction ID to extend or edit a video.",
        },
        pollTimeout: {
          type: "string",
          description: "Optional polling deadline for resumeId mode (positive Go duration up to '15m', e.g. '2m', '8m').",
        },
        outputDir: {
          type: "string",
          description: "Optional subdirectory inside the configured output root (for resumeId mode).",
        },
        filename: {
          type: "string",
          description: "Optional safe single-segment filename inside outputDir (for resumeId mode).",
        },
        overwrite: {
          type: "boolean",
          description: "Allow replacing an existing artifact at the target or CLI-normalized extension path (for resumeId mode; default: false).",
        },
      },
    },
  },
  {
    name: "gemini_research_start",
    description:
      "Start a background Gemini Deep Research run via `gemini-api agent run --agent <agent> --background --no-interactive --agent-mode -o json`. Defaults to `deep-research-preview-04-2026`; `deep-research-max-preview-04-2026` requires GEMINI_TOOLS_ENABLE_DEEP_RESEARCH_MAX=1 or scope `deep_research_max`.",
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
          description: "Deep Research prompt or research question.",
        },
        agent: {
          type: "string",
          enum: [...ALLOWED_RESEARCH_AGENTS],
          description: "Managed Deep Research agent (default: deep-research-preview-04-2026).",
        },
        inputPaths: {
          type: "array",
          items: { type: "string" },
          description: "Optional reference inputs (local paths, files/<id> URIs, or YouTube URLs).",
        },
        previousInteractionId: {
          type: "string",
          description: "Optional prior interaction ID to continue a research session.",
        },
      },
    },
  },
  {
    name: "gemini_research_status",
    description:
      "Poll a background Deep Research run via `gemini-api agent status --id <runId> --no-interactive --agent-mode -o json`, returning clean status, extracted report text, and usage.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["runId"],
      properties: {
        runId: {
          type: "string",
          description: "Interaction run ID returned by gemini_research_start (e.g. 'v1_...').",
        },
        includeInput: {
          type: "boolean",
          description: "Include original input in the response (--include-input).",
        },
      },
    },
  },
]);

function toolResult(payload) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: payload?.status === "error",
  };
}

export function createServerHandler(deps = {}) {
  const client = deps.client ?? createGeminiToolsClient(deps);
  const inFlight = new Map();

  return async function handle(message) {
    if (!message || typeof message !== "object" || message.jsonrpc !== "2.0") {
      return { jsonrpc: "2.0", id: message?.id ?? null, error: { code: -32600, message: "Invalid Request" } };
    }
    const { id, method, params } = message;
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
        return reply({ tools: TOOLS });
      case "notifications/cancelled": {
        const reqId = params?.requestId;
        if (reqId !== undefined && reqId !== null && inFlight.has(reqId)) {
          inFlight.get(reqId).abort();
        }
        return null;
      }
      case "tools/call": {
        const name = params?.name;
        const rawArgs = params?.arguments;
        if (rawArgs !== undefined && (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs))) {
          return fail(-32602, "Tool arguments must be a JSON object");
        }
        const args = rawArgs ?? {};
        const controller = isRequest ? new AbortController() : null;
        if (controller) inFlight.set(id, controller);
        const callOpts = controller ? { signal: controller.signal } : {};
        try {
          switch (name) {
            case "gemini_tools_readiness":
              return reply(toolResult(await client.readiness()));
            case "gemini_image":
              return reply(toolResult(await client.image(args, callOpts)));
            case "gemini_analyze":
              return reply(toolResult(await client.analyze(args, callOpts)));
            case "gemini_transcribe":
              return reply(toolResult(await client.transcribe(args, callOpts)));
            case "gemini_tts":
              return reply(toolResult(await client.tts(args, callOpts)));
            case "gemini_video":
              return reply(toolResult(await client.video(args, callOpts)));
            case "gemini_research_start":
              return reply(toolResult(await client.researchStart(args, callOpts)));
            case "gemini_research_status":
              return reply(toolResult(await client.researchStatus(args, callOpts)));
            default:
              return fail(-32602, `Unknown tool: ${name}`);
          }
        } catch (err) {
          return reply(
            toolResult(errorPayload("INTERNAL_ERROR", err instanceof Error ? err.message : "Unexpected tool error.")),
          );
        } finally {
          if (controller) inFlight.delete(id);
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

function serve(env = process.env) {
  const dispatch = createServerHandler({ env });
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
    const client = createGeminiToolsClient({ env });
    const status = await client.readiness();
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    return;
  }
  if (argv.length > 0) {
    process.stderr.write("Usage: node gemini-tools/server.mjs [--check]\n");
    process.exitCode = 2;
    return;
  }
  serve(env);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await main();
}
