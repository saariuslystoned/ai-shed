import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { BridgeError } from "../timeout.mjs";
import { redactSensitive } from "../redaction.mjs";

export function modelId(value) {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,119}$/.test(value)
    && redactSensitive(value) === value ? value : null;
}

function unavailable() {
  return new BridgeError("MODEL_UNAVAILABLE", "Could not verify the worker's model catalog");
}

function catalog(ids, selected) {
  const models = [...new Set(ids.filter(modelId))];
  if (!models.length || models.length > 512) throw unavailable();
  return { models, defaultModel: models.includes(selected) ? selected : null };
}

// One in-flight probe per broker. Brief negative caching bounds failed probes.
// Discover in a private empty directory, never in a caller-controlled repository.
const probes = new WeakMap();
export function workerCatalog(broker) {
  const prior = probes.get(broker);
  if (prior && prior.expires > Date.now()) return prior.promise;
  const entry = { expires: Infinity };
  probes.set(broker, entry);
  entry.promise = probe(broker).then(result => {
    entry.expires = Date.now() + 300_000;
    return result;
  }, () => {
    entry.expires = Date.now() + 15_000;
    throw unavailable();
  });
  return entry.promise;
}

async function probe(broker) {
  const workspace = await mkdtemp(join(tmpdir(), "shed-models-"));
  try {
    if (broker.codexCatalog) return await broker.codexCatalog(workspace);
    const report = await broker.discover({ workspace, includeModelIds: true });
    return catalog(report.model.availableModelIds, report.model.selectedModelId);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

// Read only model/list. No threads, turns, login flow or provider calls.
export async function codexCatalog(child) {
  const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  const lines = createInterface({ input: child.stdout });
  const send = (id, method, params) => child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
  const stop = () => lines.close();
  child.once("error", stop);
  child.stdin.on("error", stop);
  const rows = [];
  try {
    let id = 1;
    const responses = lines[Symbol.asyncIterator]();
    send(id, "initialize", { clientInfo: { name: "shed", version: "1.0.0" } });
    let bytes = 0;
    for await (const line of responses) {
      if ((bytes += Buffer.byteLength(line)) > 2_000_000) break;
      const msg = JSON.parse(line);
      if (msg.id !== id || msg.method) continue;
      if (msg.error || !msg.result) break;
      if (id > 1) {
        rows.push(...msg.result.data);
        if (!msg.result.nextCursor) {
          const defaults = rows.filter(r => r.isDefault);
          return catalog(rows.map(r => r.model), defaults.length === 1 ? defaults[0].model : null);
        }
      }
      if (id > 8) break;
      send(++id, "model/list", { limit: 100, cursor: msg.result.nextCursor ?? null });
    }
    throw unavailable();
  } finally {
    clearTimeout(timer);
    lines.close();
    child.stdin.destroy();
    child.kill("SIGKILL");
  }
}
