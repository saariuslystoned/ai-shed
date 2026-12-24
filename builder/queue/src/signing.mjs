// Host requests to the queue (claim, heartbeat, complete, release, stats)
// carry an HMAC-SHA256 over the timestamp, method, path and body, made with
// a secret shared by the Worker (a Wrangler secret) and each host (its
// shed.env). Requests more than MAX_SKEW_MS from the Worker's clock are
// refused. Used by both the Worker and the Node claim client; Web Crypto
// only.
export const TIMESTAMP_HEADER = "x-builder-queue-timestamp";
export const SIGNATURE_HEADER = "x-builder-queue-signature";
export const MAX_SKEW_MS = 5 * 60_000;
export const MIN_SECRET_CHARS = 32;
const SIGNATURE_PATTERN = /^v1=([0-9a-f]{64})$/;
const TIMESTAMP_PATTERN = /^[0-9]{10,16}$/;

const encoder = new TextEncoder();
const toHex = (bytes) => Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
const hexBytes = (hex) => Uint8Array.from(hex.match(/../g), (pair) => parseInt(pair, 16));

export const usableSecret = (secret) => typeof secret === "string" && secret.length >= MIN_SECRET_CHARS;

function signedBytes({ timestamp, method, path, body }) {
  const head = encoder.encode(`v1\n${timestamp}\n${method.toUpperCase()}\n${path}\n`);
  const tail = typeof body === "string" ? encoder.encode(body) : new Uint8Array(body ?? new ArrayBuffer(0));
  const bytes = new Uint8Array(head.length + tail.length);
  bytes.set(head);
  bytes.set(tail, head.length);
  return bytes;
}

const hmacKey = (secret, usage) =>
  crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [usage]);

// Whether hex (64 hex digits) is the HMAC-SHA256 of data under secret;
// crypto.subtle.verify compares in constant time. Also checks GitHub's
// X-Hub-Signature-256 (src/github.mjs).
export async function verifyHmacHex(secret, hex, data) {
  return crypto.subtle.verify("HMAC", await hmacKey(secret, "verify"), hexBytes(hex), data);
}

// Headers for one request; timestamp is milliseconds since the epoch.
export async function signRequest(secret, { method, path, body = "", timestamp = Date.now() }) {
  if (!usableSecret(secret)) throw new Error(`the queue secret must be at least ${MIN_SECRET_CHARS} characters`);
  const ts = String(timestamp);
  const signature = await crypto.subtle.sign("HMAC", await hmacKey(secret, "sign"), signedBytes({ timestamp: ts, method, path, body }));
  return { [TIMESTAMP_HEADER]: ts, [SIGNATURE_HEADER]: `v1=${toHex(signature)}` };
}

// "ok", "invalid", or "stale": correctly signed, but its timestamp is more
// than MAX_SKEW_MS from now, which usually means the host's clock is off.
export async function verifyRequest(secret, { method, path, body, timestamp, signature }, now = Date.now()) {
  const match = SIGNATURE_PATTERN.exec(String(signature ?? ""));
  const ts = String(timestamp ?? "");
  if (!usableSecret(secret) || !match || !TIMESTAMP_PATTERN.test(ts)) return "invalid";
  if (!(await verifyHmacHex(secret, match[1], signedBytes({ timestamp: ts, method, path, body })))) return "invalid";
  return Math.abs(now - Number(ts)) > MAX_SKEW_MS ? "stale" : "ok";
}
