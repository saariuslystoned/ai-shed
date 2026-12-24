#!/usr/bin/env node
// Standalone muse-agent-acp entry (the argv an ACP client registry runs).
// The implementation lives in muse-acp/adapter/ so the prepared
// AI Shed runtime tree resolves @agentclientprotocol/sdk from the
// muse-acp bridge's own node_modules.
import "../muse-acp/adapter/server.mjs";
