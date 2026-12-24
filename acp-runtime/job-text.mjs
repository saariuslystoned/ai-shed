import { redactText } from "./redaction.mjs";

// Prompt and steer bounds plus job-progress text shared by every broker and
// the shed runner. Brokers re-export these names for their existing callers.
export const MAX_PROMPT_CHARS = 20_000;
export const MAX_STEER_CHARS = 8_000;

export function formatAge(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "0s";
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

export function summarizeToolCall(event) {
  const tool = event?.title || event?.tool || event?.name || event?.kind || "tool_call";
  let summary = "";
  const rawInput = event?.rawInput ?? event?.input;
  if (typeof rawInput === "string") {
    summary = rawInput;
  } else if (rawInput && typeof rawInput === "object") {
    if (typeof rawInput.command === "string") {
      summary = rawInput.command;
      if (Array.isArray(rawInput.args)) summary += ` ${rawInput.args.join(" ")}`;
    } else if (typeof rawInput.cmd === "string") {
      summary = rawInput.cmd;
    } else if (typeof rawInput.query === "string") {
      summary = rawInput.query;
    } else if (typeof rawInput.path === "string" || typeof rawInput.file === "string") {
      summary = rawInput.path ?? rawInput.file;
    } else {
      try {
        summary = JSON.stringify(rawInput);
      } catch {
        summary = String(rawInput);
      }
    }
  } else if (typeof event?.text === "string" && event.text) {
    const colonIdx = event.text.indexOf(":");
    summary = colonIdx >= 0 ? event.text.slice(colonIdx + 1).trim() : event.text;
  } else if (typeof event?.summary === "string") {
    summary = event.summary;
  }
  const redacted = redactText(summary).replace(/\s+/g, " ").trim();
  const bounded = redacted.length > 200 ? `${redacted.slice(0, 199)}…` : redacted;
  return { tool, summary: bounded };
}

// One line for the job-progress text about steers whose delivery is not
// proved. `steered: true` only means the message was accepted; `reached`
// says whether the agent's next turn started with it. Returns null when
// every steer is accounted for.
export function describeSteerDelivery(steers, { terminal = false } = {}) {
  if (!Array.isArray(steers) || steers.length === 0) return null;
  const unreached = steers.filter((s) => s?.reached === false).map((s) => s.steer_id);
  const unknown = steers.filter((s) => s?.reached_unknown === true).map((s) => s.steer_id);
  const parts = [];
  if (unreached.length) {
    parts.push(
      terminal
        ? `Task ended before the agent read ${unreached.length} steer(s) (${unreached.join(", ")}); re-dispatch them, they were never consumed.`
        : `${unreached.length} steer(s) accepted but not yet read by the agent (${unreached.join(", ")}).`,
    );
  }
  if (unknown.length) {
    parts.push(`Delivery unknown for ${unknown.length} steer(s) (${unknown.join(", ")}): this harness exposes no turn boundary.`);
  }
  return parts.length ? parts.join(" ") : null;
}

// Delivery of a steer started as a runtime turn. `promptStarted` (the
// acpx turn's promise) resolves when the agent's prompt carrying the
// instruction starts: that is the only boundary counted as "reached".
// Returns { reached: true, reachedAt } when it has already resolved,
// { reached: false, later } while it is pending (later resolves to the
// reached time), and { reached: null } when the turn exposes no boundary.
// A rejection before acceptance is thrown, as the old awaited call did.
export async function promptStartedDelivery(promptStarted, nowIso = () => new Date().toISOString()) {
  if (!promptStarted || typeof promptStarted.then !== "function") return { reached: null };
  const later = Promise.resolve(promptStarted).then(() => nowIso());
  later.catch(() => {});
  const pending = Symbol("pending");
  const first = await Promise.race([later, new Promise((resolve) => setImmediate(() => resolve(pending)))]);
  if (first === pending) return { reached: false, later };
  return { reached: true, reachedAt: first };
}

// Reads what a broker's steer reply says about delivery. Only an explicit
// boolean counts; a reply without one means the adapter exposes no turn
// boundary, so delivery is unknown (null), never assumed.
export function brokerSteerDelivery(reply) {
  if (reply?.reached === true) {
    const reachedAt = reply.reached_at ?? reply.reachedAt;
    return { reached: true, ...(typeof reachedAt === "string" ? { reachedAt } : {}) };
  }
  if (reply?.reached === false) {
    // An in-process broker may hand back its pending boundary directly.
    return typeof reply.later?.then === "function" ? { reached: false, later: reply.later } : { reached: false };
  }
  return { reached: null };
}
