#!/usr/bin/env node
// Explicit operator utility. Planning does not initialize/reconcile all jobs.
import { pathToFileURL } from "node:url";
import path from "node:path";
import { realpathSync } from "node:fs";
import { inspectRuntime, repoRootFromModule, setupCommand, RuntimeStoreError } from "./runtime-store.mjs";

export async function main(argv = process.argv.slice(2)) {
  if (argv.includes("--help")) {
    console.log("Usage: node acp-runtime/recover.mjs --lane antigravity|cursor|grok|muse --state-root ABSOLUTE --job UUID --conversation ID --expected-binder ID [--workspace ABSOLUTE] [--apply]\nDefaults to a plan. Apply only after human approval of exact ownership evidence. Never kills processes.");
    return;
  }
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--apply") options.apply = true;
    else if (["--lane", "--state-root", "--job", "--conversation", "--expected-binder", "--workspace"].includes(argv[i])) {
      if (!argv[i + 1] || argv[i + 1].startsWith("--")) throw new Error(`Missing value for ${argv[i]}`);
      options[argv[i].slice(2)] = argv[++i];
    } else throw new Error(`Unknown argument ${argv[i]}`);
  }
  if (!["antigravity", "cursor", "grok", "muse"].includes(options.lane) || !options["state-root"]?.startsWith("/")) throw new Error("Explicit lane and absolute state root required");
  if (options.workspace !== undefined && !path.isAbsolute(options.workspace)) throw new Error("Workspace must be an absolute path when provided");
  const bridge = `${options.lane}-acp`;
  const ready = await inspectRuntime({ repoRoot: repoRootFromModule(), bridge });
  if (ready.state !== "ready") throw new RuntimeStoreError("RUNTIME_SETUP_REQUIRED", "Recovery requires the prepared, integrity-checked bridge runtime", {
    state: ready.state, setup: setupCommand(bridge, { replaceInvalid: ready.state === "invalid" }), ...(ready.failure ?? {}),
  });
  const module = await import(pathToFileURL(path.join(ready.root, bridge, "broker.mjs")).href);
  const Broker = module[{ antigravity: "AntigravityAcpBroker", cursor: "CursorAcpBroker", grok: "GrokAcpBroker", muse: "MuseAcpBroker" }[options.lane]];
  const broker = new Broker({ stateRoot: options["state-root"], runtime: {} });
  const probe = await broker.inspectProcess(process.pid);
  if (probe.status !== "alive" || !probe.startTime) throw new Error("Recovery process identity unobservable");
  broker.startTime = probe.startTime;
  console.log(JSON.stringify(await broker.recoverConversation({
    jobId: options.job, hostConversationId: options.conversation,
    expectedBinderId: options["expected-binder"],
    ...(options.workspace !== undefined ? { workspace: options.workspace } : {}),
    apply: options.apply ?? false,
  }), null, 2));
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((error) => { console.error(JSON.stringify({ code: error.code ?? "RECOVERY_ERROR", message: error.message, details: error.details })); process.exitCode = 1; });
}
