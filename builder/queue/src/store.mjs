// The builder queue's state (golive-005, golive-006), in the Durable Object's
// SQLite storage:
// - deliveries: every GitHub delivery id seen, so a redelivery is a duplicate
// - items: one per issue or PR, holding the instructions for its next round
//   and the lease of the host running it
// Each method runs whole inside one storage transaction, and the Durable
// Object handles one request at a time, so a claim can never hand the same
// item to two hosts. Modeled on a fenced review rail queue (fenced
// leases, caps) and upstream RepositoryDO patterns (record before
// acknowledging, parking, pruning).
//
// An item's states:
// - waiting: claimable once `available_at` has passed
// - running: leased to a host for a round
// - parking: its leases kept failing; a host may claim it to post the one note
// - noticing: leased to a host posting that note
// - parked: needs a maintainer; a new instruction starts it over
// - done: finished, stopped, or dropped; pruned after DONE_RETENTION_MS
// A parked item untouched for PARKED_RETENTION_MS is pruned too.
//
// `instructions` is the item's list of label and comment instructions, and
// `taken` how many of them the current (or last) run lease was given; the
// rest arrived since and start the next round. A note's lease leaves `taken`
// alone, so instructions that arrived during the last failed run still get
// their round.
import { redactText, safeMessage } from "../../../acp-runtime/redaction.mjs";

export const ITEM_STATES = Object.freeze(["waiting", "running", "parking", "noticing", "parked", "done"]);
export const OUTCOMES = Object.freeze(["succeeded", "failed", "skipped", "cancelled"]);
export const MAX_INSTRUCTIONS = 20;
export const MAX_ERROR_CHARS = 500;
export const MAX_RETRY_AFTER_MS = 60 * 60_000;
export const PRUNE_EVERY_MS = 60 * 60_000;
// Ignored deliveries only need to outlast GitHub's redelivery of the same id.
export const IGNORED_DELIVERY_RETENTION_MS = 24 * 60 * 60_000;
export const DELIVERY_RETENTION_MS = 30 * 24 * 60 * 60_000;
export const DONE_RETENTION_MS = 30 * 24 * 60 * 60_000;
export const PARKED_RETENTION_MS = 90 * 24 * 60 * 60_000;
const LIST_LIMIT = 50;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS deliveries (
    delivery_id TEXT PRIMARY KEY,
    event TEXT NOT NULL,
    action TEXT NOT NULL,
    item_key TEXT,
    result TEXT NOT NULL,
    reason TEXT,
    received_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS deliveries_age_idx ON deliveries (received_at)`,
  `CREATE TABLE IF NOT EXISTS items (
    item_key TEXT PRIMARY KEY,
    repository TEXT NOT NULL,
    number INTEGER NOT NULL,
    is_pull INTEGER NOT NULL,
    state TEXT NOT NULL,
    instructions TEXT NOT NULL DEFAULT '[]',
    taken INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    queued_at INTEGER NOT NULL,
    available_at INTEGER NOT NULL DEFAULT 0,
    host_id TEXT,
    lease_token TEXT,
    generation INTEGER NOT NULL DEFAULT 0,
    leased_at INTEGER,
    lease_expires_at INTEGER,
    lease_deadline_at INTEGER,
    cancel_requested INTEGER NOT NULL DEFAULT 0,
    ended_generation INTEGER,
    ended_how TEXT,
    lease_kind TEXT,
    outcome TEXT,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS items_state_idx ON items (state, available_at, queued_at)`,
  `CREATE INDEX IF NOT EXISTS items_repository_idx ON items (repository, state)`,
];

const ITEM_COLUMNS = new Set([
  "state", "instructions", "taken", "attempts", "last_error", "queued_at", "available_at", "host_id", "lease_token",
  "generation", "leased_at", "lease_expires_at", "lease_deadline_at", "cancel_requested", "ended_generation",
  "ended_how", "lease_kind", "outcome",
]);

export const itemKeyOf = (target) => `${target.repository}#${target.number}`;
// A host's error text, redacted (URL credentials, keys and tokens) before it
// is clipped: it shows in stats and in the parking note.
const errorText = (error) => (typeof error === "string" && error.trim() ? safeMessage(redactText(error), MAX_ERROR_CHARS) : null);
const parseList = (text) => {
  try {
    const list = JSON.parse(text);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
};

const LOST = Object.freeze({ ok: false, reason: "lease_lost" });

export class QueueStore {
  constructor(storage, config, { newToken = () => crypto.randomUUID(), now = Date.now() } = {}) {
    this.storage = storage;
    this.config = config;
    this.owners = new Set(config.owners);
    this.newToken = newToken;
    this.storage.transactionSync(() => {
      for (const statement of SCHEMA) this.#sql(statement);
      if (!this.owners.size) return;
      if (config.appSlug) this.#settleIdentity(config.appSlug, now);
      // A reduced registry must also fence work admitted before redeploy.
      for (const row of this.#sql("SELECT item_key, repository FROM items WHERE state != 'done'")) {
        if (!this.#admits(row.repository)) {
          this.#update(row.item_key, { state: "done", outcome: "stopped", lease_token: null, instructions: "[]", taken: 0 }, now);
        }
      }
    });
  }

  // Work is bound to the App that admitted it. When the Worker starts acting
  // for another App, nothing the old App's label
  // or handle queued may run under the new one: the old label can no longer
  // be removed to stop it, since the relay reads only the new slug. So, in
  // the same transaction that records the new slug, every open item is
  // dropped and its lease token cleared: a host still holding an old fence
  // gets lease_lost from heartbeat, complete and release, so it cannot report
  // a result, or label and record a PR under the new App, even from restart
  // reconciliation, which completes without a heartbeat. A store that never
  // recorded a slug requires explicit attribution to preserve old work.
  #settleIdentity(slug, now) {
    const recorded = this.#sql("SELECT value FROM meta WHERE key = 'app_slug'")[0]?.value;
    // Any item, finished ones included: a finished item keeps its fence.
    const hasItems = this.#sql("SELECT COUNT(*) AS n FROM items")[0].n > 0;
    const previous = recorded ?? (hasItems ? this.config.legacyAppSlug : slug);
    if (previous !== slug) {
      const note = `dropped: queued for the ${previous} App before this queue switched to ${slug}`;
      for (const row of this.#sql("SELECT item_key FROM items WHERE state != 'done'")) {
        this.#update(row.item_key, { state: "done", outcome: "stopped", lease_token: null, instructions: "[]", taken: 0, last_error: note }, now);
      }
      // Finished items keep their token so a host can repeat a lost complete;
      // none of those repeats may land after the switch either.
      this.#sql("UPDATE items SET lease_token = NULL WHERE lease_token IS NOT NULL");
    }
    if (recorded !== slug) {
      this.#sql("INSERT INTO meta (key, value) VALUES ('app_slug', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", slug);
    }
  }

  #admits(repository) {
    const [owner, repo, extra] = String(repository ?? "").split("/");
    return !!repo && extra === undefined && this.owners.has(owner);
  }

  // A GitHub delivery the relay has verified and read (src/github.mjs). It is
  // recorded in the same transaction that applies it, so the relay answers
  // 200 only once both are stored; a redelivery of the same id changes
  // nothing.
  deliver({ deliveryId, event, action, target, instruction, reason }, now = Date.now()) {
    if (!this.owners.size || (target && !this.#admits(target.repository))) {
      return { duplicate: false, result: "ignored", reason: "owner refused", itemKey: null };
    }
    return this.#tx(now, () => {
      const seen = this.#sql("SELECT item_key, result, reason FROM deliveries WHERE delivery_id = ?", deliveryId)[0];
      if (seen) return { duplicate: true, result: seen.result, reason: seen.reason, itemKey: seen.item_key };
      let applied = { result: "ignored", reason: reason ?? "not an instruction" };
      const itemKey = target && instruction ? itemKeyOf(target) : null;
      if (itemKey) applied = this.#apply(itemKey, target, instruction, now);
      this.#sql(
        "INSERT INTO deliveries (delivery_id, event, action, item_key, result, reason, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        deliveryId, event, action ?? "", itemKey, applied.result, applied.reason, now,
      );
      return { duplicate: false, ...applied, itemKey };
    });
  }

  // The oldest claimable item for this host. A parked item's note comes
  // first and counts against no cap; a round needs room under both the
  // global cap and its repository's cap, and a capped repository is skipped
  // rather than holding up the others.
  claim(hostId, now = Date.now()) {
    if (!this.owners.size) return { claimed: false, reason: "not_configured" };
    return this.#tx(now, () => {
      const notice = this.#sql(
        "SELECT item_key FROM items WHERE state = 'parking' AND available_at <= ? ORDER BY queued_at, item_key LIMIT 1",
        now,
      )[0];
      if (notice) return { claimed: true, job: this.#lease(notice.item_key, "parking", "noticing", hostId, now) };
      const running = this.#sql("SELECT COUNT(*) AS n FROM items WHERE state = 'running'")[0].n;
      if (running < this.config.maxRunning) {
        const next = this.#sql(
          `SELECT c.item_key FROM items AS c
           WHERE c.state = 'waiting' AND c.available_at <= ?
           AND (SELECT COUNT(*) FROM items AS r WHERE r.state = 'running' AND r.repository = c.repository) < ?
           ORDER BY c.queued_at, c.item_key LIMIT 1`,
          now, this.config.maxRunningPerRepo,
        )[0];
        if (next) return { claimed: true, job: this.#lease(next.item_key, "waiting", "running", hostId, now) };
      }
      const ready = this.#sql("SELECT COUNT(*) AS n FROM items WHERE state = 'waiting' AND available_at <= ?", now)[0].n;
      return { claimed: false, reason: ready > 0 ? "at_capacity" : "empty" };
    });
  }

  // Renews a live lease by leaseMs, never past its deadline, and tells the
  // host whether the item's label was removed meanwhile.
  heartbeat(hostId, itemKey, fence, now = Date.now()) {
    return this.#tx(now, () => {
      const row = this.#fenced(itemKey, hostId, fence);
      if (!row || !["running", "noticing"].includes(row.state)) return LOST;
      const leaseExpiresAt = Math.min(now + this.config.leaseMs, row.lease_deadline_at);
      this.#update(itemKey, { lease_expires_at: leaseExpiresAt }, now);
      return { ok: true, leaseExpiresAt, leaseRemainingMs: leaseExpiresAt - now, cancel: row.cancel_requested === 1 };
    });
  }

  // The host's result for its lease. Accepted after the lease expired too,
  // as long as no other lease has been given out since (golive-006: a
  // restarted host reports what it finished). Instructions that arrived
  // during the round start the next one; agent failures are never retried.
  complete(hostId, itemKey, fence, { outcome, error } = {}, now = Date.now()) {
    return this.#tx(now, () => {
      const row = this.#fenced(itemKey, hostId, fence);
      if (!row) return LOST;
      if (row.ended_generation === row.generation) {
        return row.ended_how === "complete" ? { ok: true, duplicate: true, state: row.state } : LOST;
      }
      const ended = { ended_generation: row.generation, ended_how: "complete", outcome, last_error: errorText(error) };
      const remaining = parseList(row.instructions).slice(row.taken);
      let state = row.state;
      if (row.state === "done") {
        // Stopped while its host was gone; the result changes nothing.
        ended.outcome = row.outcome;
      } else if (remaining.length) {
        state = "waiting";
        Object.assign(ended, this.#freshRound(remaining, now));
      } else if (row.lease_kind === "notice") {
        state = row.cancel_requested ? "done" : "parked";
        if (row.cancel_requested) ended.outcome = "stopped";
        // A parked item keeps the failure that parked it, for stats and a maintainer.
        ended.last_error ??= row.last_error;
      } else {
        state = "done";
      }
      this.#update(itemKey, { ...ended, state }, now);
      return { ok: true, state };
    });
  }

  // The host gives its lease back without a result. A failed release (the
  // host could not run the job) counts like an expired lease; a plain one
  // makes the item claimable again after retryAfterMs, with no try counted.
  release(hostId, itemKey, fence, { failed = false, error, retryAfterMs = 0 } = {}, now = Date.now()) {
    return this.#tx(now, () => {
      const row = this.#fenced(itemKey, hostId, fence);
      if (!row) return LOST;
      if (row.ended_generation === row.generation) {
        return row.ended_how === "release" ? { ok: true, duplicate: true, state: row.state } : LOST;
      }
      if (!["running", "noticing"].includes(row.state)) return LOST;
      const ended = { ended_generation: row.generation, ended_how: "release" };
      const delay = Math.min(Math.max(0, Math.trunc(retryAfterMs) || 0), MAX_RETRY_AFTER_MS);
      const fields = row.state === "noticing"
        ? this.#endNote(row, { failed, at: now, delay }, now)
        : this.#endRound(row, { failed, error, at: now, delay }, now);
      this.#update(itemKey, { ...ended, ...fields }, now);
      return { ok: true, state: fields.state };
    });
  }

  // Counts and the items needing attention; no lease tokens.
  stats(now = Date.now()) {
    return this.#tx(now, () => {
      const items = Object.fromEntries(ITEM_STATES.map((state) => [state, 0]));
      for (const row of this.#sql("SELECT state, COUNT(*) AS n FROM items GROUP BY state")) items[row.state] = row.n;
      const running = this.#sql(
        `SELECT item_key, host_id, lease_expires_at, cancel_requested FROM items
         WHERE state IN ('running', 'noticing') ORDER BY leased_at LIMIT ${LIST_LIMIT}`,
      ).map((row) => ({ itemKey: row.item_key, hostId: row.host_id, leaseExpiresAt: row.lease_expires_at, cancel: row.cancel_requested === 1 }));
      const parked = this.#sql(
        `SELECT item_key, state, attempts, last_error, updated_at FROM items
         WHERE state IN ('parking', 'noticing', 'parked') ORDER BY updated_at LIMIT ${LIST_LIMIT}`,
      ).map((row) => ({ itemKey: row.item_key, state: row.state, attempts: row.attempts, lastError: row.last_error, since: row.updated_at }));
      const deliveries = this.#sql("SELECT COUNT(*) AS n FROM deliveries")[0].n;
      const { maxRunning, maxRunningPerRepo } = this.config;
      return { items, deliveries, caps: { maxRunning, maxRunningPerRepo }, running, parked };
    });
  }

  // Applies one instruction to its item, creating the item if needed.
  #apply(itemKey, target, instruction, now) {
    const row = this.#get(itemKey);
    if (instruction.type === "stop") {
      if (!row || row.state === "done") return { result: "ignored", reason: "nothing to stop" };
      if (row.state === "running" || row.state === "noticing") {
        // Drop what arrived during the round; the host cancels on its next heartbeat.
        const kept = parseList(row.instructions).slice(0, row.taken);
        this.#update(itemKey, { cancel_requested: 1, instructions: JSON.stringify(kept) }, now);
        return { result: "cancelling", reason: `the ${row.state === "running" ? "running round" : "note"} is cancelled` };
      }
      this.#update(itemKey, { state: "done", outcome: "stopped", lease_token: null }, now);
      return { result: "stopped", reason: `a ${row.state} item was dropped` };
    }
    if (!row) {
      this.#sql(
        `INSERT INTO items (item_key, repository, number, is_pull, state, instructions, queued_at, updated_at)
         VALUES (?, ?, ?, ?, 'waiting', ?, ?, ?)`,
        itemKey, target.repository, target.number, target.isPull ? 1 : 0, JSON.stringify([instruction]), now, now,
      );
      return { result: "queued", reason: "new item" };
    }
    if (["waiting", "running", "noticing"].includes(row.state)) {
      const list = parseList(row.instructions);
      list.push(instruction);
      const dropped = Math.max(0, list.length - MAX_INSTRUCTIONS);
      this.#update(itemKey, { instructions: JSON.stringify(list.slice(dropped)), taken: Math.max(0, row.taken - dropped) }, now);
      return row.state === "waiting"
        ? { result: "merged", reason: "added to the waiting round" }
        : { result: "next_round", reason: `kept for the round after the ${row.state === "running" ? "running one" : "note"}` };
    }
    // parking, parked or done: a new round, and an old lease can no longer
    // report into it. A parked item keeps what arrived after its last run.
    const pending = row.state === "done" ? [] : parseList(row.instructions).slice(row.taken);
    this.#update(itemKey, { ...this.#freshRound([...pending, instruction], now), lease_token: null }, now);
    return { result: "queued", reason: `a ${row.state} item starts over` };
  }

  // A new round with the newest MAX_INSTRUCTIONS of these instructions.
  #freshRound(instructions, now) {
    return {
      state: "waiting", instructions: JSON.stringify(instructions.slice(-MAX_INSTRUCTIONS)), taken: 0, attempts: 0, last_error: null,
      queued_at: now, available_at: 0, cancel_requested: 0,
    };
  }

  // Where a round goes when its lease ends without a result (expired, or
  // released). A dead host's job is tried again after each retry delay, then
  // parked; a stopped item is done unless something arrived after the stop.
  #endRound(row, { failed, error, at, delay = 0 }, now) {
    const remaining = parseList(row.instructions).slice(row.taken);
    if (row.cancel_requested) {
      return remaining.length ? this.#freshRound(remaining, now) : { state: "done", outcome: "stopped" };
    }
    if (!failed) return { state: "waiting", available_at: at + delay };
    const attempts = row.attempts + 1;
    const lastError = errorText(error) ?? "the lease ended without a result";
    const delays = this.config.retryDelaysMs;
    if (attempts <= delays.length) return { state: "waiting", attempts, last_error: lastError, available_at: at + delays[attempts - 1] };
    return { state: "parking", attempts, last_error: lastError, available_at: 0 };
  }

  // Where a parked item goes when its note's lease ends without a result:
  // back to parking for another try at the note, unless it was stopped or a
  // new instruction arrived meanwhile.
  #endNote(row, { failed, at, delay = 0 }, now) {
    const remaining = parseList(row.instructions).slice(row.taken);
    if (remaining.length) return { ...this.#freshRound(remaining, now), lease_token: null };
    if (row.cancel_requested) return { state: "done", outcome: "stopped" };
    return { state: "parking", available_at: at + (failed ? this.#lastDelay() : delay) };
  }

  #lastDelay() {
    const delays = this.config.retryDelaysMs;
    return delays.length ? delays[delays.length - 1] : this.config.leaseMs;
  }

  #lease(itemKey, from, to, hostId, now) {
    const row = this.#get(itemKey);
    const deadline = now + this.config.maxLeaseMs;
    const leased = this.#sql(
      `UPDATE items SET state = ?, host_id = ?, lease_token = ?, generation = generation + 1, leased_at = ?,
       lease_expires_at = ?, lease_deadline_at = ?, taken = ?, cancel_requested = 0, ended_generation = NULL,
       ended_how = NULL, lease_kind = ?, updated_at = ?
       WHERE item_key = ? AND state = ? RETURNING *`,
      to, hostId, this.newToken(), now, Math.min(now + this.config.leaseMs, deadline), deadline,
      to === "noticing" ? row.taken : parseList(row.instructions).length, to === "noticing" ? "notice" : "run", now, itemKey, from,
    )[0];
    return {
      kind: leased.lease_kind,
      itemKey,
      repository: leased.repository,
      number: leased.number,
      isPull: leased.is_pull === 1,
      instructions: parseList(leased.instructions),
      attempts: leased.attempts,
      lastError: leased.last_error,
      fence: { token: leased.lease_token, generation: leased.generation },
      leaseExpiresAt: leased.lease_expires_at,
      leaseRemainingMs: leased.lease_expires_at - now,
      leaseDeadlineAt: leased.lease_deadline_at,
    };
  }

  // The item, if this host holds (or last held) exactly this lease.
  #fenced(itemKey, hostId, fence) {
    const row = this.#get(itemKey);
    if (!row || !this.#admits(row.repository) || row.lease_token === null || row.host_id !== hostId) return null;
    return row.lease_token === fence.token && row.generation === fence.generation ? row : null;
  }

  // Runs before every request: expired leases end, and old rows go.
  #housekeep(now) {
    for (const row of this.#sql("SELECT * FROM items WHERE state IN ('running', 'noticing') AND lease_expires_at <= ?", now)) {
      const fields = row.state === "noticing"
        ? this.#endNote(row, { failed: true, at: row.lease_expires_at }, now)
        : this.#endRound(row, { failed: true, error: "lease expired: the host stopped reporting", at: row.lease_expires_at }, now);
      this.#update(row.item_key, fields, now);
    }
    const last = Number(this.#sql("SELECT value FROM meta WHERE key = 'last_prune'")[0]?.value ?? 0);
    if (now - last < PRUNE_EVERY_MS) return;
    this.#sql("DELETE FROM deliveries WHERE result = 'ignored' AND received_at < ?", now - IGNORED_DELIVERY_RETENTION_MS);
    this.#sql("DELETE FROM deliveries WHERE received_at < ?", now - DELIVERY_RETENTION_MS);
    this.#sql("DELETE FROM items WHERE state = 'done' AND updated_at < ?", now - DONE_RETENTION_MS);
    this.#sql("DELETE FROM items WHERE state = 'parked' AND updated_at < ?", now - PARKED_RETENTION_MS);
    this.#sql("INSERT INTO meta (key, value) VALUES ('last_prune', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", String(now));
  }

  #tx(now, fn) {
    return this.storage.transactionSync(() => {
      this.#housekeep(now);
      return fn();
    });
  }

  #get(itemKey) {
    return this.#sql("SELECT * FROM items WHERE item_key = ?", itemKey)[0];
  }

  #update(itemKey, fields, now) {
    const columns = Object.keys(fields);
    for (const column of columns) if (!ITEM_COLUMNS.has(column)) throw new Error(`unknown item column ${column}`);
    const assignments = [...columns.map((column) => `${column} = ?`), "updated_at = ?"].join(", ");
    this.#sql(`UPDATE items SET ${assignments} WHERE item_key = ?`, ...columns.map((column) => fields[column]), now, itemKey);
  }

  #sql(query, ...bindings) {
    return this.storage.sql.exec(query, ...bindings).toArray();
  }
}
