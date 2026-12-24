import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { MAX_INSTRUCTION_CHARS, WRITE_ASSOCIATIONS } from "./events.mjs";

// The builder's state on the shed (golive-005, golive-006), one JSON file
// under <shed state dir>/builder/:
// - jobs: claimed jobs starting, running, cancelling, releasing, or done with
//   a status comment or queue report still to send, each carrying its fence
//   (plus any legacy version-1 jobs/events migrated at cutover with fence: null)
// - rounds: repair rounds started per PR
// - issuesWithPr: issues for which the bot has opened a PR (golive-002)
// The event inbox and delivery ids live in the Cloudflare builder queue now.
// It holds no token or key. Writes go to a temporary file and are renamed in.
export const STATE_FILE = "state.json";
export const STATE_VERSION = 2;
export const MAX_ROUND_ENTRIES = 1_000;
export const MAX_ISSUE_PR_ENTRIES = 1_000;

const emptyState = () => ({ version: STATE_VERSION, jobs: [], rounds: {}, issuesWithPr: {} });
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

const LEGACY_DEFAULT_SLUG = "";
const LEGACY_BUILD_LABEL = "agent:build";
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Version-1 command parser (`@<slug> repair [instructions]`, `@<slug> take over`,
// `@<slug> hand back`, at the start of a line outside fenced code).
export function parseLegacyCommand(body, slug = LEGACY_DEFAULT_SLUG) {
  if (!slug) return null;
  const mention = new RegExp(`^@${escapeRegExp(slug)}(?![A-Za-z0-9-])\\s*(.*)$`, "i");
  const lines = String(body ?? "").split(/\r?\n/);
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const marker = /^(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      continue;
    }
    if (fence) continue;
    const rest = mention.exec(line)?.[1];
    if (rest === undefined) continue;
    const repair = /^repair\b(.*)$/i.exec(rest);
    if (repair) {
      const instructions = [repair[1], ...lines.slice(i + 1)].join("\n").trim().slice(0, MAX_INSTRUCTION_CHARS);
      return { kind: "repair", instructions };
    }
    if (/^take[ _-]?over\b/i.test(rest)) return { kind: "take_over" };
    if (/^hand[ _-]?back\b/i.test(rest)) return { kind: "hand_back" };
    return null;
  }
  return null;
}

export function classifyLegacyEvent(summary, { slug = LEGACY_DEFAULT_SLUG, owners = null } = {}) {
  const ignore = (reason) => ({ kind: "ignore", reason });
  if (!isObject(summary)) return ignore("invalid summary");
  const owner = String(summary.owner ?? "").toLowerCase();
  const repo = String(summary.repo ?? "");
  const number = summary.number;
  if (!owner || !repo || !Number.isSafeInteger(number) || number < 1) return ignore("invalid item");
  if (!slug || !owners?.has(owner)) return ignore("repo owner is not on the shed allowlist");
  const sender = String(summary.sender ?? "");
  const botLogin = `${slug}[bot]`.toLowerCase();
  if (sender.toLowerCase() === botLogin) return ignore("sent by the bot itself");
  if (summary.senderType === "Bot" || /\[bot\]$/i.test(sender)) return ignore("sent by a bot");
  const humanOwned = `${slug}:human-owned`.toLowerCase();
  const labels = Array.isArray(summary.labels) ? summary.labels : [];
  const owned = labels.some((l) => String(typeof l === "string" ? l : l?.name ?? "").toLowerCase() === humanOwned);
  if (summary.event === "issues" || summary.event === "pull_request") {
    if (summary.action !== "labeled") return ignore("label removal needs no action");
    const label = String(summary.label ?? "");
    if (label.toLowerCase() === humanOwned) return { kind: "take_over", checkWrite: true, viaLabel: true };
    if (label !== LEGACY_BUILD_LABEL) return ignore("label is not a builder label");
    if (summary.isPull) return ignore(`${LEGACY_BUILD_LABEL} builds issues, not pull requests`);
    if (owned) return ignore("a human owns this item");
    if (summary.state !== "open") return ignore("issue is not open");
    return { kind: "build", checkWrite: true };
  }
  if (summary.event === "issue_comment" && isObject(summary.comment)) {
    const command = parseLegacyCommand(summary.comment.body, slug);
    if (!command) return ignore("no builder command");
    if (!WRITE_ASSOCIATIONS.includes(String(summary.comment.association ?? ""))) return ignore("commenter lacks write access");
    if (owned && command.kind !== "hand_back") return ignore("a human owns this item");
    return {
      kind: command.kind,
      ...(command.instructions !== undefined ? { instructions: command.instructions } : {}),
    };
  }
  return ignore("unhandled event");
}

function normalizeLegacyJob(raw) {
  if (!isObject(raw)) return null;
  const owner = String(raw.owner ?? "").toLowerCase();
  const repo = String(raw.repo ?? "");
  const number = raw.number;
  if (!owner || !repo || !Number.isSafeInteger(number) || number < 1) return null;
  const itemKey = String(raw.itemKey ?? `${owner}/${repo}#${number}`).toLowerCase();
  const isPull = Boolean(raw.isPull ?? (raw.type === "repair"));
  const type = isPull ? "repair" : "build";
  const fence = raw.fence ?? null;
  const stoppedByLabel = Boolean(raw.stoppedByLabel || raw.takenOverBy || raw.state === "cancelling");
  if (stoppedByLabel && raw.state === "waiting" && !raw.taskId && !raw.statusCommentId) {
    return null;
  }
  let instructionsList = Array.isArray(raw.instructionsList) ? raw.instructionsList : null;
  if (!instructionsList) {
    if (typeof raw.requestedBy === "string" && raw.requestedBy) {
      const asComment = isPull || (typeof raw.instructions === "string" && raw.instructions.length > 0);
      instructionsList = [{
        type: asComment ? "comment" : "label",
        sender: raw.requestedBy,
        text: String(raw.instructions ?? ""),
        at: raw.createdAt ?? null,
      }];
    } else {
      instructionsList = [];
    }
  }
  const normalized = {
    ...raw,
    owner,
    repo,
    number,
    itemKey,
    isPull,
    type,
    fence,
    ...(fence === null ? { legacyV1: true } : {}),
    ...(stoppedByLabel ? { stoppedByLabel: true, state: raw.state === "done" ? "done" : "cancelling" } : {}),
    instructionsList,
  };
  delete normalized.takenOverBy;
  return normalized;
}

export function applyLegacyEventToJobs(jobs, entry, { slug = LEGACY_DEFAULT_SLUG, owners = null, verifiedWrite = false } = {}) {
  if (!isObject(entry?.summary)) return { kind: "ignore", reason: "invalid entry" };
  delete entry.pending;
  const s = entry.summary;
  const verdict = classifyLegacyEvent(s, { slug, owners });
  if (verdict.kind === "ignore" || verdict.kind === "hand_back") return verdict;
  const owner = String(s.owner ?? "").toLowerCase();
  const repo = String(s.repo ?? "");
  const number = s.number;
  const key = `${owner}/${repo}#${number}`.toLowerCase();
  const isPull = Boolean(s.isPull);
  const activeFor = (k) => jobs.find((j) => j.state !== "done" && j.itemKey === k);

  if (verdict.kind === "take_over") {
    const job = activeFor(key);
    if (job) {
      if (verdict.viaLabel && !verifiedWrite) {
        job.pendingLabelTakeOvers = [...(job.pendingLabelTakeOvers ?? []), s.sender];
      } else if (job.state === "waiting" && !job.taskId && !job.statusCommentId) {
        if (job.legacyFromEvent) {
          jobs.splice(jobs.indexOf(job), 1);
        } else {
          job.stoppedByLabel = true;
          job.legacyTakeOverWaiting = { by: s.sender, viaLabel: Boolean(verdict.viaLabel) };
        }
      } else {
        if (!job.stoppedByLabel) {
          job.stoppedByLabel = true;
          job.stoppedByEvent = true;
        }
        if (job.state !== "done") job.state = "cancelling";
      }
    }
    return verdict;
  }

  let inst = null;
  if (verdict.kind === "repair") {
    if (!isPull) return { kind: "ignore", reason: "repair is for pull requests" };
    inst = { type: "comment", sender: s.sender, text: verdict.instructions ?? "", at: entry.receivedAt ?? null };
  } else if (verdict.kind === "build") {
    inst = { type: "label", sender: s.sender, label: s.label, text: "", at: entry.receivedAt ?? null };
  }
  if (!inst) return verdict;
  const existing = activeFor(key);
  if (existing) {
    return verdict;
  }
  const at = entry.receivedAt ?? new Date().toISOString();
  jobs.push({
    id: `bjob-${at.replace(/[-:]/g, "").replace(/\..*$/, "").toLowerCase()}-${randomBytes(3).toString("hex")}`,
    itemKey: key,
    fence: null,
    legacyV1: true,
    legacyFromEvent: true,
    type: isPull ? "repair" : "build",
    owner,
    repo,
    number,
    isPull,
    defaultBranch: typeof s.defaultBranch === "string" && s.defaultBranch.trim() ? s.defaultBranch.trim() : "main",
    requestedBy: s.sender,
    instructionsList: [inst],
    caller: entry.caller ?? "builder-worker",
    state: "waiting",
    recoveries: 0,
    createdAt: at,
    updatedAt: at,
  });
  return verdict;
}

export function migrateV1State(parsed, { slug = LEGACY_DEFAULT_SLUG, owners = null } = {}) {
  const jobs = [];
  for (const raw of parsed.jobs) {
    const job = normalizeLegacyJob(raw);
    if (job) jobs.push(job);
  }
  // A persisted version-1 event on disk has already been saved and acknowledged
  // by accept() before processEvents() cleared `entry.pending` in memory; strip
  // `pending` on load just as version-1's BuilderStore.load() did.
  const rawEvents = Array.isArray(parsed.events)
    ? parsed.events
        .filter((e) => isObject(e?.summary))
        .map(({ pending: _pending, ...e }) => e)
    : [];
  for (const entry of rawEvents) {
    applyLegacyEventToJobs(jobs, entry, { slug, owners });
  }
  return {
    version: STATE_VERSION,
    jobs,
    ...(rawEvents.length > 0 ? { legacyEvents: rawEvents, legacyEventSlug: slug } : {}),
    rounds: parsed.rounds,
    issuesWithPr: isObject(parsed.issuesWithPr) ? parsed.issuesWithPr : {},
  };
}

export class BuilderStore {
  constructor({ dir, owners = null, legacyAppSlug = LEGACY_DEFAULT_SLUG }) {
    this.dir = dir;
    this.file = path.join(dir, STATE_FILE);
    this.owners = owners;
    this.legacyAppSlug = legacyAppSlug;
    this.state = emptyState();
    this.writing = Promise.resolve();
  }

  // A file that does not parse is set aside (state.json.unreadable-<time>)
  // and the builder starts empty, so a bad write never stops the shed.
  // A version-1 file is backed up to state.json.v1 and migrated losslessly
  // into version 2 so pending legacy events and jobs are preserved.
  async load() {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    let text;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return { setAside: null };
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    const baseValid = parsed
      && Array.isArray(parsed.jobs)
      && isObject(parsed.rounds)
      && (parsed.issuesWithPr === undefined || isObject(parsed.issuesWithPr));
    const isV2 = baseValid && parsed.version === STATE_VERSION;
    const isV1 = baseValid && parsed.version === 1 && (parsed.events === undefined || Array.isArray(parsed.events));
    if (!isV2 && !isV1) {
      const setAside = `${this.file}.unreadable-${Date.now()}`;
      await rename(this.file, setAside);
      return { setAside };
    }
    if (isV1) {
      const backup = `${this.file}.v1`;
      await writeFile(backup, text, { mode: 0o600, flag: "wx" }).catch(() => {});
      this.state = migrateV1State(parsed, { owners: this.owners, slug: this.legacyAppSlug });
      await this.save();
      return { setAside: null, migratedFromV1: true };
    }
    this.state = {
      version: STATE_VERSION,
      jobs: parsed.jobs,
      ...(Array.isArray(parsed.legacyEvents) && parsed.legacyEvents.length > 0
        ? { legacyEvents: parsed.legacyEvents, legacyEventSlug: parsed.legacyEventSlug ?? this.legacyAppSlug }
        : {}),
      rounds: parsed.rounds,
      issuesWithPr: parsed.issuesWithPr ?? {},
    };
    return { setAside: null };
  }

  // Each write takes the state as it is when the write runs.
  save() {
    const run = this.writing.catch(() => {}).then(async () => {
      const tmp = `${this.file}.${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
      await writeFile(tmp, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 });
      await rename(tmp, this.file);
    });
    this.writing = run;
    return run;
  }

  nextRound(key) {
    return (this.state.rounds[key] ?? 0) + 1;
  }

  setRound(key, round) {
    delete this.state.rounds[key];
    if (round < 1) return;
    this.state.rounds[key] = round;
    const keys = Object.keys(this.state.rounds);
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX_ROUND_ENTRIES))) delete this.state.rounds[old];
  }

  issuePr(key) {
    return this.state.issuesWithPr[key] ?? null;
  }

  setIssuePr(key, prRef) {
    delete this.state.issuesWithPr[key];
    if (!prRef) return;
    this.state.issuesWithPr[key] = prRef;
    const keys = Object.keys(this.state.issuesWithPr);
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX_ISSUE_PR_ENTRIES))) delete this.state.issuesWithPr[old];
  }
}
