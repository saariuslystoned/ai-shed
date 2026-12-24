import { randomBytes } from "node:crypto";
import { appendFile, readdir } from "node:fs/promises";
import path from "node:path";
import { configuredEnv } from "../acp-runtime/owner-config.mjs";
import { OWNER_PATTERN, SLUG_PATTERN } from "../acp-runtime/config-schema.mjs";
import { CALLER_LABEL_PATTERN } from "../acp-runtime/access-auth.mjs";
import { redactSensitive, safeMessage } from "../acp-runtime/redaction.mjs";
import { HEAD_BRANCH_PREFIXES, SHED_HARNESSES, TERMINAL_TASK_STATUSES } from "../acp-runtime/shed/tasks.mjs";
import {
  clawSweeperFindings,
  contextComments,
  DEFAULT_CLAWSWEEPER_LOGINS,
  hasLabel,
  LOGIN_PATTERN,
  MAX_INSTRUCTION_CHARS,
  WRITE_PERMISSIONS,
} from "./events.mjs";
import { BuilderError, createGitHubAppClient } from "./github-app.mjs";
import {
   createQueueClient,
  HEARTBEAT_EVERY_MS,
  MIN_HEARTBEAT_GAP_MS,
  QUEUE_URL_ENV,
  resolveQueueClientConfig,
} from "./queue/claim-client.mjs";
import { applyLegacyEventToJobs, BuilderStore } from "./store.mjs";
import * as text from "./text.mjs";

// The GitHub issue builder:
// claims jobs under fenced leases from the Cloudflare builder queue, checks
// write access and live issue/PR state on GitHub, and runs rounds on the
// shared shed runner through its run options only. Everything here runs in
// the shed process; the runner and host stay generic.
export const BUILDER_CALLER_LABEL_ENV = "SAARIUS_BUILDER_CALLER_LABEL";
export const DEFAULT_BUILDER_CALLER_LABEL = "builder-worker";
export const BUILDER_HARNESS_ENV = "SAARIUS_BUILDER_HARNESS";
export const DEFAULT_BUILDER_HARNESS = "antigravity";
export const BUILDER_MODEL_ENV = "SAARIUS_BUILDER_MODEL";
export const BUILDER_CLAWSWEEPER_LOGINS_ENV = "SAARIUS_BUILDER_CLAWSWEEPER_LOGINS";
export const BUILD_BRANCH_PREFIX = "builder/";
export const TICK_MS = 60_000;
export const MAX_POST_ATTEMPTS = 60;
// Restarts of a repair whose PR moved as it started; then it stops.
export const MAX_HEAD_MOVES = 2;
// Retry delays for unfenced legacy version-1 jobs migrated at cutover.
export const LEGACY_RECOVERY_DELAYS_MS = Object.freeze([2 * 60_000, 15 * 60_000]);
// At shutdown, how long close() waits for background work to settle.
export const CLOSE_WAIT_MS = 20_000;
// Status comments posted per step of the background chain; the rest are
// queued behind work already waiting.
export const STATUS_BATCH = 5;
const PR_URL_NUMBER_PATTERN = /\/pull\/(\d+)(?:$|[/?#])/;
const BOT_PR_COMMENT_PATTERN = /(?:(?:Opened|in draft PR)\s+|\()https?:\/\/[^\s/()]+\/([^\s/()]+\/[^\s/()]+)\/pull\/(\d+)/;

export function resolveBuilderConfig(env = process.env) {
  return builderOptions(configuredEnv(env));
}

function builderOptions(env) {
  const invalid = (message) => new BuilderError("BUILDER_CONFIG_INVALID", message);
  const callerLabel = env[BUILDER_CALLER_LABEL_ENV]?.trim() || DEFAULT_BUILDER_CALLER_LABEL;
  if (!CALLER_LABEL_PATTERN.test(callerLabel)) throw invalid(`${BUILDER_CALLER_LABEL_ENV} must be an Access caller label`);
  const harness = env[BUILDER_HARNESS_ENV]?.trim().toLowerCase() || DEFAULT_BUILDER_HARNESS;
  if (!SHED_HARNESSES.includes(harness)) throw invalid(`${BUILDER_HARNESS_ENV} must be one of: ${SHED_HARNESSES.join(", ")}`);
  const model = env[BUILDER_MODEL_ENV]?.trim() || undefined;
  if (model !== undefined && (model.length > 120 || /\s/.test(model))) throw invalid(`${BUILDER_MODEL_ENV} must be a model id`);
  const rawLogins = env[BUILDER_CLAWSWEEPER_LOGINS_ENV]?.trim();
  const clawSweeperLogins = rawLogins ? rawLogins.split(",").map((l) => l.trim()).filter(Boolean) : [...DEFAULT_CLAWSWEEPER_LOGINS];
  if ((rawLogins && !clawSweeperLogins.length) || !clawSweeperLogins.every((l) => LOGIN_PATTERN.test(l))) {
    throw invalid(`${BUILDER_CLAWSWEEPER_LOGINS_ENV} must be a comma-separated list of GitHub logins`);
  }
  return { callerLabel, harness, ...(model ? { model } : {}), clawSweeperLogins };
}

const errorFields = (error) => ({ code: error?.code ?? "ERROR", message: safeMessage(error?.message ?? "", 300) });
const errorSummary = (error) => (error?.code ? `${error.code}: ${error.message ?? ""}` : String(error?.message ?? "error"));
// A GitHub outage or rate limit: worth waiting for, and shared by every job.
const isOutage = (error) => ["GITHUB_API_UNAVAILABLE", "GITHUB_RATE_LIMITED"].includes(error?.code) || error?.details?.status >= 500;
const isKeyOrTokenFailure = (error) => ["GITHUB_APP_KEY_UNAVAILABLE", "GITHUB_TOKEN_MINT_FAILED"].includes(error?.code);
const where = (it) => (it?.owner && it?.repo ? { repo: `${it.owner}/${it.repo}`, number: it.number } : it?.repository ? { repo: it.repository, number: it.number } : {});
const itemKey = (job) => job.itemKey ?? `${job.owner}/${job.repo}#${job.number}`.toLowerCase();

export function taskOutcome(task, job) {
  if (job.stoppedByLabel || job.takenOverBy || task.status === "cancelled") return { outcome: "cancelled" };
  if (["pr_opened", "pushed", "no_changes"].includes(task.status)) return { outcome: "succeeded" };
  // Finished without reporting is never a success.
  if (task.status === "completed_unreported") return { outcome: "failed", error: "COMPLETED_UNREPORTED: the agent finished without reporting" };
  const err = task.error ?? (task.reason ? { code: task.reason, message: task.message } : null);
  return { outcome: "failed", error: err ? errorSummary(err) : "task failed" };
}

export class Builder {
  constructor({ runner, env = process.env, github, queue, now = () => new Date(), log, tickMs = TICK_MS, heartbeatMs } = {}) {
    if (!runner?.stateDir) throw new BuilderError("BUILDER_CONFIG_INVALID", "the builder needs the shed runner");
    env = configuredEnv(env);
    // Both the registry and the runner must admit the owner. A queue URL or
    // an installed App alone is never authority to act for a repository.
    const raw = env.SAARIUS_BUILDER_REPO_OWNERS ?? env.SAARIUS_ACP_REMOTE_REPO_OWNERS ?? "";
    const owners = raw.toLowerCase().split(/[\s,]+/).filter(Boolean);
    this.owners = new Set(owners.filter(owner => runner.owners?.has(owner)));
    this.appSlug = env.SAARIUS_BUILDER_APP_SLUG;
    this.legacyAppSlug = env.SAARIUS_BUILDER_LEGACY_APP_SLUG;
    if (!this.owners.size || !owners.every(owner => OWNER_PATTERN.test(owner)) ||
        [this.appSlug, this.legacyAppSlug].some(slug => slug !== undefined && !SLUG_PATTERN.test(slug))) {
      throw new BuilderError("BUILDER_CONFIG_INVALID", "Builder requires an admitted tenant registry and valid App settings");
    }
    Object.assign(this, builderOptions(env));
    this.runner = runner;
    this.github = github ?? createGitHubAppClient({ env });
    this.now = now;
    if (queue) {
      this.queue = queue;
    } else {
      const queueConfig = resolveQueueClientConfig(env);
      if (!queueConfig) throw new BuilderError("BUILDER_CONFIG_INVALID", `set ${QUEUE_URL_ENV} to enable the builder`);
      this.queue = createQueueClient({ ...queueConfig, secret: queueConfig.secret, now: () => this.now().getTime() });
    }
    this.tickMs = tickMs;
    this.heartbeatMs = heartbeatMs;
    this.dir = path.join(runner.stateDir, "builder");
    this.store = new BuilderStore({ dir: this.dir, owners: this.owners, legacyAppSlug: this.legacyAppSlug });
    this.log = log ?? ((record) => appendFile(path.join(this.dir, "builder.jsonl"), `${JSON.stringify(record)}\n`, { mode: 0o600 }));
    this.leases = new Map();
    this.prWatches = new Map();
    this.waitingComments = new Map();
    this.defaultBranches = new Map();
    this.chain = Promise.resolve();
    this.pending = 0;
    this.identity = null;
    this.identityLoad = null;
    this.reconciled = false;
    this.timer = null;
    this.tickQueued = false;
    this.pumpQueued = false;
  }

  // Loads the saved state and returns at once; restart reconciliation
  // (golive-006) and the periodic tick run in the background.
  async init() {
    const { setAside, migratedFromV1 } = await this.store.load();
    if (setAside) await this.note("state_unreadable", { setAside: path.basename(setAside) });
    if (migratedFromV1) await this.note("state_migrated", { fromVersion: 1, toVersion: 2, jobs: this.store.state.jobs.length });
    void this.enqueue(() => this.reconcile());
    // One tick at a time: none is queued while another waits behind long work.
    this.timer = setInterval(() => {
      if (this.tickQueued) return;
      this.tickQueued = true;
      void this.enqueue(() => {
        this.tickQueued = false;
        return this.tick();
      });
    }, this.tickMs);
    this.timer.unref?.();
    return this;
  }

  // Shutdown: no task starts from now on, active lease heartbeats stop, and
  // background work settles, waiting at most waitMs.
  async close({ waitMs = CLOSE_WAIT_MS } = {}) {
    this.closing = true;
    clearInterval(this.timer);
    this.timer = null;
    for (const hold of this.leases.values()) await hold.stop().catch(() => {});
    this.leases.clear();
    for (const watch of this.prWatches.values()) await watch.stop().catch(() => {});
    this.prWatches.clear();
    let timer;
    await Promise.race([this.settled(), new Promise((resolve) => { timer = setTimeout(resolve, waitMs); timer.unref?.(); })]);
    clearTimeout(timer);
  }

  // Background work runs one step at a time, so job state changes never race.
  enqueue(fn) {
    this.pending += 1;
    const run = this.chain
      .then(fn)
      .catch((error) => this.note("builder_error", errorFields(error)))
      .finally(() => { this.pending -= 1; });
    this.chain = run;
    return run;
  }

  // Resolves once no background work is queued.
  async settled() {
    while (this.pending > 0) await this.chain;
  }

  async note(event, fields = {}) {
    try {
      await this.log({ at: this.now().toISOString(), event, ...fields });
    } catch {
      // A failing log line never changes what the builder does.
    }
  }

  async loadIdentity() {
    if (this.identity) return this.identity;
    this.identityLoad ??= this.github.appIdentity().then(
      ({ slug, botLogin }) => {
        if (!slug || (this.appSlug && slug !== this.appSlug)) {
          this.identityLoad = null;
          throw new BuilderError("BUILDER_CONFIG_INVALID", "Unexpected GitHub App identity");
        }
        return (this.identity = { slug, botLogin: botLogin ?? `${slug}[bot]` });
      },
      (error) => {
        this.identityLoad = null;
        throw error;
      },
    );
    return this.identityLoad;
  }

  async stopLease(jobId) {
    await this.stopTargetPrWatch(jobId);
    const hold = this.leases.get(jobId);
    this.leases.delete(jobId);
    if (hold) await hold.stop().catch(() => {});
  }

  async stopTargetPrWatch(jobId) {
    const watch = this.prWatches.get(jobId);
    this.prWatches.delete(jobId);
    if (watch) await watch.stop().catch(() => {});
  }

  async replyOn(owner, repo, number, body) {
    await this.github.createComment(owner, repo, number, redactSensitive(body));
  }

  // Claims jobs from the builder queue while the shed has room. Unfenced
  // legacy version-1 jobs migrated at cutover drain first. A parked item's
  // notice is posted at once and takes no runner slot; a run job is claimed
  // one per step so cancel/complete callbacks are never held behind a batch
  // of claims.
  async pump() {
    if (!this.reconciled || this.closing) return;
    if (!(await this.loadIdentity().catch((error) => this.note("identity_unavailable", errorFields(error)).then(() => null)))) return;
    const state = this.runner.shedState?.(this.harness);
    if (state?.status === "busy") return;

    const nowMs = this.now().getTime();
    const legacyWaiting = this.store.state.jobs.find(
      (j) => j.state === "waiting" && (!j.notBefore || Date.parse(j.notBefore) <= nowMs),
    );
    if (legacyWaiting) {
      delete legacyWaiting.notBefore;
      if (await this.resolvePendingLegacyTakeOver(legacyWaiting)) {
        if (!legacyWaiting.taskId && !legacyWaiting.statusCommentId) {
          this.store.state.jobs = this.store.state.jobs.filter((j) => j !== legacyWaiting);
          await this.store.save();
          if (!this.closing && this.runner.shedState?.(this.harness)?.status !== "busy") {
            this.pumpLater();
          }
          return;
        }
        legacyWaiting.stoppedByLabel = true;
      }
      if (legacyWaiting.stoppedByLabel || legacyWaiting.takenOverBy) {
        legacyWaiting.stoppedByLabel = true;
        delete legacyWaiting.takenOverBy;
        const { slug } = this.identity;
        await this.finish(legacyWaiting, {
          outcome: "cancelled",
          result: legacyWaiting.statusCommentId || legacyWaiting.taskId ? text.stoppedByLabelText(slug, legacyWaiting.taskId) : null,
        });
      } else {
        legacyWaiting.state = "starting";
        legacyWaiting.updatedAt = this.now().toISOString();
        await this.store.save();
        if (!legacyWaiting.owner || !legacyWaiting.repo || !this.owners.has(legacyWaiting.owner)) {
          await this.note("ignored", { ...where(legacyWaiting), reason: "repo owner is not on the shed allowlist" });
          await this.completeAndDrop(legacyWaiting, { outcome: "skipped" });
        } else {
          this.leases.set(legacyWaiting.id, this.holdLegacyOwnership(legacyWaiting));
          try {
            await this.startClaimedJob(legacyWaiting);
          } catch (error) {
            await this.handleStartError(legacyWaiting, error);
          }
        }
      }
      if (!this.closing && this.runner.shedState?.(this.harness)?.status !== "busy") {
        this.pumpLater();
      }
      return;
    }

    let claimed;
    try {
      claimed = await this.queue.claim();
    } catch (error) {
      await this.note("claim_failed", errorFields(error));
      return;
    }
    if (!claimed?.claimed || !claimed.job) return;
    if (claimed.job.kind === "notice") {
      await this.handleNotice(claimed.job);
      if (!this.closing) this.pumpLater();
      return;
    }
    await this.handleClaimedRun(claimed.job);
    if (!this.closing && this.runner.shedState?.(this.harness)?.status !== "busy") {
      this.pumpLater();
    }
  }

  pumpLater() {
    if (this.pumpQueued || this.closing) return;
    this.pumpQueued = true;
    void this.enqueue(() => {
      this.pumpQueued = false;
      return this.pump();
    });
  }

  // Posts the one parking note for an item whose leases kept failing
  // (golive-005, golive-006), then completes the notice lease.
  async handleNotice(notice) {
    const [owner, repo, extra] = String(notice.repository ?? "").split("/");
    if (!this.owners.has(owner) || !repo || extra !== undefined) return this.queue.complete(notice, { outcome: "skipped" });
    const hold = this.queue.holdLease(notice, { everyMs: this.heartbeatMs });
    try {
      const { slug } = await this.loadIdentity();
      await this.replyOn(owner, repo, notice.number, text.parkingNoteText(notice, slug));
      await hold.stop();
      await this.queue.complete(notice, { outcome: "succeeded" });
      await this.note("parking_note_posted", { ...where(notice), attempts: notice.attempts, lastError: notice.lastError ?? null });
    } catch (error) {
      await hold.stop();
      await this.note("parking_note_failed", { ...where(notice), ...errorFields(error) });
      if (error?.code === "GITHUB_RATE_LIMITED") {
        const retryAfterMs = Math.max(this.tickMs, (error.details?.retryAt ?? 0) - this.now().getTime());
        await this.queue.release(notice, { failed: false, retryAfterMs }).catch((e) => this.note("queue_release_failed", errorFields(e)));
      } else if (isOutage(error) || isKeyOrTokenFailure(error)) {
        await this.queue.release(notice, { failed: true, error: errorSummary(error) }).catch((e) => this.note("queue_release_failed", errorFields(e)));
      } else {
        await this.queue.complete(notice, { outcome: "skipped", error: errorSummary(error) }).catch((e) => this.note("queue_complete_failed", errorFields(e)));
      }
    }
  }

  async handleClaimedRun(claimed) {
    const [owner, repo, extra] = String(claimed.repository ?? "").split("/");
    const key = String(claimed.itemKey ?? `${owner}/${repo}#${claimed.number}`).toLowerCase();
    const prior = this.waitingComments.get(key);
    const at = this.now();
    const job = {
      id: prior?.id ?? `bjob-${at.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").toLowerCase()}-${randomBytes(3).toString("hex")}`,
      itemKey: key,
      fence: claimed.fence,
      type: claimed.isPull ? "repair" : "build",
      owner: (owner ?? "").toLowerCase(),
      repo: repo ?? "",
      number: claimed.number,
      isPull: Boolean(claimed.isPull),
      ...(typeof claimed.defaultBranch === "string" ? { defaultBranch: claimed.defaultBranch } : {}),
      instructionsList: Array.isArray(claimed.instructions) ? claimed.instructions : [],
      attempts: claimed.attempts ?? 0,
      caller: this.callerLabel,
      // The App this job acts for; reconcile() drops it if the App changes.
      ...(this.identity?.slug ? { appSlug: this.identity.slug } : {}),
      state: "starting",
      ...(prior?.statusCommentId ? { statusCommentId: prior.statusCommentId, statusCommentTried: true } : {}),
      ...(prior?.shown ? { shown: prior.shown } : {}),
      ...(prior?.round !== undefined ? { round: prior.round } : {}),
      createdAt: at.toISOString(),
      updatedAt: at.toISOString(),
    };
    const hold = this.queue.holdLease(claimed, {
      everyMs: this.heartbeatMs,
      onCancel: () => {
        job.stoppedByLabel = true;
        this.interruptInFlightStartup(job);
        void this.enqueue(() => this.onLeaseCancel(job.id));
      },
      onLost: (reason) => {
        job.leaseLost = true;
        job.leaseLostReason = reason;
        this.interruptInFlightStartup(job);
        void this.enqueue(() => this.onLeaseLost(job.id, reason));
      },
    });
    this.leases.set(job.id, hold);

    if (extra !== undefined || !job.owner || !job.repo || !this.owners.has(job.owner)) {
      await this.note("ignored", { ...where(job), reason: "repo owner is not on the shed allowlist" });
      await this.stopLease(job.id);
      await this.queue.complete(job, { outcome: "skipped" }).catch((e) => this.note("queue_complete_failed", errorFields(e)));
      return;
    }

    this.store.state.jobs.push(job);
    await this.store.save();
    try {
      await this.startClaimedJob(job);
    } catch (error) {
      await this.handleStartError(job, error);
    }
  }

  // Connects an unfenced migrated version-1 job to live GitHub ownership
  // revocation: polls the item's labels once ownership is verified and fires
  // the same cancellation path as a queue lease when the ownership label is
  // removed (or `:human-owned` is added).
  holdLegacyOwnership(job) {
    const delay = Math.max(MIN_HEARTBEAT_GAP_MS, this.heartbeatMs ?? HEARTBEAT_EVERY_MS);
    let timer = null;
    let checking = Promise.resolve();
    const handle = {
      stopped: false,
      async stop() {
        handle.stopped = true;
        clearTimeout(timer);
        await checking;
      },
    };
    const schedule = () => {
      if (handle.stopped || job.state === "done" || job.stoppedByLabel) return;
      timer = setTimeout(() => {
        checking = this.verifyLegacyOwnership(job)
          .catch(() => {})
          .finally(() => schedule());
      }, delay);
      timer.unref?.();
    };
    schedule();
    return handle;
  }

  async verifyLegacyOwnership(job, { force = false } = {}) {
    if (job.fence || job.stoppedByLabel || job.leaseLost || job.state === "done") return !job.stoppedByLabel && !job.leaseLost;
    if (!force && !job.legacyOwnershipReady) return true;
    const slug = this.identity?.slug ?? (await this.loadIdentity().then((id) => id.slug).catch(() => null));
    if (!slug) return true;
    let item;
    try {
      item = await this.github.getIssue(job.owner, job.repo, job.number);
    } catch (error) {
      if (job.isPull && typeof this.github.getPull === "function") {
        item = await this.github.getPull(job.owner, job.repo, job.number).catch(() => null);
      }
      if (!item) {
        if (force) throw error;
        return true;
      }
    }
    if (!item || !Array.isArray(item.labels)) return true;
    const humanOwned = item.labels.some((l) => /:human-owned$/i.test(typeof l === "string" ? l : String(l?.name ?? "")));
    const hasOwnerLabel = hasLabel(item.labels, slug) || (!job.isPull && hasLabel(item.labels, "agent:build"));
    if (item.state === "closed" || humanOwned || !hasOwnerLabel) {
      return this.revokeByLabel(job);
    }
    return true;
  }

  // Connects an issue continuation of an existing bot PR (golive-015) to live
  // ownership revocation on that PR: removing the App label from the PR (or
  // closing it) cancels the issue job even though the queue lease is on the
  // issue.
  watchTargetPrOwnership(job) {
    const prev = this.prWatches.get(job.id);
    if (prev) void prev.stop().catch(() => {});
    const delay = Math.max(MIN_HEARTBEAT_GAP_MS, this.heartbeatMs ?? HEARTBEAT_EVERY_MS);
    let timer = null;
    let checking = Promise.resolve();
    const handle = {
      stopped: false,
      async stop() {
        handle.stopped = true;
        clearTimeout(timer);
        await checking;
      },
    };
    const schedule = () => {
      if (handle.stopped || job.state === "done" || job.stoppedByLabel || job.leaseLost || !job.prNumber) return;
      timer = setTimeout(() => {
        checking = this.verifyTargetPrOwnership(job)
          .catch(() => {})
          .finally(() => schedule());
      }, delay);
      timer.unref?.();
    };
    this.prWatches.set(job.id, handle);
    schedule();
    return handle;
  }

  async verifyTargetPrOwnership(job, { force = false } = {}) {
    if (!job.prNumber || job.stoppedByLabel || job.leaseLost || job.state === "done") {
      return !job.stoppedByLabel && !job.leaseLost;
    }
    const slug =
      this.identity?.slug ??
      (await this.loadIdentity()
        .then((id) => id.slug)
        .catch((error) => {
          if (force) throw error;
          return null;
        }));
    if (!slug) return true;
    let pr;
    try {
      pr = await this.github.getPull(job.owner, job.repo, job.prNumber);
    } catch (error) {
      if (error?.details?.status !== 404) {
        if (force) throw error;
        return true;
      }
      pr = null;
    }
    let labels = Array.isArray(pr?.labels) ? pr.labels : null;
    if (pr && !labels) {
      try {
        const prIssue = await this.github.getIssue(job.owner, job.repo, job.prNumber);
        labels = Array.isArray(prIssue?.labels) ? prIssue.labels : null;
      } catch (error) {
        if (error?.details?.status !== 404) {
          if (force) throw error;
          return true;
        }
        labels = null;
      }
    }
    if (!pr) return this.revokeByLabel(job);
    if (!labels) {
      if (force) throw new BuilderError("GITHUB_API_UNAVAILABLE", `GitHub returned no labels for pull request #${job.prNumber}`);
      return true;
    }
    const humanOwned = labels.some((l) => /:human-owned$/i.test(typeof l === "string" ? l : String(l?.name ?? "")));
    if (
      Boolean(this.repairRefusal(pr, job.owner, job.repo)) ||
      (job.branch && pr.head?.ref !== job.branch) ||
      humanOwned ||
      !hasLabel(labels, slug)
    ) {
      return this.revokeByLabel(job);
    }
    return true;
  }

  async revokeByLabel(job) {
    job.stoppedByLabel = true;
    const cancelling =
      this.interruptInFlightStartup(job) ??
      (job.taskId && !job.startupInterrupted ? ((job.startupInterrupted = true), this.cancelTask(job)) : null);
    await this.store.save().catch(() => {});
    if (cancelling) await cancelling;
    void this.enqueue(() => this.onLeaseCancel(job.id));
    return false;
  }

  // Interrupts an in-flight runner startup immediately on lease revocation so
  // ShedTaskRunner.start() sees task.status === "cancelling" before delegating
  // to the broker, without waiting behind the builder's serial enqueue chain.
  interruptInFlightStartup(job) {
    if (job.state !== "starting" || job.taskId) return null;
    if (this.runner?.active instanceof Map) {
      const owned = new Set(this.store.state.jobs.map((j) => j.taskId).filter(Boolean));
      for (const [id, task] of this.runner.active.entries()) {
        if (
          task &&
          !owned.has(id) &&
          task.status === "starting" &&
          task.owner === job.owner &&
          task.repo === job.repo &&
          task.caller === job.caller &&
          task.requestedBy === job.requestedBy &&
          (!job.title || task.title === job.title)
        ) {
          job.taskId = id;
          break;
        }
      }
    }
    if (job.taskId && typeof this.runner?.cancel === "function") {
      job.startupInterrupted = true;
      return this.cancelTask(job);
    }
    return null;
  }

  // Stops startup or running work immediately when the lease was cancelled or
  // lost while a GitHub call or runner startup was in flight.
  async abortIfRevoked(job, slug = this.identity?.slug ?? job.appSlug) {
    if (job.leaseLost) {
      job.lostHandled = true;
      await this.stopLease(job.id);
      if (!job.lostLogged) {
        job.lostLogged = true;
        await this.note("lease_lost", {
          jobId: job.id,
          ...where(job),
          reason: job.leaseLostReason ?? "lease_lost",
          ...(job.taskId ? { taskId: job.taskId } : {}),
        });
      }
      if (job.taskId) {
        job.state = "cancelling";
        job.updatedAt = this.now().toISOString();
        if (!job.startupInterrupted || job.cancelPending) {
          await this.cancelTask(job);
        }
      }
      if (!job.cancelPending) {
        await this.dropLostJob(job);
      } else {
        await this.store.save().catch(() => {});
      }
      return true;
    }
    if (job.stoppedByLabel) {
      job.cancelHandled = true;
      if (!job.cancelLogged) {
        job.cancelLogged = true;
        await this.note("stopped_by_label", { jobId: job.id, ...where(job), ...(job.taskId ? { taskId: job.taskId } : {}) });
      }
      if (job.taskId) {
        job.state = "cancelling";
        job.updatedAt = this.now().toISOString();
        await this.store.save().catch((error) => this.note("state_write_failed", { jobId: job.id, ...errorFields(error) }));
        if (!job.startupInterrupted || job.cancelPending) {
          await this.cancelTask(job);
        }
      } else {
        await this.finish(job, {
          outcome: "cancelled",
          result: job.statusCommentId ? text.stoppedByLabelText(slug, null) : null,
        });
      }
      return true;
    }
    return false;
  }

  // Re-checks write access on GitHub for every instruction in the claimed
  // round (builder-004, golive-002, golive-003).
  async verifyWriteInstructions(job) {
    const cache = new Map();
    const valid = [];
    for (const inst of job.instructionsList ?? []) {
      const sender = inst?.sender;
      if (typeof sender !== "string" || !LOGIN_PATTERN.test(sender)) continue;
      const key = sender.toLowerCase();
      if (!cache.has(key)) {
        const perm = await this.github.permission(job.owner, job.repo, sender);
        cache.set(key, WRITE_PERMISSIONS.includes(perm));
      }
      if (cache.get(key)) valid.push(inst);
    }
    return valid;
  }

  async resolveDefaultBranch(owner, repo, issue, job) {
    const direct = issue?.defaultBranch ?? issue?.default_branch ?? issue?.repository?.default_branch ?? job?.defaultBranch;
    if (typeof direct === "string" && direct.trim()) return direct.trim();
    const key = `${owner}/${repo}`.toLowerCase();
    if (this.defaultBranches.has(key)) return this.defaultBranches.get(key);
    if (typeof this.github.getRepo === "function") {
      const repoData = await this.github.getRepo(owner, repo);
      const branch = typeof repoData?.default_branch === "string" && repoData.default_branch.trim()
        ? repoData.default_branch.trim()
        : typeof repoData?.defaultBranch === "string" && repoData.defaultBranch.trim()
          ? repoData.defaultBranch.trim()
          : null;
      if (branch) {
        this.defaultBranches.set(key, branch);
        return branch;
      }
    }
    return "main";
  }

  async skipJob(job, reason, { reply = null, sender = null } = {}) {
    if (await this.abortIfRevoked(job)) return;
    await this.note("ignored", { jobId: job.id, ...where(job), reason, ...(sender ? { sender } : {}) });
    if (job.statusCommentId || job.statusCommentTried) {
      await this.finish(job, { outcome: "skipped", result: reply ?? `Stopped: ${reason}.` });
      return;
    }
    if (reply) await this.replyOn(job.owner, job.repo, job.number, reply);
    this.waitingComments.delete(job.itemKey);
    await this.completeAndDrop(job, { outcome: "skipped" });
  }

  // Completes the lease in the queue (retrying on later ticks if the queue is
  // unreachable) and removes the job once reported.
  async completeAndDrop(job, { outcome, error } = {}) {
    await this.stopLease(job.id);
    if (!job.roundCounted) delete job.round;
    job.state = "done";
    job.outcome = outcome;
    if (error) job.outcomeError = error;
    job.result = null;
    job.resultPosted = true;
    job.updatedAt = this.now().toISOString();
    if (!job.fence) {
      job.queueCompleted = true;
    } else {
      try {
        const res = await this.queue.complete(job, { outcome, ...(error ? { error } : {}) });
        if (res?.ok === false && res.reason === "lease_lost") {
          await this.note("lease_lost", { jobId: job.id, ...where(job), reason: "lease_lost" });
        }
        job.queueCompleted = true;
      } catch (err) {
        job.queueCompleted = false;
        await this.note("queue_complete_failed", { jobId: job.id, ...where(job), ...errorFields(err) });
      }
    }
    if (job.queueCompleted) {
      this.store.state.jobs = this.store.state.jobs.filter((j) => j !== job);
    }
    await this.store.save();
  }

  // Releases the lease back to the queue (failed: false for busy / rate-limit
  // waits, failed: true when the host could not run the job). Unfenced legacy
  // version-1 jobs retry locally with the same 2m / 15m recovery schedule.
  async releaseJob(job, { failed = false, error, retryAfterMs } = {}) {
    await this.stopLease(job.id);
    if (!job.roundCounted) delete job.round;
    if (!job.fence) {
      for (const key of ["taskId", "startedAt", "branch", "title", "prUrl", "prNumber", "legacyOwnershipReady", "startupInterrupted"]) delete job[key];
      if (!failed) {
        job.state = "waiting";
        job.notBefore = new Date(this.now().getTime() + (retryAfterMs ?? this.tickMs)).toISOString();
        job.updatedAt = this.now().toISOString();
        await this.store.save();
        return;
      }
      job.recoveries = (job.recoveries ?? 0) + 1;
      job.lastError = error ?? null;
      const delay = LEGACY_RECOVERY_DELAYS_MS[job.recoveries - 1];
      if (delay !== undefined) {
        job.state = "waiting";
        job.notBefore = new Date(this.now().getTime() + delay).toISOString();
        job.updatedAt = this.now().toISOString();
        await this.store.save();
        return;
      }
      const slug = this.identity?.slug ?? job.appSlug;
      await this.finish(job, {
        outcome: "failed",
        error: job.lastError ?? "legacy job retries exhausted",
        result: text.parkingNoteText({ ...job, attempts: job.recoveries, lastError: job.lastError }, slug),
      });
      return;
    }
    job.state = "releasing";
    job.releaseOptions = { failed, ...(error ? { error } : {}), ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
    job.updatedAt = this.now().toISOString();
    try {
      const res = await this.queue.release(job, job.releaseOptions);
      if (res?.ok === false && res.reason === "lease_lost") {
        await this.note("lease_lost", { jobId: job.id, ...where(job), reason: "lease_lost" });
      }
      this.store.state.jobs = this.store.state.jobs.filter((j) => j !== job);
    } catch (err) {
      await this.note("queue_release_failed", { jobId: job.id, ...where(job), ...errorFields(err) });
    }
    await this.store.save();
  }

  // same-repo PR on a branch the shed may continue (golive-003).
  repairRefusal(pr, owner, repo) {
    if (pr?.state !== "open") return "it is not open";
    const full = `${owner}/${repo}`.toLowerCase();
    if (String(pr.head?.repo?.full_name ?? "").toLowerCase() !== full || String(pr.base?.repo?.full_name ?? "").toLowerCase() !== full) {
      return "its branch is not in this repository";
    }
    const ref = String(pr.head?.ref ?? "");
    if (!HEAD_BRANCH_PREFIXES.some((prefix) => ref.startsWith(prefix) && ref.length > prefix.length)) {
      return `its branch is not one the shed may continue (${HEAD_BRANCH_PREFIXES.join(", ")})`;
    }
    return null;
  }

  async listCommentsSafe(owner, repo, number) {
    try {
      return await this.github.listComments(owner, repo, number);
    } catch (error) {
      if (error?.code !== "GITHUB_COMMENTS_TOO_MANY") throw error;
      return null;
    }
  }

  findingsFrom(comments, pr) {
    if (comments === null) return { findings: null, reason: "the PR has too many comments to confirm ClawSweeper's latest review" };
    return clawSweeperFindings(comments, { trustedLogins: this.clawSweeperLogins, number: pr.number, headSha: pr.head?.sha });
  }

  // Finds the bot's open PR for an issue (golive-002, golive-015), checked
  // from saved state and from prior bot status comments on the issue.
  async findBotPr(owner, repo, number, comments, slug) {
    const key = `${owner}/${repo}#${number}`.toLowerCase();
    const candidates = [];
    const pushRef = (ref) => {
      if (ref !== null && ref !== undefined && !candidates.includes(ref)) candidates.push(ref);
    };
    const saved = this.store.issuePr(key);
    if (saved) pushRef(saved);
    if (Array.isArray(comments)) {
      const botLogin = `${slug}[bot]`.toLowerCase();
      const repoFull = `${owner}/${repo}`.toLowerCase();
      for (let i = comments.length - 1; i >= 0; i--) {
        const c = comments[i];
        if (String(c?.user?.login ?? "").toLowerCase() !== botLogin) continue;
        const match = BOT_PR_COMMENT_PATTERN.exec(String(c?.body ?? ""));
        if (match && match[1].toLowerCase() === repoFull) pushRef(Number(match[2]));
      }
    }
    if (!candidates.length) return { hasPr: false, pr: null };
    let sawMissingOrInvalid = false;
    for (const prRef of candidates) {
      const prNumber = typeof prRef === "number" ? prRef : Number(PR_URL_NUMBER_PATTERN.exec(String(prRef))?.[1]);
      if (!Number.isSafeInteger(prNumber) || prNumber < 1) {
        sawMissingOrInvalid = true;
        continue;
      }
      try {
        const pr = await this.github.getPull(owner, repo, prNumber);
        if (pr?.state !== "closed") return { hasPr: true, pr };
      } catch (error) {
        if (error?.details?.status === 404) {
          sawMissingOrInvalid = true;
          continue;
        }
        throw error;
      }
    }
    return { hasPr: sawMissingOrInvalid, pr: null };
  }

  // Whether an issue already has a bot PR (golive-002: re-adding the label to
  // an issue with a bot PR restarts nothing).
  async hasBotPr(owner, repo, number, comments, slug) {
    return (await this.findBotPr(owner, repo, number, comments, slug)).hasPr;
  }

  // golive-013: how a claimed job drives the shared shed runner.
  async startClaimedJob(job) {
    const { owner, repo, number } = job;
    const { slug } = await this.loadIdentity();
    if (await this.abortIfRevoked(job, slug)) return;
    const valid = await this.verifyWriteInstructions(job);
    if (await this.abortIfRevoked(job, slug)) return;
    if (!valid.length) {
      const hadComment = (job.instructionsList ?? []).some((i) => i.type === "comment");
      const lastSender = job.instructionsList?.at(-1)?.sender ?? null;
      return this.skipJob(job, hadComment ? "commenter lacks write access" : "labeler lacks write access", { sender: lastSender });
    }
    const commentInsts = valid.filter((i) => i.type === "comment");
    const hasComment = commentInsts.length > 0;
    const instructions = commentInsts.map((i) => String(i.text ?? "").trim()).filter(Boolean).join("\n\n").slice(0, MAX_INSTRUCTION_CHARS);
    const requestedBy = (commentInsts.at(-1) ?? valid.at(-1)).sender;
    job.requestedBy = requestedBy;
    job.instructions = instructions;

    const tokenProvider = this.github.githubToken(owner, repo);
    const options = {
      draft: false,
      refuseWorkflows: true,
      pushPartial: true,
      githubToken: async () => {
        const revokeToken = async (message) => {
          await this.interruptInFlightStartup(job);
          if (job.taskId && !job.startupInterrupted) {
            job.startupInterrupted = true;
            await this.cancelTask(job);
          }
          throw new BuilderError("LEASE_REVOKED", message);
        };
        if (job.stoppedByLabel || job.leaseLost) {
          await revokeToken("the builder lease was revoked before startup finished");
        }
        if (job.legacyV1 && !job.fence && job.legacyOwnershipReady) {
          if (!(await this.verifyLegacyOwnership(job, { force: true }))) {
            await revokeToken("the builder ownership label was removed");
          }
        }
        if (job.prNumber) {
          if (!(await this.verifyTargetPrOwnership(job, { force: true }))) {
            await revokeToken("the builder ownership label was removed from the pull request");
          }
        }
        const token = typeof tokenProvider === "function" ? await tokenProvider() : tokenProvider;
        if (job.stoppedByLabel || job.leaseLost) {
          await revokeToken("the builder lease was revoked before startup finished");
        }
        return token;
      },
      onComplete: (task) => {
        void this.enqueue(() => this.complete(job.id, task));
      },
    };
    let input;
    let round;
    if (!job.isPull) {
      const issue = await this.github.getIssue(owner, repo, number);
      if (await this.abortIfRevoked(job, slug)) return;
      if (issue?.state !== "open") return this.skipJob(job, "issue is not open");
      if (job.legacyV1 && hasLabel(issue.labels, `${slug}:human-owned`)) {
        return this.skipJob(job, "a human owns this item");
      }
      const comments = await this.listCommentsSafe(owner, repo, number);
      if (await this.abortIfRevoked(job, slug)) return;
      const hasBuildLabel = hasLabel(issue.labels, slug) || (job.legacyV1 && hasLabel(issue.labels, "agent:build"));
      const botPr = await this.findBotPr(owner, repo, number, comments, slug);
      if (await this.abortIfRevoked(job, slug)) return;
      if (!hasComment) {
        if (!hasBuildLabel) return this.skipJob(job, `the ${slug} label is no longer on the issue`);
        if (botPr.hasPr) return this.skipJob(job, "issue already has a bot pull request");
      } else if (!hasLabel(issue.labels, slug)) {
        // golive-003: @<slug> on an issue without the label assigns the bot and builds.
        await this.github.addLabel(owner, repo, number, slug);
        if (await this.abortIfRevoked(job, slug)) return;
      }
      if (job.legacyV1 && !job.fence) job.legacyOwnershipReady = true;
      const context = contextComments(comments ?? [], {
        slug,
        trustedLogins: this.clawSweeperLogins,
        reporter: issue.user?.login,
        instructionCommentIds: commentInsts.map((i) => i.commentId),
        excludeCommentIds: [job.statusCommentId],
      });
      if (hasComment && botPr.pr) {
        // golive-015: when an issue already has an open bot PR, a follow-up
        // @<slug> comment on the issue continues that PR's branch in place as
        // long as the bot still owns the PR.
        const openPr = botPr.pr;
        const refused = this.repairRefusal(openPr, owner, repo);
        if (refused) return this.skipJob(job, refused, { reply: text.cannotRepairText(refused) });
        const prIssue = Array.isArray(openPr.labels)
          ? null
          : await this.github.getIssue(owner, repo, openPr.number).catch(() => null);
        if (await this.abortIfRevoked(job, slug)) return;
        const prLabels = Array.isArray(openPr.labels) ? openPr.labels : prIssue?.labels ?? [];
        if (prLabels.some((l) => /:human-owned$/i.test(typeof l === "string" ? l : String(l?.name ?? "")))) {
          return this.skipJob(job, "a human owns this item");
        }
        if (!hasLabel(prLabels, slug)) {
          return this.skipJob(job, `the ${slug} label is no longer on pull request #${openPr.number}`, {
            reply: `Stopped: the \`${slug}\` label is no longer on pull request #${openPr.number}.`,
          });
        }
        job.prNumber = openPr.number;
        job.prUrl = openPr.html_url || `https://github.com/${owner}/${repo}/pull/${openPr.number}`;
        this.watchTargetPrOwnership(job);
        options.expectedHeadSha = openPr.head.sha;
        input = {
          task: text.buildPrompt({ owner, repo, issue, pr: openPr, instructions, requestedBy, context }),
          baseBranch: openPr.base.ref,
          headBranch: openPr.head.ref,
          title: String(issue.title ?? "").trim() || `Resolve #${number}`,
        };
      } else {
        const baseBranch = await this.resolveDefaultBranch(owner, repo, issue, job);
        if (await this.abortIfRevoked(job, slug)) return;
        input = {
          task: text.buildPrompt({ owner, repo, issue, instructions, requestedBy, context }),
          baseBranch,
          title: String(issue.title ?? "").trim() || `Resolve #${number}`,
        };
        options.branchPrefix = BUILD_BRANCH_PREFIX;
        options.prBody = text.buildPrBody({ slug, number, requestedBy });
      }
    } else {
      // golive-002: adding the label to a PR hands it back and restarts nothing.
      if (!hasComment) return this.skipJob(job, "adding the label to a pull request starts no round");
      const pr = await this.github.getPull(owner, repo, number);
      if (await this.abortIfRevoked(job, slug)) return;
      const refused = this.repairRefusal(pr, owner, repo);
      if (refused) return this.skipJob(job, refused, { reply: text.cannotRepairText(refused) });
      const comments = await this.listCommentsSafe(owner, repo, number);
      if (await this.abortIfRevoked(job, slug)) return;
      const found = this.findingsFrom(comments, pr);
      if (!found.findings && !instructions) {
        return this.skipJob(job, found.reason, { reply: text.nothingToRepairText(slug, found.reason) });
      }
      // golive-003: on a PR round, the bot takes ownership (adds the label).
      const issue = pr.labels ? null : await this.github.getIssue(owner, repo, number).catch(() => null);
      if (await this.abortIfRevoked(job, slug)) return;
      const labels = pr.labels ?? issue?.labels ?? [];
      if (job.legacyV1 && hasLabel(labels, `${slug}:human-owned`)) {
        return this.skipJob(job, "a human owns this item");
      }
      if (!hasLabel(labels, slug)) {
        await this.github.addLabel(owner, repo, number, slug);
        if (await this.abortIfRevoked(job, slug)) return;
      }
      if (job.legacyV1 && !job.fence) job.legacyOwnershipReady = true;
      const context = contextComments(comments ?? [], {
        slug,
        trustedLogins: this.clawSweeperLogins,
        reporter: pr.user?.login ?? issue?.user?.login,
        instructionCommentIds: commentInsts.map((i) => i.commentId),
        excludeCommentIds: [found.commentId, job.statusCommentId],
      });
      round = job.round ?? this.store.nextRound(job.itemKey);
      options.expectedHeadSha = pr.head.sha;
      input = {
        task: text.repairPrompt({
          owner,
          repo,
          pr,
          round,
          findings: found.findings ? found : null,
          instructions,
          requestedBy,
          context,
        }),
        baseBranch: pr.base.ref,
        headBranch: pr.head.ref,
        title: `Repair round ${round} for #${number}`,
      };
    }
    options.commitAuthor = await this.github.commitAuthor(owner, repo);
    if (await this.abortIfRevoked(job, slug)) return;
    if (this.closing) {
      await this.releaseJob(job, { failed: false });
      return;
    }

    if (round !== undefined) job.round ??= round;
    job.state = "starting";
    job.startedAt = this.now().toISOString();
    job.branch = input.headBranch ?? null;
    job.title = input.title.trim().slice(0, 120);
    job.updatedAt = job.startedAt;
    await this.store.save();
    if (await this.abortIfRevoked(job, slug)) return;
    if (this.closing) {
      await this.releaseJob(job, { failed: false });
      return;
    }

    let result;
    try {
      result = await this.runner.runTask(
        { owner, repo, ...input, requested_by: requestedBy, harness: this.harness, ...(this.model ? { model: this.model } : {}) },
        { label: job.caller },
        options,
      );
    } catch (error) {
      if (await this.abortIfRevoked(job, slug)) return;
      if (error?.code === "BRANCH_BUSY") {
        await this.deferWaiting(job, text.branchBusyNote(error));
        return;
      }
      await this.finish(job, { outcome: "failed", error: errorSummary(error), result: text.startFailedText(error) });
      return;
    }

    if (result?.taskId) {
      this.waitingComments.delete(job.itemKey);
      job.taskId = result.taskId;
      job.state = job.stoppedByLabel || job.leaseLost ? "cancelling" : "running";
      job.updatedAt = this.now().toISOString();
    }
    if (await this.abortIfRevoked(job, slug)) return;

    if (result?.status === "busy") {
      await this.deferWaiting(job, text.busyNote(result));
      return;
    }
    if (!result?.taskId) {
      const outcome = taskOutcome(result ?? { status: "failed" }, job);
      await this.finish(job, { ...outcome, result: text.resultText(job, result ?? { status: "failed" }, slug) });
      return;
    }

    if (TERMINAL_TASK_STATUSES.has(result.status)) {
      await this.store.save();
      return;
    }
    if (result.status === "running") this.confirmRound(job);
    await this.store.save();
    await this.postStatus(job, text.workingText(result));
  }

  // Posts/updates the waiting comment and releases the lease without counting
  // a failed try, keeping the comment id in memory so the next claim edits it.
  async deferWaiting(job, note) {
    if (job.shown !== note) await this.postStatus(job, note);
    if (job.statusCommentId || job.shown) {
      this.waitingComments.set(job.itemKey, {
        id: job.id,
        statusCommentId: job.statusCommentId ?? null,
        shown: job.shown ?? null,
        round: job.round,
      });
    }
    await this.releaseJob(job, { failed: false, retryAfterMs: this.tickMs });
  }

  async handleStartError(job, error) {
    if (await this.abortIfRevoked(job)) return;
    // After runTask gave a task (a save failed), the job runs: never start it again.
    if (job.taskId) return this.note("state_write_failed", { jobId: job.id, taskId: job.taskId, ...errorFields(error) });
    if (error?.code === "GITHUB_RATE_LIMITED") {
      const untilMs = Math.max(this.now().getTime() + this.tickMs, error.details?.retryAt ?? 0);
      const retryAfterMs = Math.max(this.tickMs, untilMs - this.now().getTime());
      await this.note("start_rate_limited", { jobId: job.id, ...where(job), until: new Date(untilMs).toISOString() });
      return this.releaseJob(job, { failed: false, retryAfterMs });
    }
    await this.note("start_error", { jobId: job.id, ...where(job), ...errorFields(error) });
    if (isOutage(error) || isKeyOrTokenFailure(error)) {
      return this.releaseJob(job, { failed: true, error: errorSummary(error) });
    }
    return this.finish(job, { outcome: "failed", error: errorSummary(error), result: text.startFailedText(error) });
  }

  // Removing the App label sets cancel_requested in the queue; the
  // next heartbeat fires onCancel here (golive-002).
  async onLeaseCancel(jobId) {
    const job = this.store.state.jobs.find((j) => j.id === jobId);
    if (!job || job.state === "done" || job.cancelHandled) return;
    job.cancelHandled = true;
    job.stoppedByLabel = true;
    job.state = "cancelling";
    job.updatedAt = this.now().toISOString();
    await this.store.save().catch((error) => this.note("state_write_failed", { jobId: job.id, ...errorFields(error) }));
    if (!job.cancelLogged) {
      job.cancelLogged = true;
      await this.note("stopped_by_label", { jobId: job.id, ...where(job), ...(job.taskId ? { taskId: job.taskId } : {}) });
    }
    if (job.taskId && (!job.startupInterrupted || job.cancelPending)) {
      await this.cancelTask(job);
    }
  }

  // If the lease is lost (expired or taken over), stop the local task and do
  // not overwrite GitHub's status comment or report to the queue. If runner
  // cancellation fails, retain the job in cancelling state so tick() retries
  // until the local task is stopped.
  async onLeaseLost(jobId, reason) {
    const job = this.store.state.jobs.find((j) => j.id === jobId);
    await this.stopLease(jobId);
    if (!job || job.state === "done" || job.lostHandled) return;
    job.lostHandled = true;
    job.leaseLost = true;
    job.leaseLostReason = reason;
    job.state = "cancelling";
    job.updatedAt = this.now().toISOString();
    if (!job.lostLogged) {
      job.lostLogged = true;
      await this.note("lease_lost", { jobId: job.id, ...where(job), reason, ...(job.taskId ? { taskId: job.taskId } : {}) });
    }
    if (job.taskId) await this.cancelTask(job);
    if (!job.cancelPending) {
      await this.dropLostJob(job);
    } else {
      await this.store.save().catch(() => {});
    }
  }

  // A saved job belongs to the App that claimed it. Unattributed jobs
  // require an explicit legacyAppSlug. After an App switch, such a
  // job never touches GitHub under the new App: not a result comment, a PR
  // label or a PR record, even when its queue lease was already completed
  // (queueCompleted) and only the final comment was owed. Its shed task is
  // cancelled, its lease is let go, and it is dropped.
  async dropOtherAppJobs(slug) {
    const current = slug.toLowerCase();
    const others = this.store.state.jobs.filter((j) => !this.owners.has(j.owner) ||
      (j.appSlug ?? this.legacyAppSlug ?? "").toLowerCase() !== current);
    if (!others.length) return;
    for (const job of others) {
      const task = job.taskId ? await this.runner.status({ taskId: job.taskId }).catch(() => null) : null;
      if (task && !TERMINAL_TASK_STATUSES.has(task.status)) await this.runner.cancel({ taskId: job.taskId }).catch(() => null);
      await this.stopLease(job.id);
      await this.note("job_dropped_app_changed", { jobId: job.id, from: job.appSlug ?? this.legacyAppSlug, to: slug, ...where(job) });
    }
    this.store.state.jobs = this.store.state.jobs.filter((j) => !others.includes(j));
    await this.store.save();
  }

  async dropLostJob(job) {
    await this.stopLease(job.id);
    this.store.state.jobs = this.store.state.jobs.filter((j) => j !== job);
    await this.store.save().catch(() => {});
  }

  // A cancel the runner could not pass on to the agent (agentStopped false)
  // or that failed outright is retried each tick until it goes through.
  async cancelTask(job) {
    try {
      const cancelled = await this.runner.cancel({ taskId: job.taskId });
      if (cancelled?.agentStopped === false) {
        throw Object.assign(new Error(cancelled.stopError?.message ?? "the agent was not stopped"), {
          code: cancelled.stopError?.code ?? "CANCEL_FAILED",
          cancelled,
        });
      }
      if (job.cancelPending) {
        delete job.cancelPending;
        await this.store.save().catch(() => {});
      }
      return cancelled;
    } catch (error) {
      job.cancelPending = true;
      await this.store.save().catch(() => {});
      await this.note("cancel_failed", { jobId: job.id, ...where(job), ...errorFields(error) });
      return error.cancelled ?? null;
    }
  }

  // The task's onComplete: edits the status comment, completes the lease in
  // the builder queue, and claims the next waiting job (golive-013). A repair
  // the runner refused because the PR moved (HEAD_MOVED, nothing started)
  // re-reads the PR and its findings under the same lease, at most twice.
  async complete(jobId, task) {
    const job = this.store.state.jobs.find((j) => j.id === jobId);
    if (!job || job.state === "done" || (job.taskId && job.taskId !== task.taskId)) return;
    job.taskId = task.taskId;
    if (job.leaseLost) {
      await this.handleLostLease(job);
      this.pumpLater();
      return;
    }
    if (job.round !== undefined && !job.roundCounted && (await this.agentStarted(task))) this.confirmRound(job);
    if (!job.roundCounted) delete job.round;

    const { slug } = await this.loadIdentity();
    if (job.leaseLost) {
      await this.handleLostLease(job);
      this.pumpLater();
      return;
    }
    if (task.status === "failed" && task.error?.code === "HEAD_MOVED" && !job.stoppedByLabel) {
      await this.stopTargetPrWatch(job.id);
      await this.note("head_moved", { jobId: job.id, taskId: task.taskId, started: task.startSha ?? null });
      for (const key of ["taskId", "startedAt", "branch", "title", "prUrl", "prNumber", "legacyOwnershipReady", "startupInterrupted"]) delete job[key];
      job.headMoves = (job.headMoves ?? 0) + 1;
      if (job.headMoves > MAX_HEAD_MOVES) {
        await this.finish(job, {
          outcome: "failed",
          error: "HEAD_MOVED: the PR kept moving as the repair started",
          result: text.headKeptMovingText(slug),
        });
      } else {
        await this.postStatus(job, text.headMovedNote(task.startSha));
        if (await this.abortIfRevoked(job, slug)) {
          this.pumpLater();
          return;
        }
        try {
          await this.startClaimedJob(job);
        } catch (error) {
          await this.handleStartError(job, error);
        }
        return;
      }
      this.pumpLater();
      return;
    }

    const prUrl = task.prUrl || job.prUrl;
    if (job.type === "build" && prUrl && !job.stoppedByLabel) {
      if (job.legacyV1 && !job.fence && job.legacyOwnershipReady) {
        await this.verifyLegacyOwnership(job).catch(() => true);
      }
      if (job.prNumber && !job.stoppedByLabel) {
        await this.verifyTargetPrOwnership(job).catch(() => true);
      }
      if (!job.stoppedByLabel) {
        await this.recordBotPr(job, { ...task, prUrl }, slug);
        if (job.leaseLost) {
          await this.handleLostLease(job);
          this.pumpLater();
          return;
        }
      }
    }
    const { outcome, error } = taskOutcome(task, job);
    await this.finish(job, { outcome, error, result: text.resultText(job, task, slug) });
    this.pumpLater();
  }

  async handleLostLease(job) {
    job.lostHandled = true;
    await this.stopLease(job.id);
    if (!job.lostLogged) {
      job.lostLogged = true;
      await this.note("lease_lost", {
        jobId: job.id,
        ...where(job),
        reason: job.leaseLostReason ?? "lease_lost",
        ...(job.taskId ? { taskId: job.taskId } : {}),
      });
    }
    delete job.cancelPending;
    await this.dropLostJob(job);
  }

  // golive-002: when a build opens a PR, remember it for the issue and put
  // the App label on the bot's own PR.
  async recordBotPr(job, task, slug) {
    if (job.leaseLost || job.stoppedByLabel || job.takenOverBy) return;
    const prNumber = Number(PR_URL_NUMBER_PATTERN.exec(String(task.prUrl ?? ""))?.[1]);
    this.store.setIssuePr(job.itemKey, Number.isSafeInteger(prNumber) && prNumber > 0 ? prNumber : task.prUrl);
    if (task.status === "pr_opened" && Number.isSafeInteger(prNumber) && prNumber > 0) {
      await this.github.addLabel(job.owner, job.repo, prNumber, slug).catch((error) =>
        this.note("pr_label_failed", { jobId: job.id, prNumber, ...errorFields(error) }),
      );
    }
  }

  confirmRound(job) {
    if (job.round === undefined || job.roundCounted) return;
    job.roundCounted = true;
    const key = itemKey(job);
    this.store.setRound(key, Math.max(job.round, this.store.state.rounds[key] ?? 0));
  }

  async agentStarted(task) {
    if (typeof this.runner.load !== "function") return false;
    const record = await this.runner.load(task.taskId).catch(() => null);
    return Boolean(record?.jobId);
  }

  async finish(job, { outcome = "succeeded", error, result } = {}) {
    if (job.leaseLost) {
      await this.handleLostLease(job);
      return;
    }
    await this.stopLease(job.id);
    this.waitingComments.delete(job.itemKey);
    if (!job.roundCounted) delete job.round;
    job.state = "done";
    job.outcome = outcome;
    if (error) job.outcomeError = error;
    job.result = result ?? null;
    job.resultPosted = !result;
    job.updatedAt = this.now().toISOString();
    await this.store.save();
    await this.note("job_done", { jobId: job.id, type: job.type, outcome, ...where(job), ...(job.taskId ? { taskId: job.taskId } : {}) });
    await this.finalizeDone(job);
  }

  // Completes the lease in the queue and posts the final status comment on
  // GitHub. Because finish() stops lease heartbeating, the queue is always
  // asked first and must accept the fence before PR ownership or final status
  // comments are written: if the lease was lost or the queue is unreachable,
  // GitHub is not touched.
  async finalizeDone(job) {
    if (!job.queueCompleted) {
      const ok = await this.completeQueueLease(job);
      if (ok === "lease_lost") {
        this.store.state.jobs = this.store.state.jobs.filter((j) => j !== job);
        await this.store.save();
        return null;
      }
      if (ok !== "ok") {
        await this.store.save();
        return null;
      }
      delete job.reconcileFencePending;
    }
    if (job.pendingBotPr) {
      if (job.stoppedByLabel || job.takenOverBy) {
        delete job.pendingBotPr;
      } else {
        const identity = await this.loadIdentity().catch((error) => this.note("identity_unavailable", errorFields(error)).then(() => null));
        if (!identity) {
          await this.store.save();
          return false;
        }
        await this.recordBotPr(job, job.pendingBotPr, identity.slug);
        delete job.pendingBotPr;
      }
    }
    let posted = null;
    if (!job.resultPosted && job.result) {
      posted = await this.postStatus(job, job.result);
      if (posted) job.resultPosted = true;
      else job.postAttempts = (job.postAttempts ?? 0) + 1;
    }
    const postDone = job.resultPosted || (job.postAttempts ?? 0) >= MAX_POST_ATTEMPTS;
    if (postDone && job.queueCompleted && !job.pendingBotPr) {
      this.store.state.jobs = this.store.state.jobs.filter((j) => j !== job);
    }
    await this.store.save();
    return posted;
  }

  async completeQueueLease(job) {
    if (!job.fence) {
      job.queueCompleted = true;
      return "ok";
    }
    try {
      const res = await this.queue.complete(job, {
        outcome: job.outcome ?? "succeeded",
        ...(job.outcomeError ? { error: job.outcomeError } : {}),
      });
      job.queueCompleted = true;
      if (res?.ok === false && res.reason === "lease_lost") {
        await this.note("lease_lost", { jobId: job.id, ...where(job), reason: "lease_lost" });
        return "lease_lost";
      }
      return "ok";
    } catch (error) {
      job.queueCompleted = false;
      await this.note("queue_complete_failed", { jobId: job.id, ...where(job), ...errorFields(error) });
      return "retry";
    }
  }

  // Edits the job's status comment, or posts it (builder-011). Never throws.
  async postStatus(job, body) {
    if (job.leaseLost) return false;
    this.postOutage = false;
    try {
      const { slug } = await this.loadIdentity();
      if (job.leaseLost) return false;
      const comment = text.statusComment(job, slug, body);
      if (!job.statusCommentId && job.statusCommentTried) {
        job.statusCommentId = await this.findStatusComment(job, slug).catch((error) => {
          if (error?.code === "GITHUB_COMMENTS_TOO_MANY") return null;
          throw error;
        });
        if (job.leaseLost) return false;
      }
      if (job.statusCommentId) {
        try {
          await this.github.editComment(job.owner, job.repo, job.statusCommentId, comment);
          job.shown = body;
          await this.store.save();
          return true;
        } catch (error) {
          if (error?.details?.status !== 404) throw error;
          delete job.statusCommentId;
        }
      }
      if (job.leaseLost) return false;
      job.statusCommentTried = true;
      await this.store.save();
      if (job.leaseLost) return false;
      job.statusCommentId = (await this.github.createComment(job.owner, job.repo, job.number, comment))?.id ?? null;
      job.shown = body;
      await this.store.save();
      return true;
    } catch (error) {
      this.postOutage = isOutage(error);
      await this.note("status_comment_failed", { jobId: job.id, ...where(job), ...errorFields(error) });
      return false;
    }
  }

  async findStatusComment(job, slug) {
    const botLogin = `${slug}[bot]`.toLowerCase();
    const mine = (await this.github.listComments(job.owner, job.repo, job.number))
      .filter((c) => String(c?.user?.login ?? "").toLowerCase() === botLogin && text.STATUS_MARKER_PATTERN.exec(String(c.body ?? ""))?.[1] === job.id);
    return mine.at(-1)?.id ?? null;
  }

  async resolvePendingLegacyTakeOver(job) {
    if (!Array.isArray(job.pendingLabelTakeOvers) || job.pendingLabelTakeOvers.length === 0) return false;
    let verifiedStop = false;
    for (const sender of job.pendingLabelTakeOvers) {
      const perm = await this.github.permission(job.owner, job.repo, sender).catch(() => "read");
      if (WRITE_PERMISSIONS.includes(perm)) {
        verifiedStop = true;
        break;
      }
    }
    delete job.pendingLabelTakeOvers;
    return verifiedStop;
  }

  // golive-006, on startup: reports any job that finished before the restart
  // (only after the queue accepts its fence), and releases any lease whose
  // task died with the old process so the queue retries it after 2 then 15
  // minutes and parks it after two retries.
  async reconcile() {
    if (!(await this.loadIdentity().catch((error) => this.note("identity_unavailable", errorFields(error)).then(() => null)))) return;
    const { slug } = this.identity;
    await this.dropOtherAppJobs(slug);
    if (Array.isArray(this.store.state.legacyEvents) && this.store.state.legacyEvents.length > 0) {
      if (this.store.state.legacyEventSlug && this.store.state.legacyEventSlug.toLowerCase() !== slug.toLowerCase()) {
        let jobs = this.store.state.jobs.filter((j) => !j.legacyFromEvent);
        for (const j of jobs) {
          delete j.pendingLabelTakeOvers;
          if (j.legacyTakeOverWaiting) {
            delete j.legacyTakeOverWaiting;
            delete j.stoppedByLabel;
          }
          if (j.stoppedByEvent) {
            delete j.stoppedByEvent;
            delete j.stoppedByLabel;
            if (j.state === "cancelling") j.state = j.taskId ? "running" : "waiting";
          }
        }
        for (const entry of this.store.state.legacyEvents) {
          applyLegacyEventToJobs(jobs, entry, { slug, owners: this.owners });
        }
        jobs = jobs.filter((j) => !(j.legacyTakeOverWaiting && j.state === "waiting" && !j.taskId && !j.statusCommentId));
        this.store.state.jobs = jobs;
      } else {
        this.store.state.jobs = this.store.state.jobs.filter(
          (j) => !(j.legacyTakeOverWaiting && j.state === "waiting" && !j.taskId && !j.statusCommentId),
        );
      }
      delete this.store.state.legacyEvents;
      delete this.store.state.legacyEventSlug;
      await this.store.save();
    }
    for (const job of [...this.store.state.jobs]) {
      try {
        if (job.leaseLost) {
          await this.dropLostJob(job);
          continue;
        }
        if (await this.resolvePendingLegacyTakeOver(job)) {
          if (job.state === "waiting" && !job.taskId && !job.statusCommentId) {
            this.store.state.jobs = this.store.state.jobs.filter((j) => j !== job);
            await this.store.save();
            continue;
          }
          job.stoppedByLabel = true;
          if (job.state !== "done") job.state = "cancelling";
        }
        if (job.state === "waiting") {
          continue;
        }
        if (job.state === "done") {
          await this.finalizeDone(job);
          continue;
        }
        if (job.state === "releasing") {
          await this.releaseJob(job, job.releaseOptions ?? { failed: true, error: "the shed restarted" });
          continue;
        }
        if (!job.taskId) job.taskId = (await this.startedTask(job)) ?? undefined;
        if (job.takenOverBy) {
          job.stoppedByLabel = true;
          delete job.takenOverBy;
        }
        const task = job.taskId ? await this.runner.status({ taskId: job.taskId }).catch(() => null) : null;
        if (task && TERMINAL_TASK_STATUSES.has(task.status)) {
          if (job.round !== undefined && !job.roundCounted && (await this.agentStarted(task))) this.confirmRound(job);
          if (!job.roundCounted) delete job.round;
          if (task.status === "failed" && task.error?.code === "HEAD_MOVED" && !job.stoppedByLabel) {
            await this.releaseJob(job, { failed: false });
            continue;
          }
          const prUrl = task.prUrl || job.prUrl;
          if (job.type === "build" && prUrl && !job.stoppedByLabel && !job.takenOverBy) {
            job.pendingBotPr = { prUrl, status: task.status };
          }
          const { outcome, error } = taskOutcome(task, job);
          await this.finish(job, { outcome, error, result: text.resultText(job, task, slug) });
        } else if (job.stoppedByLabel || job.takenOverBy) {
          job.stoppedByLabel = true;
          delete job.takenOverBy;
          await this.finish(job, {
            outcome: "cancelled",
            result: job.statusCommentId || job.taskId ? text.stoppedByLabelText(slug, job.taskId) : null,
          });
        } else {
          const deadTaskId = job.taskId ?? null;
          const error = `the shed restarted while ${deadTaskId ? `task ${deadTaskId}` : "this job"} was running`;
          await this.note("job_interrupted", { jobId: job.id, ...where(job), ...(deadTaskId ? { deadTaskId } : {}) });
          await this.releaseJob(job, { failed: true, error });
        }
      } catch (error) {
        await this.note("reconcile_failed", { jobId: job.id, ...errorFields(error) });
      }
    }
    this.reconciled = true;
    await this.pump();
  }

  // Finds the runner's task for a job saved as starting, from
  // <stateDir>/tasks/<taskId>.json: same repo, caller, requester, branch and
  // title, created at or after the job's start (to the millisecond).
  async startedTask(job) {
    if (!job.startedAt) return null;
    const since = `shed-${job.startedAt.replace(/[-:]/g, "").replace(/\..*$/, "")}`;
    let names;
    try {
      names = await readdir(path.join(this.runner.stateDir, "tasks"));
    } catch {
      return null;
    }
    const owned = new Set(this.store.state.jobs.map((j) => j.taskId).filter(Boolean));
    const ids = names.map((n) => n.replace(/\.json$/, "")).filter((id) => /^shed-[0-9TZ]+-[a-f0-9]{6}$/.test(id) && id >= since && !owned.has(id)).sort();
    for (const id of ids) {
      const record = await this.runner.load(id).catch(() => null);
      if (!record || record.owner !== job.owner || record.repo !== job.repo || record.caller !== job.caller || record.requestedBy !== job.requestedBy) continue;
      if (!(Date.parse(record.createdAt) >= Date.parse(job.startedAt))) continue;
      if (job.title && record.title !== job.title) continue;
      if (job.branch ? record.headBranch === job.branch : !record.headBranch && String(record.branch).startsWith(BUILD_BRANCH_PREFIX)) return id;
    }
    return null;
  }

  // Periodic tick: reconcile if startup could not, retry pending cancels,
  // drain any status comments or queue reports that failed earlier, then claim
  // from the queue.
  async tick() {
    if (!this.reconciled) return this.reconcile();
    for (const job of [...this.store.state.jobs.filter((j) => j.legacyV1 && !j.fence && (j.state === "starting" || j.state === "running") && !j.stoppedByLabel)]) {
      await this.verifyLegacyOwnership(job).catch(() => {});
      if (job.stoppedByLabel) await this.onLeaseCancel(job.id);
    }
    for (const job of [...this.store.state.jobs.filter((j) => j.prNumber && (j.state === "starting" || j.state === "running") && !j.stoppedByLabel && !j.leaseLost)]) {
      await this.verifyTargetPrOwnership(job).catch(() => {});
      if (job.stoppedByLabel) await this.onLeaseCancel(job.id);
    }
    for (const job of [...this.store.state.jobs.filter((j) => j.state === "cancelling" && j.cancelPending)]) {
      await this.cancelTask(job);
      if (!job.cancelPending && job.leaseLost) {
        await this.dropLostJob(job);
      }
    }
    for (const job of [...this.store.state.jobs.filter((j) => j.state === "releasing")]) {
      await this.releaseJob(job, job.releaseOptions ?? { failed: true });
    }
    await this.drainStatuses();
    await this.pump();
  }

  async drainStatuses(afterId = null) {
    const from = afterId ? this.store.state.jobs.findIndex((j) => j.id === afterId) + 1 : 0;
    let posts = 0;
    for (const job of [...this.store.state.jobs.slice(from)]) {
      let posted = null;
      if (job.state === "done") {
        posted = await this.finalizeDone(job);
      } else if (job.state === "running") {
        posted = await this.refreshWorking(job);
      }
      if (posted === null) continue;
      if (!posted && this.postOutage) break;
      if (++posts >= STATUS_BATCH) {
        void this.enqueue(() => this.drainStatuses(job.id));
        break;
      }
    }
  }

  async refreshWorking(job) {
    const task = await this.runner.status({ taskId: job.taskId }).catch(() => null);
    if (task?.status !== "running") return null;
    if (job.round !== undefined && !job.roundCounted) {
      this.confirmRound(job);
      await this.store.save();
    }
    const working = text.workingText(task);
    return job.shown === working ? null : this.postStatus(job, working);
  }
}
