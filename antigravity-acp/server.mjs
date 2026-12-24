#!/usr/bin/env node

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AntigravityAcpBroker } from "./broker.mjs";
import { createAntigravityMcpServer } from "./tools.mjs";
import {
  createGrokbotReceiptAuthenticator,
  createGrokbotReceiptStore,
  createShedMcpServer,
  resolveTransport,
  ShedTaskRunner,
  startRemoteShedHost,
} from "./shed.mjs";
import { createRemoteAuthenticator, createViewerAuthenticator } from "../acp-runtime/access-auth.mjs";
import { configuredEnv } from "../acp-runtime/owner-config.mjs";

const env = configuredEnv();
const transportMode = resolveTransport({ argv: process.argv.slice(2), env });

let closeHost = async () => {};
let closeBrokers = async () => {};
if (transportMode === "http") {
  // Remote shed: Streamable HTTP on loopback only, published by Cloudflare
  // Tunnel + Access or Tailscale Serve + bearer auth. Only the narrow
  // shed_task_* tools are served; broker contracts (pinned runtime,
  // oauth-personal, no API-key fallback, permission mode from this process
  // env) are unchanged. When SAARIUS_ACP_AGENT_USER is set (golive-011),
  // ShedTaskRunner starts each harness broker inside a child worker running as
  // that non-admin macOS user.
  let brokers;
  if (!env.SAARIUS_ACP_AGENT_USER?.trim()) {
    const broker = await new AntigravityAcpBroker().init();
    const { MuseAcpBroker } = await import("../muse-acp/broker.mjs");
    const museBroker = await new MuseAcpBroker().init();
    brokers = { antigravity: broker, muse: museBroker };
  }
  const authenticate = createRemoteAuthenticator({ env });
  const viewerAuthenticate = createViewerAuthenticator({ env });
  const grokbotReceiptAuthenticate = createGrokbotReceiptAuthenticator({ env });
  const grokbotReceiptStore = grokbotReceiptAuthenticate ? createGrokbotReceiptStore({ env }) : null;
  const runner = await new ShedTaskRunner({
    ...(brokers ? { brokers } : {}),
    env,
  }).init();
  // The issue builder (../builder) claims jobs from the builder queue
  // when both its GitHub App and queue URL are configured.
  let builder = null;
  if (env.SAARIUS_BUILDER_GITHUB_APP_ID?.trim() && env.SAARIUS_BUILDER_QUEUE_URL?.trim()) {
    const { Builder } = await import("../builder/builder.mjs");
    builder = await new Builder({ runner, env }).init();
  }
  const host = await startRemoteShedHost({
    env,
    bridge: "antigravity-acp",
    authenticate,
    // Read-only session viewer; disabled (404) unless viewer Access or Tailnet viewer env is set.
    viewerAuthenticate,
    viewSession: (sessionId) => runner.viewSession(sessionId),
    // Append-only Grok Bot receipts; disabled (404) unless SAARIUS_ACP_TAILNET_GROKBOT_RECEIPTS is set.
    grokbotReceiptAuthenticate,
    grokbotReceiptStore,
    createServer: (caller) => createShedMcpServer(runner, caller),
  });
  closeHost = async () => {
    await builder?.close();
    await host.close();
  };
  closeBrokers = () => runner.closeBrokers();
} else {
  const broker = await new AntigravityAcpBroker().init();
  closeBrokers = () => Promise.allSettled([broker.close()]);
  const server = createAntigravityMcpServer(broker);
  await server.connect(new StdioServerTransport());
}

const shutdown = async () => {
  await closeHost();
  await closeBrokers();
  process.exit(0);
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
