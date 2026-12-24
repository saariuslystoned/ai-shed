import { redactSensitive, redactText } from "../acp-runtime/redaction.mjs";

const SENSITIVE_KEY_PATTERN =
  /(?:^|[_.-])(auth|authorization|cookie|set-cookie|token|secret|password|passwd|passphrase|api[_-]?key|private[_-]?key|credential|credentials|bearer|jwt|session[_-]?id|client[_-]?secret|x-api-key)(?:$|[_.-])/i;

export function isSensitiveKey(key) {
  const normalized = String(key ?? "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2");
  return SENSITIVE_KEY_PATTERN.test(normalized);
}

const MAX_STRING_CHARS = 240;
const MAX_KEY_CHARS = 64;
const MAX_ARRAY_ITEMS = 20;
const MAX_OBJECT_KEYS = 24;
const MAX_DEPTH = 4;

export function redactString(value, maxChars = MAX_STRING_CHARS) {
  const scrubbed = redactSensitive(redactText(String(value ?? "")));
  if (scrubbed.length <= maxChars) return scrubbed;
  return `${scrubbed.slice(0, maxChars - 1)}…`;
}

export function redactKey(key, maxChars = MAX_KEY_CHARS) {
  const raw = String(key ?? "");
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, maxChars - 1)}…`;
}

export function redactValue(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  const kind = typeof value;
  if (kind === "string") return redactString(value);
  if (kind === "number" || kind === "boolean") return value;
  if (kind !== "object") return redactString(String(value));

  if (seen.has(value)) return "[circular]";
  if (depth >= MAX_DEPTH) return "[truncated]";
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      const slice = value.slice(0, MAX_ARRAY_ITEMS).map((item) => redactValue(item, depth + 1, seen));
      if (value.length > MAX_ARRAY_ITEMS) slice.push(`[+${value.length - MAX_ARRAY_ITEMS} more]`);
      return slice;
    }

    const entries = Object.entries(value);
    const out = {};
    for (const [key, item] of entries.slice(0, MAX_OBJECT_KEYS)) {
      const safeKey = redactKey(key);
      if (isSensitiveKey(key)) {
        out[safeKey] = "[redacted]";
      } else {
        out[safeKey] = redactValue(item, depth + 1, seen);
      }
    }
    if (entries.length > MAX_OBJECT_KEYS) {
      out.__truncatedKeys = entries.length - MAX_OBJECT_KEYS;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function redactHeaders(headers) {
  if (!headers || typeof headers !== "object") return {};
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    if (isSensitiveKey(key) || /^cf-access-/i.test(key)) {
      out[key] = "[redacted]";
    } else {
      out[key] = redactString(value, 120);
    }
  }
  return out;
}
