import { randomBytes } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { CALLER_LABEL_PATTERN } from "../access-auth.mjs";
import { BridgeError } from "../timeout.mjs";

// Per-caller default harness (slice2-002). Each Access caller label may have a
// default harness that shed_task_run uses when the caller omits one. Callers
// save their own with shed_set_default_harness into <stateDir>/caller-defaults.json;
// the owner can set or clear any caller's default in CALLER_DEFAULT_HARNESS_ENV,
// and owner config wins over saved state. With neither, nothing runs.
export const CALLER_DEFAULT_HARNESS_ENV = "SAARIUS_ACP_CALLER_DEFAULT_HARNESS";
export const CALLER_DEFAULTS_FILE = "caller-defaults.json";
// Owner value that clears a caller's default whatever the caller saved.
export const CLEARED_HARNESS = "none";

// "<label>=<harness>" or "<label>=none", separated by commas or whitespace.
// Returns label -> harness, or label -> null for a cleared default.
export function parseOwnerDefaults(raw, harnesses) {
  const defaults = new Map();
  const invalid = () => new BridgeError(
    "CALLER_DEFAULTS_INVALID",
    `${CALLER_DEFAULT_HARNESS_ENV} entries must be <caller-label>=<harness> (${harnesses.join(", ")}) or <caller-label>=${CLEARED_HARNESS}, each label once`,
  );
  for (const entry of String(raw ?? "").split(/[\s,]+/).filter(Boolean)) {
    const index = entry.indexOf("=");
    const label = entry.slice(0, index);
    const value = entry.slice(index + 1).toLowerCase();
    if (index <= 0 || !CALLER_LABEL_PATTERN.test(label) || defaults.has(label)) throw invalid();
    if (value === CLEARED_HARNESS) defaults.set(label, null);
    else if (harnesses.includes(value)) defaults.set(label, value);
    else throw invalid();
  }
  return defaults;
}

export class CallerDefaults {
  constructor({ stateDir, harnesses, owner = new Map(), now = () => new Date() }) {
    this.file = path.join(stateDir, CALLER_DEFAULTS_FILE);
    this.harnesses = harnesses;
    this.owner = owner;
    this.now = now;
    // label -> { harness, updatedAt, requestedBy } as saved by callers.
    this.saved = new Map();
    this.writes = Promise.resolve();
  }

  async load() {
    let text;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return this;
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    if (!parsed || typeof parsed.callers !== "object" || parsed.callers === null || Array.isArray(parsed.callers)) {
      throw new BridgeError("CALLER_DEFAULTS_UNREADABLE", `${CALLER_DEFAULTS_FILE} in the shed state directory is not a valid caller defaults file; fix or remove it`);
    }
    this.saved = new Map(Object.entries(parsed.callers).filter(([label, entry]) => CALLER_LABEL_PATTERN.test(label) && typeof entry?.harness === "string"));
    return this;
  }

  ownerSets(label) {
    return this.owner.has(label);
  }

  // { harness, source }: source is "owner" or "caller", or null when unset.
  // A saved harness that left the registry counts as unset.
  resolve(label) {
    if (this.owner.has(label)) return { harness: this.owner.get(label), source: "owner" };
    const harness = this.saved.get(label)?.harness;
    return this.harnesses.includes(harness) ? { harness, source: "caller" } : { harness: null, source: null };
  }

  // Saves (harness) or clears (null) one caller's default. Writes are
  // serialized and atomic, and memory changes only after the file does.
  set(label, harness, { requestedBy } = {}) {
    const write = this.writes.then(async () => {
      const next = new Map(this.saved);
      if (harness) next.set(label, { harness, updatedAt: this.now().toISOString(), requestedBy });
      else next.delete(label);
      const tmp = `${this.file}.${randomBytes(4).toString("hex")}.tmp`;
      try {
        await writeFile(tmp, `${JSON.stringify({ version: 1, callers: Object.fromEntries(next) }, null, 2)}\n`, { mode: 0o600 });
        await rename(tmp, this.file);
      } catch (error) {
        await rm(tmp, { force: true }).catch(() => {});
        throw error;
      }
      this.saved = next;
    });
    this.writes = write.catch(() => {});
    return write;
  }
}
