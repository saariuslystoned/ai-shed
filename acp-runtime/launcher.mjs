#!/usr/bin/env node
import path from "node:path";
import { inspectRuntime, repoRootFromModule, setupCommand, RuntimeStoreError } from "./runtime-store.mjs";
import { HOP_ARGV_ENV, HOP_WORKER_FLAG, HopError, resolveHop, spawnStdioChild } from "./hop.mjs";
import { applyOwnerPermissionDefault, configuredEnv, loadConfig, OwnerConfigError } from "./owner-config.mjs";

const bridge = process.argv[2];
const workerMode = process.argv.slice(3).includes(HOP_WORKER_FLAG);
// Only the transport selector is forwarded to the pinned server; the remote
// shed starts it as `launcher.mjs antigravity-acp --transport http`.
const forwardedArgs = (() => {
  const rest = process.argv.slice(3);
  const index = rest.indexOf("--transport");
  return index >= 0 && rest[index + 1] ? ["--transport", rest[index + 1]] : [];
})();
const repoRoot = repoRootFromModule();

function resolveManifestDefaults(env = process.env) {
  const resolved = { ...env };
  for (const [key, value] of Object.entries(resolved)) {
    if (typeof value === "string") {
      const match = /^\$\{([A-Z0-9_]+):-([^}]*)\}$/.exec(value);
      if (match && match[1] === key) {
        resolved[key] = match[2];
      }
    }
  }
  return resolved;
}

function fail(error) {
  const details = error instanceof RuntimeStoreError
    ? { code: error.code, message: error.message, details: error.details }
    : error instanceof HopError || error instanceof OwnerConfigError
      ? { code: error.code, message: error.message, details: error.details }
      : { code: "RUNTIME_LOOKUP_FAILED", message: error?.message ?? String(error) };
  process.stderr.write(`${JSON.stringify({ status: "error", bridge, ...details, setup: setupCommand(bridge) })}\n`);
  process.exitCode = 2;
}

function attachChild(child, onError) {
  child.once("error", onError);
  child.once("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exitCode = code ?? 1;
  });
}

if (!bridge) {
  fail(new RuntimeStoreError("INVALID_ARGUMENT", "bridge name is required"));
} else {
  try {
    const config = loadConfig();
    const childEnv = configuredEnv(resolveManifestDefaults(process.env), config);
    // The remote-shed HTTP host must run locally; never hop it to another
    // machine (the hop would silently drop --transport http). Fail first.
    if (forwardedArgs[1] === "http" && typeof childEnv[HOP_ARGV_ENV] === "string" && childEnv[HOP_ARGV_ENV].trim()) {
      throw new HopError("HTTP_HOP_REFUSED", `--transport http cannot be combined with ${HOP_ARGV_ENV}; unset the hop for the remote-shed host`, { bridge });
    }
    const hop = resolveHop({ env: childEnv, bridge, workerMode });
    if (hop.mode === "hop") {
      process.stderr.write(`${JSON.stringify({
        status: "hop",
        bridge,
        argvCount: hop.argv.length,
        identity: hop.identity,
      })}\n`);
      const child = spawnStdioChild({
        command: hop.argv[0],
        args: hop.argv.slice(1),
        cwd: process.cwd(),
        env: hop.childEnv,
      });
      attachChild(child, (error) => fail(new RuntimeStoreError("HOP_LAUNCH_FAILED", "host hop command could not start", {
        cause: error.code,
        identity: hop.identity,
      })));
    } else {
      const ready = await inspectRuntime({ repoRoot, bridge, env: childEnv });
      if (ready.state === "missing") {
        // Identity includes the Node version, so a Node upgrade lands here too.
        fail(new RuntimeStoreError("RUNTIME_SETUP_REQUIRED", "persistent bridge runtime is not prepared for this source and Node runtime", {
          state: "missing",
          identity: ready.descriptor.identity,
          nodeVersion: ready.descriptor.platform.nodeVersion,
        }));
      } else if (ready.state === "invalid") {
        fail(new RuntimeStoreError("RUNTIME_SETUP_REQUIRED", "persistent bridge runtime failed integrity validation", {
          state: "invalid",
          root: ready.root,
          ...ready.failure,
          recovery: setupCommand(bridge, { replaceInvalid: true }),
        }));
      } else {
        if (bridge === "antigravity-acp" && forwardedArgs[1] === "http") {
          const { registerCallers } = await import("./caller-registration.mjs");
          registerCallers(childEnv, config);
        }
        const entry = path.join(ready.root, bridge, "server.mjs");
        const child = spawnStdioChild({
          command: process.execPath,
          args: [entry, ...forwardedArgs],
          cwd: process.cwd(),
          // The owner default of the box that runs the broker; a hop parent
          // leaves it to the worker's own launcher.
          env: applyOwnerPermissionDefault(childEnv),
        });
        attachChild(child, (error) => fail(new RuntimeStoreError("RUNTIME_LAUNCH_FAILED", "persistent bridge server could not start", {
          cause: error.code,
        })));
      }
    }
  } catch (error) {
    fail(error);
  }
}
