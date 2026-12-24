// Narrow MCP tool surface for remote-shed mode. No shell, exec, file, or raw
// ACP session tools are registered here. acp-runtime has no npm dependencies,
// so the bridge serving the shed passes in the MCP SDK's McpServer and zod
// (the same way brokers pass zod to timeoutMsZod).
import { redactSensitive, safeMessage } from "../redaction.mjs";
import { BridgeError } from "../timeout.mjs";
import { DEFAULT_MAX_TOTAL, SHED_HARNESSES, ShedTaskError } from "./tasks.mjs";

// What MCP callers see as the server name (slice2-004); tool names stay shed_*.
export const SHED_SERVER_NAME = "ai-shed";

export const SHED_TOOL_NAMES = Object.freeze([
  "shed_task_run",
  "shed_task_status",
  "shed_task_cancel",
  "shed_task_steer",
  "shed_task_result",
  "shed_set_default_harness",
]);

function respond(payload, isError = false) {
  return {
    isError,
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
  };
}

function errorPayload(error) {
  const known = error instanceof ShedTaskError || error instanceof BridgeError;
  return {
    ok: false,
    error: known
      ? {
          code: error.code,
          message: safeMessage(error.message),
          details: error.details && Object.keys(error.details).length ? JSON.parse(redactSensitive(JSON.stringify(error.details))) : undefined,
        }
      : { code: "SHED_ERROR", message: "remote-shed request failed" },
  };
}

async function call(handler) {
  try {
    return respond(await handler());
  } catch (error) {
    return respond(errorPayload(error), true);
  }
}

export function createShedMcpServer(runner, caller, { McpServer, z } = {}) {
  if (typeof McpServer !== "function" || typeof z?.enum !== "function") {
    throw new BridgeError("MCP_SDK_REQUIRED", "shed MCP server requires the MCP SDK's McpServer and zod");
  }
  const harnesses = runner.availableHarnesses?.(caller) ?? SHED_HARNESSES.filter(h => h !== "claude");
  const server = new McpServer({ name: SHED_SERVER_NAME, version: "0.1.0" });

  server.registerTool(
    "shed_task_run",
    {
      description: `Run one bounded coding task on the AI Shed inside an allowlisted repo. With no headBranch, starts a fresh worktree on shed/<taskId> from origin/<baseBranch> and opens a draft PR. With headBranch, checks out that existing PR branch in a fresh worktree and fast-forward pushes to it (refusing if another shed task is on that branch or if origin/<headBranch> moved). Without harness, runs on your default harness; if you have none, starts nothing and returns HARNESS_REQUIRED with the available harnesses: ask your user which harness to use and whether to save it as your default (shed_set_default_harness), then call again with harness set. Returns busy (with running tasks) when the harness's cap or the machine-wide cap (default ${DEFAULT_MAX_TOTAL} tasks) is full; fullCaps and message say which.`,
      inputSchema: {
        owner: z.string().describe("Repo owner (must be on the shed allowlist for the selected forge)"),
        repo: z.string().describe("Repository name under the shed repos root"),
        task: z.string().describe("Bounded coding task instructions (no secrets)"),
        requested_by: z.string().describe("Operator or bot label for the PR body and audit log"),
        baseBranch: z.string().optional().describe("Base branch to branch from and open the draft PR against; default main"),
        headBranch: z.string().optional().describe("Existing PR head branch to continue and fast-forward push instead of opening a new PR"),
        forge: z.enum(["github", "origin"]).optional().describe("Where the repo lives; default github"),
        title: z.string().optional().describe("Draft PR title"),
        harness: z.enum(harnesses).optional().describe(`Execution harness (${harnesses.join(", ")}); omit to use your default harness`),
        model: z.string().optional().describe("Exact ID for this harness. Use shed_task_status with includeModels true to see modelCatalog. Check resolvedModel on completion."),
      },
    },
    (args) => call(() => runner.runTask(args, caller)),
  );

  server.registerTool(
    "shed_task_status",
    {
      description: "Read one shed task by taskId (status, branch, draft PR URL, session_id / session_url for the read-only viewer, redacted summary). A task shows finishing while it cleans up; once it shows its final status its slot is free and shed_task_result can read it. Omit taskId to get shed state: idle / available / busy, running count and machine-wide cap, each harness's status, running count and cap, your default harness (defaultHarness, null if unset), and every running task (taskId, repo, branch, requestedBy, startedAt).",
      inputSchema: { taskId: z.string().optional(), includeModels: z.boolean().optional().describe("Without taskId, include worker catalogs and defaults (cached five minutes)") },
    },
    (args) => call(() => runner.status(args, caller)),
  );

  server.registerTool(
    "shed_task_cancel",
    {
      description: "Cancel one running shed task by taskId. Cancels any in-flight ACP agent job, rescues uncommitted edits to refs/shed/keep/<taskId>, tears down the task worktree, and marks the task cancelled. Safe to call multiple times.",
      inputSchema: { taskId: z.string() },
    },
    (args) => call(() => runner.cancel(args)),
  );

  server.registerTool(
    "shed_task_steer",
    {
      description: "Send a follow-up instruction into a running shed task's ACP session. Answers steered: true on acceptance with a steer_id and reached: true only once the agent's next prompt started with it, false while pending, or null with reached_unknown when the harness exposes no turn boundary. steered: true alone never proves the agent read it; shed_task_status and shed_task_result list steers, and a finished task names unread ones in unreached_steers.",
      inputSchema: {
        taskId: z.string().describe("Running shed task ID"),
        instruction: z.string().describe("Follow-up instruction for the running ACP session (no secrets)"),
        requested_by: z.string().describe("Operator or bot label for the audit log"),
      },
    },
    (args) => call(() => runner.steer(args, caller)),
  );

  server.registerTool(
    "shed_task_result",
    {
      description: "Read the final result of a finished shed task by taskId (redacted summary, PR URL, head SHA, harness, model, and session viewer link).",
      inputSchema: {
        taskId: z.string().describe("Finished shed task ID"),
      },
    },
    (args) => call(() => runner.result(args, caller)),
  );

  server.registerTool(
    "shed_set_default_harness",
    {
      description: "Set or clear your own default harness: the one shed_task_run uses when you omit harness. Saved on the shed for your Access identity only. Ask your user before saving. Pass harness to set it or clear: true to clear it. Refused (DEFAULT_HARNESS_OWNER_SET) when the shed owner sets your default in config.",
      inputSchema: {
        harness: z.enum(harnesses).optional().describe(`Harness to save as your default (${harnesses.join(", ")})`),
        clear: z.boolean().optional().describe("true to clear your saved default instead"),
        requested_by: z.string().describe("Operator or bot label for the audit log"),
      },
    },
    (args) => call(() => runner.setDefaultHarness(args, caller)),
  );

  return server;
}
