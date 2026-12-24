// The shared remote-shed runner (../acp-runtime/shed) bound to this bridge's
// MCP SDK and zod, which acp-runtime does not depend on. server.mjs serves the
// shed from here in --transport http mode; the shed tests import it from here.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import { startRemoteShedHost as startSharedRemoteShedHost } from "../acp-runtime/shed/http-host.mjs";
import { createShedMcpServer as createSharedShedMcpServer } from "../acp-runtime/shed/tools.mjs";

export * from "../acp-runtime/shed/tasks.mjs";
export * from "../acp-runtime/shed/tools.mjs";
export * from "../acp-runtime/shed/http-host.mjs";
export * from "../acp-runtime/shed/grokbot-receipts.mjs";
export {
  createGrokbotReceiptAuthenticator,
  TAILNET_GROKBOT_RECEIPTS_ENV,
  verifyGrokbotReceiptCaller,
} from "../acp-runtime/access-auth.mjs";

export function createShedMcpServer(runner, caller) {
  return createSharedShedMcpServer(runner, caller, { McpServer, z });
}

export function startRemoteShedHost(options = {}) {
  return startSharedRemoteShedHost({ ...options, sdk: { StreamableHTTPServerTransport, isInitializeRequest } });
}
