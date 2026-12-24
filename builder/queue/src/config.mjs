// The builder queue's settings (golive-005, golive-006), read from the
// Worker's vars. A missing or invalid value falls back to its default rather
// than failing open; every value here is a limit or a timing, never a secret.
import { OWNER_PATTERN, SLUG_PATTERN, validateConfig } from "../../../acp-runtime/config-schema.mjs";
export { OWNER_PATTERN };
export const DEFAULT_MAX_RUNNING = 2;
// The shed already holds one task per repository at a time (its repo lock).
export const DEFAULT_MAX_RUNNING_PER_REPO = 1;
// A host heartbeats well inside this; a lease not renewed for this long is
// treated as a dead host.
export const DEFAULT_LEASE_MS = 3 * 60_000;
// No lease outlives this, however often it is renewed. An agent task is
// capped at 4 hours (acp-runtime/timeout.mjs MAX_TIMEOUT_MS), so a live job
// never reaches it.
export const DEFAULT_MAX_LEASE_MS = 6 * 60 * 60_000;
// A dead host's job is tried again after these delays, then parked for a
// maintainer (golive-006): three leases in all.
export const DEFAULT_RETRY_DELAYS_MS = Object.freeze([2 * 60_000, 15 * 60_000]);

// A claiming host's id.
export const HOST_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MAX_RETRY_DELAY_MS = 24 * 60 * 60_000;

const positiveInt = (value, fallback, max = Number.MAX_SAFE_INTEGER) => {
  const text = typeof value === "number" ? String(value) : String(value ?? "").trim();
  if (!/^[0-9]{1,15}$/.test(text)) return fallback;
  const parsed = Number(text);
  return parsed >= 1 && parsed <= max ? parsed : fallback;
};

function retryDelays(value) {
  const text = String(value ?? "").trim();
  if (!text) return [...DEFAULT_RETRY_DELAYS_MS];
  const delays = text.split(",").map((part) => positiveInt(part, NaN, MAX_RETRY_DELAY_MS));
  return delays.length <= 10 && delays.every(Number.isFinite) ? delays : [...DEFAULT_RETRY_DELAYS_MS];
}

export function queueConfig(env = {}) {
  const leaseMs = positiveInt(env.BUILDER_QUEUE_LEASE_MS, DEFAULT_LEASE_MS);
  return {
    maxRunning: positiveInt(env.BUILDER_QUEUE_MAX_RUNNING, DEFAULT_MAX_RUNNING),
    maxRunningPerRepo: positiveInt(env.BUILDER_QUEUE_MAX_RUNNING_PER_REPO, DEFAULT_MAX_RUNNING_PER_REPO),
    leaseMs,
    maxLeaseMs: Math.max(leaseMs, positiveInt(env.BUILDER_QUEUE_MAX_LEASE_MS, DEFAULT_MAX_LEASE_MS)),
    retryDelaysMs: retryDelays(env.BUILDER_QUEUE_RETRY_DELAYS_MS),
  };
}

// Who the relay acts for: the App's slug (its label, its handle and its
// `<slug>[bot]` login) and the repository owners it accepts events from. With
// no valid registry, refuse the entire binding, not just the invalid entries.
export function relayConfig(env = {}) {
  const disabled = { slug: "", owners: new Set() };
  try {
    const binding = env.AI_SHED_CONFIG;
    const config = binding === undefined ? {} : validateConfig(typeof binding === "string" ? JSON.parse(binding) : binding);
    const slug = (env.AI_SHED_BUILDER_APP_SLUG ?? env.BUILDER_APP_SLUG ?? config.builder?.appSlug ?? "").trim().toLowerCase();
    const legacyAppSlug = env.AI_SHED_BUILDER_LEGACY_APP_SLUG ?? env.BUILDER_LEGACY_APP_SLUG ?? config.builder?.legacyAppSlug;
    const raw = env.AI_SHED_BUILDER_REPO_OWNERS ?? env.BUILDER_REPO_OWNERS ?? config.tenants?.join(",") ?? "";
    const owners = raw.toLowerCase().split(/[\s,]+/).filter(Boolean);
    if (!SLUG_PATTERN.test(slug) || !owners.length || !owners.every(owner => OWNER_PATTERN.test(owner))) return disabled;
    if (legacyAppSlug !== undefined && !SLUG_PATTERN.test(legacyAppSlug)) return disabled;
    return { slug, owners: new Set(owners), ...(legacyAppSlug ? { legacyAppSlug } : {}) };
  } catch {
    return disabled;
  }
}
