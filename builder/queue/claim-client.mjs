// A shed host's side of the builder queue (golive-005 to golive-007): claim
// a job, hold its lease while the job runs, then report it. The App key and
// every GitHub call stay on the host; the queue only hands out work.
//
// A job's fence (`job.fence`) is what lets a host report it. A host that
// saves the fence with its task can report a job it finished before a
// restart; the queue accepts that report unless it has since given the job
// to another lease (golive-006).
//
// Settings, from the host's shed.env:
// - AI_SHED_BUILDER_QUEUE_URL: the queue's HTTPS origin
//   (unset: the queue is off)
// - AI_SHED_BUILDER_QUEUE_SECRET: the queue secret shared with the Worker
// - AI_SHED_BUILDER_QUEUE_HOST: this host's id
import { configuredEnv } from "../../acp-runtime/owner-config.mjs";
import { setTimeout as sleep } from "node:timers/promises";
import { BridgeError } from "../../acp-runtime/timeout.mjs";
import { HOST_ID_PATTERN } from "./src/config.mjs";
import { MIN_SECRET_CHARS, signRequest, usableSecret } from "./src/signing.mjs";

export const QUEUE_URL_ENV = "SAARIUS_BUILDER_QUEUE_URL";
export const QUEUE_SECRET_ENV = "SAARIUS_BUILDER_QUEUE_SECRET";
export const QUEUE_HOST_ENV = "SAARIUS_BUILDER_QUEUE_HOST";
export const REQUEST_TIMEOUT_MS = 15_000;
// Well inside the queue's default three-minute lease.
export const HEARTBEAT_EVERY_MS = 45_000;
// The shortest wait between heartbeats, so a lease near its end is not
// renewed in a burst.
export const MIN_HEARTBEAT_GAP_MS = 100;
// complete and release are retried on these delays when the queue cannot
// be reached; both are safe to repeat with the same fence.
export const REPORT_RETRY_DELAYS_MS = Object.freeze([1_000, 5_000, 15_000]);

export class QueueClientError extends BridgeError {}

const invalidConfig = (message) => new QueueClientError("BUILDER_QUEUE_CONFIG_INVALID", message);
const retryable = (error) => ["BUILDER_QUEUE_UNREACHABLE", "BUILDER_QUEUE_UNAVAILABLE"].includes(error?.code);

// { url, secret, hostId }, or null when the queue is off. The secret is not
// enumerable, so logging or serializing the config leaves it out.
export function resolveQueueClientConfig(env = process.env) {
  env = configuredEnv(env);
  const raw = env[QUEUE_URL_ENV]?.trim();
  if (!raw) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw invalidConfig(`${QUEUE_URL_ENV} must be the queue's https origin`);
  }
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw invalidConfig(`${QUEUE_URL_ENV} must be the queue's https origin, with no path`);
  }
  if (url.hostname.endsWith(".workers.dev")) throw invalidConfig(`${QUEUE_URL_ENV} must be the queue's custom domain, not workers.dev`);
  const secret = env[QUEUE_SECRET_ENV];
  if (!usableSecret(secret)) throw invalidConfig(`${QUEUE_SECRET_ENV} must be set, at least ${MIN_SECRET_CHARS} characters`);
  const hostId = env[QUEUE_HOST_ENV]?.trim() ?? "";
  if (!HOST_ID_PATTERN.test(hostId)) throw invalidConfig(`${QUEUE_HOST_ENV} must be this host's id (lowercase letters, digits and dashes)`);
  const config = { url: url.origin, hostId };
  Object.defineProperty(config, "secret", { value: secret, enumerable: false });
  return config;
}

export function createQueueClient({ url, secret, hostId, fetch = globalThis.fetch, now = () => Date.now(), timeoutMs = REQUEST_TIMEOUT_MS, wait = sleep }) {
  if (!usableSecret(secret)) throw invalidConfig(`the queue secret must be at least ${MIN_SECRET_CHARS} characters`);
  if (typeof hostId !== "string" || !HOST_ID_PATTERN.test(hostId)) throw invalidConfig("hostId must be this host's id");
  const origin = new URL(url).origin;

  // The queue's reply, or { ok: false, reason: "lease_lost" }. Anything else
  // throws a QueueClientError that names no header or secret.
  async function call(method, path, payload) {
    const body = payload === undefined ? "" : JSON.stringify(payload);
    const headers = await signRequest(secret, { method, path, body, timestamp: now() });
    if (body) headers["content-type"] = "application/json";
    let response;
    try {
      response = await fetch(`${origin}${path}`, { method, headers, body: body || undefined, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      const why = error?.name === "TimeoutError" ? `no answer within ${timeoutMs} ms` : "network error";
      throw new QueueClientError("BUILDER_QUEUE_UNREACHABLE", `the builder queue could not be reached (${why})`);
    }
    let reply = null;
    try {
      reply = await response.json();
    } catch {
      // Not JSON; handled below.
    }
    if (response.status === 409 && reply?.ok === false && reply.reason === "lease_lost") return { ok: false, reason: "lease_lost" };
    if (response.ok && reply && typeof reply === "object") return reply;
    // A success whose body never arrived whole may still have committed:
    // retryable, so the same fence can collect the answer.
    if (response.ok) throw new QueueClientError("BUILDER_QUEUE_UNAVAILABLE", `the builder queue's answer to ${method} ${path} could not be read`, { status: response.status });
    const code = typeof reply?.error === "string" && /^[a-z_]{1,64}$/.test(reply.error) ? ` (${reply.error})` : "";
    throw new QueueClientError(
      response.status >= 500 ? "BUILDER_QUEUE_UNAVAILABLE" : "BUILDER_QUEUE_REFUSED",
      `the builder queue answered ${response.status}${code} to ${method} ${path}`,
      { status: response.status },
    );
  }

  async function report(path, payload) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await call("POST", path, payload);
      } catch (error) {
        if (!retryable(error) || attempt >= REPORT_RETRY_DELAYS_MS.length) throw error;
        await wait(REPORT_RETRY_DELAYS_MS[attempt]);
      }
    }
  }

  const lease = (job) => ({ hostId, itemKey: job.itemKey, fence: job.fence });
  // The queue's clock is not this host's; count the lease from when the
  // request was sent, by the time the queue said was left.
  const localExpiry = (sentAt, reply) => (Number.isFinite(reply.leaseRemainingMs) ? sentAt + reply.leaseRemainingMs : reply.leaseExpiresAt);

  const client = {
    hostId,
    // { claimed: true, job } or { claimed: false, reason: "empty" | "at_capacity" }.
    // job.localLeaseExpiresAt is the lease's end on this host's clock,
    // counted from when the claim was sent.
    async claim() {
      const sentAt = now();
      const reply = await call("POST", "/v1/claim", { hostId });
      if (reply.claimed && reply.job) reply.job.localLeaseExpiresAt = localExpiry(sentAt, reply.job);
      return reply;
    },
    // { ok: true, leaseExpiresAt, leaseRemainingMs, cancel } or { ok: false, reason: "lease_lost" }.
    heartbeat: (job) => call("POST", "/v1/heartbeat", lease(job)),
    // outcome: succeeded, failed (an agent failure; never retried), skipped or cancelled.
    complete: (job, { outcome, error } = {}) => report("/v1/complete", { ...lease(job), outcome, ...(error ? { error } : {}) }),
    // failed: true when the host could not run the job (counts as a try).
    release: (job, { failed = false, error, retryAfterMs } = {}) =>
      report("/v1/release", { ...lease(job), failed, ...(error ? { error } : {}), ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) }),
    stats: () => call("GET", "/v1/stats"),

    // Heartbeats until stop(): every everyMs, and at least three times per
    // remaining lease, so a shorter lease is still renewed in time. onCancel
    // runs once if the item's label is removed; onLost once if the lease is
    // gone (the host should stop the job: the queue may give it to another
    // lease). A timer ends the lease at its expiry by this host's clock, even
    // with a heartbeat still in flight; answers that arrive after that are
    // ignored.
    holdLease(job, { everyMs = HEARTBEAT_EVERY_MS, onCancel = () => {}, onLost = () => {} } = {}) {
      let expiresAt = job.localLeaseExpiresAt ?? job.leaseExpiresAt;
      let beatTimer = null;
      let expiryTimer = null;
      let beating = Promise.resolve();
      let cancelled = false;
      const clearTimers = () => {
        clearTimeout(beatTimer);
        clearTimeout(expiryTimer);
      };
      const handle = {
        stopped: false,
        lost: false,
        async stop() {
          handle.stopped = true;
          clearTimers();
          await beating;
        },
      };
      // A caller's handler, sync or async, must not stop the heartbeats or
      // leave an unhandled rejection; it is not awaited.
      const safely = (fn, ...args) => {
        try {
          const result = fn(...args);
          if (typeof result?.then === "function") result.then(undefined, () => {});
        } catch {
          // Ignored, as above.
        }
      };
      const lose = (reason) => {
        if (handle.stopped) return;
        handle.stopped = true;
        handle.lost = true;
        clearTimers();
        safely(onLost, reason);
      };
      const armExpiry = () => {
        clearTimeout(expiryTimer);
        expiryTimer = setTimeout(() => lose("lease_expired"), Math.max(0, expiresAt - now()));
        expiryTimer.unref?.();
      };
      const schedule = () => {
        if (handle.stopped) return;
        const delay = Math.min(everyMs, Math.max(MIN_HEARTBEAT_GAP_MS, Math.floor((expiresAt - now()) / 3)));
        beatTimer = setTimeout(() => {
          beating = beat();
        }, delay);
        beatTimer.unref?.();
      };
      const beat = async () => {
        const sentAt = now();
        try {
          const reply = await client.heartbeat(job);
          if (handle.stopped) return;
          if (!reply.ok) return lose(reply.reason);
          expiresAt = localExpiry(sentAt, reply);
          armExpiry();
          if (reply.cancel && !cancelled) {
            cancelled = true;
            safely(onCancel);
          }
        } catch {
          if (handle.stopped) return;
          if (now() >= expiresAt) return lose("lease_expired");
        }
        schedule();
      };
      armExpiry();
      schedule();
      return handle;
    },
  };
  return client;
}
