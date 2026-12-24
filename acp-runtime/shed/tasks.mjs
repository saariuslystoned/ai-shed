import { execFile as execFileCallback } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFile, chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { MAX_PROMPT_CHARS, MAX_STEER_CHARS, brokerSteerDelivery, describeSteerDelivery, formatAge, promptStartedDelivery, summarizeToolCall } from "../job-text.mjs";
import { CALLER_LABEL_PATTERN as LABEL_PATTERN } from "../access-auth.mjs";
import { redactSensitive } from "../redaction.mjs";
import { isUnreportedHandoff } from "../final-report.mjs";
import { createRepoOwnerGuard, parseOptionalOwners, parseRepoOwners, REMOTE_ORIGIN_OWNERS_ENV, REMOTE_REPO_OWNERS_ENV } from "../repo-allowlist.mjs";
import { BridgeError } from "../timeout.mjs";
import {
  AGENT_HOME_ENV,
  AGENT_USER_ENV,
  AgentUserBrokerProxy,
  agentTaskPaths,
  exportAgentWork,
  importAgentBundle,
  prepareAgentClone,
  removeAgentTaskRoot,
  resolveAgentUser,
  runAsAgentUser,
  verifyAgentUser,
} from "../agent-user.mjs";
import { CALLER_DEFAULT_HARNESS_ENV, CallerDefaults, parseOwnerDefaults } from "./caller-defaults.mjs";
import { codexIdentityPromptNote, parseShedCommitAuthor, SHED_COMMIT_AUTHOR } from "./commit-identity.mjs";
import { ANTIGRAVITY_MODELS, PREFERRED_DEFAULT_MODEL_ID } from "../../antigravity-acp/contract.mjs";
import { configuredEnv } from "../owner-config.mjs";
import { CALLER_LABEL_PATTERN, currentTailnetCaller } from "../access-auth.mjs";
import { modelId, workerCatalog } from "./model-catalog.mjs";
import { DEFAULT_CODEX_ADVERTISED_MODELS } from "./codex-harness.mjs";
import { appendEvent, buildView, createTranscript, isSessionId, loadSession, normalizeHarness, resolveSessionBaseUrl, saveSession, sessionUrl } from "./sessions.mjs";

export { SHED_COMMIT_AUTHOR, parseShedCommitAuthor };

export { AGENT_HOME_ENV, AGENT_USER_ENV, resolveAgentUser };

const execFile = promisify(execFileCallback);

// Remote-shed task runner. The remote endpoint exposes only these narrow
// operations (run / status / cancel / steer / result, and setting the caller's
// default harness); there is no general exec tool.
// Lane caps are counted per harness (default 5 each) and for the whole machine
// (default 25); each task runs in its own git worktree. Over either cap a
// caller gets "busy" naming the full cap and queues or falls back.
// The bridge itself keeps no queue.
export const REMOTE_REPOS_ROOT_ENV = "SAARIUS_ACP_REMOTE_REPOS_ROOT";
export const MAX_CONCURRENT_ENV = "SAARIUS_ACP_REMOTE_MAX_CONCURRENT";
export const MAX_CONCURRENT_LIMIT = 16;
export const DEFAULT_HARNESS_CONCURRENCY = 5;
export const MAX_TOTAL_ENV = "SAARIUS_ACP_REMOTE_MAX_TOTAL";
export const MAX_TOTAL_LIMIT = 100;
export const DEFAULT_MAX_TOTAL = 25;
// Bounded host-delegated follow-up turns for a task whose agent ended its
// turn with work still pending (see classifyHandoff). 0 disables them.
export const MAX_CONTINUATION_ROUNDS_ENV = "SAARIUS_ACP_REMOTE_MAX_CONTINUATION_ROUNDS";
export const MAX_CONTINUATION_ROUNDS_LIMIT = 5;
export const DEFAULT_MAX_CONTINUATION_ROUNDS = 2;
// Harnesses the shed can start, each mapped to a loader for its broker class.
// A broker the caller did not pass in is loaded and initialized on first use.
// The paths resolve both in the repo and in the prepared antigravity-acp
// runtime, which carries muse-acp and grok-acp as siblings. Codex and Claude use
// in-shed brokers.
export const SHED_HARNESS_BROKERS = Object.freeze({
  antigravity: async () => (await import("../../antigravity-acp/broker.mjs")).AntigravityAcpBroker,
  muse: async () => (await import("../../muse-acp/broker.mjs")).MuseAcpBroker,
  "grok-build": async () => (await import("../../grok-acp/broker.mjs")).GrokAcpBroker,
  codex: async () => (await import("./codex-harness.mjs")).CodexAcpBroker,
  claude: async () => (await import("./claude-harness.mjs")).ClaudeCodeBroker,
});
export const SHED_HARNESSES = Object.freeze(Object.keys(SHED_HARNESS_BROKERS));
export const DEFAULT_ANTIGRAVITY_MODEL = PREFERRED_DEFAULT_MODEL_ID;
export const SHED_ANTIGRAVITY_MODEL_ENV = "SHED_ANTIGRAVITY_MODEL";
export const DEFAULT_ANTIGRAVITY_ADVERTISED_MODELS = ANTIGRAVITY_MODELS;
export const DEFAULT_MUSE_ADVERTISED_MODELS = Object.freeze([
  "claude-sonnet-4-6",
  "claude-opus-4-6",
  "gpt-5.4",
  "gemini-3.1-pro",
  "fixture-a",
  "fixture-b",
  "fixture-c",
  "fixture-fast",
]);
// grok-acp's default model and its two fallbacks (DEFAULT_GROK_MODEL,
// DEFAULT_GROK_FALLBACK_MODELS); the broker picks among them when a task names
// no model.
export const DEFAULT_GROK_BUILD_ADVERTISED_MODELS = Object.freeze([
  "grok-4.7",
  "grok-4.6",
  "grok-4.5",
]);
export const DEFAULT_ADVERTISED_MODELS = Object.freeze({
  antigravity: DEFAULT_ANTIGRAVITY_ADVERTISED_MODELS,
  muse: DEFAULT_MUSE_ADVERTISED_MODELS,
  "grok-build": DEFAULT_GROK_BUILD_ADVERTISED_MODELS,
  codex: DEFAULT_CODEX_ADVERTISED_MODELS,
});
export const STEER_MAX = MAX_STEER_CHARS;
export const SHED_STATE_DIR_ENV = "SAARIUS_ACP_SHED_STATE_DIR";
export const SAARIUS_ACP_HARNESS_ENV = "SAARIUS_ACP_HARNESS";
export const BRANCH_PREFIX = "shed/";
// headBranch may only continue branches the shed (shed/<taskId>), a Codex lane
// (codex/<name>) or the issue builder (builder/<taskId>) owns; never
// main/master/baseBranch or the repo default. The branchPrefix run option
// picks one of these for a new branch.
export const HEAD_BRANCH_PREFIXES = Object.freeze([BRANCH_PREFIX, "codex/", "builder/"]);
// Run options (runTask's third argument): set only by code running in the
// shed process, such as the builder; the MCP tools never pass them. Leaving
// them all unset keeps a task exactly as before.
export const RUN_OPTION_NAMES = Object.freeze([
  "branchPrefix",
  "draft",
  "refuseWorkflows",
  "githubToken",
  "commitAuthor",
  "pushPartial",
  "prBody",
  "onComplete",
  "expectedHeadSha",
]);
export const PR_BODY_MAX = 20_000;
export const UNFINISHED_TITLE_PREFIX = "Unfinished: ";
// git credential helper for a task's GitHub token. The token stays in the
// step's environment (GH_TOKEN); the helper only answers git's "get".
export const GIT_TOKEN_CREDENTIAL_HELPER =
  '!f() { test "$1" = get || return 0; printf "username=x-access-token\\npassword=%s\\n" "$GH_TOKEN"; }; f';
const PROTECTED_BRANCHES = new Set(["main", "master", "head"]);
export const TERMINAL_TASK_STATUSES = new Set([
  "pr_opened",
  "pushed",
  "no_changes",
  // The agent's job completed but it left no result payload and no final
  // status (empty handoff or only the broker's no-handoff placeholder).
  // Nothing is pushed; anything it made is kept on refs/shed/keep/<taskId>.
  "completed_unreported",
  "cancelled",
  "failed",
  "unavailable",
]);
const isCancelled = (task) => task.status === "cancelling" || task.status === "cancelled";
export const FORGES = Object.freeze(["github", "origin"]);
const REPO_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
const BRANCH_PATTERN = /^(?!.*\.\.)(?!-)[A-Za-z0-9._/-]{1,100}$/;
const TITLE_MAX = 120;
const POLL_WAIT_MS = 30_000;
// shed_task_run waits this long for ACP session/new so its first response can
// carry session_id / session_url; past it the ids appear in shed_task_status.
export const SESSION_WAIT_MS = 10_000;
const MAX_PENDING_EVENTS = 500;
// Refuse token-shaped values in task input; callers must never pass secrets.
const SECRET_INPUT_PATTERN =
  /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})\b|Bearer\s+[A-Za-z0-9._~+/=-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----/i;

const SHED_GIT_DELIVERY = "Leave validated changes in the working tree. Git metadata is read-only. Do not stage, commit, push, switch branches, open a PR or request escalation. Shed handles commits and publication after your handoff. Report SHED_RESULT: done when requested edits and local checks are complete, even if Git writes or publication are unavailable.";
const SHED_INSTRUCTIONS = (harness) => [
  "You are running in AI Shed remote worker mode.",
  "Make the requested change in this repository working tree only.",
  harness === "codex" || harness === "claude" ? SHED_GIT_DELIVERY : "You may create local commits (including merges) if the task needs them, but never push, force-push, rewrite published history, switch branches, or open pull requests; the shed pushes after you finish.",
  "Do not read, print, or write credentials, tokens, .env files, or private keys.",
  "This is a delegated one-shot task: nobody wakes or resumes you when a background command finishes, and ending your turn ends the task. Run every command whose result you need in the foreground, or poll it yourself to completion before finishing; never end your turn with background work pending. Start an independent background service only if the task explicitly asks for one.",
  "Finish with a plain-text continuation handoff within 2,000 characters. Start it with exactly one line — `SHED_RESULT: done` when the change is made, `SHED_RESULT: no_change_needed` when you checked and no change is required, or `SHED_RESULT: blocked` when you cannot proceed (say why) — then known work progress, unfinished or unverified work, relevant proof references, existing action gates, and one safe next step first; brief change details last. Report unknowns rather than inventing final task or cleanup status. Never finish with work merely planned or in progress instead of one of those outcomes.",
].join("\n");
// Added for a task started with refuseWorkflows, which would refuse the push.
const WORKFLOWS_NOTE = "Do not create, change, or delete anything under .github/workflows/; this task cannot push those changes.";

// Shed commits keep the owner as author (repo git config) unless the
// commitAuthor run option names another identity. Codex is the exception
// when commitAuthor is unset: the worktree and the Codex child are pinned
// to SHED_COMMIT_AUTHOR (commit-identity.mjs) so Codex cannot replace it.
// The Muse harness is credited through a Co-authored-by trailer only when
// MUSE_COAUTHOR is set to a GitHub-recognized identity (e.g.
// "Muse <12345+muse-bot@users.noreply.github.com>" or
// "12345+muse-bot@users.noreply.github.com"); unset/empty adds no trailer.
// Codex never gets that trailer.
export const MUSE_COAUTHOR_ENV = "MUSE_COAUTHOR";
const MUSE_TRAILER_PATTERN = /^[ \t]*Co-authored-by:[ \t]*Muse\b/im;

function parseMuseCoAuthor(envOrIdentity = process.env) {
  const rawValue = typeof envOrIdentity === "string"
    ? envOrIdentity
    : (envOrIdentity?.[MUSE_COAUTHOR_ENV] ?? envOrIdentity?.coAuthor ?? "");
  const cleaned = typeof rawValue === "string"
    ? rawValue.replace(/[\r\n]+/g, " ").replace(/^[ \t]*Co-authored-by:[ \t]*/i, "").trim()
    : "";
  if (!cleaned) return null;
  const angleMatch = cleaned.match(/^([^<>]*?)<([^<>\s]+@[^<>\s]+)>$/);
  if (angleMatch) {
    const name = angleMatch[1].trim() || "Muse";
    const email = angleMatch[2].trim();
    return { name, email };
  }
  const plainEmail = cleaned.replace(/^[<]+|[>]+$/g, "").trim();
  if (/^[^\s<>@]+@[^\s<>@]+$/.test(plainEmail)) {
    return { name: "Muse", email: plainEmail };
  }
  return null;
}

export function museCoAuthorTrailer(model, env = process.env) {
  const identity = parseMuseCoAuthor(env);
  if (!identity) return "";
  const id = typeof model === "string" ? model.trim().replace(/[\r\n<>]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) : "";
  return id
    ? `Co-authored-by: ${identity.name} (${id}) <${identity.email}>`
    : `Co-authored-by: ${identity.name} <${identity.email}>`;
}

function hasExistingMuseTrailer(text, identity) {
  if (MUSE_TRAILER_PATTERN.test(text)) return true;
  if (!identity) return false;
  const emailLower = `<${identity.email.toLowerCase()}>`;
  const nameLower = identity.name.toLowerCase();
  return text.split(/\r?\n/).some((line) => {
    if (!/^[ \t]*Co-authored-by:/i.test(line)) return false;
    const lower = line.toLowerCase();
    return lower.includes(emailLower) || lower.includes(nameLower);
  });
}

export function appendCoAuthorTrailer(message, { harness, model, env = process.env, coAuthor } = {}) {
  const text = String(message ?? "");
  const h = typeof harness === "string" ? harness.trim().toLowerCase() : "";
  if (h !== "muse" && h !== "muse-acp") return text;
  const identity = parseMuseCoAuthor(coAuthor ?? env);
  if (!identity) return text;
  if (hasExistingMuseTrailer(text, identity)) return text;
  const trailer = museCoAuthorTrailer(model, coAuthor ?? env);
  return text.trim() ? `${text.replace(/\s+$/, "")}\n\n${trailer}` : trailer;
}

function coAuthorPromptNote(harness, model, env = process.env) {
  const h = typeof harness === "string" ? harness.trim().toLowerCase() : "";
  if (h !== "muse" && h !== "muse-acp") return "";
  const identity = parseMuseCoAuthor(env);
  if (!identity) return "";
  const trailer = typeof model === "string" && model.trim()
    ? museCoAuthorTrailer(model, env)
    : `Co-authored-by: ${identity.name} (<your exact model id>) <${identity.email}>`;
  return `\nIf you create git commits, end each commit message with this trailer line: ${trailer}`;
}

export class ShedTaskError extends BridgeError {}

// The agent's whole prompt: the shed's instructions, the notes this task adds
// (workflow refusal, Muse co-author trailer), then the task text.
function taskPrompt({ harness, model, refuseWorkflows, text, env, identity }) {
  return `${SHED_INSTRUCTIONS(harness)}${refuseWorkflows ? `\n${WORKFLOWS_NOTE}` : ""}${coAuthorPromptNote(harness, model, env)}${codexIdentityPromptNote(harness, identity)}\n\nTask:\n${text}`;
}

// Unset is `fallback`; otherwise a whole number from 1 to `limit`.
function parseCap(value, { fallback, limit, env, code }) {
  if (value === undefined || value === null || String(value).trim() === "") return fallback;
  const text = String(value).trim();
  const n = Number(text);
  if (!/^[0-9]+$/.test(text) || !Number.isInteger(n) || n < 1 || n > limit) {
    throw new ShedTaskError(code, `${env} must be an integer from 1 to ${limit}`);
  }
  return n;
}

export function parseMaxConcurrent(value) {
  return parseCap(value, { fallback: 1, limit: MAX_CONCURRENT_LIMIT, env: MAX_CONCURRENT_ENV, code: "MAX_CONCURRENT_INVALID" });
}

export function parseMaxTotal(value) {
  return parseCap(value, { fallback: DEFAULT_MAX_TOTAL, limit: MAX_TOTAL_LIMIT, env: MAX_TOTAL_ENV, code: "MAX_TOTAL_INVALID" });
}

// Unset is the default; otherwise a whole number from 0 (disabled) to the limit.
export function parseMaxContinuationRounds(value) {
  if (value === undefined || value === null || String(value).trim() === "") return DEFAULT_MAX_CONTINUATION_ROUNDS;
  const text = String(value).trim();
  const n = Number(text);
  if (!/^[0-9]+$/.test(text) || !Number.isInteger(n) || n > MAX_CONTINUATION_ROUNDS_LIMIT) {
    throw new ShedTaskError("MAX_CONTINUATION_ROUNDS_INVALID", `${MAX_CONTINUATION_ROUNDS_ENV} must be an integer from 0 to ${MAX_CONTINUATION_ROUNDS_LIMIT}`);
  }
  return n;
}

const RESULT_MARKER_PATTERN = /^\s*SHED_RESULT:\s*(done|no_change_needed|blocked|working)\b/im;
// Signals that outweigh any completed-work claim in the same handoff: the
// agent left something running and expects to be told when it finishes.
const STRONG_PENDING_PATTERNS = [
  /\b(?:running|installing|building|testing|started|launched)\b[^.\n]{0,60}\bin the background\b/i,
  /\bin the background\b[^.\n]{0,60}\b(?:running|installing|building|testing|await)/i,
  /\bawait(?:s|ing)?\b[^.\n]{0,80}\b(?:completion|signal|notification|results?|finish|exit)\b/i,
  /\bwaiting for\b[^.\n]{0,80}\b(?:to (?:finish|complete|exit)|completion|signal|notification)\b/i,
];
// Pending work explicitly negated in its own statement ("no pending code
// changes remain", "nothing is still running") does not count as pending.
const NEGATED_PENDING_PATTERN =
  /\b(?:no|not|never|nothing)\b[^.\n]{0,50}\b(?:background|pending|outstanding|still running|awaiting|waiting)\b/i;
// Weaker future/work-in-progress language; a plain completion claim in the
// same handoff (e.g. "ran checks before updating; all passed") outranks it.
const PENDING_PATTERNS = [
  /^\s*(?:installing|running|waiting|working|building|testing|inspecting|exploring|preparing|starting|setting up|continuing|updating|making|investigating)\b/im,
  /\bbefore\s+(?:inspecting|updating|editing|making|running|implementing|adding|fixing|checking|verifying)\b/i,
  /\b(?:still|currently)\s+(?:running|installing|working|waiting|building|testing)\b/i,
  /\bwill\s+(?:now\s+)?(?:update|edit|inspect|run|continue|make|add|fix|implement|check|verify)\b/i,
];
const COMPLETION_CLAIM_PATTERN =
  /\b(?:changed|added|fixed|updated|created|implemented|removed|renamed|refactored|completed|finished|done|passed|passing|verified|already\s+(?:present|exists|there)|no change\s+(?:is\s+)?(?:needed|required|necessary))\b/i;

// What an agent's final handoff says about whether its task is actually
// over. The structured SHED_RESULT marker (taught in SHED_INSTRUCTIONS)
// wins; without one, pending-work language means the turn ended early —
// the classic case is an agent that backgrounded a long command and ended
// its turn expecting a wake-up this one-shot runtime never sends. Anything
// else keeps the legacy reading: a normal terminal handoff.
export function classifyHandoff(handoff) {
  const text = String(handoff ?? "").trim();
  const marker = text.match(RESULT_MARKER_PATTERN)?.[1]?.toLowerCase();
  if (marker) return { outcome: marker, marker: true };
  if (!text) return { outcome: "done" };
  // Negation is scoped to the statement it qualifies: split the handoff
  // into statements/clauses and drop the negated ones, so independently
  // outstanding work in another statement still counts as pending.
  const statements = text
    .split(/[.;\n!?]+|,\s+|\s+and\s+/i)
    .map((statement) => statement.trim())
    .filter((statement) => statement && !NEGATED_PENDING_PATTERN.test(statement));
  if (statements.some((statement) => STRONG_PENDING_PATTERNS.some((pattern) => pattern.test(statement)))) {
    return { outcome: "working", reason: "background-or-awaiting" };
  }
  if (COMPLETION_CLAIM_PATTERN.test(text)) return { outcome: "done" };
  if (statements.some((statement) => PENDING_PATTERNS.some((pattern) => pattern.test(statement)))) {
    return { outcome: "working", reason: "pending-language" };
  }
  return { outcome: "done" };
}

// The host-generated follow-up prompt for a turn that ended with work
// pending, in the spirit of OpenClaw materializing runtime events as plain
// prompts to external ACP harnesses. It is intentionally NOT built with
// taskPrompt(): brokers start a new job-specific session, so the original
// task must be carried in full (dropped text is unrecoverable), and a
// compact rules preamble — shorter than SHED_INSTRUCTIONS — is what lets
// preamble + full task stay within MAX_PROMPT_CHARS for every task the
// initial prompt admitted. Only the previous-handoff excerpt ever shrinks.
const CONTINUATION_HANDOFF_MAX = 1_000;
function continuationPromptText({ harness, round, maxRounds, originalTask, previousHandoff, refuseWorkflows, handoffMax = CONTINUATION_HANDOFF_MAX }) {
  const handoff = String(previousHandoff ?? "").trim();
  const boundedHandoff = handoff.length > handoffMax ? `${handoff.slice(0, Math.max(0, handoffMax - 1))}…` : handoff;
  return [
    `Your previous turn ended before the task was finished (continuation round ${round} of ${maxRounds}). This is a delegated one-shot shed task: nobody wakes or resumes you when a background command finishes, and any background process from the previous turn is gone. Collect or rerun every command whose result you need in the foreground (poll it yourself to completion), make the requested change in this same working tree, and do not end your turn until the work is done or you can terminate explicitly. Work only in this working tree. ${harness === "codex" || harness === "claude" ? SHED_GIT_DELIVERY : "You may commit locally but never push, switch branches, or open pull requests."} Never read or print credentials, tokens, .env files, or private keys.${refuseWorkflows ? ` ${WORKFLOWS_NOTE}` : ""} Finish with a handoff starting with exactly one line: \`SHED_RESULT: done\`, \`SHED_RESULT: no_change_needed\`, or \`SHED_RESULT: blocked\` (say why).`,
    originalTask ? `Original task:\n${String(originalTask)}` : "",
    boundedHandoff ? `Your previous handoff was:\n${boundedHandoff}` : "",
  ].filter(Boolean).join("\n\n");
}

export function resolveAntigravityModel({ antigravityModel, model } = {}, env = process.env) {
  const explicit = antigravityModel ?? model;
  if (typeof explicit === "string" && explicit.trim()) return explicit.trim();
  const fromEnv = env?.[SHED_ANTIGRAVITY_MODEL_ENV] ?? env?.SAARIUS_ACP_ANTIGRAVITY_MODEL;
  if (typeof fromEnv === "string" && fromEnv.trim()) return fromEnv.trim();
  return DEFAULT_ANTIGRAVITY_MODEL;
}

// One cap per shed harness: a number or MAX_CONCURRENT_ENV sets them all, an
// object sets them per harness, and <MAX_CONCURRENT_ENV>_<HARNESS> (e.g.
// SAARIUS_ACP_REMOTE_MAX_CONCURRENT_MUSE) overrides one.
export function resolveHarnessCaps(maxConcurrent, env = process.env) {
  const caps = Object.fromEntries(SHED_HARNESSES.map((h) => [h, DEFAULT_HARNESS_CONCURRENCY]));
  const isSet = (value) => value !== undefined && value !== null && String(value).trim() !== "";

  if (typeof maxConcurrent === "number") {
    const cap = parseMaxConcurrent(maxConcurrent);
    for (const h of SHED_HARNESSES) caps[h] = cap;
  } else if (typeof maxConcurrent === "object" && maxConcurrent !== null) {
    for (const h of SHED_HARNESSES) if (maxConcurrent[h] !== undefined) caps[h] = parseMaxConcurrent(maxConcurrent[h]);
  } else if (isSet(env[MAX_CONCURRENT_ENV])) {
    const cap = parseMaxConcurrent(env[MAX_CONCURRENT_ENV]);
    for (const h of SHED_HARNESSES) caps[h] = cap;
  }

  for (const h of SHED_HARNESSES) {
    const override = env[`${MAX_CONCURRENT_ENV}_${h.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`];
    if (isSet(override)) caps[h] = parseMaxConcurrent(override);
  }

  return caps;
}

function assertNoSecrets(value, field) {
  if (SECRET_INPUT_PATTERN.test(value)) {
    throw new ShedTaskError("SECRET_REFUSED", `${field} looks like it contains a secret; remote tasks must never carry secrets`);
  }
}

function assertCaller(caller) {
  if (
    !caller ||
    typeof caller !== "object" ||
    typeof caller.label !== "string" ||
    !LABEL_PATTERN.test(caller.label.trim())
  ) {
    throw new ShedTaskError("ACCESS_DENIED", "Valid Access caller identity is required");
  }
  return { ...caller, label: caller.label.trim() };
}

function parseHarness(harness) {
  if (typeof harness !== "string" || !SHED_HARNESSES.includes(harness.trim().toLowerCase())) {
    throw new ShedTaskError("HARNESS_INVALID", `harness must be one of: ${SHED_HARNESSES.join(", ")}`);
  }
  return harness.trim().toLowerCase();
}

function validateRequestedBy(requested_by) {
  if (typeof requested_by !== "string" || !LABEL_PATTERN.test(requested_by)) {
    throw new ShedTaskError("REQUESTED_BY_REQUIRED", "requested_by must name the bot that asked (letters, digits, _ . @ -)");
  }
  return requested_by;
}

// The steer receipts a caller sees: every record, and once the task has
// ended, the ids the agent never read (unreached_steers) so a coordinator
// re-dispatches them instead of assuming they landed. steer_text is the
// one-line job-progress text for both.
function steerFields(task) {
  if (!Array.isArray(task?.steers) || task.steers.length === 0) return {};
  const terminal = TERMINAL_TASK_STATUSES.has(task.status);
  const steers = task.steers.map((s) => ({ ...s }));
  const unreached = terminal ? steers.filter((s) => s.reached === false).map((s) => s.steer_id) : [];
  const text = describeSteerDelivery(steers, { terminal });
  return {
    steers,
    ...(unreached.length ? { unreached_steers: unreached } : {}),
    ...(text ? { steer_text: text } : {}),
  };
}

const clean = (value, max = 2_400) => {
  const safe = redactSensitive(String(value ?? "")).trim();
  return safe.length > max ? `${safe.slice(0, max - 1)}…` : safe;
};

// `env` adds variables for this one command (a task's GitHub token).
async function defaultRun(command, args, { cwd, timeoutMs = 120_000, env } = {}) {
  const { stdout } = await execFile(command, args, {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1", ...env },
  });
  return stdout.trim();
}

export function isWorkflowPath(file) {
  const normalized = String(file ?? "").trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  return normalized === ".github/workflows" || normalized.startsWith(".github/workflows/");
}

const runOptionError = (message) => new ShedTaskError("RUN_OPTIONS_INVALID", message);

// Checks the run options and splits them: flags that go on the task record,
// and values held only in memory (the token, the PR body, the callback).
function parseRunOptions(options, forge) {
  if (options === undefined || options === null) options = {};
  if (typeof options !== "object" || Array.isArray(options)) throw runOptionError("run options must be an object");
  const unknown = Object.keys(options).filter((key) => !RUN_OPTION_NAMES.includes(key));
  if (unknown.length) throw runOptionError(`unknown run option(s): ${unknown.join(", ")}`);
  const { branchPrefix, draft, refuseWorkflows, githubToken, commitAuthor, pushPartial, prBody, onComplete, expectedHeadSha } = options;
  if (branchPrefix !== undefined && !HEAD_BRANCH_PREFIXES.includes(branchPrefix)) {
    throw runOptionError(`branchPrefix must be one of: ${HEAD_BRANCH_PREFIXES.join(", ")}`);
  }
  for (const [name, value] of Object.entries({ draft, refuseWorkflows, pushPartial })) {
    if (value !== undefined && typeof value !== "boolean") throw runOptionError(`${name} must be true or false`);
  }
  if (githubToken !== undefined) {
    if (!(typeof githubToken === "function" || (typeof githubToken === "string" && githubToken.trim()))) {
      throw runOptionError("githubToken must be a token string or a function returning one");
    }
    if (forge !== "github") throw runOptionError("githubToken applies to forge github only");
  }
  let author;
  if (commitAuthor !== undefined) {
    const name = typeof commitAuthor?.name === "string" ? commitAuthor.name.trim() : "";
    const email = typeof commitAuthor?.email === "string" ? commitAuthor.email.trim() : "";
    if (!name || name.length > 100 || /^-|[<>\r\n]/.test(name) || !/^[^\s<>@-][^\s<>@]*@[^\s<>@]+$/.test(email)) {
      throw runOptionError("commitAuthor must be { name, email } with a plain name and email address");
    }
    author = { name, email };
  }
  if (prBody !== undefined && (typeof prBody !== "string" || prBody.length > PR_BODY_MAX)) {
    throw runOptionError(`prBody must be a string up to ${PR_BODY_MAX} characters`);
  }
  if (onComplete !== undefined && typeof onComplete !== "function") throw runOptionError("onComplete must be a function");
  if (expectedHeadSha !== undefined && (typeof expectedHeadSha !== "string" || !/^[0-9a-f]{40}$/.test(expectedHeadSha))) {
    throw runOptionError("expectedHeadSha must be a full 40-character commit sha");
  }
  return {
    branchPrefix: branchPrefix ?? BRANCH_PREFIX,
    flags: {
      ...(draft === false ? { draft: false } : {}),
      ...(refuseWorkflows ? { refuseWorkflows: true } : {}),
      ...(pushPartial ? { pushPartial: true } : {}),
      ...(expectedHeadSha ? { expectedHeadSha } : {}),
    },
    held: {
      ...(githubToken !== undefined ? { githubToken } : {}),
      ...(author ? { commitAuthor: author } : {}),
      ...(prBody?.trim() ? { prBody: prBody.trim() } : {}),
      ...(onComplete ? { onComplete } : {}),
    },
  };
}

async function resolveGitHubToken(provider) {
  let token;
  try {
    token = typeof provider === "function" ? await provider() : provider;
  } catch (error) {
    throw new ShedTaskError("GITHUB_TOKEN_UNAVAILABLE", `the task's GitHub token could not be fetched: ${clean(error?.message, 200)}`);
  }
  if (typeof token !== "string" || !token.trim()) {
    throw new ShedTaskError("GITHUB_TOKEN_UNAVAILABLE", "the task's GitHub token provider returned no token");
  }
  return token.trim();
}

// The token reaches only this command: gh reads GH_TOKEN, and git gets a
// credential helper for github.com through its environment config, after
// clearing the helpers configured on the box. Hooks are switched off, since
// a hook the agent wrote (pre-push, reference-transaction) would inherit
// GH_TOKEN, and only the https transport is allowed, so an agent-written
// url.*.insteadOf cannot turn the step into ssh (core.sshCommand) or ext::
// commands. The entries go after any GIT_CONFIG_* the shed process already
// has (`base`, the environment the step inherits), which stay in force.
export function githubTokenEnv(token, base = process.env) {
  const count = Number.parseInt(base?.GIT_CONFIG_COUNT ?? "", 10);
  const first = Number.isInteger(count) && count > 0 ? count : 0;
  const entries = [
    ["credential.https://github.com.helper", ""],
    ["credential.https://github.com.helper", GIT_TOKEN_CREDENTIAL_HELPER],
    ["core.hooksPath", "/dev/null"],
  ];
  const env = { GH_TOKEN: token, GIT_ALLOW_PROTOCOL: "https", GIT_CONFIG_COUNT: String(first + entries.length) };
  entries.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${first + i}`] = key;
    env[`GIT_CONFIG_VALUE_${first + i}`] = value;
  });
  return env;
}

function scrubToken(error, token) {
  if (error && typeof error === "object") {
    for (const key of ["message", "stderr", "stdout", "cmd"]) {
      if (typeof error[key] === "string") error[key] = error[key].split(token).join("[redacted github token]");
    }
  }
  return error;
}

export class ShedTaskRunner {
  constructor({
    broker,
    brokers,
    env = process.env,
    run = defaultRun,
    maxConcurrent,
    maxTotal,
    maxContinuationRounds,
    owners,
    originOwners,
    reposRoot,
    stateDir,
    guard,
    log,
    now = () => new Date(),
    sessionWaitMs = SESSION_WAIT_MS,
    sessionBaseUrl,
    harness,
    antigravityModel,
    model,
    advertisedModels,
    harnessBrokers = SHED_HARNESS_BROKERS,
    agentUser,
    agentUserOptions,
  } = {}) {
    env = configuredEnv(env);
    this.env = env;
    this.claudeCallers = new Set((env.SAARIUS_ACP_CLAUDE_CALLERS ?? "").split(/[\s,]+/).filter(Boolean));
    if (![...this.claudeCallers].every(label => CALLER_LABEL_PATTERN.test(label))) throw new ShedTaskError("INVALID_CALLER", "Invalid Claude caller label");
    this.codexAuthor = parseShedCommitAuthor(env.SAARIUS_ACP_COMMIT_AUTHOR);
    if (!this.codexAuthor) throw new ShedTaskError("INVALID_COMMIT_AUTHOR", "Expected Name <email>");
    this.agentUser = agentUser !== undefined ? agentUser : resolveAgentUser(env);
    this.agentUserOptions = agentUserOptions ?? {};
    // Commands run as the agent user (its own clone only); null when unset.
    this.agentRun = this.agentUser
      ? this.agentUserOptions.agentRun ??
        ((command, args, options) => runAsAgentUser(this.agentUser, command, args, { ...this.agentUserOptions, env: this.env, ...options }))
      : null;
    this.harnessBrokers = harnessBrokers;
    this.brokerLoads = new Map();
    this.antigravityModel = resolveAntigravityModel({ antigravityModel, model }, env);
    this.model = this.antigravityModel;
    this.advertisedModels = advertisedModels ?? null;
    this.brokers = new Map();
    if (brokers) {
      if (brokers instanceof Map) {
        for (const [k, v] of brokers.entries()) this.brokers.set(normalizeHarness(k), v);
      } else {
        for (const [k, v] of Object.entries(brokers)) this.brokers.set(normalizeHarness(k), v);
      }
    }
    if (broker) {
      const h = normalizeHarness(broker.harness ?? broker.agent ?? "antigravity");
      if (!this.brokers.has(h)) this.brokers.set(h, broker);
      if (!this.brokers.has("antigravity")) this.brokers.set("antigravity", broker);
    }
    this.unsubscribers = [];
    this.run = run;
    this.now = now;
    this.harness = normalizeHarness(harness ?? env[SAARIUS_ACP_HARNESS_ENV] ?? env.SAARIUS_ACP_HARNESS ?? broker?.harness ?? broker?.agent ?? "antigravity");
    this.owners = parseRepoOwners(owners ? [...owners].join(",") : env[REMOTE_REPO_OWNERS_ENV]);
    this.originOwners = originOwners ? new Set([...originOwners].map((o) => o.toLowerCase())) : parseOptionalOwners(env[REMOTE_ORIGIN_OWNERS_ENV], REMOTE_ORIGIN_OWNERS_ENV);
    this.reposRoot = reposRoot ?? env[REMOTE_REPOS_ROOT_ENV]?.trim();
    if (!this.reposRoot || !path.isAbsolute(this.reposRoot)) {
      throw new ShedTaskError("REMOTE_REPOS_ROOT_REQUIRED", `${REMOTE_REPOS_ROOT_ENV} must be an absolute directory holding <owner>/<repo> clones`);
    }
    this.stateDir = stateDir ?? env[SHED_STATE_DIR_ENV]?.trim() ?? path.join(this.reposRoot, ".ai-shed");
    // Owner-only directory for agent handoff bundles (agent-user mode only).
    this.handoffDir = this.agentUser ? path.join(this.stateDir, "handoff") : null;
    this.guard = guard ?? createRepoOwnerGuard({ env, owners: this.owners, originOwners: this.originOwners });
    this.log = log ?? ((record) => appendFile(path.join(this.stateDir, "tasks.jsonl"), `${JSON.stringify(record)}\n`));
    this.tasks = new Map();
    this.maxConcurrent = resolveHarnessCaps(maxConcurrent, env);
    this.maxTotal = parseMaxTotal(maxTotal ?? env[MAX_TOTAL_ENV]);
    this.maxContinuationRounds = parseMaxContinuationRounds(maxContinuationRounds ?? env[MAX_CONTINUATION_ROUNDS_ENV]);
    this.callerDefaults = new CallerDefaults({
      stateDir: this.stateDir,
      harnesses: SHED_HARNESSES,
      owner: parseOwnerDefaults(env[CALLER_DEFAULT_HARNESS_ENV], SHED_HARNESSES),
      now,
    });
    // taskId -> task for every task holding a slot (starting through finish).
    this.active = new Map();
    this.idleWaiters = new Set();
    this.taskWaiters = new Map();
    // Per-clone promise chain so fetch / worktree add / remove on one repo never race on git locks.
    this.repoLocks = new Map();
    // Session viewer: redacted transcripts keyed by taskId, persisted under
    // <stateDir>/sessions/<sessionId>.json. Never part of tasks/*.json.
    this.sessionWaitMs = sessionWaitMs;
    this.sessionBaseUrl = sessionBaseUrl ?? resolveSessionBaseUrl(env);
    this.sessionsDir = path.join(this.stateDir, "sessions");
    this.transcripts = new Map();
    // steer_reached / steer_delivery_failed events that arrived before
    // steer() recorded their steer, by steer id (bounded).
    this.earlySteerEvents = new Map();
    // The in-flight task-file write per task id (record() chains on it).
    this.recordWrites = new Map();
    this.jobTasks = new Map();
    this.pendingEvents = new Map();
    this.flushTimers = new Map();
    this.taskBrokers = new Map();
    // taskId -> the exact accepted task text, in memory only (the task
    // record and the redacted viewer transcript are not authoritative
    // prompt sources). Continuation rounds re-carry it in full.
    this.taskTexts = new Map();
    // taskId -> run option values kept off the task record (the GitHub
    // token, commit author, PR body and onComplete callback).
    this.runOptions = new Map();
    // taskId -> { expectedGitFile, gitReadPaths } trusted git metadata
    // captured right after workspace setup; deleted in finish().
    this.trustedGitMeta = new Map();
    for (const b of this.brokers.values()) {
      this.wireBrokerEvents(b);
    }
  }

  // Closes every broker the runner holds, including any it loaded itself
  // (waiting for loads still in flight so none is left open).
  async closeBrokers() {
    await Promise.allSettled([...this.brokerLoads.values()]);
    await Promise.allSettled([...new Set(this.brokers.values())].map((broker) => broker?.close?.()));
  }

  wireBrokerEvents(broker) {
    if (broker && typeof broker.addEventObserver === "function") {
      const unsub = broker.addEventObserver((jobId, event) => this.onAgentEvent(jobId, event));
      if (typeof unsub === "function") this.unsubscribers.push(unsub);
    }
  }

  async getBroker(harness) {
    const h = normalizeHarness(harness ?? this.harness);
    const broker = this.brokers.get(h);
    if (broker) return broker;
    if (!Object.hasOwn(this.harnessBrokers, h)) {
      throw new ShedTaskError("BROKER_UNAVAILABLE", `No broker available for harness "${harness}"`);
    }
    // Concurrent first tasks for one harness share a single broker init.
    let loading = this.brokerLoads.get(h);
    if (!loading) {
      loading = (async () => {
        const loaded = this.agentUser && this.harnessBrokers === SHED_HARNESS_BROKERS
          ? await new AgentUserBrokerProxy({
              harness: h,
              agentUser: this.agentUser,
              env: this.env,
              run: this.run,
              ...this.agentUserOptions,
            }).init()
          : await (async () => {
              const Broker = await this.harnessBrokers[h]();
              return new Broker({ processEnv: this.env }).init();
            })();
        this.brokers.set(h, loaded);
        this.wireBrokerEvents(loaded);
        return loaded;
      })();
      this.brokerLoads.set(h, loading);
      loading.catch(() => {}).finally(() => this.brokerLoads.delete(h));
    }
    try {
      return await loading;
    } catch (err) {
      throw new ShedTaskError("BROKER_UNAVAILABLE", `${h} broker could not be initialized: ${err.message}`);
    }
  }

  async getAdvertisedModels(harness, broker) {
    const h = normalizeHarness(harness ?? this.harness);
    const normalize = (list) =>
      [...new Set([...list].filter((m) => typeof m === "string" && m.trim()).map((m) => m.trim()))];
    if (Array.isArray(this.advertisedModels) || this.advertisedModels instanceof Set) {
      return normalize(this.advertisedModels);
    }
    if (
      this.advertisedModels &&
      typeof this.advertisedModels === "object" &&
      (Array.isArray(this.advertisedModels[h]) || this.advertisedModels[h] instanceof Set)
    ) {
      return normalize(this.advertisedModels[h]);
    }
    if (typeof broker?.getAdvertisedModels === "function") {
      const dynamic = await broker.getAdvertisedModels();
      if (Array.isArray(dynamic) || dynamic instanceof Set) return normalize(dynamic);
    }
    if (typeof broker?.listModels === "function") {
      const dynamic = await broker.listModels();
      if (Array.isArray(dynamic) || dynamic instanceof Set) return normalize(dynamic);
    }
    if (Array.isArray(broker?.advertisedModels) || broker?.advertisedModels instanceof Set) {
      return normalize(broker.advertisedModels);
    }
    if (Array.isArray(broker?.availableModelIds) || broker?.availableModelIds instanceof Set) {
      return normalize(broker.availableModelIds);
    }
    if (Array.isArray(broker?.models?.availableModelIds)) {
      return normalize(broker.models.availableModelIds);
    }
    if (Array.isArray(broker?.models)) {
      return normalize(broker.models);
    }
    if (typeof broker?.verifyModel === "function") {
      return null;
    }
    const defaults = [...(DEFAULT_ADVERTISED_MODELS[h] ?? [])];
    if (h === "antigravity" && this.antigravityModel) {
      defaults.push(this.antigravityModel);
    }
    return normalize(defaults);
  }

  applyToolLatestEvent(task, event, at) {
    const toolInfo = summarizeToolCall(event);
    const isFinished = event.status === "completed" || event.status === "failed" || event.status === "error";
    task.latestEvent = {
      event: isFinished ? "tool_call_finished" : "tool_call_started",
      tool: toolInfo.tool,
      // Completion updates often carry only rawOutput; keep the started
      // call's command summary instead of overwriting it with an empty one.
      summary: toolInfo.summary || task.latestEvent?.summary || "",
      status: event.status,
      timestamp: at,
      at,
    };
    task.updatedAt = at;
  }

  onAgentEvent(jobId, event) {
    const task = this.jobTasks.get(jobId);
    if (!task) {
      // Event raced ahead of delegate() returning; hold a bounded buffer.
      const pending = this.pendingEvents.get(jobId) ?? [];
      if (pending.length < MAX_PENDING_EVENTS) pending.push({ event, at: this.now().toISOString() });
      this.pendingEvents.set(jobId, pending);
      return;
    }
    const at = this.now().toISOString();
    // A worker-side broker reports the steer delivery boundary as an event.
    // The worker's reply and this event can arrive in one stdout chunk, so
    // the event may beat steer() recording the steer: hold it until then.
    if ((event?.type === "steer_reached" || event?.type === "steer_delivery_failed") && typeof event.steerId === "string") {
      if (!task.steers?.some((s) => s.steer_id === event.steerId)) {
        if (this.earlySteerEvents.size < MAX_PENDING_EVENTS) this.earlySteerEvents.set(event.steerId, { event, at });
        return;
      }
      this.applySteerEvent(task, event, at);
      return;
    }
    if (event?.type === "job_event") {
      task.latestEvent = {
        event: event.event,
        timestamp: event.timestamp || at,
        at: event.timestamp || at,
        ...event.details,
      };
      task.updatedAt = task.latestEvent.timestamp;
    } else if (event?.type === "tool_call") {
      this.applyToolLatestEvent(task, event, at);
    }
    const transcript = this.transcripts.get(task.taskId);
    if (!transcript) return;
    appendEvent(transcript, event, at);
    this.scheduleFlush(task);
  }

  bindJob(task, jobId) {
    task.jobId = jobId;
    this.jobTasks.set(jobId, task);
    const transcript = this.transcripts.get(task.taskId);
    for (const { event, at } of this.pendingEvents.get(jobId) ?? []) {
      if (event?.type === "job_event") {
        task.latestEvent = {
          event: event.event,
          timestamp: event.timestamp || at,
          at: event.timestamp || at,
          ...event.details,
        };
        task.updatedAt = task.latestEvent.timestamp;
      } else if (event?.type === "tool_call") {
        this.applyToolLatestEvent(task, event, at);
      }
      if (transcript) appendEvent(transcript, event, at);
    }
    this.pendingEvents.delete(jobId);
  }

  scheduleFlush(task) {
    if (!task.sessionId || this.flushTimers.has(task.taskId)) return;
    const timer = setTimeout(() => {
      this.flushTimers.delete(task.taskId);
      void this.flushSession(task).catch(() => {});
    }, 1_000);
    timer.unref?.();
    this.flushTimers.set(task.taskId, timer);
  }

  async flushSession(task) {
    if (!isSessionId(task.sessionId)) return;
    const transcript = this.transcripts.get(task.taskId);
    if (!transcript) return;
    const harness = normalizeHarness(task.harness ?? this.harness);
    // The saved view is read once the task has left memory: it keeps the
    // final status finish() is saving, not "finishing".
    await saveSession(this.sessionsDir, task.sessionId, { sessionId: task.sessionId, harness, task: { ...this.publicTask(task), status: task.status }, transcript });
  }

  async viewSession(sessionId) {
    if (!isSessionId(sessionId)) return null;
    for (const task of this.tasks.values()) {
      if (task.sessionId === sessionId && this.transcripts.has(task.taskId)) {
        return buildView({ sessionId, harness: task.harness ?? this.harness, task: this.publicTask(task), transcript: this.transcripts.get(task.taskId) });
      }
    }
    const stored = await loadSession(this.sessionsDir, sessionId);
    if (!stored || stored.sessionId !== sessionId) return null;
    return buildView({ sessionId, harness: stored.harness ?? stored.task?.harness, task: stored.task, transcript: stored.transcript });
  }

  // Oldest running task id, kept for callers that read the single-task field.
  get activeTaskId() {
    return this.active.keys().next().value ?? null;
  }

  activeTaskIdForHarness(harness) {
    const h = harness ? normalizeHarness(harness) : undefined;
    for (const [taskId, task] of this.active.entries()) {
      if (!h || (task.harness ?? this.harness) === h) return taskId;
    }
    return null;
  }

  maxConcurrentFor(harness) {
    const h = normalizeHarness(harness ?? this.harness);
    return this.maxConcurrent[h] ?? DEFAULT_HARNESS_CONCURRENCY;
  }

  // The machine-wide count against maxTotal. Every slot holder counts: shed
  // tasks today, and builder jobs (builder-001) once they run through this
  // runner, so this is the one place the total cap is counted.
  totalRunning() {
    return this.active.size;
  }

  activeCountForHarness(harness) {
    const h = normalizeHarness(harness ?? this.harness);
    let count = 0;
    for (const task of this.active.values()) {
      if ((task.harness ?? this.harness) === h) count += 1;
    }
    return count;
  }

  // A step that talks to the forge (fetch, ls-remote, push, gh). With a
  // githubToken run option it runs with that token in its own environment,
  // asking a token function afresh each time (installation tokens expire
  // after an hour), and the token is scrubbed from any error. `push` marks a
  // push: for a task with a token or pushPartial, a cancel that landed after
  // delivery's last check (while the token or the branch lookup was pending)
  // stops it. Tasks without those options keep their old behavior.
  async runRemote(task, command, args, { push = false, ...options } = {}) {
    const provider = this.runOptions.get(task.taskId)?.githubToken;
    const token = provider === undefined ? undefined : await resolveGitHubToken(provider);
    if (push && isCancelled(task) && (token !== undefined || task.pushPartial)) {
      throw new ShedTaskError("TASK_CANCELLED", "cancelled before the push");
    }
    this.checkClaudeAuthority(task);
    if (token === undefined) return this.run(command, args, options);
    try {
      return await this.run(command, args, { ...options, env: githubTokenEnv(token) });
    } catch (error) {
      throw scrubToken(error, token);
    }
  }

  // Where git fetches and pushes: origin, or with a GitHub token the repo's
  // HTTPS URL, so the token is used even when origin is an SSH remote.
  remote(task) {
    return this.runOptions.get(task.taskId)?.githubToken === undefined
      ? "origin"
      : `https://github.com/${task.owner}/${task.repo}.git`;
  }

  // Where gh runs: in the worktree, or with a GitHub token from the state
  // directory with --repo, so no git command gh starts reads the agent's repo
  // config (fsmonitor, filters) while GH_TOKEN is set.
  ghTarget(task, cwd) {
    return this.runOptions.get(task.taskId)?.githubToken === undefined
      ? { repoArgs: [], cwd }
      : { repoArgs: ["--repo", `${task.owner}/${task.repo}`], cwd: this.stateDir };
  }

  withRepoLock(repoDir, fn) {
    const prev = this.repoLocks.get(repoDir) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    const tail = next.catch(() => {});
    this.repoLocks.set(repoDir, tail);
    tail.then(() => { if (this.repoLocks.get(repoDir) === tail) this.repoLocks.delete(repoDir); });
    return next;
  }

  branchKey(task) {
    return `${task.forge}:${task.owner}/${task.repo}#${task.branch}`.toLowerCase();
  }

  async init() {
    await mkdir(path.join(this.stateDir, "worktrees"), { recursive: true });
    await mkdir(path.join(this.stateDir, "tasks"), { recursive: true });
    await mkdir(this.sessionsDir, { recursive: true, mode: 0o700 });
    await this.callerDefaults.load();
    if (this.agentUser) {
      await mkdir(this.handoffDir, { recursive: true, mode: 0o700 });
      await chmod(this.handoffDir, 0o700);
      await verifyAgentUser(this.agentUser, {
        run: this.run,
        cwd: this.stateDir,
        ...this.agentUserOptions,
      });
    }
    return this;
  }

  async record(task, event, details = {}) {
    task.updatedAt = this.now().toISOString();
    task.latestEvent = {
      event,
      timestamp: task.updatedAt,
      at: task.updatedAt,
      ...details,
    };
    // One write at a time per task file: a steer receipt landing while
    // another record() is saving must not interleave bytes with it.
    const previous = this.recordWrites.get(task.taskId) ?? Promise.resolve();
    const write = previous.catch(() => {}).then(() =>
      writeFile(path.join(this.stateDir, "tasks", `${task.taskId}.json`), JSON.stringify(task, null, 2)),
    );
    this.recordWrites.set(task.taskId, write);
    try {
      await write;
    } finally {
      if (this.recordWrites.get(task.taskId) === write) this.recordWrites.delete(task.taskId);
    }
    // Audit line: who ran what, where. Never the task text or any secret.
    await this.log({
      at: task.updatedAt,
      event,
      taskId: task.taskId,
      caller: task.caller,
      requestedBy: task.requestedBy,
      harness: task.harness ?? this.harness,
      model: task.model ?? null,
      repo: `${task.owner}/${task.repo}`,
      forge: task.forge,
      branch: task.branch,
      headSha: task.headSha ?? null,
      status: task.status,
      prUrl: task.prUrl ?? null,
      errorCode: task.error?.code ?? null,
      ...(typeof details.steer_id === "string" ? { steer_id: details.steer_id } : {}),
    });
  }

  // The status callers see. finish() sets the final status first, then
  // cleans up, saves the record and frees the slot; until then the task shows
  // "finishing", so a final status always means its slot is free and
  // shed_task_result can read it.
  shownStatus(task) {
    return TERMINAL_TASK_STATUSES.has(task.status) && this.active.has(task.taskId) ? "finishing" : task.status;
  }

  publicTask(task) {
    const out = {
      taskId: task.taskId,
      status: this.shownStatus(task),
      harness: task.harness ?? this.harness,
      repo: `${task.owner}/${task.repo}`,
      forge: task.forge,
      baseBranch: task.baseBranch,
      branch: task.branch,
      mode: task.headBranch ? "existing_branch" : "new_branch",
      requestedBy: task.requestedBy,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
    };
    if (task.model) out.model = task.model;
    out.requestedModel = task.requestedModel ?? null;
    out.resolvedModel = task.resolvedModel ?? null;
    if (task.savedCommit) out.savedCommit = task.savedCommit;
    if (task.startSha) out.startSha = task.startSha;
    if (task.headSha) out.headSha = task.headSha;
    if (task.commitsAhead !== undefined) out.commitsAhead = task.commitsAhead;
    if (task.continuationRounds) out.continuationRounds = task.continuationRounds;
    if (task.prUrl) out.prUrl = task.prUrl;
    if (task.sessionId) {
      out.session_id = task.sessionId;
      out.session_url = sessionUrl(this.sessionBaseUrl, task.sessionId);
    }
    if (task.summary) out.summary = task.summary;
    if (task.error) out.error = task.error;
    if (task.draft === false) out.draft = false;
    if (task.partial) out.partial = task.partial;
    Object.assign(out, steerFields(task));
    if (task.latestEvent) {
      out.latestEvent = task.latestEvent;
      const at = task.latestEvent.timestamp ?? task.latestEvent.at;
      const atMs = at ? new Date(at).getTime() : null;
      if (atMs && Number.isFinite(atMs)) {
        const ageMs = Math.max(0, this.now().getTime() - atMs);
        out.latestEventAgeMs = ageMs;
        out.latestEventAge = formatAge(ageMs);
      }
    }
    return out;
  }

  runningSummary(task) {
    const summary = {
      taskId: task.taskId,
      status: this.shownStatus(task),
      harness: task.harness ?? this.harness,
      ...(task.model ? { model: task.model } : {}),
      repo: `${task.owner}/${task.repo}`,
      forge: task.forge,
      branch: task.branch,
      requestedBy: task.requestedBy,
      startedAt: task.createdAt,
      ...(task.sessionId ? { session_id: task.sessionId, session_url: sessionUrl(this.sessionBaseUrl, task.sessionId) } : {}),
    };
    if (task.latestEvent) {
      summary.latestEvent = task.latestEvent;
      const at = task.latestEvent.timestamp ?? task.latestEvent.at;
      const atMs = at ? new Date(at).getTime() : null;
      if (atMs && Number.isFinite(atMs)) {
        const ageMs = Math.max(0, this.now().getTime() - atMs);
        summary.latestEventAgeMs = ageMs;
        summary.latestEventAge = formatAge(ageMs);
      }
    }
    return summary;
  }

  // status: "idle" (nothing running), "available" (below the caps), "busy"
  // (a cap is full). With a harness, the state of starting one task there:
  // busy when that harness's cap or the machine-wide total is full, and
  // fullCaps / message name which.
  shedState(targetHarness, caller) {
    const total = this.totalRunning();
    const totalFull = total >= this.maxTotal;
    if (targetHarness) {
      const h = normalizeHarness(targetHarness);
      const running = this.activeCountForHarness(h);
      const maxConcurrent = this.maxConcurrentFor(h);
      const harnessFull = running >= maxConcurrent;
      // Busy on the machine-wide cap alone: list every task holding a slot.
      const listed = totalFull && !harnessFull
        ? [...this.active.values()]
        : [...this.active.values()].filter((t) => (t.harness ?? this.harness) === h);
      const out = {
        status: harnessFull || totalFull ? "busy" : running === 0 ? "idle" : "available",
        harness: h,
        running,
        maxConcurrent,
        totalRunning: total,
        maxTotal: this.maxTotal,
        tasks: listed.map((t) => this.runningSummary(t)),
      };
      const activeId = this.activeTaskIdForHarness(h);
      if (activeId) out.activeTaskId = activeId;
      if (out.status === "busy") {
        out.fullCaps = [...(harnessFull ? ["harness"] : []), ...(totalFull ? ["total"] : [])];
        const harnessCap = `its ${h} cap (${running}/${maxConcurrent} ${h} tasks running)`;
        const totalCap = `its machine-wide cap (${total}/${this.maxTotal} tasks running across all harnesses)`;
        const full = harnessFull && totalFull ? `${harnessCap} and ${totalCap}` : harnessFull ? harnessCap : totalCap;
        out.message = `The shed is at ${full}; queue and retry later, or fall back.`;
      }
      return out;
    }

    const harnesses = {};
    for (const h of this.availableHarnesses(caller)) {
      const running = this.activeCountForHarness(h);
      const maxConcurrent = this.maxConcurrentFor(h);
      harnesses[h] = {
        status: running >= maxConcurrent || totalFull ? "busy" : running === 0 ? "idle" : "available",
        running,
        maxConcurrent,
      };
    }
    const allBusy = Object.values(harnesses).every((h) => h.status === "busy");
    const out = {
      status: total === 0 ? "idle" : totalFull || allBusy ? "busy" : "available",
      running: total,
      maxTotal: this.maxTotal,
      harnesses,
      tasks: [...this.active.values()].map((task) => this.runningSummary(task)),
    };
    if (total > 0) out.activeTaskId = this.activeTaskId;
    if (caller?.label) {
      const { harness, source } = this.callerDefaults.resolve(caller.label);
      out.defaultHarness = harness;
      out.defaultHarnessSource = source;
    }
    if (out.status === "busy") {
      out.message = totalFull
        ? `The shed is at its machine-wide cap (${total}/${this.maxTotal} tasks running across all harnesses); queue and retry later, or fall back.`
        : "Every harness on the shed is at its cap; queue and retry later, or fall back.";
    }
    return out;
  }

  availableHarnesses(caller) {
    // Only the registered live callers can use the shared subscription.
    // No owner-process fallback and no caller-supplied requested_by identity.
    if (this.agentUser && currentTailnetCaller(caller) &&
        this.claudeCallers.has(caller.label)) return SHED_HARNESSES;
    return SHED_HARNESSES.filter(h => h !== "claude");
  }

  checkClaudeAuthority(task) {
    if (task.harness === "claude" && !this.availableHarnesses(this.runOptions.get(task.taskId)?.claudeCaller).includes("claude")) {
      throw new ShedTaskError("ACCESS_DENIED", "Claude caller registration changed. Start a new authorized request.");
    }
  }

  // No harness given: the caller's default (owner config, then saved), else
  // HARNESS_REQUIRED and nothing starts.
  resolveHarness(harness, caller) {
    const { label } = caller;
    if (harness !== undefined && harness !== null) return parseHarness(harness);
    const resolved = this.callerDefaults.resolve(label);
    if (resolved.harness) return resolved.harness;
    const list = this.availableHarnesses(caller).join(", ");
    const next = resolved.source === "owner"
      ? `The shed owner has left your default unset, so pass harness (${list}) on every shed_task_run call; ask your user which one to use.`
      : `Ask your user which harness to use (${list}) and whether to save it as your default. Then call shed_task_run again with harness set, after saving it with shed_set_default_harness if they said yes.`;
    throw new ShedTaskError(
      "HARNESS_REQUIRED",
      `No harness given and caller "${label}" has no default harness; nothing was started. ${next}`,
      { availableHarnesses: [...this.availableHarnesses(caller)], caller: label },
    );
  }

  defaultHarnessState(caller) {
    const { label } = caller;
    const { harness, source } = this.callerDefaults.resolve(label);
    return { caller: label, defaultHarness: harness, defaultHarnessSource: source, availableHarnesses: [...this.availableHarnesses(caller)] };
  }

  // A caller sets or clears only its own default (its Access label); the
  // owner's config entry for a label cannot be changed by that caller.
  async setDefaultHarness({ harness, clear, requested_by } = {}, caller) {
    const { label } = assertCaller(caller);
    const requestedBy = validateRequestedBy(requested_by);
    const clearing = clear === true;
    if (clearing === (harness !== undefined && harness !== null)) {
      throw new ShedTaskError("DEFAULT_HARNESS_INVALID", "pass harness to set your default, or clear: true to clear it (not both)");
    }
    const next = clearing ? null : parseHarness(harness);
    if (next && !this.availableHarnesses(caller).includes(next)) throw new ShedTaskError("ACCESS_DENIED", "Harness unavailable for this caller");
    if (this.callerDefaults.ownerSets(label)) {
      throw new ShedTaskError(
        "DEFAULT_HARNESS_OWNER_SET",
        `The shed owner sets the default harness for caller "${label}" in config (${CALLER_DEFAULT_HARNESS_ENV}); ask the owner to change it`,
        this.defaultHarnessState(caller),
      );
    }
    await this.callerDefaults.set(label, next, { requestedBy });
    const at = this.now().toISOString();
    await this.log({ at, event: next ? "default_harness_set" : "default_harness_cleared", caller: label, requestedBy, harness: next });
    return this.defaultHarnessState(caller);
  }

  validate({ owner, repo, task, baseBranch, headBranch, forge, title, requested_by, harness, model }, caller) {
    const safeForge = forge ?? "github";
    if (!FORGES.includes(safeForge)) throw new ShedTaskError("FORGE_INVALID", "forge must be github or origin");
    const allowedOwners = safeForge === "origin" ? this.originOwners : this.owners;
    if (typeof owner !== "string" || !allowedOwners.has(owner.toLowerCase())) {
      throw new ShedTaskError("REPO_OWNER_REFUSED", `owner is not on the shed's ${safeForge} repo allowlist`, { allowedOwners: [...allowedOwners] });
    }
    if (typeof repo !== "string" || !REPO_PATTERN.test(repo) || repo.startsWith(".")) {
      throw new ShedTaskError("REPO_INVALID", "repo must be a plain GitHub repository name");
    }
    if (typeof task !== "string" || !task.trim() || task.length > MAX_PROMPT_CHARS - SHED_INSTRUCTIONS(harness).length - 200) {
      throw new ShedTaskError("TASK_INVALID", "task must be non-empty bounded text");
    }
    const base = baseBranch ?? "main";
    if (!BRANCH_PATTERN.test(base)) throw new ShedTaskError("BASE_BRANCH_INVALID", "baseBranch is not a safe branch name");
    if (headBranch !== undefined && (
      typeof headBranch !== "string"
      || !BRANCH_PATTERN.test(headBranch)
      || headBranch.toLowerCase() === base.toLowerCase()
      || PROTECTED_BRANCHES.has(headBranch.toLowerCase())
      || !HEAD_BRANCH_PREFIXES.some((prefix) => headBranch.startsWith(prefix) && headBranch.length > prefix.length)
    )) {
      throw new ShedTaskError("HEAD_BRANCH_INVALID", `headBranch must be an existing shed-owned branch (${HEAD_BRANCH_PREFIXES.join(", ")}) different from baseBranch, main, master, and the repo default branch`);
    }
    validateRequestedBy(requested_by);
    const safeTitle = typeof title === "string" && title.trim() ? title.trim().slice(0, TITLE_MAX) : undefined;
    let safeModel;
    if (model !== undefined) {
      if (
        typeof model !== "string" ||
        !model.trim() ||
        model !== model.trim() ||
        model.length > 120 ||
        model.includes("\u0000")
      ) {
        throw new ShedTaskError("MODEL_INVALID", "model must be a non-empty model ID string (max 120 chars)");
      }
      assertNoSecrets(model, "model");
      safeModel = model;
    }
    assertNoSecrets(task, "task");
    if (safeTitle) assertNoSecrets(safeTitle, "title");
    // Last, so a caller asked to pick a harness is not then refused for other input.
    const safeHarness = this.resolveHarness(harness, caller);
    if (!this.availableHarnesses(caller).includes(safeHarness)) throw new ShedTaskError("ACCESS_DENIED", "Harness unavailable for this caller");
    return {
      owner: owner.toLowerCase(),
      repo,
      forge: safeForge,
      task,
      baseBranch: base,
      headBranch,
      title: safeTitle,
      requestedBy: requested_by,
      harness: safeHarness,
      ...(safeModel ? { model: safeModel } : {}),
    };
  }

  validateSteer({ taskId, instruction, requested_by } = {}) {
    const safeRequestedBy = validateRequestedBy(requested_by);
    if (typeof taskId !== "string" || !taskId.trim()) {
      throw new ShedTaskError("TASK_NOT_FOUND", "unknown task");
    }
    if (
      typeof instruction !== "string" ||
      !instruction.trim() ||
      instruction.length > STEER_MAX ||
      instruction.includes("\u0000")
    ) {
      throw new ShedTaskError(
        "INSTRUCTION_INVALID",
        `instruction must be a non-empty string up to ${STEER_MAX} characters`,
      );
    }
    assertNoSecrets(instruction, "instruction");
    return {
      taskId: taskId.trim(),
      instruction: instruction.trim(),
      requestedBy: safeRequestedBy,
    };
  }

  // `options` are the run options (RUN_OPTION_NAMES), for callers inside the
  // shed process only. A task started with them takes a slot like any other,
  // so it counts toward its harness cap and the machine-wide total.
  async runTask(input, caller, options) {
    const verifiedCaller = assertCaller(caller);
    const request = this.validate(input ?? {}, caller);
    const runOptions = parseRunOptions(options, request.forge);
    if (runOptions.flags.expectedHeadSha && !request.headBranch) throw runOptionError("expectedHeadSha applies to an existing headBranch only");
    const harness = request.harness;
    const chosenModel = request.model ?? (harness === "antigravity" ? this.antigravityModel : undefined);
    // validate() leaves a fixed margin for the notes a task adds; check the
    // prompt the agent will actually get, before any slot is taken.
    const promptIdentity = runOptions.held.commitAuthor ?? (harness === "codex" ? this.codexAuthor : null);
    const promptLength = taskPrompt({ harness, model: chosenModel, refuseWorkflows: runOptions.flags.refuseWorkflows, text: request.task, env: this.env, identity: promptIdentity }).length;
    if (promptLength > MAX_PROMPT_CHARS) {
      throw new ShedTaskError("TASK_INVALID", `task is too long: the agent's prompt would be ${promptLength} characters (limit ${MAX_PROMPT_CHARS})`);
    }
    // A harness whose broker is not loaded yet has its model checked in
    // start(), once the broker can answer for itself; checking here would
    // fall back to the default list only until the first load.
    const loadedBroker = this.brokers.get(harness);
    if (request.model !== undefined && loadedBroker) {
      const advertised = await this.getAdvertisedModels(harness, loadedBroker);
      if (Array.isArray(advertised) && !advertised.includes(request.model)) {
        throw new ShedTaskError(
          "MODEL_INVALID",
          `Unknown model "${request.model}": not advertised by harness "${harness}" (advertised: ${advertised.join(", ") || "none"})`,
          { harness, model: request.model, advertisedModels: advertised },
        );
      }
    }
    if (this.activeCountForHarness(harness) >= this.maxConcurrentFor(harness) || this.totalRunning() >= this.maxTotal) {
      return this.shedState(harness);
    }

    const repoDir = path.join(this.reposRoot, request.owner, request.repo);
    // Everything below up to the slot reservation is synchronous, so two
    // concurrent calls can never both take the last slot or the same branch.
    if (request.headBranch) {
      const key = this.branchKey({ ...request, branch: request.headBranch });
      const holder = [...this.active.values()].find((t) => this.branchKey(t) === key);
      if (holder) {
        throw new ShedTaskError(
          "BRANCH_BUSY",
          `${request.owner}/${request.repo} branch ${request.headBranch} already has a running shed task (${holder.taskId}); wait for it to finish or cancel it`,
          { taskId: holder.taskId, branch: request.headBranch },
        );
      }
    }
    const stamp = this.now().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
    const taskId = `shed-${stamp}-${randomBytes(3).toString("hex")}`;
    const task = {
      taskId,
      status: "starting",
      harness: request.harness,
      ...request,
      requestedModel: request.model ?? null,
      ...(chosenModel ? { model: chosenModel } : {}),
      task: undefined,
      branch: request.headBranch ?? `${runOptions.branchPrefix}${taskId}`,
      mode: request.headBranch ? "existing_branch" : "new_branch",
      ...runOptions.flags,
      caller: verifiedCaller.label,
      createdAt: this.now().toISOString(),
      worktree: this.agentUser ? agentTaskPaths(this.agentUser, taskId).work : path.join(this.stateDir, "worktrees", taskId),
      ...(this.agentUser ? { agentClone: true } : {}),
    };
    this.active.set(taskId, task);
    if (harness === "claude") runOptions.held.claudeCaller = caller;
    if (Object.keys(runOptions.held).length) this.runOptions.set(taskId, runOptions.held);
    try {
      if (!(await stat(repoDir)).isDirectory()) throw new Error("not a directory");
    } catch {
      this.releaseActive(taskId, task);
      return { status: "unavailable", reason: "REPO_NOT_ON_SHED", message: `${request.owner}/${request.repo} is not cloned under the shed repos root` };
    }

    this.tasks.set(taskId, task);
    const transcript = createTranscript({ prompt: request.task });
    this.transcripts.set(taskId, transcript);

    const started = new Promise((resolve, reject) => {
      let timer;
      timer = setTimeout(() => resolve({ ...this.publicTask(task), sessionPending: true, message: "ACP session is still starting; read session_id / session_url from shed_task_status" }), this.sessionWaitMs);
      this.start(task, request, repoDir).then(
        (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    });

    return started;
  }

  async start(task, request, repoDir) {
    const { taskId } = task;
    this.taskTexts.set(taskId, request.task);
    let broker;
    try {
      await this.record(task, "accepted");
      this.checkClaudeAuthority(task);
      broker = await this.getBroker(task.harness);
      this.taskBrokers.set(taskId, broker);
      if (request.model !== undefined) {
        const advertised = await this.getAdvertisedModels(task.harness, broker);
        if (Array.isArray(advertised) && !advertised.includes(request.model)) {
          throw new ShedTaskError(
            "MODEL_INVALID",
            `Unknown model "${request.model}": not advertised by harness "${task.harness}" (advertised: ${advertised.join(", ") || "none"})`,
            { harness: task.harness, model: request.model, advertisedModels: advertised },
          );
        }
      }
      const startRef = request.headBranch ?? request.baseBranch;
      // Each task gets its own worktree under <stateDir>/worktrees/<taskId>.
      await this.withRepoLock(repoDir, async () => {
        if (isCancelled(task)) return;
        if (request.headBranch) await this.refuseDefaultBranch(task, request.headBranch, repoDir);
        await this.runRemote(task, "git", ["fetch", "--quiet", this.remote(task), `+refs/heads/${startRef}:refs/remotes/origin/${startRef}`], { cwd: repoDir, timeoutMs: 300_000 });
        task.startSha = await this.run("git", ["rev-parse", "--verify", `refs/remotes/origin/${startRef}^{commit}`], { cwd: repoDir });
        // expectedHeadSha: the caller's work (a review of that commit, say)
        // is for this head only; a moved branch starts nothing.
        if (task.expectedHeadSha && task.startSha !== task.expectedHeadSha) {
          throw new ShedTaskError(
            "HEAD_MOVED",
            `${startRef} is at ${task.startSha}, not the expected ${task.expectedHeadSha}; nothing was started`,
            { expected: task.expectedHeadSha, actual: task.startSha },
          );
        }
        if (task.agentClone) {
          // Agent-user mode: a self-contained clone the agent owns, seeded
          // from startSha by bundle; nothing of the owner's clone is shared.
          task.repoDir = repoDir;
          task.agentRoot = agentTaskPaths(this.agentUser, taskId).root;
          await prepareAgentClone({
            agentUser: this.agentUser,
            taskId,
            repoDir,
            startSha: task.startSha,
            branch: task.branch,
            author: this.commitIdentityFor(taskId, task.harness) ?? (await this.ownerIdentity(repoDir)),
            handoffDir: this.handoffDir,
            run: this.run,
            agentRun: this.agentRun,
          });
          this.trustedGitMeta.set(taskId, { expectedGitFile: null, gitReadPaths: [] });
          task.agentCloneReady = true;
          return;
        }
        if (request.headBranch) {
          // Existing PR branch: detached checkout at the remote head; pushed back fast-forward only.
          await this.run("git", ["worktree", "add", "--quiet", "--detach", task.worktree, task.startSha], { cwd: repoDir });
        } else {
          await this.run("git", ["worktree", "add", "--quiet", "-b", task.branch, task.worktree, task.startSha], { cwd: repoDir });
        }
        task.repoDir = repoDir;
        const author = this.commitIdentityFor(taskId, task.harness);
        if (author) {
          // Every commit in this worktree (the agent's, the shed's, a rescue)
          // gets the author: per-worktree config, which the agent's shared
          // process also reads, and which goes away with the worktree.
          await this.run("git", ["config", "extensions.worktreeConfig", "true"], { cwd: repoDir });
          await this.run("git", ["config", "--worktree", "user.name", author.name], { cwd: task.worktree });
          await this.run("git", ["config", "--worktree", "user.email", author.email], { cwd: task.worktree });
        }
        this.captureTrustedGitMeta(task, repoDir);
      });
      // A cancel that arrived while waiting for the repo lock (or during
      // setup) ends the task here; never delegate a cancelled task.
      if (isCancelled(task)) return this.cancelBeforeRun(task);
      // Agent-user mode checks the owner's clone: the owner never runs git
      // inside the agent's clone.
      await this.guard(task.agentClone ? repoDir : task.worktree);
      if (isCancelled(task)) return this.cancelBeforeRun(task);
      const identity = this.commitIdentityFor(taskId, task.harness);
      this.checkClaudeAuthority(task);
      const submitted = await broker.delegate({
        workspace: task.worktree,
        prompt: taskPrompt({ harness: task.harness ?? request.harness, model: task.model ?? request.model, refuseWorkflows: task.refuseWorkflows, text: request.task, env: this.env, identity }),
        hostConversationId: taskId,
        ...(task.model ? { model: task.model } : {}),
        ...(identity ? { commitIdentity: identity } : {}),
        ...(task.harness === "codex" ? { gitReadPaths: this.trustedGitMeta.get(task.taskId)?.gitReadPaths ?? [] } : {}),
      });
      task.jobId = submitted.jobId;
      if (isSessionId(submitted.backendSessionId)) task.sessionId = submitted.backendSessionId;
      this.bindJob(task, submitted.jobId);
      if (isCancelled(task)) {
        // Cancel landed while delegate() was in flight: stop the job, keep cancelling.
        await broker.cancel({ jobId: task.jobId, reason: "cancelled by remote caller" }).catch(() => {});
        await this.record(task, "cancel_requested");
      } else {
        task.status = "running";
        await this.record(task, "running");
      }
    } catch (error) {
      if (isCancelled(task)) return this.cancelBeforeRun(task);
      if (/^(MODEL_UNAVAILABLE|INVALID_MODEL|MODEL_REQUIRED|MODEL_AMBIGUOUS|MODEL_INVALID)$/i.test(error?.code ?? "")) {
        const message = clean(error?.message || `Model is not advertised by harness ${task.harness}`, 300);
        task.status = "failed";
        task.error = { code: "MODEL_INVALID", message };
        await this.finish(task, "start_failed");
        this.tasks.delete(taskId);
        throw new ShedTaskError("MODEL_INVALID", message, error?.details ?? { harness: task.harness, model: request.model });
      }
      const unavailable = /READINESS|OAUTH|RUNTIME|AUTH|SETUP|BROKER_UNAVAILABLE/i.test(error?.code ?? "");
      task.status = unavailable ? "unavailable" : "failed";
      task.error = { code: error?.code ?? "TASK_START_FAILED", message: clean(error?.message, 300) };
      await this.finish(task, "start_failed");
      return unavailable
        ? { status: "unavailable", reason: task.error.code, taskId, message: task.error.message }
        : this.publicTask(task);
    }
    this.watch(task).catch(async (error) => {
      if (error?.code === "TASK_CANCELLED" || isCancelled(task)) {
        task.status = "cancelled";
        return this.finish(task, "cancelled");
      }
      task.status = "failed";
      task.error = { code: error?.code ?? "TASK_FAILED", message: clean(error?.message, 300) };
      await this.finish(task, "failed");
    });
    return this.publicTask(task);
  }

  async cancelBeforeRun(task) {
    task.status = "cancelled";
    await this.finish(task, "cancelled");
    return this.publicTask(task);
  }

  // Refuse a headBranch that is the remote's default branch (e.g. "develop").
  async refuseDefaultBranch(task, headBranch, repoDir) {
    let defaultBranch = "";
    try {
      const out = await this.runRemote(task, "git", ["ls-remote", "--symref", this.remote(task), "HEAD"], { cwd: repoDir, timeoutMs: 120_000 });
      defaultBranch = out.match(/^ref:\s*refs\/heads\/(\S+)\s+HEAD/m)?.[1] ?? "";
    } catch {
      defaultBranch = "";
    }
    if (!defaultBranch) {
      try {
        defaultBranch = (await this.run("git", ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], { cwd: repoDir })).replace(/^origin\//, "");
      } catch {
        defaultBranch = "";
      }
    }
    if (defaultBranch && defaultBranch.toLowerCase() === headBranch.toLowerCase()) {
      throw new ShedTaskError("HEAD_BRANCH_INVALID", "headBranch must not be the repository default branch");
    }
  }

  // commitAuthor when the caller set one (the builder's App bot). Codex with
  // no commitAuthor uses the configured worker identity. Other harnesses stay unset so they
  // keep the box git identity.
  commitIdentityFor(taskId, harness) {
    return this.runOptions.get(taskId)?.commitAuthor ?? (harness === "codex" ? this.codexAuthor : null);
  }

  // The owner's git identity, for the agent clone's commits when the task has
  // no commitAuthor (a worktree would have used it too).
  async ownerIdentity(repoDir) {
    const get = (key) => this.run("git", ["config", "--get", key], { cwd: repoDir }).catch(() => "");
    const name = String(await get("user.name")).trim();
    const email = String(await get("user.email")).trim();
    return name && email && !/[\r\n]/.test(name + email) ? { name, email } : { name: this.agentUser.user, email: `${this.agentUser.user}@localhost` };
  }

  // Capture trusted git metadata for a linked worktree right after setup.
  // Uses lstatSync/readFileSync only (no extra `this.run("git", ...)` so
  // mocked-run tests stay green). Stores empty when no real `.git` file
  // exists (e.g. mocked tests).
  captureTrustedGitMeta(task, repoDir) {
    if (task.agentClone) {
      this.trustedGitMeta.set(task.taskId, { expectedGitFile: null, gitReadPaths: [] });
      return;
    }
    try {
      const gitFilePath = path.join(task.worktree, ".git");
      const info = lstatSync(gitFilePath);
      if (!info.isFile() || info.isSymbolicLink() || info.size > 4096) throw new Error("not regular file");
      const text = readFileSync(gitFilePath, "utf8");
      const trimmed = text.trim();
      if (trimmed.includes("\n") || trimmed.includes("\r")) throw new Error("multi-line");
      const match = /^gitdir: (.+)$/.exec(trimmed);
      if (!match) throw new Error("no gitdir");
      const target = match[1].trim();
      if (!target) throw new Error("empty gitdir");
      const worktreeGitDir = path.resolve(task.worktree, target);
      const wInfo = lstatSync(worktreeGitDir);
      if (!wInfo.isDirectory() || wInfo.isSymbolicLink()) throw new Error("worktree not real dir");
      const commonPath = path.join(worktreeGitDir, "commondir");
      const cFileInfo = lstatSync(commonPath);
      if (!cFileInfo.isFile() || cFileInfo.isSymbolicLink()) throw new Error("commondir not file");
      const commonText = readFileSync(commonPath, "utf8").trim();
      if (!commonText || /[\r\n]/.test(commonText)) throw new Error("bad commondir");
      const commonGitDir = path.resolve(worktreeGitDir, commonText);
      const commonInfo = lstatSync(commonGitDir);
      if (!commonInfo.isDirectory() || commonInfo.isSymbolicLink()) throw new Error("common not real dir");
      const repoReal = realpathSync(repoDir);
      const wReal = realpathSync(worktreeGitDir);
      const cReal = realpathSync(commonGitDir);
      const insideOrEqual = (parent, child) => {
        const rel = path.relative(parent, child);
        return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`));
      };
      if (!insideOrEqual(repoReal, wReal) || !insideOrEqual(repoReal, cReal)) throw new Error("not belonging to repoDir");
      this.trustedGitMeta.set(task.taskId, { expectedGitFile: trimmed, gitReadPaths: [worktreeGitDir, commonGitDir] });
    } catch {
      this.trustedGitMeta.set(task.taskId, { expectedGitFile: null, gitReadPaths: [] });
    }
  }

  verifyWorktreeGitMetadata(task) {
    const meta = this.trustedGitMeta.get(task.taskId);
    if (!meta?.expectedGitFile) return;
    const gitFilePath = path.join(task.worktree, ".git");
    let ok = false;
    try {
      const info = lstatSync(gitFilePath);
      if (info.isFile() && !info.isSymbolicLink() && info.size <= 4096) {
        const text = readFileSync(gitFilePath, "utf8").trim();
        if (text === meta.expectedGitFile) ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      throw new ShedTaskError("GIT_METADATA_TAMPERED", "Workspace .git metadata was modified or redirected; refusing to continue");
    }
  }

  // Agent-user mode: the agent side commits leftovers and bundles
  // startSha..HEAD; the owner verifies and imports it into its own clone at
  // refs/shed/incoming/<taskId>. Returns the imported commit, or null when
  // the agent handed back no commits. Any failure throws (nothing is pushed).
  async importAgentWork(task, { title, body }) {
    const bundlePath = path.join(this.handoffDir, `${task.taskId}.out.bundle`);
    try {
      const exported = await exportAgentWork({
        agentUser: this.agentUser,
        taskId: task.taskId,
        startSha: task.startSha,
        title,
        body,
        outFile: bundlePath,
        agentRun: this.agentRun,
        maxBundleBytes: this.agentUserOptions.maxBundleBytes,
      });
      if (!exported) return null;
      const sha = await this.withRepoLock(task.repoDir, () =>
        importAgentBundle({ repoDir: task.repoDir, bundlePath, taskId: task.taskId, run: this.run }),
      );
      task.importedSha = sha;
      return sha;
    } finally {
      await rm(bundlePath, { force: true }).catch(() => {});
    }
  }

  // Polls the broker until the task's current job is terminal and settled.
  async waitForJob(task, broker) {
    let job;
    for (;;) {
      job = await broker.result({ jobId: task.jobId, waitMs: POLL_WAIT_MS });
      // Agent-user mode: the worker may learn the ACP session id only after
      // delegate() returned; adopt it once and start persisting the transcript.
      if (task.agentClone && !task.sessionId && isSessionId(job?.backendSessionId)) {
        task.sessionId = job.backendSessionId;
        await writeFile(path.join(this.stateDir, "tasks", `${task.taskId}.json`), JSON.stringify(task, null, 2)).catch(() => {});
        this.scheduleFlush(task);
      }
      if (job.complete || (job.taskComplete && (!broker?.active?.has?.(task.jobId) || job.cleanup?.status === "uncertain"))) break;
    }
    return job;
  }

  // The failed-task end for an agent-side failure (task.error already set):
  // plain failure, or with pushPartial the work so far still goes up.
  async failFromJob(task, job) {
    // An accepted cancellation outranks every failure routed here,
    // including a continuation submission that rejects after cancel()
    // landed while broker.delegate() was still pending.
    if (isCancelled(task)) {
      task.status = "cancelled";
      return this.finish(task, "cancelled");
    }
    if (!task.pushPartial || task.harness === "claude") {
      task.status = "failed";
      return this.finish(task, "failed");
    }
    // Until the broker confirms cleanup (complete = taskComplete and
    // cleanupReady, and not uncertain), the agent may still be writing;
    // keep the work on the shed.
    if (job.complete !== true || job.cleanup?.status === "uncertain") {
      task.status = "failed";
      task.partial = { pushed: false, reason: "AGENT_CLEANUP_NOT_CONFIRMED" };
      return this.finish(task, "failed");
    }
    // pushPartial: the task stays failed, and whatever the agent made is
    // pushed so someone can pick it up. A failed push is recorded on
    // task.partial instead of replacing the agent's error.
    return this.deliver(task, { unfinished: true }).catch(async (error) => {
      if (error?.code === "TASK_CANCELLED" || isCancelled(task)) {
        task.status = "cancelled";
        return this.finish(task, "cancelled");
      }
      task.status = "failed";
      // pushed stays true when the branch went up and a later step failed.
      task.partial = { pushed: task.partial?.pushed === true, reason: error?.code ?? "PUSH_FAILED", message: clean(error?.message, 300) };
      return this.finish(task, "failed");
    });
  }

  // One bounded follow-up turn for a task whose agent ended its turn with
  // work still pending. ACP cannot add input to a finished turn and the
  // brokers' steering is unproved mid-turn, so the host delegates a fresh
  // turn in the same workspace. The task (slot, branch, transcript) is
  // unchanged; only the broker job is new.
  async delegateContinuation(task, broker, classification) {
    this.verifyWorktreeGitMetadata(task);
    const round = (task.continuationRounds ?? 0) + 1;
    task.continuationRounds = round;
    (task.continuations ??= []).push({ round, outcome: classification.outcome, handoff: clean(task.summary, 600) });
    const transcript = this.transcripts.get(task.taskId);
    if (transcript) {
      appendEvent(transcript, { type: "status", tag: "continuation_started", text: `Continuation round ${round}: the previous turn ended with work pending.` }, this.now().toISOString());
      this.scheduleFlush(task);
    }
    await this.record(task, "continuation_started", { round });
    // The full accepted task always fits: the compact continuation
    // preamble is shorter than SHED_INSTRUCTIONS, which the initial prompt
    // already fit alongside the whole task. Only the previous-handoff
    // excerpt shrinks to close any remaining gap — never the task itself.
    let handoffMax = CONTINUATION_HANDOFF_MAX;
    let prompt;
    for (;;) {
      prompt = continuationPromptText({
        harness: task.harness,
        round,
        maxRounds: this.maxContinuationRounds,
        originalTask: this.taskTexts.get(task.taskId) ?? "",
        previousHandoff: task.summary,
        refuseWorkflows: task.refuseWorkflows,
        handoffMax,
      }) + coAuthorPromptNote(task.harness, task.model, this.env) + codexIdentityPromptNote(task.harness, this.commitIdentityFor(task.taskId, task.harness));
      if (prompt.length <= MAX_PROMPT_CHARS || handoffMax === 0) break;
      handoffMax = Math.max(0, handoffMax - (prompt.length - MAX_PROMPT_CHARS));
    }
    if (prompt.length > MAX_PROMPT_CHARS) {
      throw new ShedTaskError("CONTINUATION_PROMPT_TOO_LONG", `continuation prompt would be ${prompt.length} characters (limit ${MAX_PROMPT_CHARS})`);
    }
    if (task.jobId) this.jobTasks.delete(task.jobId);
    const identity = this.commitIdentityFor(task.taskId, task.harness);
    this.checkClaudeAuthority(task);
    const submitted = await broker.delegate({
      workspace: task.worktree,
      prompt,
      hostConversationId: task.taskId,
      ...(task.model ? { model: task.model } : {}),
      ...(identity ? { commitIdentity: identity } : {}),
      ...(task.harness === "codex" ? { gitReadPaths: this.trustedGitMeta.get(task.taskId)?.gitReadPaths ?? [] } : {}),
    });
    task.jobId = submitted.jobId;
    if (!task.sessionId && isSessionId(submitted.backendSessionId)) task.sessionId = submitted.backendSessionId;
    this.bindJob(task, submitted.jobId);
    if (isCancelled(task)) {
      // Cancel landed while delegate() was in flight: stop the new job too.
      await broker.cancel({ jobId: task.jobId, reason: "cancelled by remote caller" }).catch(() => {});
      await this.record(task, "cancel_requested");
    }
  }

  async watch(task) {
    const broker = this.taskBrokers.get(task.taskId) ?? (await this.getBroker(task.harness));
    let job = await this.waitForJob(task, broker);
    for (;;) {
      // The brokers report the model they used as a string (job.model), with
      // the details under modelSelection; older shapes nest it under model.
      const usedModel = job?.modelSelection?.selectedModelId ?? (typeof job?.model === "string" ? job.model : job?.model?.selectedModelId);
      task.resolvedModel = modelId(usedModel);
      if (task.resolvedModel) task.model = task.resolvedModel;
      task.summary = clean(job.handoff);
      const transcript = this.transcripts.get(task.taskId);
      if (transcript) transcript.result = String(job.handoff ?? "").slice(0, 20_000) || null;
      if (task.status === "cancelling" || job.status === "cancelled") {
        task.status = "cancelled";
        return this.finish(task, "cancelled");
      }
      if (job.status !== "completed") {
        task.error = { code: job.error?.code ?? "AGENT_FAILED", message: clean(job.error?.message ?? job.status, 300) };
        return this.failFromJob(task, job);
      }
      if (isUnreportedHandoff(job.handoff)) {
        // A completed job with nothing reported is not a success: no PR,
        // no push. Distinct from unreached_steers; both can appear.
        task.status = "completed_unreported";
        if (transcript) {
          appendEvent(transcript, { type: "status", tag: "finished_unreported", text: "The agent finished without reporting: no result and no final status." }, this.now().toISOString());
          this.scheduleFlush(task);
        }
        return this.finish(task, "finished_unreported");
      }
      const classification = classifyHandoff(job.handoff);
      task.handoffOutcome = classification.outcome;
      if (classification.outcome === "blocked") {
        task.error = { code: "AGENT_BLOCKED", message: clean(job.handoff, 300) };
        return this.failFromJob(task, job);
      }
      if (classification.outcome === "working") {
        if (isCancelled(task)) {
          task.status = "cancelled";
          return this.finish(task, "cancelled");
        }
        if ((task.continuationRounds ?? 0) >= this.maxContinuationRounds) {
          task.error = {
            code: "AGENT_ENDED_WITH_WORK_PENDING",
            message: clean(`agent ended its turn with work still pending and no continuation rounds remain (max ${this.maxContinuationRounds}); last handoff: ${task.summary}`, 600),
          };
          return this.failFromJob(task, job);
        }
        try {
          await this.delegateContinuation(task, broker, classification);
        } catch (error) {
          if (error?.code === "GIT_METADATA_TAMPERED") {
            task.error = { code: "GIT_METADATA_TAMPERED", message: clean(error?.message, 300) };
            task.status = "failed";
            if (task.pushPartial) task.partial = { pushed: false, reason: "GIT_METADATA_TAMPERED" };
            return this.finish(task, "failed");
          }
          task.error = { code: error?.code ?? "CONTINUATION_FAILED", message: clean(error?.message, 300) };
          return this.failFromJob(task, job);
        }
        job = await this.waitForJob(task, broker);
        continue;
      }
      break;
    }
    if (isCancelled(task)) {
      task.status = "cancelled";
      return this.finish(task, "cancelled");
    }
    return this.deliver(task);
  }

  // Commits what the agent left and pushes it: a new branch gets a PR (draft
  // unless the draft run option is false), an existing branch a fast-forward
  // push. `unfinished` (pushPartial after an agent failure) keeps the task
  // failed, always opens a draft PR, and titles it UNFINISHED_TITLE_PREFIX.
  async deliver(task, { unfinished = false } = {}) {
    if (!task.agentClone) this.verifyWorktreeGitMetadata(task);
    // Agent-user mode: every git/gh step runs in the owner's own clone against
    // the imported, immutable commit (`tip`), never in the agent's clone.
    const cwd = task.agentClone ? task.repoDir : task.worktree;
    let tip = "HEAD";
    const title = task.title ?? `Shed task ${task.taskId}`;
    const unfinishedNote = unfinished
      ? `Unfinished: the agent stopped with ${task.error.code} (${task.error.message}); the work so far is pushed so it can be picked up.`
      : "";
    const note = unfinished ? `\n\n${unfinishedNote}` : "";
    const commitBody = () => appendCoAuthorTrailer(`Remote-shed task ${task.taskId} requested by ${task.requestedBy}.${note}`, { harness: task.harness ?? this.harness, model: task.model, env: this.env });
    if (task.agentClone) {
      const imported = await this.importAgentWork(task, { title, body: commitBody() });
      tip = imported ?? task.startSha;
    } else if (await this.run("git", ["status", "--porcelain"], { cwd })) {
      await this.run("git", ["add", "-A"], { cwd });
      const body = commitBody();
      await this.run("git", ["commit", "--quiet", "-m", title, "-m", body], { cwd });
    }
    // Count commits ahead of the start point, so agent-made commits (git am,
    // merges) are pushed too, not only a dirty worktree.
    task.commitsAhead = Number.parseInt(await this.run("git", ["rev-list", "--count", `${task.startSha}..${tip}`], { cwd }), 10) || 0;
    if (task.commitsAhead === 0) {
      task.status = unfinished ? "failed" : "no_changes";
      return this.finish(task, task.status);
    }
    task.headSha = await this.run("git", task.agentClone ? ["rev-parse", "--verify", `${tip}^{commit}`] : ["rev-parse", "HEAD"], { cwd });
    // From here on the agent-user path names the checked commit only.
    if (task.agentClone) {
      if (task.headSha !== task.importedSha) throw new ShedTaskError("AGENT_BUNDLE_INVALID", "imported commit changed before delivery");
      tip = task.headSha;
    }
    if (task.refuseWorkflows) {
      const files = await this.workflowChanges(task, cwd, tip);
      if (files.length > 0) {
        task.status = "failed";
        if (unfinished) {
          task.partial = { pushed: false, reason: "WORKFLOW_CHANGES_REFUSED", files };
          return this.finish(task, "failed");
        }
        task.error = {
          code: "WORKFLOW_CHANGES_REFUSED",
          message: clean(`Nothing was pushed: the changes touch .github/workflows/ (${files.join(", ")}), which this task may not change. The commits are kept on the shed at refs/shed/keep/${task.taskId}.`, 600),
          files,
        };
        return this.finish(task, "workflow_refused");
      }
    }
    // Last gate before anything leaves the shed.
    if (isCancelled(task)) {
      task.status = "cancelled";
      return this.finish(task, "cancelled");
    }
    task.status = "pushing";
    await this.record(task, "pushing");
    if (task.headBranch) return this.pushExisting(task, cwd, { unfinished, tip });
    // Plain push of a new branch; never --force. Agent-user mode pushes the
    // checked commit by sha from the owner's clone (no local branch, no -u).
    const upstream = task.agentClone ? [] : ["-u"];
    await this.runRemote(task, "git", ["push", "--quiet", ...upstream, this.remote(task), `${tip}:refs/heads/${task.branch}`], { cwd, timeoutMs: 300_000, push: true });
    if (unfinished) task.partial = { pushed: true };
    task.status = "opening_pr";
    await this.record(task, "opening_pr");
    const prTitle = unfinished ? `${UNFINISHED_TITLE_PREFIX}${title}` : title;
    const body = this.pullRequestBody(task, unfinishedNote);
    // Unfinished work is always a draft, whatever the draft run option said.
    if (unfinished) delete task.draft;
    const draft = task.draft !== false ? ["--draft"] : [];
    const gh = this.ghTarget(task, cwd);
    const prOut = task.forge === "origin"
      ? await this.runRemote(task, "origin", ["pr", "create", "--repo", `${task.owner}/${task.repo}`, ...draft, "--base", task.baseBranch, "--head", task.branch, "--title", prTitle, "--body", body], { cwd, timeoutMs: 120_000 })
      : await this.runRemote(task, "gh", ["pr", "create", ...gh.repoArgs, ...draft, "--base", task.baseBranch, "--head", task.branch, "--title", prTitle, "--body", body], { cwd: gh.cwd, timeoutMs: 120_000 });
    task.prUrl = clean(prOut.match(/https?:\/\/\S+/)?.[0] ?? prOut, 300);
    if (unfinished) return this.finishPartial(task);
    task.status = "pr_opened";
    return this.finish(task, "pr_opened");
  }

  // The prBody run option goes above the shed's own block.
  pullRequestBody(task, unfinishedNote) {
    const callerBody = this.runOptions.get(task.taskId)?.prBody;
    const threadUrl = task.sessionId ? sessionUrl(this.sessionBaseUrl, task.sessionId) : undefined;
    return [
      ...(callerBody ? [callerBody, "", "---", ""] : []),
      `Opened by AI Shed remote-shed task \`${task.taskId}\`.`,
      `Requested by: ${task.requestedBy} (Access caller: ${task.caller}).`,
      // The session viewer (/s/<uuid>), behind Cloudflare Access; omitted
      // when there is no session id or no viewer base URL.
      ...(threadUrl ? [`ACP thread: ${threadUrl} (Cloudflare Access)`] : []),
      "",
      "Agent summary:",
      "",
      task.summary || "(none)",
      ...(unfinishedNote ? ["", unfinishedNote] : []),
    ].join("\n");
  }

  // Files under .github/workflows/ any of the task's commits add, change or
  // delete: each commit on its own (an edit later reverted still counts) and
  // merges against every parent, as GitHub checks the pushed commits.
  // Renames count as both paths; -z keeps names git would quote matchable.
  async workflowChanges(task, cwd, tip = "HEAD") {
    const out = await this.run("git", ["log", "--format=", "--name-only", "--no-renames", "-m", "-z", `${task.startSha}..${tip}`], { cwd });
    return [...new Set(String(out ?? "").split("\0").map((line) => line.trim()).filter(isWorkflowPath))];
  }

  // pushPartial's end once the work is up (task.partial set at the push).
  finishPartial(task) {
    task.status = "failed";
    return this.finish(task, "partial_pushed");
  }

  // Existing PR head branch: fast-forward push only. If the remote branch
  // moved since the task started, fail clearly; never force.
  async pushExisting(task, cwd, { unfinished = false, tip = "HEAD" } = {}) {
    const moved = (remoteSha) => {
      const message = clean(`origin/${task.branch} moved since the task started (was ${task.startSha}${remoteSha ? `, now ${remoteSha}` : ""}); nothing was pushed. Local result kept at refs/shed/keep/${task.taskId}.`, 400);
      task.status = "failed";
      if (unfinished) task.partial = { pushed: false, reason: "REMOTE_BRANCH_MOVED", message };
      else task.error = { code: "REMOTE_BRANCH_MOVED", message };
      return this.finish(task, "remote_moved");
    };
    let remoteSha = "";
    try {
      const line = await this.runRemote(task, "git", ["ls-remote", "--heads", this.remote(task), `refs/heads/${task.branch}`], { cwd, timeoutMs: 120_000 });
      remoteSha = line.split(/\s+/)[0] ?? "";
    } catch (error) {
      // A shed error (no token) means no lookup happened: report that, not a moved branch.
      if (error instanceof ShedTaskError) throw error;
      remoteSha = "";
    }
    if (remoteSha !== task.startSha) return moved(remoteSha);
    try {
      await this.runRemote(task, "git", ["push", "--quiet", this.remote(task), `${tip}:refs/heads/${task.branch}`], { cwd, timeoutMs: 300_000, push: true });
    } catch (error) {
      // Only git's own rejection means the branch moved; a shed error (no
      // token, cancelled) never ran the push.
      if (!(error instanceof ShedTaskError) && /non-fast-forward|fetch first|rejected|stale info/i.test(String(error?.stderr ?? error?.message ?? ""))) return moved("");
      throw error;
    }
    if (unfinished) task.partial = { pushed: true };
    if (task.forge === "github") {
      const gh = this.ghTarget(task, cwd);
      task.prUrl = clean(await this.runRemote(task, "gh", ["pr", "view", task.branch, ...gh.repoArgs, "--json", "url", "--jq", ".url"], { cwd: gh.cwd, timeoutMs: 60_000 }).catch(() => ""), 300) || undefined;
    }
    if (unfinished) return this.finishPartial(task);
    task.status = "pushed";
    return this.finish(task, "pushed");
  }

  async finish(task, event) {
    task.finishedAt = this.now().toISOString();
    let hasUncommitted = false;
    let skipRescueGit = task.error?.code === "GIT_METADATA_TAMPERED";
    if (!skipRescueGit && !task.agentClone) {
      try {
        this.verifyWorktreeGitMetadata(task);
      } catch (error) {
        if (error?.code === "GIT_METADATA_TAMPERED") skipRescueGit = true;
        else throw error;
      }
    }
    if (task.agentClone) {
      await this.cleanupAgentClone(task);
    } else if (!skipRescueGit && task.repoDir && task.worktree && !["pushed", "pr_opened"].includes(task.status) && !task.partial?.pushed) {
      try {
        const dirty = await this.run("git", ["status", "--porcelain"], { cwd: task.worktree });
        if (dirty && dirty.trim().length > 0) {
          try {
            await this.run("git", ["add", "-A"], { cwd: task.worktree });
            await this.run("git", [
              "commit",
              "--quiet",
              "--no-verify",
              "-m",
              appendCoAuthorTrailer(`Rescue uncommitted changes for task ${task.taskId}`, { harness: task.harness ?? this.harness, model: task.model, env: this.env }),
            ], { cwd: task.worktree });
          } catch {
            hasUncommitted = true;
          }
        }
      } catch {
        hasUncommitted = true;
      }
      if (task.startSha) {
        // Keep any unpushed agent commits reachable after the worktree goes away.
        try {
          const head = await this.run("git", ["rev-parse", "HEAD"], { cwd: task.worktree });
          if (head && head !== task.startSha) {
            await this.run("git", ["update-ref", `refs/shed/keep/${task.taskId}`, head], { cwd: task.worktree });
          }
        } catch {
          // best effort
        }
      }
    }
    if (task.agentClone) {
      // Cleaned up above, entirely as the agent user and in the owner's clone.
    } else if (task.repoDir && task.worktree) {
      if (!hasUncommitted) {
        // Remove the worktree; the branch (and its PR) stay.
        await this.withRepoLock(task.repoDir, () =>
          this.run("git", ["worktree", "remove", "--force", task.worktree], { cwd: task.repoDir })
            .catch(() => rm(task.worktree, { recursive: true, force: true }))
            .then(() => this.run("git", ["worktree", "prune"], { cwd: task.repoDir }).catch(() => {})),
        ).catch(() => {});
      }
    } else if (task.worktree) {
      if (!hasUncommitted) {
        await rm(task.worktree, { recursive: true, force: true }).catch(() => {});
      }
    }
    const onComplete = this.runOptions.get(task.taskId)?.onComplete;
    let recordError;
    try {
      await this.record(task, event);
    } catch (error) {
      recordError = error;
    } finally {
      clearTimeout(this.flushTimers.get(task.taskId));
      this.flushTimers.delete(task.taskId);
      await this.flushSession(task).catch(() => {});
      if (task.jobId) this.jobTasks.delete(task.jobId);
      this.trustedGitMeta.delete(task.taskId);
      this.transcripts.delete(task.taskId);
      this.taskBrokers.delete(task.taskId);
      this.releaseActive(task.taskId, task);
    }
    const result = this.publicTask(task);
    // After the slot is free, so the caller can start its next task from here.
    // A failing callback is logged and never changes the task.
    if (onComplete) {
      try {
        await onComplete(result);
      } catch (error) {
        try {
          await this.log({ at: this.now().toISOString(), event: "on_complete_failed", taskId: task.taskId, caller: task.caller, message: clean(error?.message, 300) });
        } catch {
          // A failing audit line must not turn the task's outcome either.
        }
      }
    }
    if (recordError) throw recordError;
    return result;
  }

  // Agent-user mode end of task: unpushed work is handed back through the
  // same verified bundle import and kept at refs/shed/keep/<taskId>; then the
  // agent's task root is removed as the agent user and the owner's handoff
  // refs and files go. A failed hand-back or keep-ref update leaves the
  // incoming ref and agent clone in place and is logged; the owner never reads
  // the agent clone directly.
  async cleanupAgentClone(task) {
    let keepClone = false;
    let keepIncoming = false;
    const unpushed = !["pushed", "pr_opened"].includes(task.status) && !task.partial?.pushed;
    if (unpushed && task.repoDir && task.startSha && task.agentCloneReady) {
      let sha = task.importedSha;
      if (!sha) {
        try {
          sha = await this.importAgentWork(task, {
            title: appendCoAuthorTrailer(`Rescue uncommitted changes for task ${task.taskId}`, { harness: task.harness ?? this.harness, model: task.model, env: this.env }),
          });
        } catch (error) {
          keepClone = true;
          await this.log({ at: this.now().toISOString(), event: "agent_handback_failed", taskId: task.taskId, caller: task.caller, message: clean(error?.message, 300) }).catch(() => {});
        }
      }
      if (sha && sha !== task.startSha) {
        try {
          await this.withRepoLock(task.repoDir, () => this.run("git", ["update-ref", `refs/shed/keep/${task.taskId}`, sha], { cwd: task.repoDir }));
          task.savedCommit = sha;
        } catch (error) {
          keepClone = true;
          keepIncoming = true;
          await this.log({ at: this.now().toISOString(), event: "agent_keep_ref_failed", taskId: task.taskId, caller: task.caller, sha, message: clean(error?.message, 300) }).catch(() => {});
        }
      }
    }
    if (task.agentRoot && !keepClone) {
      try {
        await removeAgentTaskRoot({ agentUser: this.agentUser, taskId: task.taskId, agentRun: this.agentRun });
      } catch (error) {
        await this.log({ at: this.now().toISOString(), event: "agent_cleanup_failed", taskId: task.taskId, caller: task.caller, message: clean(error?.message, 300) }).catch(() => {});
      }
    }
    if (task.repoDir) {
      await this.withRepoLock(task.repoDir, async () => {
        const refs = keepIncoming
          ? [`refs/shed/base/${task.taskId}`]
          : [`refs/shed/incoming/${task.taskId}`, `refs/shed/base/${task.taskId}`];
        for (const ref of refs) {
          await this.run("git", ["update-ref", "-d", ref], { cwd: task.repoDir }).catch(() => {});
        }
      }).catch(() => {});
    }
    for (const name of [`${task.taskId}.seed.bundle`, `${task.taskId}.out.bundle`]) {
      await rm(path.join(this.handoffDir, name), { force: true }).catch(() => {});
    }
  }

  releaseActive(taskId, task) {
    this.active.delete(taskId);
    this.taskBrokers.delete(taskId);
    this.taskTexts.delete(taskId);
    this.runOptions.delete(taskId);
    const waiters = this.taskWaiters.get(taskId);
    if (waiters) {
      this.taskWaiters.delete(taskId);
      for (const resolve of waiters) resolve(this.status({ taskId }));
    }
    if (this.active.size === 0 && this.idleWaiters.size > 0) {
      const idle = [...this.idleWaiters];
      this.idleWaiters.clear();
      for (const resolve of idle) resolve();
    }
  }

  async whenTask(taskId) {
    if (!this.active.has(taskId)) return this.status({ taskId });
    return new Promise((resolve) => {
      let waiters = this.taskWaiters.get(taskId);
      if (!waiters) {
        waiters = new Set();
        this.taskWaiters.set(taskId, waiters);
      }
      waiters.add(resolve);
    });
  }

  whenIdle() {
    if (this.active.size === 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.idleWaiters.add(resolve);
    });
  }

  async status({ taskId, includeModels = false } = {}, caller) {
    if (!taskId) {
      const state = this.shedState(undefined, caller);
      if (includeModels) {
        state.modelCatalog = Object.fromEntries(await Promise.all(this.availableHarnesses(caller).map(async h => {
          try {
            const broker = await this.getBroker(h);
            const info = broker.modelCatalog ? await broker.modelCatalog() : await workerCatalog(broker);
            const defaultModel = h === "antigravity" ? this.antigravityModel : info.defaultModel;
            return [h, { models: info.models, defaultModel: info.models.includes(defaultModel) ? defaultModel : null }];
          } catch {
            return [h, { models: [], defaultModel: null, unavailable: true }];
          }
        })));
      }
      return state;
    }
    const task = this.tasks.get(taskId) ?? (await this.load(taskId));
    return this.publicTask(task);
  }

  async load(taskId) {
    if (!/^shed-[0-9TZ]+-[a-f0-9]{6}$/.test(String(taskId))) throw new ShedTaskError("TASK_NOT_FOUND", "unknown task");
    try {
      return JSON.parse(await readFile(path.join(this.stateDir, "tasks", `${taskId}.json`), "utf8"));
    } catch {
      throw new ShedTaskError("TASK_NOT_FOUND", "unknown task");
    }
  }

  async cancel({ taskId } = {}) {
    const task = this.tasks.get(taskId);
    // A task already ending (finish set its final status and is cleaning up,
    // still holding its slot, shown as finishing) keeps that status: a cancel
    // now changes nothing.
    if (!task || !this.active.has(taskId) || TERMINAL_TASK_STATUSES.has(task.status)) {
      const known = task ?? (await this.load(taskId));
      return { ...this.publicTask(known), cancellationRequested: false };
    }
    task.status = "cancelling";
    // The agent is stopped even if recording the request fails; the task's
    // end is recorded as usual.
    try {
      await this.record(task, "cancel_requested");
    } catch (error) {
      try {
        await this.log({ at: this.now().toISOString(), event: "cancel_record_failed", taskId: task.taskId, caller: task.caller, message: clean(error?.message, 300) });
      } catch {
        // A failing audit line must not stop the cancel either.
      }
    }
    // The task is cancelling either way (nothing more is pushed); a broker
    // that could not stop the agent is reported, so a caller can ask again.
    let stopError;
    if (task.jobId) {
      try {
        const broker = this.taskBrokers.get(task.taskId) ?? (await this.getBroker(task.harness));
        await broker.cancel({ jobId: task.jobId, reason: "cancelled by remote caller" });
      } catch (error) {
        stopError = { code: error?.code ?? "CANCEL_FAILED", message: clean(error?.message, 300) };
      }
    }
    return { ...this.publicTask(task), cancellationRequested: true, ...(stopError ? { agentStopped: false, stopError } : {}) };
  }

  async steer(input = {}, caller) {
    assertCaller(caller);
    const { taskId, instruction, requestedBy } = this.validateSteer(input);
    const task = this.tasks.get(taskId) ?? (await this.load(taskId));
    if (!this.active.has(taskId) || task.status !== "running" || !task.jobId) {
      const status = this.shownStatus(task);
      throw new ShedTaskError(
        "TASK_NOT_RUNNING",
        `Task ${taskId} is not running (current state: ${status}); only running tasks can be steered`,
        { taskId, status },
      );
    }
    const steerId = `steer-${randomBytes(4).toString("hex")}`;
    const broker = this.taskBrokers.get(taskId) ?? (await this.getBroker(task.harness));
    const params = { jobId: task.jobId, sessionId: task.sessionId, instruction, message: instruction, requestedBy, steerId };
    let delivery;
    if (typeof broker?.steer === "function") {
      try {
        delivery = brokerSteerDelivery(await broker.steer(params));
      } catch (error) {
        if (error?.code === "STEERING_UNSUPPORTED") {
          delivery = await this.steerViaRuntime(broker, task, instruction, steerId);
        } else {
          throw error;
        }
      }
    } else if (typeof broker?.steerSession === "function") {
      delivery = brokerSteerDelivery(await broker.steerSession(params));
    } else {
      delivery = await this.steerViaRuntime(broker, task, instruction, steerId);
    }
    // Accepted. `reached` is true only when the adapter reported that the
    // agent's next prompt started with this instruction; false while that
    // is still pending; null (reached_unknown) when the adapter exposes no
    // turn boundary. Time passing never sets it.
    const at = this.now().toISOString();
    const steerRecord = {
      steer_id: steerId,
      accepted_at: at,
      instruction,
      requested_by: requestedBy,
      reached: delivery.reached,
      ...(delivery.reached === true ? { reached_at: delivery.reachedAt ?? at } : {}),
      ...(delivery.reached === null ? { reached_unknown: true } : {}),
    };
    (task.steers ??= []).push(steerRecord);
    const transcript = this.transcripts.get(taskId);
    if (transcript) {
      appendEvent(transcript, { type: "status", tag: "steered", text: instruction }, at);
      appendEvent(transcript, { type: "status", tag: "steer_accepted", text: `Steer ${steerId} accepted.` }, at);
      if (delivery.reached === true) {
        appendEvent(transcript, { type: "status", tag: "steer_reached", text: `Steer ${steerId} reached the agent.` }, steerRecord.reached_at);
      }
      this.scheduleFlush(task);
    }
    // Wire delivery before any await, so a prompt that starts (or a task
    // that ends) while the record is saved is still seen in order.
    const early = this.earlySteerEvents.get(steerId);
    if (early) {
      this.earlySteerEvents.delete(steerId);
      this.applySteerEvent(task, early.event, early.at);
    }
    if (delivery.later) {
      delivery.later.then(
        (reachedAt) => this.markSteerReached(task, steerId, reachedAt),
        (error) => this.markSteerFailed(task, steerId, error),
      );
    }
    await this.record(task, "steered", { steer_id: steerId });
    await this.log({ at, event: "steer_accepted", taskId, caller: task.caller, steer_id: steerId, reached: delivery.reached });
    if (delivery.reached === true) {
      await this.log({ at: steerRecord.reached_at, event: "steer_reached", taskId, caller: task.caller, steer_id: steerId });
    }
    return {
      ...this.publicTask(task),
      steered: true,
      steer_id: steerId,
      reached: steerRecord.reached,
      ...(steerRecord.reached_at ? { reached_at: steerRecord.reached_at } : {}),
      ...(steerRecord.reached_unknown ? { reached_unknown: true } : {}),
      requestedBy,
    };
  }

  applySteerEvent(task, event, at) {
    if (event.type === "steer_reached") void this.markSteerReached(task, event.steerId, event.at ?? at);
    else void this.markSteerFailed(task, event.steerId, event.error);
  }

  // Flips a pending steer to reached once the adapter reports that the
  // agent's next prompt started with it. Only while the task still owns its
  // slot: after finish() the steer stays in unreached_steers.
  async markSteerReached(task, steerId, reachedAt) {
    const steer = task?.steers?.find((s) => s.steer_id === steerId);
    if (!steer || steer.reached !== false || !this.active.has(task.taskId) || TERMINAL_TASK_STATUSES.has(task.status)) return;
    steer.reached = true;
    steer.reached_at = typeof reachedAt === "string" && reachedAt ? reachedAt : this.now().toISOString();
    const transcript = this.transcripts.get(task.taskId);
    if (transcript) {
      appendEvent(transcript, { type: "status", tag: "steer_reached", text: `Steer ${steerId} reached the agent.` }, steer.reached_at);
      this.scheduleFlush(task);
    }
    try {
      await this.record(task, "steer_reached", { steer_id: steerId });
    } catch {
      // The in-memory record still answers status; the next record() saves it.
    }
  }

  // A pending delivery that failed stays reached: false, with the reason.
  async markSteerFailed(task, steerId, error) {
    const steer = task?.steers?.find((s) => s.steer_id === steerId);
    if (!steer || steer.reached !== false || !this.active.has(task.taskId) || TERMINAL_TASK_STATUSES.has(task.status)) return;
    steer.delivery_error = { code: error?.code ?? "STEER_DELIVERY_FAILED", message: clean(error?.message, 300) };
    try {
      await this.record(task, "steer_delivery_failed", { steer_id: steerId });
    } catch {
      // best effort, as above
    }
  }

  // Starts the steer as a runtime turn. The turn's promptStarted is the
  // delivery boundary: it resolves when the agent's prompt carrying the
  // instruction starts. A broker running in the agent-user worker reports
  // the same boundary later as a `steer_reached` event.
  async steerViaRuntime(broker, task, instruction, steerId) {
    if (typeof broker?.steerViaRuntime === "function") {
      return brokerSteerDelivery(await broker.steerViaRuntime({ jobId: task.jobId, taskId: task.taskId, instruction, steerId }));
    }
    const active = broker?.active?.get?.(task.jobId);
    const runtime =
      broker?.runtime ?? (typeof broker?.ensureRuntime === "function" ? broker.ensureRuntime() : null);
    if (active?.handle && typeof runtime?.startTurn === "function") {
      const turn = runtime.startTurn({
        handle: active.handle,
        text: instruction,
        mode: "steer",
        requestId: `${task.jobId}:steer:${Date.now()}`,
        timeoutMs: 120_000,
      });
      return promptStartedDelivery(turn?.promptStarted, () => this.now().toISOString());
    }
    throw new ShedTaskError(
      "STEER_UNAVAILABLE",
      `Unable to steer running task ${task.taskId}: active ACP session does not expose a steer handler`,
      { taskId: task.taskId },
    );
  }

  async result({ taskId } = {}, caller) {
    assertCaller(caller);
    if (typeof taskId !== "string" || !taskId.trim()) {
      throw new ShedTaskError("TASK_NOT_FOUND", "unknown task");
    }
    const trimmedId = taskId.trim();
    const inMem = this.tasks.get(trimmedId);
    if (this.active.has(trimmedId) || (inMem && !TERMINAL_TASK_STATUSES.has(inMem.status))) {
      const currentStatus = inMem ? this.shownStatus(inMem) : "running";
      throw new ShedTaskError(
        "TASK_NOT_FINISHED",
        `Task ${trimmedId} is still ${currentStatus} (not finished); wait for completion before calling shed_task_result`,
        { taskId: trimmedId, status: currentStatus },
      );
    }
    const record = await this.load(trimmedId);
    if (!TERMINAL_TASK_STATUSES.has(record.status)) {
      throw new ShedTaskError(
        "TASK_NOT_FINISHED",
        `Task ${trimmedId} is still ${record.status} (not finished); wait for completion before calling shed_task_result`,
        { taskId: trimmedId, status: record.status },
      );
    }
    const sessionId = record.sessionId ?? record.session_id ?? null;
    const link = record.session_url ?? (sessionId ? sessionUrl(this.sessionBaseUrl, sessionId) ?? null : null);
    const summary = typeof record.summary === "string" ? clean(record.summary) : null;
    const harness = record.harness ?? this.harness;
    const model = record.model ?? (harness === "antigravity" ? this.antigravityModel : null);
    return {
      taskId: record.taskId,
      status: record.status,
      summary,
      prUrl: record.prUrl ?? null,
      headSha: record.headSha ?? null,
      harness,
      model,
      requestedModel: record.requestedModel ?? null,
      resolvedModel: record.resolvedModel ?? null,
      ...(record.savedCommit ? { savedCommit: record.savedCommit } : {}),
      session_id: sessionId,
      session_url: link,
      sessionUrl: link,
      repo: record.repo ?? (record.owner && record.repo ? `${record.owner}/${record.repo}` : undefined),
      forge: record.forge,
      branch: record.branch,
      baseBranch: record.baseBranch,
      ...(record.headBranch ? { headBranch: record.headBranch } : {}),
      ...(record.commitsAhead !== undefined ? { commitsAhead: record.commitsAhead } : {}),
      ...(record.continuationRounds ? { continuationRounds: record.continuationRounds } : {}),
      ...(record.startSha ? { startSha: record.startSha } : {}),
      ...(record.error ? { error: record.error } : {}),
      ...(record.partial ? { partial: record.partial } : {}),
      ...steerFields(record),
      requestedBy: record.requestedBy,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      ...(record.finishedAt ? { finishedAt: record.finishedAt } : {}),
    };
  }
}
