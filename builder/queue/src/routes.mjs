// The builder queue's HTTP routes, served
// by src/worker.mjs:
// - POST /webhook/github: the relay. It checks GitHub's signature, reads
//   the delivery (src/github.mjs) and records it in the Durable Object
//   before answering 200; a redelivery is a duplicate.
// - /v1/claim, /v1/heartbeat, /v1/complete, /v1/release, /v1/stats: the
//   hosts' routes, signed with the shared queue secret (src/signing.mjs).
// - GET /health.
// Secrets (Wrangler secrets, never vars): GITHUB_WEBHOOK_SECRET and
// BUILDER_QUEUE_SECRET. Without one, its routes answer 503.
import { relayConfig } from "./config.mjs";
import { DELIVERY_ID_PATTERN, EVENT_NAME_PATTERN, readDelivery, verifyGitHubSignature } from "./github.mjs";
import { QUEUE_NAME } from "./queue-do.mjs";
import { SIGNATURE_HEADER, TIMESTAMP_HEADER, usableSecret, verifyRequest } from "./signing.mjs";


export const WEBHOOK_PATH = "/webhook/github";
export const HOST_ROUTES = Object.freeze({
  "/v1/claim": "POST",
  "/v1/heartbeat": "POST",
  "/v1/complete": "POST",
  "/v1/release": "POST",
  "/v1/stats": "GET",
});
// GitHub caps a payload at 25 MB; the events read here are far smaller.
export const MAX_WEBHOOK_BYTES = 2 * 1024 * 1024;
export const MAX_HOST_BODY_BYTES = 64 * 1024;

const json = (body, status = 200) => Response.json(body, { status });
const queueStub = (env) => env.BUILDER_QUEUE.get(env.BUILDER_QUEUE.idFromName(QUEUE_NAME));

// The body, or null once it passes max bytes.
async function readBody(request, max) {
  if (Number(request.headers.get("content-length") ?? 0) > max) return null;
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

// The Durable Object's answer, or null when it could not be reached.
async function callQueue(env, path, init) {
  try {
    return await queueStub(env).fetch(`https://queue.internal${path}`, init);
  } catch {
    return null;
  }
}

async function toQueue(env, path, init) {
  const response = await callQueue(env, path, init);
  if (!response) return json({ error: "queue_unavailable" }, 503);
  return new Response(response.body, { status: response.status, headers: { "content-type": "application/json" } });
}

async function relay(request, env) {
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (!env.GITHUB_WEBHOOK_SECRET) return json({ error: "relay_not_configured" }, 503);
  const body = await readBody(request, MAX_WEBHOOK_BYTES);
  if (body === null) return json({ error: "payload_too_large" }, 413);
  if (!(await verifyGitHubSignature(env.GITHUB_WEBHOOK_SECRET, body, request.headers.get("x-hub-signature-256")))) {
    return json({ error: "invalid_signature" }, 401);
  }
  const deliveryId = request.headers.get("x-github-delivery") ?? "";
  const event = request.headers.get("x-github-event") ?? "";
  if (!DELIVERY_ID_PATTERN.test(deliveryId) || !EVENT_NAME_PATTERN.test(event)) return json({ error: "missing_delivery_headers" }, 400);
  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
  const read = readDelivery(event, payload, relayConfig(env));
  const recorded = await callQueue(env, "/deliver", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ deliveryId, event, ...read }),
  });
  // Not recorded: no 200, so the delivery shows as failed and can be redelivered.
  if (!recorded?.ok) return json({ error: "not_recorded" }, 503);
  const { duplicate, result, reason } = await recorded.json();
  return json({ ok: true, duplicate, result, reason });
}

async function hostRoute(request, env, url) {
  if (request.method !== HOST_ROUTES[url.pathname]) return json({ error: "method_not_allowed" }, 405);
  if (!usableSecret(env.BUILDER_QUEUE_SECRET)) return json({ error: "queue_not_configured" }, 503);
  const body = await readBody(request, MAX_HOST_BODY_BYTES);
  if (body === null) return json({ error: "payload_too_large" }, 413);
  const verdict = await verifyRequest(env.BUILDER_QUEUE_SECRET, {
    method: request.method,
    path: url.pathname + url.search,
    body,
    timestamp: request.headers.get(TIMESTAMP_HEADER),
    signature: request.headers.get(SIGNATURE_HEADER),
  });
  if (verdict === "stale") return json({ error: "clock_skew" }, 401);
  if (verdict !== "ok") return json({ error: "invalid_signature" }, 401);
  const path = url.pathname.slice("/v1".length);
  if (request.method === "GET") return toQueue(env, path, { method: "GET" });
  return toQueue(env, path, { method: "POST", headers: { "content-type": "application/json" }, body });
}

export async function handleRequest(request, env) {
  const url = new URL(request.url);
  // Callers use the custom domain only.
  if (url.hostname.endsWith(".workers.dev")) return json({ error: "not_found" }, 404);
  if (url.pathname === "/health") return request.method === "GET" ? json({ ok: true }) : json({ error: "method_not_allowed" }, 405);
  if ((url.pathname === WEBHOOK_PATH || url.pathname === "/v1/claim") && !relayConfig(env).owners.size) {
    return json({ error: "relay_not_configured" }, 503);
  }
  if (url.pathname === WEBHOOK_PATH) return relay(request, env);
  if (Object.hasOwn(HOST_ROUTES, url.pathname)) return hostRoute(request, env, url);
  return json({ error: "not_found" }, 404);
}
