import { lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { hasJwt, redactText } from "./redaction.mjs";
import path from "node:path";

export const ACP_CONVERSATION_SCHEMA = "ai-shed.acp.conversation.v1";
export const ACP_CAPTURE_HARNESSES = Object.freeze(["cursor", "antigravity", "grok", "muse"]);
export const ACP_CAPTURE_MAX_MESSAGE_BYTES = 8 * 1024 * 1024;

const JOB_ID = /^[0-9a-f-]{36}$/i;
const SAFE_COMPONENT = /^[A-Za-z0-9_-]+$/;
const ISSUE_CODES = new Set([
  "capture_io",
  "capture_invalid_metadata",
  "capture_missing_prompt",
  "capture_incomplete_response",
  "capture_overflow",
  "capture_filtered",
  "capture_path_bounds",
]);
const SENSITIVE = /\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_[\w]{12,}|xox[baprs]-[\w-]{12,}|AKIA[A-Z0-9]{16})\b|\bBearer\s+\S+|(?:cookie|set-cookie)\s*:|(?<![\w-])(?=[\w-]*(?:authorization|password|passwd|secret|token|api[_-]?key|private[_-]?key))[\w-]+\s*(?:["']\s*)?[:=]\s*["']?\S+|[?&#](?:token|key|code|signature|auth|password|secret)=|[a-z0-9+.-]:\/\/[^\s/:@]*:[^\s/@]+@/i;
const INSTRUCTIONS = /^\s*# AGENTS\.md instructions|<environment_context>|<INSTRUCTIONS>|<recommended_plugins>|<system-reminder>|<local-command-/m;
// Scan maximal runs first; a quantified lookaround can overflow on multi-MiB text.
const OPAQUE = /[A-Za-z0-9_+/=-]+/g;

function issue(code) {
  return ISSUE_CODES.has(code) ? code : "capture_io";
}

function safeNow(now) {
  const value = now?.();
  return typeof value === "string" && value && safeText(value) === value
    ? value
    : new Date().toISOString();
}

function hasPrivateKeyHeader(text) {
  const starts = /-----BEGIN /gi;
  const lines = /[\r\n\u2028\u2029]/g;
  for (let start; (start = starts.exec(text));) {
    lines.lastIndex = starts.lastIndex;
    const line = lines.exec(text);
    const end = line ? line.index : text.length;
    if (/PRIVATE KEY-----/i.test(text.slice(starts.lastIndex, end))) return true;
    starts.lastIndex = end + 1;
  }
  return false;
}

function safeText(value) {
  const text = typeof value === "string" ? value : "";
  if (!text.trim() || SENSITIVE.test(text) || hasPrivateKeyHeader(text) || hasJwt(text) || INSTRUCTIONS.test(text) || redactText(text) !== text) return "";
  for (const match of text.matchAll(OPAQUE)) {
    const token = match[0];
    if (token.length < 40) continue;
    if (!/^[0-9a-f]+$/i.test(token) && /\d/.test(token) && /[A-Z]/.test(token) && /[a-z]/.test(token)) return "";
  }
  return text;
}

function safeMetadata(value, { required = false } = {}) {
  if (value == null && !required) return null;
  if (typeof value !== "string" || !value || value.length > 2048 || /[\u0000-\u001f\u007f]/.test(value)) return null;
  return safeText(value) === value ? value : null;
}

async function assertSafePath(target) {
  let current = path.resolve(target);
  while (true) {
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) throw new Error("capture path has a symlink ancestor");
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

async function assertDirectory(directory) {
  await assertSafePath(directory);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.geteuid()
    || (info.mode & 0o7777) !== 0o700) throw new Error("capture path is not a private owned directory");
}

async function assertFinalTarget(filePath) {
  await assertSafePath(filePath);
  try {
    const info = await lstat(filePath);
    if (info.isSymbolicLink() || !info.isFile() || info.uid !== process.geteuid()
      || (info.mode & 0o7777) !== 0o600) throw new Error("capture final target is unsafe");
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function boundedMessage(role, messageId, text) {
  return { role, messageId, text, timestamp: null };
}

function validateMessage(text) {
  const bytes = Buffer.byteLength(text, "utf8");
  return bytes <= ACP_CAPTURE_MAX_MESSAGE_BYTES;
}

export function defaultConversationCaptureRoot(env = process.env) {
  const configured = env.SAARIUS_ACP_CONVERSATION_CAPTURE_DIR?.trim();
  return path.resolve(configured || path.join(
    env.XDG_STATE_HOME?.trim() || path.join(homedir(), ".local", "state"),
    "ai-shed", "acp-conversation-captures",
  ));
}

export function validateConversationCapture(record) {
  const keys = Object.keys(record).sort();
  const expected = ["backendSessionId", "captureState", "harness", "hostConversationId", "issues", "jobId", "messages", "observedAt", "schema", "sessionKey", "status"].sort();
  if (JSON.stringify(keys) !== JSON.stringify(expected)) throw new Error("capture schema keys changed");
  if (record.schema !== ACP_CONVERSATION_SCHEMA || !ACP_CAPTURE_HARNESSES.includes(record.harness)) throw new Error("capture metadata invalid");
  if (!JOB_ID.test(record.jobId) || safeMetadata(record.sessionKey, { required: true }) !== record.sessionKey
    || (record.backendSessionId != null && safeMetadata(record.backendSessionId) !== record.backendSessionId)
    || (record.hostConversationId != null && safeMetadata(record.hostConversationId) !== record.hostConversationId)) throw new Error("capture identity invalid");
  if (!["completed", "failed", "cancelled", "needs-input"].includes(record.status)) throw new Error("capture status invalid");
  if (!["complete", "incomplete", "overflow", "filtered"].includes(record.captureState)) throw new Error("capture state invalid");
  if (!Array.isArray(record.issues) || record.issues.some((code) => !ISSUE_CODES.has(code))) throw new Error("capture issues invalid");
  if (!Array.isArray(record.messages) || record.messages.some((message) =>
    !["user", "assistant"].includes(message?.role) ||
    typeof message?.messageId !== "string" ||
    typeof message?.text !== "string" ||
    message?.timestamp !== null ||
    !message.text.trim() || !validateMessage(message.text) || safeText(message.text) !== message.text
  )) throw new Error("capture messages invalid");
  if (record.messages.length > 2 || (record.messages.length === 2
    && (record.messages[0].role !== "user" || record.messages[1].role !== "assistant"))) {
    throw new Error("capture message order invalid");
  }
  if (record.captureState === "complete"
    && (record.status !== "completed" || record.issues.length !== 0
      || record.messages.length !== 2
      || record.messages[0].role !== "user" || record.messages[1].role !== "assistant")) {
    throw new Error("complete capture is not fully safe");
  }
  if (record.captureState !== "complete" && record.issues.length === 0) throw new Error("incomplete capture lacks issue");
}

export class AcpConversationCapture {
  constructor({
    harness,
    jobId,
    sessionKey,
    backendSessionId = null,
    hostConversationId = null,
    root = defaultConversationCaptureRoot(),
    now = () => new Date().toISOString(),
    write = writeFile,
  } = {}) {
    this.harness = harness;
    this.jobId = jobId;
    this.sessionKey = sessionKey;
    this.backendSessionId = safeMetadata(backendSessionId);
    this.hostConversationId = safeMetadata(hostConversationId);
    this.invalidBackendSessionId = backendSessionId != null && this.backendSessionId == null;
    this.invalidHostConversationId = hostConversationId != null && this.hostConversationId == null;
    this.root = path.resolve(root);
    this.now = now;
    this.write = write;
    this.prompt = "";
    this.response = "";
    this.responseBytes = 0;
    this.responseOverflow = false;
    this.promptFiltered = false;
    this.responseFiltered = false;
    this.issues = [];
    this.pendingPath = null;
    this.finalPath = null;
    this.started = false;
  }

  addIssue(code) {
    const value = issue(code);
    if (!this.issues.includes(value)) this.issues.push(value);
  }

  async start(prompt) {
    if (this.started) return this;
    this.started = true;
    try {
      if (!ACP_CAPTURE_HARNESSES.includes(this.harness) || !JOB_ID.test(this.jobId) || !safeMetadata(this.sessionKey, { required: true })) {
        this.addIssue("capture_invalid_metadata");
        return this;
      }
      if (this.invalidBackendSessionId || this.invalidHostConversationId) {
        this.addIssue("capture_filtered");
      }
      const harnessRoot = path.join(this.root, this.harness);
      await assertDirectory(this.root);
      await assertDirectory(harnessRoot);
      this.pendingPath = path.join(harnessRoot, `${this.jobId}.pending.json`);
      this.finalPath = path.join(harnessRoot, `${this.jobId}.json`);
      if (await assertFinalTarget(this.finalPath)) return this;
      this.setPrompt(prompt);
      await this.writePending();
    } catch (error) {
      this.addIssue(error?.message?.includes("capture path") || error?.message?.includes("capture final")
        ? "capture_path_bounds"
        : "capture_io");
    }
    return this;
  }

  setPrompt(prompt) {
    const original = typeof prompt === "string" ? prompt : "";
    const safe = safeText(original);
    this.promptFiltered = safe !== original;
    if (this.promptFiltered) this.addIssue("capture_filtered");
    if (!safe) this.addIssue("capture_missing_prompt");
    if (!validateMessage(safe)) {
      this.prompt = "";
      this.addIssue("capture_overflow");
      return;
    }
    this.prompt = safe;
  }

  appendResponse(chunk) {
    if (!this.started || this.issues.includes("capture_io") || typeof chunk !== "string") return;
    if (this.responseOverflow) return;
    const bytes = Buffer.byteLength(chunk, "utf8");
    if (this.responseBytes + bytes > ACP_CAPTURE_MAX_MESSAGE_BYTES) {
      this.response = "";
      this.responseBytes = ACP_CAPTURE_MAX_MESSAGE_BYTES + 1;
      this.responseOverflow = true;
      this.addIssue("capture_overflow");
      return;
    }
    this.responseBytes += bytes;
    this.response += chunk;
  }

  async writePending() {
    if (!this.pendingPath) return;
    const pending = {
      schema: ACP_CONVERSATION_SCHEMA,
      jobId: this.jobId,
      harness: this.harness,
      sessionKey: this.sessionKey,
      status: "needs-input",
      captureState: "incomplete",
      observedAt: safeNow(this.now),
      issues: [...this.issues, "capture_incomplete_response"].filter((code, index, all) => all.indexOf(code) === index),
      messages: this.prompt ? [boundedMessage("user", `${this.jobId}:prompt`, this.prompt)] : [],
    };
    await assertFinalTarget(this.pendingPath);
    await this.write(this.pendingPath, `${JSON.stringify(pending)}\n`, { encoding: "utf8", mode: 0o600 });
  }

  async publishTerminal(record) {
    if (!this.finalPath) return;
    await assertDirectory(this.root);
    await assertDirectory(path.dirname(this.finalPath));
    if (await assertFinalTarget(this.finalPath)) return;
    const temporary = `${this.finalPath}.${randomUUID()}.tmp`;
    try {
      await this.write(temporary, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
      await rename(temporary, this.finalPath);
    } finally {
      // This operation owns only this unique staging file, never another job.
      await rm(temporary, { force: true });
    }
  }

  async finalize(status) {
    const issues = [...this.issues];
    const originalResponse = this.response;
    const response = this.responseOverflow ? "" : safeText(originalResponse);
    if (response !== originalResponse) {
      this.responseFiltered = true;
      if (!issues.includes("capture_filtered")) issues.push("capture_filtered");
    }
    const promptOkay = Boolean(this.prompt) && validateMessage(this.prompt);
    const responseOkay = !this.responseOverflow && Boolean(response) && validateMessage(response);
    if (!promptOkay) issues.push("capture_missing_prompt");
    if (this.responseOverflow) {
      issues.push("capture_overflow");
    }
    const deduped = issues.filter((code, index, all) => all.indexOf(code) === index);
    const overflow = deduped.includes("capture_overflow");
    const filtered = deduped.includes("capture_filtered");
    const complete = status === "completed" && promptOkay && responseOkay && deduped.length === 0;
    const captureState = overflow ? "overflow" : filtered ? "filtered" : complete ? "complete" : "incomplete";
    if (!complete && !overflow && !deduped.includes("capture_incomplete_response")) deduped.push("capture_incomplete_response");
    const record = {
      schema: ACP_CONVERSATION_SCHEMA,
      jobId: this.jobId,
      harness: this.harness,
      sessionKey: this.sessionKey,
      backendSessionId: this.backendSessionId,
      hostConversationId: this.hostConversationId,
      status,
      captureState,
      observedAt: safeNow(this.now),
      issues: deduped,
      messages: [
        ...(promptOkay ? [boundedMessage("user", `${this.jobId}:prompt`, this.prompt)] : []),
        ...(responseOkay ? [boundedMessage("assistant", `${this.jobId}:response`, response)] : []),
      ],
    };
    try {
      validateConversationCapture(record);
      await this.publishTerminal(record);
      if (this.pendingPath) await rm(this.pendingPath, { force: true });
    } catch (error) {
      this.addIssue("capture_io");
      record.captureState = "incomplete";
      record.issues = [...new Set([...record.issues, "capture_io", "capture_incomplete_response"])];
      // No provider/error text is included in the persisted failure marker.
      if (this.finalPath) {
        try {
          const failure = { ...record, messages: [
            ...(promptOkay ? [boundedMessage("user", `${this.jobId}:prompt`, this.prompt)] : []),
          ] };
          validateConversationCapture(failure);
          await this.publishTerminal(failure);
        } catch {}
      }
    }
    return { state: record.captureState, issues: record.issues };
  }
}

export async function beginAcpConversationCapture(options) {
  const capture = new AcpConversationCapture(options);
  await capture.start(options?.prompt);
  return capture;
}
