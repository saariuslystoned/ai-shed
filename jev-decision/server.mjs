#!/usr/bin/env node
// Deprecated compatibility entrypoint preserved during the 0.2.5 namespace
// transition so unchanged manual MCP configs launching `jev-decision/server.mjs`
// and installed callers expecting `jev-decision` continue working without
// disruption. New configurations should use `decision-switch/server.mjs`.

import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { handle, main, TOOLS } from "../decision-switch/server.mjs";

export { handle, main, TOOLS };

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2));
}
