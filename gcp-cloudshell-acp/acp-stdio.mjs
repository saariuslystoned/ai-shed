#!/usr/bin/env node
// Standalone raw ACP stdio transport proxy for GCP Cloud Shell `agy acp`.
//
// Bridges newline-delimited JSON-RPC 2.0 ACP traffic on stdin/stdout directly
// over non-PTY `gcloud cloud-shell ssh --authorize-session --command=...`
// while:
//   - preserving raw stdio framing (diverting any non-JSON MOTD banners to stderr)
//   - scrubbing stderr through GCP + ai-shed secret redaction
//   - running a 28-minute (1680 s) background AuthorizeEnvironment keepalive
//   - enforcing project allowlists and refusing `--dangerously-skip-permissions`
//   - tearing down the child process group cleanly on EOF / SIGINT / SIGTERM
//
// Usage:
//   node gcp-cloudshell-acp/acp-stdio.mjs [--project <id>] [--workspace-dir <dir>]
//     [--agent <name>] [--no-authorize] [--reauthorize-interval-sec <n>] [--dry-run]

import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import {
  buildCleanGcloudEnv,
  killProcessGroup,
  resolveGcloudExecutable,
  startReauthorizeKeepalive,
} from "./acp-client.mjs";
import {
  BridgePolicyError,
  REAUTHORIZE_INTERVAL_SECONDS,
  buildAgyAcpRemoteCommand,
  buildGcloudCloudShellSshArgv,
  createLineBufferedStderrScrubber,
  resolveEffectiveProject,
  scrubGcpText,
} from "./bridge.mjs";

function readOptionValue(argv, index, flag) {
  const arg = argv[index];
  if (arg.includes("=")) {
    return { value: arg.slice(flag.length + 1), nextIndex: index };
  }
  if (index + 1 >= argv.length) {
    throw new BridgePolicyError("INVALID_ARGUMENT", `${flag} requires a value`);
  }
  return { value: argv[index + 1], nextIndex: index + 1 };
}

export function parseStdioArgs(argv = process.argv.slice(2)) {
  const opts = {
    project: null,
    workspaceDir: "~",
    agent: null,
    authorizeSession: true,
    reauthorizeIntervalSec: REAUTHORIZE_INTERVAL_SECONDS,
    dryRun: false,
    help: false,
  };
  let reauthorizeIntervalExplicit = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
      return opts;
    }
    const lowArg = arg.toLowerCase();
    if (lowArg === "--dangerously-skip-permissions" || lowArg.startsWith("--dangerously-skip-permissions=")) {
      throw new BridgePolicyError(
        "PERMISSION_BYPASS_REFUSED",
        "Refusing --dangerously-skip-permissions on Cloud Shell ACP stdio bridge.",
      );
    }
    if (arg === "--dry-run") {
      opts.dryRun = true;
      continue;
    }
    if (arg === "--no-authorize") {
      opts.authorizeSession = false;
      continue;
    }
    if (arg === "--project" || arg.startsWith("--project=")) {
      const { value, nextIndex } = readOptionValue(argv, i, "--project");
      opts.project = value;
      i = nextIndex;
      continue;
    }
    if (arg === "--workspace-dir" || arg.startsWith("--workspace-dir=")) {
      const { value, nextIndex } = readOptionValue(argv, i, "--workspace-dir");
      opts.workspaceDir = value;
      i = nextIndex;
      continue;
    }
    if (arg === "--agent" || arg.startsWith("--agent=")) {
      const { value, nextIndex } = readOptionValue(argv, i, "--agent");
      opts.agent = value;
      i = nextIndex;
      continue;
    }
    if (arg === "--reauthorize-interval-sec" || arg.startsWith("--reauthorize-interval-sec=")) {
      const { value: raw, nextIndex } = readOptionValue(argv, i, "--reauthorize-interval-sec");
      i = nextIndex;
      const parsed = raw.trim() === "" ? Number.NaN : Number(raw);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 86_400) {
        throw new BridgePolicyError("INVALID_ARGUMENT", `--reauthorize-interval-sec must be an integer between 0 and 86400: ${raw}`);
      }
      opts.reauthorizeIntervalSec = parsed;
      reauthorizeIntervalExplicit = true;
      continue;
    }
    throw new BridgePolicyError("UNKNOWN_ARGUMENT", `Unknown option: ${arg}`);
  }
  if (!opts.authorizeSession && reauthorizeIntervalExplicit && opts.reauthorizeIntervalSec !== 0) {
    throw new BridgePolicyError(
      "INVALID_ARGUMENT",
      "--reauthorize-interval-sec cannot be non-zero when --no-authorize is set.",
    );
  }
  return opts;
}

export function buildStdioLaunchPlan(opts, env = process.env) {
  const projectId = resolveEffectiveProject(opts.project, env);
  const gcloudExecutable = resolveGcloudExecutable(env);
  const remoteCommand = buildAgyAcpRemoteCommand({
    projectId,
    workspaceDir: opts.workspaceDir,
    agent: opts.agent,
    processPerSession: true,
    sandbox: true,
    disableTelemetry: true,
  });
  const { prefixedCommand, encodedCommand, argv } = buildGcloudCloudShellSshArgv({
    remoteCommand,
    projectId,
    authorizeSession: opts.authorizeSession,
    requestTty: false,
    gcloudExecutable,
  });
  return {
    schema: "ai-shed.gcp-cloudshell-acp.stdio-plan.v1",
    project: projectId,
    gcloud_executable: gcloudExecutable,
    request_tty: false,
    authorize_session: opts.authorizeSession,
    reauthorize_interval_seconds: opts.authorizeSession ? opts.reauthorizeIntervalSec : 0,
    remote_command: prefixedCommand,
    encoded_command: encodedCommand,
    gcloud_ssh_argv: argv,
  };
}

export function runStdioProxy(opts, {
  env = process.env,
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  spawnImpl = spawn,
  argvOverride = null,
  enableKeepalive = true,
} = {}) {
  const plan = buildStdioLaunchPlan(opts, env);
  const argv = argvOverride ?? plan.gcloud_ssh_argv;
  const childEnv = buildCleanGcloudEnv(env);
  const child = spawnImpl(argv[0], argv.slice(1), {
    stdio: ["pipe", "pipe", "pipe"],
    env: childEnv,
    detached: process.platform !== "win32",
    shell: false,
  });

  const keepalive = enableKeepalive && plan.authorize_session && plan.reauthorize_interval_seconds > 0
    ? startReauthorizeKeepalive({
        gcloudExecutable: plan.gcloud_executable,
        projectId: plan.project,
        intervalMs: plan.reauthorize_interval_seconds * 1000,
        childEnv,
        spawnImpl,
      })
    : null;

  child.stdin?.on("error", () => {
    // Ignore EPIPE if remote transport exits while client input is in flight.
  });
  // Buffer stderr across chunk boundaries and scrub complete lines (discarding
  // oversized >65,536-char lines through their newline/EOF) so split or oversized
  // Cookie:/Bearer headers never lose redaction context.
  const stderrScrubber = createLineBufferedStderrScrubber({
    onOutput: (line) => {
      stderr.write(line);
    },
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk) => {
    stderrScrubber.push(chunk);
  });
  child.stderr?.on("end", () => {
    stderrScrubber.flush();
  });

  const nonJsonStdoutScrubber = createLineBufferedStderrScrubber({
    onOutput: (line) => {
      const stripped = line.endsWith("\n") ? line.slice(0, -1) : line;
      if (!stripped) return;
      stderr.write(`[gcp-cloudshell-acp] non-json stdout: ${stripped}\n`);
    },
  });
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && parsed.jsonrpc === "2.0") {
        stdout.write(`${line}\n`);
        return;
      }
    } catch {
      // Non-JSON Cloud Shell SSH banner/MOTD line; keep JSON-RPC stdout clean.
    }
    nonJsonStdoutScrubber.push(`${trimmed}\n`);
  });

  const onStdinData = (chunk) => {
    if (child.stdin && !child.stdin.destroyed) {
      child.stdin.write(chunk);
    }
  };
  const onStdinEnd = () => {
    try {
      child.stdin?.end();
    } catch {
      // Ignore already closed stdin.
    }
  };
  stdin.on("data", onStdinData);
  stdin.on("end", onStdinEnd);

  let cleanupPromise = null;
  const cleanup = () => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      stdin.off("data", onStdinData);
      stdin.off("end", onStdinEnd);
      if (typeof stdin.pause === "function") {
        stdin.pause();
      }
      if (stdin === process.stdin && typeof stdin.unref === "function") {
        stdin.unref();
      }
      rl.close();
      nonJsonStdoutScrubber.flush();
      stderrScrubber.flush();
      if (keepalive) await keepalive.stop().catch(() => {});
      await killProcessGroup(child).catch(() => {});
    })();
    return cleanupPromise;
  };

  const exitPromise = new Promise((resolve) => {
    let settled = false;
    const finish = async (result) => {
      if (settled) return;
      settled = true;
      await cleanup();
      resolve(result);
    };
    child.once("error", (error) => {
      stderr.write(`[gcp-cloudshell-acp] spawn error: ${scrubGcpText(error?.message ?? String(error))}\n`);
      void finish({ code: 1, signal: null });
    });
    // Use `close` (not `exit`) so buffered JSON-RPC stdout lines finish draining
    // through readline before cleanup closes the interface.
    child.once("close", (code, signal) => {
      void finish({ code: code ?? (signal ? 1 : 0), signal: signal ?? null });
    });
  });

  return { plan, child, exitPromise, cleanup };
}

function usageText() {
  return [
    "Usage: node gcp-cloudshell-acp/acp-stdio.mjs [options]",
    "",
    "Options:",
    "  --project <id>                   Target GCP project ID (or set GCP_CLOUDSHELL_PROJECT)",
    "  --workspace-dir <dir>            Optional Cloud Shell directory (--add-dir)",
    "  --agent <name>                   Optional agy --agent name",
    "  --no-authorize                   Omit --authorize-session and disable 28m keepalive",
    "  --reauthorize-interval-sec <n>   Keepalive interval in seconds (default: 1680; 0 disables)",
    "  --dry-run                        Print validated launch plan JSON and exit 0",
    "  -h, --help                       Show this help",
    "",
  ].join("\n");
}

async function main() {
  let opts;
  try {
    opts = parseStdioArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${JSON.stringify({ ok: false, code: error?.code ?? "INVALID_ARGUMENT", message: scrubGcpText(error?.message ?? String(error)) })}\n`);
    process.exitCode = 2;
    return;
  }
  if (opts.help) {
    process.stdout.write(usageText());
    return;
  }
  if (opts.dryRun) {
    try {
      const plan = buildStdioLaunchPlan(opts, process.env);
      process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
    } catch (error) {
      process.stderr.write(`${JSON.stringify({ ok: false, code: error?.code ?? "PLAN_FAILED", message: scrubGcpText(error?.message ?? String(error)) })}\n`);
      process.exitCode = 2;
    }
    return;
  }

  let proxy;
  try {
    proxy = runStdioProxy(opts, { env: process.env });
  } catch (error) {
    process.stderr.write(`${JSON.stringify({ ok: false, code: error?.code ?? "LAUNCH_FAILED", message: scrubGcpText(error?.message ?? String(error)) })}\n`);
    process.exitCode = 2;
    return;
  }

  const onSignal = () => {
    void proxy.cleanup();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  const outcome = await proxy.exitPromise;
  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);
  process.exitCode = outcome.code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main();
}
