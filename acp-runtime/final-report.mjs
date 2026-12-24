import { redactJwt, redactSensitive } from "./redaction.mjs";

export const HANDOFF_OPEN_MARKER = "<ai-shed-handoff>";
export const HANDOFF_CLOSE_MARKER = "</ai-shed-handoff>";
export const MAX_HANDOFF_CHARS = 2_400;

export const FINAL_REPORT_PROMPT = [
  `Finish with one concise final handoff only between standalone lines ${HANDOFF_OPEN_MARKER} and ${HANDOFF_CLOSE_MARKER}; begin the opening marker on a new line even if this is a new message.`,
  "Never put progress, thoughts, or tool output inside those markers.",
  "The closing marker must be the end of your response, followed only by whitespace.",
].join(" ");

export function appendFinalReportPrompt(taskPrompt) {
  return `${taskPrompt}\n\n${FINAL_REPORT_PROMPT}`;
}

function countOccurrences(value, needle) {
  return value.split(needle).length - 1;
}

function framedReport(value) {
  if (typeof value !== "string") return null;
  if (
    countOccurrences(value, HANDOFF_OPEN_MARKER) !== 1 ||
    countOccurrences(value, HANDOFF_CLOSE_MARKER) !== 1
  ) return null;

  // ACP concatenation can join progress text directly to the unique opener.
  const openIndex = value.indexOf(HANDOFF_OPEN_MARKER);
  const contentStart = openIndex + HANDOFF_OPEN_MARKER.length;
  const openingLineEnd = value.slice(contentStart).match(/^\r?\n/);
  if (!openingLineEnd) return null;

  const closeIndex = value.indexOf(HANDOFF_CLOSE_MARKER, contentStart);
  if (closeIndex === 0 || !/[\r\n]$/.test(value.slice(contentStart, closeIndex))) return null;
  const trailing = value.slice(closeIndex + HANDOFF_CLOSE_MARKER.length);
  if (trailing.trim() !== "") return null;

  const report = value.slice(contentStart + openingLineEnd[0].length, closeIndex).trim();
  return report || null;
}

// The placeholder each broker puts in job.handoff when the agent ended its
// turn with no text ("<Harness> ACP completed without a textual handoff.").
// An empty handoff or this placeholder is no result payload: the shed records
// such a task as completed_unreported, never as a success.
export const NO_HANDOFF_PLACEHOLDER = /^[A-Za-z][\w .-]{0,40} ACP completed without a textual handoff\.$/;

export function isUnreportedHandoff(handoff) {
  const text = typeof handoff === "string" ? handoff.trim() : "";
  return !text || NO_HANDOFF_PLACEHOLDER.test(text);
}

export function compactHandoff(value, emptyMessage) {
  const safeText = redactJwt(redactSensitive(typeof value === "string" ? value : ""));
  const report = framedReport(safeText);
  const candidate = report !== null && report.length <= MAX_HANDOFF_CHARS ? report : safeText;
  const safe = candidate.trim();
  if (!safe) return emptyMessage;
  return safe.length > MAX_HANDOFF_CHARS
    ? `…${safe.slice(-(MAX_HANDOFF_CHARS - 1))}`
    : safe;
}
