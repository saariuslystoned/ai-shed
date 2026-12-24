// Dedicated interactive Shell listener. No generic command or gateway routing.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { safeMessage, redactSensitive } from "../acp-runtime/redaction.mjs";
import { BackendClient } from "./backend-client.mjs";
import { loadConfig } from "../acp-runtime/owner-config.mjs";
import { GatewayError } from "./config.mjs";
import { startHttpServer } from "./server.mjs";
import { shellGateway } from "./shell.mjs";

const id = { type: "string", pattern: "^[a-zA-Z0-9_-]{12,80}$" };
const text = { type: "string", minLength: 1, maxLength: 8192 };
const yes = { type: "boolean", const: true };
const common = { requestId: id, userRequested: yes };
const schemas = {
  shed_task_run: {
    ...common,
    repo: { type: "string", pattern: "^[a-zA-Z0-9_.-]{1,100}$" },
    harness: { type: "string", enum: ["codex", "antigravity", "grok-build", "muse", "claude"] },
    model: { type: "string", maxLength: 120, pattern: "^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,119}$", description: "Exact ID from shed_availability modelCatalog for this harness. Check resolvedModel on completion." },
    task: text,
  },
  roundtable_converge_run: {
    ...common,
    publicBriefConfirmed: yes,
    brief: text,
    maxRounds: { type: "integer", minimum: 3, maximum: 5 },
    trigger_class: {
      type: "string",
      enum: [
        "multi_system_lock",
        "capital_or_compute_allocation",
        "high_risk_external_cutover",
        "forensic_deadlock",
        "kill_or_keep_audit",
      ],
    },
    alternatives: { type: "array", items: text, minItems: 2, maxItems: 8 },
    stakes: text,
    uncertainty: text,
    decision_impact: text,
    pre_brief_done: yes,
    reversible_by_simple_revert: { type: "boolean" },
    routine_or_decision_switch_eligible: { type: "boolean" },
    failed_approaches: { type: "integer", minimum: 0 },
    eng_days: { type: "integer", minimum: 0 },
    material_spend: { type: "boolean" },
  },
  shell_job_status: { requestId: id },
};
const descriptions = {
  shed_task_run:
    "Only on direct user request. Start one isolated draft PR job in an active configured repo (short name). Use a unique requestId, reused on retries. Never include secrets.",
  roundtable_converge_run:
    "Only on direct user request after pre-brief. Sends a public brief to an external panel. Up to USD 20 per run. Use a unique requestId, reused on retries. Enter zero/false for inapplicable evidence.",
  shell_job_status: "Read your job receipt and result by requestId. Never resubmit an uncertain job.",
};

function valid(value, spec) {
  if (Object.hasOwn(spec, "const")) return spec.const === value;
  if (spec.enum) return spec.enum.includes(value);
  if (spec.type === "array")
    return (
      Array.isArray(value) &&
      value.length >= spec.minItems &&
      value.length <= spec.maxItems &&
      value.every((item) => valid(item, spec.items))
    );
  if (spec.type === "integer")
    return (
      Number.isSafeInteger(value) && value >= spec.minimum && value <= (spec.maximum ?? Number.MAX_SAFE_INTEGER)
    );
  if (spec.type === "boolean") return typeof value === "boolean";
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= (spec.maxLength ?? 100) &&
    !/[\0\uFFFD]/.test(value) &&
    (!spec.pattern || new RegExp(spec.pattern).test(value)) &&
    redactSensitive(value) === value
  );
}

function requiredFields(name, schema) {
  return Object.keys(schema).filter(key => name !== "shed_task_run" || key !== "model");
}

function check(name, args) {
  const schema = schemas[name];
  if (
    !args ||
    typeof args !== "object" ||
    Array.isArray(args) ||
    !requiredFields(name, schema).every(key => Object.hasOwn(args, key)) ||
    !Object.entries(args).every(([key, value]) => Object.hasOwn(schema, key) && valid(value, schema[key])) ||
    (args.repo && [".", ".."].includes(args.repo))
  ) {
    throw new GatewayError(
      "INVALID_ARGUMENT",
      "Check required fields, user intent and public input. No extra options allowed.",
    );
  }
}

const hash = (data) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
function authorize(caller) {
  caller.signal?.throwIfAborted();
  caller.assertAuthorized();
}
const clean = (value) => safeMessage(value ?? "", 4000);

// Only fixed programs and argument arrays. Do not forward listener credentials.
function command(file, args, timeout = 30000) {
  const env = Object.fromEntries(
    ["PATH", "HOME", "USER", "LANG", "TMPDIR"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]),
  );
  return new Promise((resolve, reject) => {
    execFile(file, args, { env, timeout, maxBuffer: 4 * 1024 * 1024, cwd: homedir() }, (err, out) => {
      if (err && ![1, 2].includes(err.code)) return reject(new Error("Command unavailable"));
      try {
        resolve({ code: err?.code ?? 0, data: JSON.parse(out) });
      } catch {
        reject(new Error("No structured response"));
      }
    }).stdin.end();
  });
}

export function liveGateway({ directory, shed, run = command, shell = loadConfig().shell }) {
  if (!shell) throw new GatewayError("INVALID_CONFIG", "Shell live jobs require an explicit shell configuration");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, "jobs.sqlite"));
  db.exec("CREATE TABLE IF NOT EXISTS jobs (key TEXT PRIMARY KEY, fingerprint TEXT, receipt TEXT)");
  const read = db.prepare("SELECT fingerprint,receipt FROM jobs WHERE key=?");
  const insert = db.prepare("INSERT INTO jobs VALUES(?,?,?)");
  const update = db.prepare("UPDATE jobs SET receipt=? WHERE key=?");
  const pending = new Set();
  const reads = shellGateway(shell.oracleRoot);

  async function start(name, args, caller, key) {
    if (name === "shed_task_run") {
      const { repo, harness, task } = args;
      const target = `${shell.owner}/${repo}`;
      const { code, data } = await run("gh", [
        "api",
        "repos/" + target,
        "--jq",
        "{full_name,archived,disabled,default_branch}",
      ]);
      if (
        code ||
        !data.default_branch ||
        data.full_name !== target ||
        data.archived !== false ||
        data.disabled !== false
      ) {
        return { status: "refused", reason: "Check active repository name and access." };
      }
      authorize(caller);
      const job = await shed(
        "shed_task_run",
        {
          owner: shell.owner,
          repo,
          harness,
          task,
          ...(Object.hasOwn(args, "model") ? { model: args.model } : {}),
          requested_by: shell.caller,
          baseBranch: data.default_branch,
        },
        caller,
      );
      if (typeof job.taskId !== "string" || !job.taskId)
        return {
          status: "refused",
          reason: job.status === "busy" ? "Shed busy" : "Check Shed repository and harness availability",
        };
      return { status: "submitted", taskId: job.taskId, repo, harness, requestedModel: args.model ?? null, resolvedModel: null };
    }

    const { brief, maxRounds, userRequested, publicBriefConfirmed, requestId, ...evidence } = args;
    const folder = join(directory, key);
    mkdirSync(folder, { mode: 0o700 });
    const briefPath = join(folder, "brief.md");
    const packet = join(folder, "evidence.json");
    writeFileSync(briefPath, brief, { mode: 0o600, flag: "wx" });
    const json = JSON.stringify({ ...evidence, brief_path: "brief.md", max_usd: 20, max_rounds: maxRounds });
    if (Buffer.byteLength(json) > 16384) return { status: "refused", reason: "Shorten the evidence to 16 KiB." };
    writeFileSync(packet, json, { mode: 0o600, flag: "wx" });
    const task = "shell-" + key.slice(0, 24);
    authorize(caller);
    const gate = await run(shell.router, [
      "route",
      "claim",
      "--from",
      "operator",
      "--session",
      task,
      "--task",
      task,
      "--need",
      "converge",
      "--converge-json",
      packet,
      "--json",
    ]);
    const plan = gate.data;
    if (
      gate.code ||
      plan.schema !== shell.routerSchema ||
      plan.decision !== "converge_ready" ||
      plan.auto_fire_eligible !== true ||
      plan.task !== task ||
      plan.brief_ref !== briefPath ||
      plan.max_usd !== 20 ||
      plan.max_rounds !== maxRounds ||
      plan.authority_host !== shell.host
    ) {
      return {
        status: "refused",
        reason:
          plan.decision === "converge_suppressed_duplicate"
            ? "Duplicate brief"
            : "Check pre-brief, eligibility and the worker routing.",
      };
    }
    authorize(caller);
    const oracle = join(shell.oracleRoot, "bin", "oracle");
    const outcome = run(
      process.execPath,
      [
        oracle,
        "roundtable",
        "converge",
        "--brief",
        briefPath,
        "--max-usd",
        "20",
        "--max-rounds",
        String(maxRounds),
        "--json",
      ],
      4 * 3600000,
    );
    return {
      status: "running",
      completion: outcome.then(({ data }) => {
        if (!["consensus", "majority", "deadlock", "incomplete", "budget_exhausted"].includes(data.status)) {
          throw new Error("Unexpected panel response");
        }
        return {
          status: data.status,
          runId: data.runId,
          actualSpentUsd: data.actualSpentUsd,
          uncertainSpentUsd: data.uncertainSpentUsd,
          decisions: data.candidate?.decisions?.slice(0, 30).map((d) => clean(d.text)) ?? [],
        };
      }),
    };
  }

  async function catalog(caller) {
    const { modelCatalog } = await shed("shed_task_status", { includeModels: true }, caller);
    authorize(caller);
    return Object.fromEntries(schemas.shed_task_run.harness.enum.map(h => {
      const entry = modelCatalog?.[h];
      const models = Array.isArray(entry?.models) ? entry.models.filter(id => valid(id, schemas.shed_task_run.model)) : [];
      return [h, { models, defaultModel: models.includes(entry?.defaultModel) ? entry.defaultModel : null, unavailable: !models.length }];
    }));
  }

  async function dispatch(name, args, caller) {
    check(name, args);
    const key = hash([caller.clientId, args.requestId]);
    const prior = read.get(key);
    if (name === "shell_job_status") {
      if (!prior) throw new GatewayError("NOT_FOUND", "Unknown requestId");
      const receipt = JSON.parse(prior.receipt);
      if (receipt.taskId) {
        const job = await shed("shed_task_status", { taskId: receipt.taskId }, caller);
        const url = job.prUrl;
        const prefix = `https://github.com/${shell.owner}/${receipt.repo}/pull/`;
        return {
          ...receipt,
          status: job.status,
          requestedModel: receipt.requestedModel ?? (valid(job.requestedModel, schemas.shed_task_run.model) ? job.requestedModel : null),
          resolvedModel: valid(job.resolvedModel, schemas.shed_task_run.model) ? job.resolvedModel : null,
          ...(/^[a-f0-9]{40}$/.test(job.savedCommit) ? { savedCommit: job.savedCommit } : {}),
          summary: clean(job.summary),
          prUrl:
            typeof url === "string" && url.startsWith(prefix) && /^\d+$/.test(url.slice(prefix.length))
              ? url
              : null,
        };
      }
      if (["starting", "running"].includes(receipt.status) && !pending.has(key))
        return { status: "uncertain", requestId: args.requestId };
      return receipt;
    }
    const fingerprint = hash([
      name,
      Object.keys(args)
        .sort()
        .map((k) => [k, args[k]]),
    ]);
    if (prior) {
      if (prior.fingerprint !== fingerprint)
        throw new GatewayError("CONFLICT", "This requestId already belongs to another job");
      return dispatch("shell_job_status", { requestId: args.requestId }, caller);
    }
    if (name === "shed_task_run" && Object.hasOwn(args, "model")) {
      const choices = (await catalog(caller))[args.harness];
      if (choices.unavailable) throw new GatewayError("UNAVAILABLE", "Model catalog unavailable for this harness");
      if (!choices.models.includes(args.model)) throw new GatewayError("INVALID_ARGUMENT", "Choose an exact model from shed_availability for this harness");
      // A concurrent request may have reserved the same ID during discovery.
      if (read.get(key)) return dispatch(name, args, caller);
    }
    const requestId = args.requestId;
    const initial = { status: "starting", requestId };
    authorize(caller);
    insert.run(key, fingerprint, JSON.stringify(initial));
    pending.add(key);
    // Persist before any external effect. Interrupted submissions are never replayed automatically.
    const uncertain = { status: "uncertain", reason: "Check the worker before retrying." };
    const save = (result) => {
      const receipt = { ...result, requestId };
      update.run(JSON.stringify(receipt), key);
      return receipt;
    };
    // Finish admission while this MCP session still owns the request. Only the
    // already launched panel outlives it. Never store a Promise in the ledger.
    const { completion, ...result } = await start(name, args, caller, key).catch(() => uncertain);
    if (completion) {
      completion
        .catch(() => uncertain)
        .then(save)
        .catch(() => {
          // A failed write leaves a nonterminal receipt, surfaced as uncertain.
        })
        .finally(() => pending.delete(key));
    } else {
      pending.delete(key);
    }
    return save(result);
  }

  return {
    async listToolsForCaller(caller) {
      return [
        ...(await reads.listToolsForCaller(caller)).map(tool => tool.name === "shed_availability" ? {
          ...tool,
          description: "ACP installation states, supported job targets and per-harness modelCatalog (cached five minutes). Live availability and login are checked at dispatch.",
        } : tool),
        ...Object.entries(schemas).map(([name, properties]) => ({
          name,
          description: descriptions[name],
          inputSchema: {
            type: "object",
            properties,
            required: requiredFields(name, properties),
            additionalProperties: false,
          },
          annotations: { readOnlyHint: name === "shell_job_status", destructiveHint: name !== "shell_job_status" },
        })),
      ];
    },
    async callToolByName(name, args, caller) {
      authorize(caller);
      if (!Object.hasOwn(schemas, name)) {
        const result = await reads.callToolByName(name, args, caller);
        if (name !== "shed_availability") return result;
        const modelCatalog = await catalog(caller);
        return {
          ...result,
          payload: {
            ...result.payload,
            jobTargets: schemas.shed_task_run.harness.enum,
            modelCatalog,
            antigravityModels: modelCatalog.antigravity.models,
          },
        };
      }
      if (caller.pinnedProfile !== "shell-live" || !caller.clientId)
        throw new GatewayError("ACCESS_DENIED", "Live caller required");
      let payload;
      try {
        payload = await dispatch(name, args, caller);
      } catch (error) {
        if (error instanceof GatewayError) throw error;
        throw new GatewayError("UNAVAILABLE", "Check the job receipt and the worker connection.");
      }
      authorize(caller);
      return { kind: "json", payload };
    },
    async close() {
      await reads.close();
      if (db.isOpen) db.close();
    },
  };
}

// Dedicated the worker credential consumed only by the loopback Shed client.
export async function localShed(name, args, caller, { env = process.env, send = fetch } = {}) {
  if (!["shed_task_run", "shed_task_status"].includes(name)) throw new Error("Unsupported Shed action");
  const client = new BackendClient(
    {
      id: "shell-shed",
      transport: "http",
      url: "http://127.0.0.1:8765/mcp",
      authEnv: "SHELL_SHED_BEARER",
      timeoutMs: 60000,
    },
    {
      env,
      fetchImpl: (url, options) => {
        if (options.method === "POST") authorize(caller);
        return send(url, options);
      },
    },
  );
  try {
    await client.ensureConnected();
    authorize(caller);
    const reply = await client.callTool(name, args);
    if (reply.isError) throw new Error("Shed refused request");
    return JSON.parse(reply.content[0].text);
  } finally {
    await client.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { shell } = loadConfig();
  const tokensFile = process.env.SHELL_LIVE_BINDINGS_FILE;
  const host = process.env.SHELL_LIVE_PUBLIC_HOST;
  if (
    hostname().toLowerCase().split(".")[0] !== shell?.host ||
    !tokensFile ||
    !host ||
    !process.env.SHELL_SHED_BEARER?.trim()
  ) {
    throw new Error("Requires the worker, a dedicated Shell live binding, public host and Shed caller");
  }
  process.umask(0o077);
  const directory = join(homedir(), ".local", "state", "ai-shed", "shell-live");
  const service = await startHttpServer({
    gateway: liveGateway({ directory, shed: localShed, shell }),
    config: { profiles: { "shell-live": {} } },
    pinnedProfile: "shell-live",
    tokensFile,
    env: {},
    port: 8772,
    publicHosts: [host],
  });
  const stop = () => service.close().then(() => process.exit(0));
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
