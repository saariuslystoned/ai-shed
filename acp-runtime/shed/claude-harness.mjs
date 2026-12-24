import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { resolveLivePermissionMode } from "../host-policy.mjs";
import { redactSensitive } from "../redaction.mjs";
import { BridgeError, parseTimeout, resolveDefaultTimeoutMs } from "../timeout.mjs";
import { modelId, workerCatalog } from "./model-catalog.mjs";

// Subscription login belongs to the isolated worker. No inherited provider
// settings, project hooks, shell, plugins, MCP servers or persistent sessions.
const BASE = ["--print", "--safe-mode", "--restricted", "--strict-mcp-config",
  "--no-session-persistence", "--disable-slash-commands", "--no-chrome"];
const failed = () => new BridgeError("CLAUDE_FAILED", "Claude Code failed. Check the worker login and model availability.");
const unverified = () => new BridgeError("CLAUDE_UNVERIFIED", "Claude output or model could not be verified. Refresh the catalog and check the worker CLI version.");

function run(env, cwd, args, input, timeout, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(join(env.HOME, ".local/bin/claude"), [...BASE, ...args], {
      cwd, env, detached: true, stdio: ["pipe", "pipe", "ignore"],
    });
    const chunks = [];
    let size = 0;
    let stopped = false;
    function stop() {
      if (stopped) return;
      stopped = true;
      if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      }
    }
    let failure;
    const timer = setTimeout(() => {
      failure = new BridgeError("CLAUDE_TIMEOUT", "Claude Code timed out. Split the task into smaller steps.");
      stop();
    }, timeout);
    signal?.addEventListener("abort", stop, { once: true });
    child.on("error", stop);
    child.stdin.on("error", stop);
    child.stdout.on("error", stop);
    child.stdout.on("data", chunk => {
      size += chunk.length;
      if (size > 2_000_000) {
        failure ??= new BridgeError("CLAUDE_OUTPUT_LIMIT", "Claude output exceeded the limit. Request a shorter report.");
        stop();
      } else chunks.push(chunk);
    });
    child.once("close", code => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      if (stopped || code !== 0) reject(failure ?? failed());
      else resolve(Buffer.concat(chunks).toString("utf8"));
    });
    child.stdin.end(input);
  });
}

export class ClaudeCodeBroker {
  constructor({ processEnv = process.env } = {}) {
    this.jobs = new Map();
    this.timeout = resolveDefaultTimeoutMs(processEnv);
    this.write = resolveLivePermissionMode(processEnv).breakGlass;
    const { HOME, USER, PATH, LANG, TMPDIR } = processEnv;
    this.env = { HOME, USER, PATH, LANG, TMPDIR, DISABLE_AUTOUPDATER: "1" };
  }

  async init() {
    if (!isAbsolute(this.env.HOME ?? "")) throw new BridgeError("RUNTIME_UNAVAILABLE", "Missing Claude worker home");
    return this;
  }

  // SDK initialize has no user turn. Never export the account or mutable aliases.
  async discover({ workspace }) {
    const input = { type: "control_request", request_id: "catalog", request: { subtype: "initialize" } };
    const output = await run(this.env, workspace, ["--tools", "", "--input-format", "stream-json",
      "--output-format", "stream-json", "--verbose"], JSON.stringify(input) + "\n", 15_000);
    const reply = output.trim().split("\n").map(line => JSON.parse(line))
      .find(m => m.type === "control_response" && m.response?.request_id === "catalog")?.response;
    const { account, models } = reply?.response ?? {};
    if (reply?.subtype !== "success" || account?.apiProvider !== "firstParty" ||
        !account.subscriptionType || !Array.isArray(models)) throw failed();
    const rows = models.filter(m => modelId(m.resolvedModel)?.startsWith("claude-"));
    const defaults = rows.filter(m => m.value === "default");
    return { model: { availableModelIds: rows.map(m => m.resolvedModel),
      selectedModelId: defaults.length === 1 ? defaults[0].resolvedModel : null } };
  }

  async getAdvertisedModels() {
    return (await workerCatalog(this)).models;
  }

  async delegate({ workspace, prompt, model, timeoutMs }) {
    if (!isAbsolute(workspace)) throw new BridgeError("WORKSPACE_INVALID", "Expected absolute task directory");
    const catalog = await workerCatalog(this);
    const selected = model ?? catalog.defaultModel;
    if (!catalog.models.includes(selected)) throw new BridgeError("MODEL_INVALID", "Select an exact Claude Code model");
    if (this.closed) throw failed();
    const jobId = randomUUID();
    const controller = new AbortController();
    const timeout = parseTimeout(timeoutMs ?? this.timeout);
    const tools = this.write ? "Read,Glob,Grep,Edit,Write" : "Read,Glob,Grep";
    const args = ["--model", selected, "--output-format", "json", "--permission-mode",
      this.write ? "acceptEdits" : "dontAsk", "--tools", tools];
    // Shed persists receipts. Keep only a bounded window for repeated polling.
    for (const [id, previous] of this.jobs) {
      if (this.jobs.size < 128) break;
      if (previous.result) this.jobs.delete(id);
    }
    const job = { controller };
    this.jobs.set(jobId, job);
    job.done = run(this.env, workspace, args, prompt, timeout, controller.signal).then(output => {
      let result;
      try { result = JSON.parse(output); } catch { throw unverified(); }
      // No fallback or unconfirmed model can authorize publishing an edit.
      if (result?.type !== "result" || result.subtype !== "success" || result.is_error !== false ||
          typeof result.result !== "string" || !result.result.trim() || !(result.modelUsage?.[selected]?.inputTokens > 0)) throw unverified();
      return { status: "completed", model: selected, handoff: redactSensitive(result.result).slice(0, 20_000) };
    }).catch(cause => {
      const { code, message } = cause instanceof BridgeError ? cause : failed();
      return { status: "failed", error: { code, message }, handoff: message };
    })
      .then(outcome => {
        job.result = { complete: true, taskComplete: true, backendSessionId: jobId,
          ...(controller.signal.aborted ? { status: "cancelled" } : outcome) };
        return job.result;
      });
    return { jobId, backendSessionId: jobId, timeoutMs: timeout };
  }

  async result({ jobId, waitMs = 0 }) {
    const job = this.jobs.get(jobId);
    if (!job) throw new BridgeError("JOB_NOT_FOUND", "Unknown Claude job");
    if (!job.result && waitMs > 0) {
      let timer;
      await Promise.race([job.done, new Promise(resolve => { timer = setTimeout(resolve, waitMs); })]);
      clearTimeout(timer);
    }
    return job.result ?? { complete: false, status: "running", backendSessionId: jobId };
  }

  async cancel({ jobId }) {
    const job = this.jobs.get(jobId);
    job?.controller.abort();
    return job?.done;
  }

  async close() {
    this.closed = true;
    await Promise.all([...this.jobs.keys()].map(jobId => this.cancel({ jobId })));
  }
}
