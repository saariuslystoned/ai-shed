// The builder queue's Durable Object: one instance (QUEUE_NAME) holds every
// item, so its caps count every host. Only the Worker reaches it, through
// the binding, after checking GitHub's signature or the host's.
import { HOST_ID_PATTERN, queueConfig, relayConfig } from "./config.mjs";
import { DELIVERY_ID_PATTERN, EVENT_NAME_PATTERN } from "./github.mjs";
import { OUTCOMES, QueueStore } from "./store.mjs";

export const QUEUE_NAME = "builder-queue";
export const ITEM_KEY_PATTERN = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9._-]{1,100}#[1-9][0-9]{0,15}$/;
const TOKEN_PATTERN = /^[A-Za-z0-9-]{1,100}$/;

const json = (body, status = 200) => Response.json(body, { status });
const invalid = (message) => json({ error: "invalid_request", message }, 400);
// Host ids and item keys are compared as stored text, so only strings pass.
const isHostId = (value) => typeof value === "string" && HOST_ID_PATTERN.test(value);
const isItemKey = (value) => typeof value === "string" && ITEM_KEY_PATTERN.test(value);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const validFence = (fence) => isObject(fence) && TOKEN_PATTERN.test(String(fence.token ?? ""))
  && Number.isSafeInteger(fence.generation) && fence.generation >= 1;
const optionalText = (value) => value === undefined || value === null || typeof value === "string";

function validDelivery(body) {
  if (typeof body.deliveryId !== "string" || !DELIVERY_ID_PATTERN.test(body.deliveryId)) return false;
  if (typeof body.event !== "string" || !EVENT_NAME_PATTERN.test(body.event)) return false;
  if (typeof body.action !== "string" || !optionalText(body.reason)) return false;
  if (body.target === null && body.instruction === null) return true;
  const { target, instruction } = body;
  return isObject(target) && isObject(instruction)
    && typeof target.repository === "string" && Number.isSafeInteger(target.number)
    && isItemKey(`${target.repository}#${target.number}`) && typeof target.isPull === "boolean"
    && ["label", "stop", "comment"].includes(instruction.type);
}

// For a lease request: the host, the item and the fence, or the reason not.
function leaseRequest(body) {
  if (!isHostId(body.hostId)) return { error: "hostId is not a host id" };
  if (!isItemKey(body.itemKey)) return { error: "itemKey is not an item key" };
  if (!validFence(body.fence)) return { error: "fence needs a token and a generation" };
  if (!optionalText(body.error)) return { error: "error must be text" };
  return { hostId: body.hostId, itemKey: body.itemKey, fence: { token: body.fence.token, generation: body.fence.generation } };
}

const leaseReply = (result) => json(result, result.ok ? 200 : 409);

export class BuilderQueue {
  constructor(ctx, env, { now = () => Date.now(), newToken } = {}) {
    this.now = now;
    // The App slug binds stored work to the App that admitted it (store.mjs).
    const { owners, slug, legacyAppSlug } = relayConfig(env);
    this.owners = owners;
    const config = { ...queueConfig(env), owners, appSlug: slug, legacyAppSlug };
    this.store = new QueueStore(ctx.storage, config, { now: now(), ...(newToken ? { newToken } : {}) });
  }

  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (!this.owners.size && ["/deliver", "/claim"].includes(pathname)) return json({ error: "relay_not_configured" }, 503);
    if (request.method === "GET" && pathname === "/stats") return json(this.store.stats(this.now()));
    if (request.method !== "POST") return json({ error: "not_found" }, 404);
    let body;
    try {
      body = await request.json();
    } catch {
      return invalid("the body is not JSON");
    }
    if (!isObject(body)) return invalid("the body is not an object");
    const now = this.now();
    switch (pathname) {
      case "/deliver":
        if (!validDelivery(body)) return invalid("not a delivery");
        if (body.target && !this.owners.has(body.target.repository.split("/")[0])) return json({ error: "owner_refused" }, 403);
        return json(this.store.deliver(body, now));
      case "/claim":
        if (!isHostId(body.hostId)) return invalid("hostId is not a host id");
        return json(this.store.claim(body.hostId, now));
      case "/heartbeat": {
        const lease = leaseRequest(body);
        if (lease.error) return invalid(lease.error);
        return leaseReply(this.store.heartbeat(lease.hostId, lease.itemKey, lease.fence, now));
      }
      case "/complete": {
        const lease = leaseRequest(body);
        if (lease.error) return invalid(lease.error);
        if (!OUTCOMES.includes(body.outcome)) return invalid(`outcome must be one of: ${OUTCOMES.join(", ")}`);
        return leaseReply(this.store.complete(lease.hostId, lease.itemKey, lease.fence, { outcome: body.outcome, error: body.error }, now));
      }
      case "/release": {
        const lease = leaseRequest(body);
        if (lease.error) return invalid(lease.error);
        if (body.failed !== undefined && typeof body.failed !== "boolean") return invalid("failed must be true or false");
        if (body.retryAfterMs !== undefined && !(Number.isSafeInteger(body.retryAfterMs) && body.retryAfterMs >= 0)) {
          return invalid("retryAfterMs must be a whole number of milliseconds");
        }
        const options = { failed: body.failed === true, error: body.error, retryAfterMs: body.retryAfterMs ?? 0 };
        return leaseReply(this.store.release(lease.hostId, lease.itemKey, lease.fence, options, now));
      }
      default:
        return json({ error: "not_found" }, 404);
    }
  }
}
