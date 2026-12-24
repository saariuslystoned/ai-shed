#!/usr/bin/env node
import { prepareRuntime, repoRootFromModule, bridgeNames, RuntimeStoreError } from "./runtime-store.mjs";

function report(value, code = 0) {
  console.log(JSON.stringify(value));
  process.exitCode = code;
}

async function main() {
  const args = process.argv.slice(2);
  const supported = bridgeNames();
  const usage = `prepare.mjs (--bridge <${supported.join("|")}> | --all) [--replace-invalid]`;

  let mode = null;
  let bridge = null;
  let replaceInvalid = false;

  if (args[0] === "--all") {
    mode = "all";
    if (args.length === 1) {
      replaceInvalid = false;
    } else if (args.length === 2 && args[1] === "--replace-invalid") {
      replaceInvalid = true;
    } else {
      report({ ok: false, code: "INVALID_ARGUMENT", usage }, 2);
      return;
    }
  } else if (args[0] === "--bridge") {
    mode = "bridge";
    bridge = args[1];
    if (!bridge || !supported.includes(bridge)) {
      report({ ok: false, code: "INVALID_ARGUMENT", usage }, 2);
      return;
    }
    if (args.length === 2) {
      replaceInvalid = false;
    } else if (args.length === 3 && args[2] === "--replace-invalid") {
      replaceInvalid = true;
    } else {
      report({ ok: false, code: "INVALID_ARGUMENT", usage }, 2);
      return;
    }
  } else {
    report({ ok: false, code: "INVALID_ARGUMENT", usage }, 2);
    return;
  }

  const repoRoot = repoRootFromModule();

  if (mode === "bridge") {
    try {
      const result = await prepareRuntime({ repoRoot, bridge, replaceInvalid });
      report({
        ok: true,
        code: result.reused ? "RUNTIME_REUSED" : "RUNTIME_READY",
        bridge,
        root: result.root,
        identity: result.descriptor.identity,
        pluginRoot: repoRoot,
        currentNode: process.execPath,
        nodeVersion: process.versions.node,
        ...(result.quarantined ? { quarantined: result.quarantined } : {}),
      });
    } catch (error) {
      const details = error instanceof RuntimeStoreError ? { code: error.code, message: error.message, details: error.details } : { code: "RUNTIME_PREPARE_FAILED", message: error?.message ?? String(error) };
      report({ ok: false, bridge, pluginRoot: repoRoot, currentNode: process.execPath, nodeVersion: process.versions.node, ...details }, 2);
    }
    return;
  }

  // mode === "all"
  const lanes = [];
  let allOk = true;

  for (const b of supported) {
    try {
      const result = await prepareRuntime({ repoRoot, bridge: b, replaceInvalid });
      lanes.push({
        bridge: b,
        ok: true,
        code: result.reused ? "RUNTIME_REUSED" : "RUNTIME_READY",
        root: result.root,
        identity: result.descriptor.identity,
        ...(result.quarantined ? { quarantined: result.quarantined } : {}),
      });
    } catch (error) {
      allOk = false;
      const details = error instanceof RuntimeStoreError
        ? { code: error.code, message: error.message, details: error.details }
        : { code: "RUNTIME_PREPARE_FAILED", message: error?.message ?? String(error) };
      lanes.push({
        bridge: b,
        ok: false,
        ...details,
      });
    }
  }

  const allReused = allOk && lanes.every((lane) => lane.code === "RUNTIME_REUSED");
  report({
    ok: allOk,
    code: allOk ? (allReused ? "RUNTIME_REUSED" : "RUNTIME_READY") : "RUNTIME_PREPARE_FAILED",
    pluginRoot: repoRoot,
    currentNode: process.execPath,
    nodeVersion: process.versions.node,
    lanes,
  }, allOk ? 0 : 2);
}

main().catch((error) => report({ ok: false, code: "RUNTIME_PREPARE_FAILED", message: error?.message ?? String(error) }, 2));
