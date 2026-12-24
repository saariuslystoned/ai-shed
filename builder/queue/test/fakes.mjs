// Fakes for the queue's tests: Durable Object storage on node:sqlite, a
// Durable Object namespace that runs BuilderQueue in process, and signed
// GitHub deliveries. No Cloudflare runtime, network or real secret.
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { BuilderQueue } from "../src/queue-do.mjs";

export const WEBHOOK_SECRET = "test-webhook-secret";
export const QUEUE_SECRET = "q".repeat(40);
export const HOST = "worker-1";

// ctx.storage as a SQLite-backed Durable Object sees it: sql.exec with
// bindings, a cursor with toArray() and one(), and transactionSync that
// rolls back when its callback throws. Like workerd, it refuses bindings
// that are not strings, numbers, null or bytes.
export function createStorage() {
  const db = new DatabaseSync(":memory:");
  let depth = 0;
  const binding = (value) => {
    if (value === null || typeof value === "string" || typeof value === "number" || value instanceof Uint8Array) return value;
    throw new TypeError(`unsupported SQL binding: ${typeof value}`);
  };
  return {
    db,
    sql: {
      exec(query, ...bindings) {
        const rows = db.prepare(query).all(...bindings.map(binding)).map((row) => ({ ...row }));
        return {
          toArray: () => rows,
          one() {
            if (rows.length !== 1) throw new Error(`expected exactly one row, got ${rows.length}`);
            return rows[0];
          },
        };
      },
    },
    transactionSync(fn) {
      if (depth > 0) return fn();
      db.exec("BEGIN");
      depth += 1;
      try {
        const result = fn();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      } finally {
        depth -= 1;
      }
    },
  };
}

// env.BUILDER_QUEUE: every name maps to one in-process BuilderQueue, the
// way the Worker always asks for the same instance. Requests pass through
// real Request and Response objects.
export function createNamespace(env, { now = () => Date.now(), newToken } = {}) {
  const storage = createStorage();
  const instance = new BuilderQueue({ storage }, env, { now, ...(newToken ? { newToken } : {}) });
  const names = [];
  return {
    storage,
    instance,
    names,
    idFromName(name) {
      names.push(name);
      return { name };
    },
    get() {
      return { fetch: (input, init) => instance.fetch(new Request(input, init)) };
    },
  };
}

export function gitHubSignature(body, secret = WEBHOOK_SECRET) {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

let deliveryCounter = 0;
export function webhookRequest(event, payload, { deliveryId = `delivery-${++deliveryCounter}`, secret = WEBHOOK_SECRET, signature } = {}) {
  const body = JSON.stringify(payload);
  return new Request("https://queue.example.invalid/webhook/github", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-github-delivery": deliveryId,
      "x-hub-signature-256": signature ?? gitHubSignature(body, secret),
    },
    body,
  });
}

const REPOSITORY = { full_name: "Example-Org/Site", default_branch: "main" };
const person = (login = "carol") => ({ login, type: "User" });

export function labelEvent({ action = "labeled", label = "test-app", number = 7, pull = false, sender = person(), repository = REPOSITORY } = {}) {
  const item = { number, state: "open", labels: [], updated_at: "2026-10-18T17:00:00Z" };
  return pull
    ? { action, label: { name: label }, pull_request: item, repository, sender }
    : { action, label: { name: label }, issue: item, repository, sender };
}

export function commentEvent({ body = "@test-app add a dark mode toggle", number = 7, pull = false, association = "MEMBER", id = 501, sender = person(), action = "created", repository = REPOSITORY } = {}) {
  return {
    action,
    issue: { number, state: "open", labels: [], ...(pull ? { pull_request: { url: "https://api.github.com/x" } } : {}) },
    comment: { id, body, author_association: association, html_url: `https://github.com/example-org/site/issues/${number}#issuecomment-${id}`, created_at: "2026-10-18T17:00:00Z" },
    repository,
    sender,
  };
}

export { person };
