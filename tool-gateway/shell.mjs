// Dedicated Shell surface. Never mount the general routing tools here.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { inspectRuntime, repoRootFromModule } from "../acp-runtime/runtime-store.mjs";
import { loadConfig as loadOwnerConfig } from "../acp-runtime/owner-config.mjs";
import { GatewayError } from "./config.mjs";
import { startHttpServer } from "./server.mjs";

const descriptions = new Map([
  ["shed_availability", "Local ACP runtime installation states only. Does not check logins or run jobs."],
  ["roundtable_converge_preview", "Offline API Oracle cost estimate for a public brief. Does not run a panel or spend credits."],
]);

const previewSchema = {
  type: "object", additionalProperties: false, required: ["brief"],
  properties: {
    brief: { type: "string", minLength: 1, maxLength: 8192 },
    maxRounds: { type: "integer", minimum: 3, maximum: 5, default: 4 },
  },
};

export function shellGateway(oracleRoot = loadOwnerConfig().shell?.oracleRoot) {
  const load = file => import(pathToFileURL(join(oracleRoot, "src", file)).href);
  async function availability() {
    const repoRoot = repoRootFromModule();
    const bridges = ["cursor-acp", "antigravity-acp", "grok-acp", "muse-acp"];
    return Object.fromEntries(await Promise.all(bridges.map(async bridge => {
      try {
        return [bridge, (await inspectRuntime({ repoRoot, bridge })).state];
      } catch {
        return [bridge, "unavailable"];
      }
    })));
  }

  async function estimate({ brief, maxRounds = 4 }) {
    const { loadConfig } = await load("config.mjs");
    const { panelFor, budgetPlan } = await load("roundtable/converge-dispatch.mjs");
    // Match the CLI's brief-only facts without accepting a path, model or live switch.
    const facts = { brief, question: null, files: [] };
    const plan = budgetPlan({ panel: panelFor(loadConfig()), maxRounds, facts });
    const result = { dryRun: true, maxRounds };
    for (const key of ["estimatedTypicalUsd", "firstWaveWorstCaseUsd", "peakWaveWorstCaseUsd",
      "worstCaseUsd", "recommendedMaxUsd"]) {
      if (!Number.isFinite(plan[key]) || plan[key] < 0) throw new Error();
      result[key] = plan[key];
    }
    return result;
  }

  let cached;
  return {
    async listToolsForCaller() {
      return Array.from(descriptions, ([name, description]) => ({
        name, description,
        inputSchema: name === "roundtable_converge_preview" ? previewSchema : { type: "object", properties: {}, additionalProperties: false },
        annotations: { readOnlyHint: true, openWorldHint: false },
      }));
    },
    async callToolByName(name, args = {}, caller) {
      caller.assertAuthorized();
      if (!descriptions.has(name)) throw new GatewayError("UNKNOWN_TOOL", "Unsupported tool", { topLevel: true });
      const preview = name === "roundtable_converge_preview";
      if (!args || typeof args !== "object" || Array.isArray(args) ||
          Object.keys(args).some(key => !preview || !Object.hasOwn(previewSchema.properties, key)) ||
          (preview && (typeof args.brief !== "string" || !args.brief.trim() || args.brief.length > 8192 ||
            /[\0\uFFFD]/.test(args.brief) ||
            (args.maxRounds !== undefined && ![3, 4, 5].includes(args.maxRounds))))) {
        throw new GatewayError("INVALID_ARGUMENT", "Invalid tool arguments");
      }
      let payload;
      try {
        if (preview) {
          payload = await estimate(args);
        } else {
          if (!cached || cached.until < Date.now()) {
            cached = { until: Date.now() + 60000, result: availability() };
          }
          payload = await cached.result;
        }
      } catch {
        throw new GatewayError("UNAVAILABLE", preview
          ? "Ask the operator to verify the trusted API Oracle installation and configuration, then retry."
          : "Ask the operator to verify the AI Shed runtime installation, then retry.");
      }
      caller.assertAuthorized();
      return { kind: "json", payload };
    },
    async close() { cached = undefined; },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const host = process.env.SHELL_MCP_PUBLIC_HOST;
  const file = process.env.SHELL_MCP_BINDINGS_FILE;
  if (!file) throw new Error("Set SHELL_MCP_BINDINGS_FILE to the dedicated gateway bindings file");
  const service = await startHttpServer({
    gateway: shellGateway(), config: { profiles: { shell: {} } }, pinnedProfile: "shell",
    tokensFile: file, env: {}, port: 8771, publicHosts: host ? [host] : [],
  });
  const stop = () => service.close().then(() => process.exit(0));
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
