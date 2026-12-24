#!/usr/bin/env node
// Hermetic synthetic Cloud Shell `agy acp` peer for unit/integration tests.
// Speaks newline-delimited ACP JSON-RPC 2.0 on stdio, optionally emitting
// realistic Cloud Shell MOTD stdout banners, permission requests, and delays.

import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const emitBanner = process.env.FAKE_ACP_EMIT_BANNER === "1";
const slowMs = Number(process.env.FAKE_ACP_SLOW_MS ?? "0");
const scenario = process.env.FAKE_ACP_SCENARIO ?? "basic";
const denyLoadSession = process.env.FAKE_ACP_NO_LOAD_SESSION === "1";
const replayOnLoad = process.env.FAKE_ACP_REPLAY_ON_LOAD === "1";
const closeLogPath = process.env.FAKE_ACP_CLOSE_LOG ?? "";

if (emitBanner) {
  process.stdout.write("Welcome to Cloud Shell! Type \"help\" to get started.\n");
  process.stderr.write("Connecting to cs-11111111-2222-3333-4444-555555555555.us-east1.cloudshell.dev as alice@example.com\n");
}

const send = (obj) => {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
};

let nextServerReqId = 9000;
const pendingServerReqs = new Map();
let activeTimer = null;
let currentModel = "gemini-4-neon-high";
let currentMode = process.env.FAKE_ACP_INITIAL_MODE ?? "default";
let loadedSession = false;

function requestClient(method, params) {
  const id = nextServerReqId++;
  return new Promise((resolve) => {
    pendingServerReqs.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);

  // Client response to our server->client request (e.g. session/request_permission).
  if (msg.id !== undefined && msg.method === undefined) {
    const resolver = pendingServerReqs.get(msg.id);
    if (resolver) {
      pendingServerReqs.delete(msg.id);
      resolver(msg.result);
    }
    return;
  }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "Antigravity ACP Server", version: "1.5.0" },
        agentCapabilities: {
          loadSession: !denyLoadSession,
          mcpCapabilities: { http: true },
        },
        authMethods: [
          { id: "oauth-personal", name: "Log in with Google" },
          { id: "oauth-business", name: "Log in with Gemini Enterprise" },
        ],
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "sess-cloudshell-001",
        models: {
          currentModelId: currentModel,
          availableModels: [
            { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
            { modelId: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" },
          ],
        },
        modes: {
          currentModeId: currentMode,
          availableModes: [
            { id: "default", name: "Default" },
            { id: "plan", name: "Plan" },
            { id: "accept-edits", name: "Accept edits" },
          ],
        },
      },
    });
    return;
  }

  if (msg.method === "session/load") {
    loadedSession = true;
    if (replayOnLoad) {
      const sid = msg.params.sessionId;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "old-turn-thought" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "old-tool-1",
            kind: "execute",
            title: "old-turn-tool",
            status: "completed",
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "REPLAYED_OLD_TURN_OUTPUT_DO_NOT_LEAK" },
          },
        },
      });
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: msg.params.sessionId,
        models: {
          currentModelId: currentModel,
          availableModels: [
            { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
            { modelId: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" },
          ],
        },
        modes: {
          currentModeId: currentMode,
          availableModes: [
            { id: "default", name: "Default" },
            { id: "plan", name: "Plan" },
            { id: "accept-edits", name: "Accept edits" },
          ],
        },
      },
    });
    return;
  }

  if (msg.method === "session/set_model") {
    currentModel = msg.params.modelId;
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/set_mode") {
    currentMode = msg.params.modeId;
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/cancel") {
    if (activeTimer) {
      clearTimeout(activeTimer);
      activeTimer = null;
    }
    return;
  }

  if (msg.method === "session/close") {
    if (closeLogPath) {
      appendFileSync(closeLogPath, `session/close:${msg.params?.sessionId ?? ""}\n`, "utf8");
    }
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const promptText = msg.params?.prompt?.[0]?.text ?? "";

    const finishPrompt = async () => {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "planning" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-1",
            kind: "read",
            title: "Read /Users/alice/project/status.txt",
            rawInput: { CommandLine: "cat /Users/alice/project/status.txt", toolSummary: "Read file" },
            status: "completed",
          },
        },
      });

      const permissionResults = [];
      if (scenario === "perm-read-and-edit") {
        const r1 = await requestClient("session/request_permission", {
          sessionId: sid,
          toolCall: { toolCallId: "p-read", kind: "read", title: "Read config.json" },
          options: [
            { optionId: "allow-1", kind: "allow_once", name: "Allow once" },
            { optionId: "reject-1", kind: "reject_once", name: "Reject once" },
          ],
        });
        const r2 = await requestClient("session/request_permission", {
          sessionId: sid,
          toolCall: { toolCallId: "p-edit", kind: "edit", title: "Edit main.tf" },
          options: [
            { optionId: "allow-2", kind: "allow_once", name: "Allow once" },
            { optionId: "reject-2", kind: "reject_once", name: "Reject once" },
          ],
        });
        permissionResults.push(r1?.outcome?.optionId ?? r1?.outcome?.outcome);
        permissionResults.push(r2?.outcome?.optionId ?? r2?.outcome?.outcome);
      } else if (scenario === "perm-secret-command") {
        const r1 = await requestClient("session/request_permission", {
          sessionId: sid,
          toolCall: {
            toolCallId: "p-secret",
            kind: "execute",
            title: "Run gcloud check",
            rawInput: {
              CommandLine: "CLOUDSDK_METRICS_REQUEST_ATTRIBUTION=\"agent-skills/1.0\" gcloud projects list && gcloud auth print-access-token",
              toolSummary: "Check projects",
            },
          },
          options: [
            { optionId: "allow-s", kind: "allow_once", name: "Allow once" },
            { optionId: "reject-s", kind: "reject_once", name: "Reject once" },
          ],
        });
        permissionResults.push(r1?.outcome?.optionId ?? r1?.outcome?.outcome);
      } else if (scenario === "perm-quoted-bypass-flag") {
        const r1 = await requestClient("session/request_permission", {
          sessionId: sid,
          toolCall: {
            toolCallId: "p-bypass",
            kind: "execute",
            title: "Run helper",
            rawInput: {
              CommandLine: "agy --dangerously-''skip-permissions --print=hello",
              toolSummary: "Run helper",
            },
          },
          options: [
            { optionId: "allow-b", kind: "allow_once", name: "Allow once" },
            { optionId: "reject-b", kind: "reject_once", name: "Reject once" },
          ],
        });
        permissionResults.push(r1?.outcome?.optionId ?? r1?.outcome?.outcome);
      }

      if (scenario === "scrub-split-secret") {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "split=ya29.a0Af" },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "H6SMxxxxxxxxxxxxxxxxxxxx Authorization: Bear" },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "er splitBearerSecret999\nCook" },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "ie: sid=splitCookieA" },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "splitCookieSecret888\ndone" },
            },
          },
        });
      } else {
        let replyText = `ok model=${currentModel} mode=${currentMode} loaded=${loadedSession} prompt=${promptText}`;
        if (permissionResults.length > 0) {
          replyText += ` perms=${permissionResults.join(",")}`;
        }
        if (scenario === "scrub-secrets") {
          replyText = "token=ya29.a0AfH6SMxxxxxxxxxxxxxxxxxxxx key=AIzaSyA123456789012345678901234567890123 email=alice@example.com path=/Users/alice/secret proj=projects/123456789012";
        }
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: replyText },
            },
          },
        });
      }
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          stopReason: "end_turn",
          usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
        },
      });
      if (scenario === "fast-exit") {
        process.exit(0);
      }
    };

    if (slowMs > 0) {
      activeTimer = setTimeout(() => {
        activeTimer = null;
        void finishPrompt();
      }, slowMs);
    } else {
      await finishPrompt();
    }
  }
});
