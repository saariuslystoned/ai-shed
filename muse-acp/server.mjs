#!/usr/bin/env node

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { BridgeError, MuseAcpBroker } from "./broker.mjs";
import { createMuseMcpServer } from "./tools.mjs";

// muse-acp serves stdio only. The remote shed (HTTP) runs from antigravity-acp
// and starts Muse tasks through the shared runner in ../acp-runtime/shed.
const transportFlag = process.argv.indexOf("--transport");
const transport = (transportFlag >= 0 ? process.argv[transportFlag + 1] : process.env.SAARIUS_ACP_TRANSPORT)?.trim() || "stdio";
if (transport !== "stdio") {
  throw new BridgeError("TRANSPORT_INVALID", "muse-acp serves stdio only; the remote shed runs from antigravity-acp", { transport });
}

const broker = await new MuseAcpBroker().init();
const server = createMuseMcpServer(broker);
await server.connect(new StdioServerTransport());

const shutdown = async () => {
  await broker.close();
  process.exit(0);
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
