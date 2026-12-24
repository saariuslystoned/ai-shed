// Owner lease records, shared by the four brokers.
//
// Every broker start writes <stateRoot>/owners/<brokerId>.json, rewrites it on
// each heartbeat and marks it released on a clean close. A broker that is
// killed (the usual end of an MCP server) never releases its record, so the
// directory gains one record per start and nothing removed them: about 67,000
// on one machine by 2026-11-08, ~97 % older than a week, plus the *.tmp files
// of writes a kill interrupted.
//
// writeOwnerRecord writes a record so that it is never seen half-written: a
// fresh temporary file, fsync, then rename over the record; a failed write
// removes its temporary file.
//
// pruneOwnerRecords removes, once they are older than the retention (default
// 7 days):
//   - records whose broker released them;
//   - records whose broker is provably gone: its pid is missing, or the pid
//     now belongs to a process with a different start time;
//   - records that do not parse or carry no complete identity (a live broker
//     rewrites its record every few seconds, so a week-old one is not live);
//   - temporary files a write never renamed.
// It never removes: this broker's own record; any record whose broker id a job,
// binding or lock record names (job recovery and conversation recovery read the
// lease of a job's owner, and lock and reclaim records fence on owner
// identity); a record whose broker is live or cannot be proven gone; a record
// newer than the retention; or any name it does not recognise. A reference
// root, or any file or lock directory in it, that exists but cannot be read
// stops the prune before anything is removed; only a file that reads but does
// not parse names nothing (recovery skips it too).
import { randomUUID } from "node:crypto";
import { lstat, open, readdir, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { compareProcessStartTimes, inspectProcessIdentity } from "./process-identity.mjs";

export const OWNER_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const OWNER_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
// Per prune: a backlog of tens of thousands clears over a few broker starts
// instead of stalling one, and alive pids (each a `ps` call) stay few.
export const OWNER_PRUNE_MAX_REMOVALS = 2_000;
export const OWNER_PRUNE_MAX_PROBES = 200;
// One claim file per interval slot: `${prefix}${Math.floor(now / interval)}`.
export const OWNER_PRUNE_SLOT_PREFIX = ".prune-slot-";
const SLOT_CLAIM_NAME = /^\.prune-slot-(\d{1,15})$/;

const ID = "[0-9A-Za-z_-]{1,80}";
const RECORD_NAME = new RegExp(`^(${ID})\\.json$`);
// `${record}.${pid}.${uuid}.tmp`, the temporary name writeOwnerRecord (and
// the brokers' atomicWrite before it) uses.
const TEMPORARY_NAME = new RegExp(`^(${ID})\\.json\\.\\d+\\.[0-9a-fA-F-]{36}\\.tmp$`);
const REFERENCE_KEYS = new Set(["brokerId", "binderId"]);

export async function writeOwnerRecord(filePath, contents) {
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  let handle = null;
  try {
    handle = await open(temporaryPath, "wx", 0o600);
    await handle.writeFile(contents, { encoding: "utf8" });
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temporaryPath, filePath);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
}

function collectIds(value, ids, depth = 0) {
  if (depth > 8 || value === null || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    if (REFERENCE_KEYS.has(key) && typeof child === "string" && child) ids.add(child);
    else collectIds(child, ids, depth + 1);
  }
}

// I/O errors propagate (the caller turns ENOENT into "names nothing" and
// anything else into a stopped prune); only unparseable text names nothing.
async function collectFromFile(filePath, ids) {
  const info = await lstat(filePath);
  if (!info.isFile()) return;
  const text = await readFile(filePath, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Recovery skips a record it cannot parse, so it names no lease.
    return;
  }
  collectIds(parsed, ids);
}

// Broker ids named anywhere in the JSON files directly under each root and one
// directory below (lock and reclaim records). A missing root names nothing;
// any other read error throws.
export async function collectReferencedOwnerIds(roots) {
  const ids = new Set();
  for (const root of roots) {
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    for (const entry of entries) {
      const entryPath = path.join(root, entry.name);
      try {
        if (entry.isFile()) await collectFromFile(entryPath, ids);
        else if (entry.isDirectory()) {
          for (const inner of await readdir(entryPath, { withFileTypes: true })) {
            if (inner.isFile()) await collectFromFile(path.join(entryPath, inner.name), ids);
          }
        }
      } catch (error) {
        // An entry removed while being read names nothing.
        if (error?.code !== "ENOENT") throw error;
      }
    }
  }
  return ids;
}

function isCompleteIdentity(record) {
  return Boolean(record && typeof record.brokerId === "string" && Number.isInteger(record.pid) && record.pid > 0 &&
    typeof record.startTime === "string" && record.startTime.trim());
}

// "dead" or "reused" when the broker is provably gone, "live" when its exact
// process is running, "unknown" otherwise (including an exhausted probe budget).
async function ownerState(record, budget, exists, inspectProcess) {
  try {
    exists(record.pid);
  } catch (error) {
    if (error?.code === "ESRCH") return "dead";
    if (error?.code !== "EPERM") return "unknown";
  }
  if (budget.probes >= budget.maxProbes) return "unknown";
  budget.probes += 1;
  let probe;
  try {
    probe = await inspectProcess(record.pid);
  } catch {
    return "unknown";
  }
  if (probe?.status === "missing") return "dead";
  if (probe?.status !== "alive" || typeof probe.startTime !== "string" || !probe.startTime.trim()) return "unknown";
  const comparison = compareProcessStartTimes(record.startTime, probe.startTime);
  return comparison === "different" ? "reused" : comparison === "matching" ? "live" : "unknown";
}

export async function pruneOwnerRecords({
  ownersRoot,
  referenceRoots = [],
  selfBrokerId = null,
  inspectProcess = inspectProcessIdentity,
  exists = (pid) => process.kill(pid, 0),
  nowMs = Date.now(),
  retentionMs = OWNER_RETENTION_MS,
  maxRemovals = OWNER_PRUNE_MAX_REMOVALS,
  maxProbes = OWNER_PRUNE_MAX_PROBES,
  dryRun = false,
  currentSlot = null,
} = {}) {
  const summary = {
    scanned: 0,
    removed: 0,
    removedBytes: 0,
    reasons: { released: 0, dead: 0, reused: 0, unreadable: 0, temporary: 0 },
    kept: { self: 0, referenced: 0, recent: 0, live: 0, unknown: 0, other: 0, changed: 0 },
    probes: 0,
    staleClaimsRemoved: 0,
    stopped: null,
    dryRun,
  };
  let referenced;
  try {
    referenced = await collectReferencedOwnerIds(referenceRoots);
  } catch {
    summary.stopped = "references_unreadable";
    return summary;
  }
  let entries;
  try {
    entries = await readdir(ownersRoot, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return summary;
    summary.stopped = "owners_unreadable";
    return summary;
  }
  const budget = { probes: 0, maxProbes };
  for (const entry of entries) {
    if (summary.removed >= maxRemovals) {
      summary.stopped = "max_removals";
      break;
    }
    if (entry.name.startsWith(OWNER_PRUNE_SLOT_PREFIX)) {
      // Only claims of strictly earlier slots are spent. This prune's own claim
      // stays, and so does a later one: a prune that claimed slot N just before
      // the hour turned may still be running when another broker claims N+1,
      // and removing N+1 would let a third broker claim it again.
      const claimed = SLOT_CLAIM_NAME.exec(entry.name);
      if (!dryRun && Number.isSafeInteger(currentSlot) && claimed && entry.isFile() &&
          Number(claimed[1]) < currentSlot) {
        await unlink(path.join(ownersRoot, entry.name)).then(() => { summary.staleClaimsRemoved += 1; }, () => undefined);
      }
      continue;
    }
    summary.scanned += 1;
    const recordMatch = RECORD_NAME.exec(entry.name);
    const temporaryMatch = recordMatch ? null : TEMPORARY_NAME.exec(entry.name);
    if (!entry.isFile() || (!recordMatch && !temporaryMatch)) {
      summary.kept.other += 1;
      continue;
    }
    const brokerId = (recordMatch ?? temporaryMatch)[1];
    if (recordMatch && brokerId === selfBrokerId) {
      summary.kept.self += 1;
      continue;
    }
    if (recordMatch && referenced.has(brokerId)) {
      summary.kept.referenced += 1;
      continue;
    }
    const entryPath = path.join(ownersRoot, entry.name);
    let info;
    try {
      info = await lstat(entryPath);
    } catch {
      summary.kept.changed += 1;
      continue;
    }
    if (nowMs - info.mtimeMs < retentionMs) {
      summary.kept.recent += 1;
      continue;
    }
    let reason;
    if (temporaryMatch) reason = "temporary";
    else {
      let record = null;
      try {
        record = JSON.parse(await readFile(entryPath, "utf8"));
      } catch {
        record = null;
      }
      if (record?.released === true) reason = "released";
      else if (!isCompleteIdentity(record) || record.brokerId !== brokerId) reason = "unreadable";
      else {
        const state = await ownerState(record, budget, exists, inspectProcess);
        if (state === "dead" || state === "reused") reason = state;
        else {
          summary.kept[state === "live" ? "live" : "unknown"] += 1;
          continue;
        }
      }
    }
    if (!dryRun) {
      // Skip anything rewritten since it was judged.
      try {
        const current = await lstat(entryPath);
        if (!current.isFile() || current.mtimeMs !== info.mtimeMs || current.size !== info.size) {
          summary.kept.changed += 1;
          continue;
        }
        await unlink(entryPath);
      } catch (error) {
        if (error?.code !== "ENOENT") {
          summary.kept.changed += 1;
          continue;
        }
      }
    }
    summary.removed += 1;
    summary.removedBytes += info.size;
    summary.reasons[reason] += 1;
  }
  summary.probes = budget.probes;
  return summary;
}

// At most one prune per owners directory per interval slot, however many
// brokers of the lane start at once: the first to create the slot's claim file
// with O_CREAT|O_EXCL prunes, and every other caller in that slot (in this
// process or another) gets { skipped: "claimed" }. A crashed prune leaves its
// claim and the lane prunes again in the next slot. No mkdir: a removed state
// root stays removed.
export async function pruneOwnerRecordsIfDue({ intervalMs = OWNER_PRUNE_INTERVAL_MS, ...options } = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const slot = Math.floor(nowMs / intervalMs);
  const claimName = `${OWNER_PRUNE_SLOT_PREFIX}${slot}`;
  let handle;
  try {
    handle = await open(path.join(options.ownersRoot, claimName), "wx", 0o600);
  } catch (error) {
    return { skipped: error?.code === "EEXIST" ? "claimed" : "claim_unwritable", slot };
  }
  try {
    await handle.writeFile(`${JSON.stringify({ pid: process.pid, at: new Date(nowMs).toISOString() })}\n`, { encoding: "utf8" });
  } catch {
    // The claim is its existence; its content is informational.
  } finally {
    await handle.close().catch(() => undefined);
  }
  return { ...(await pruneOwnerRecords({ ...options, nowMs, currentSlot: slot })), slot };
}
