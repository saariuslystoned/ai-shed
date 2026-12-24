// Secret redaction shared by every broker and the shed runner. Brokers
// re-export these names, so callers that import them from a broker still work.

function redactCompletePrivateKeys(text) {
  const starts = /-----BEGIN [^-]+ PRIVATE KEY-----/gi;
  const ends = /-----END [^-]+ PRIVATE KEY-----/gi;
  let result = "", copiedThrough = 0;
  for (let start; (start = starts.exec(text));) {
    ends.lastIndex = starts.lastIndex;
    const end = ends.exec(text);
    if (!end) break;
    result += text.slice(copiedThrough, start.index) + "[redacted private key]";
    copiedThrough = ends.lastIndex;
    starts.lastIndex = copiedThrough;
  }
  return copiedThrough ? result + text.slice(copiedThrough) : text;
}

export function redactSensitive(value) {
  let text = String(value ?? "");
  text = redactCompletePrivateKeys(text);
  text = text.replace(
    /\b(authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|secret)\b\s*[:=]\s*Bearer\s+[A-Za-z0-9._~+/=-]+/gi,
    "$1=[redacted]",
  );
  text = text.replace(
    /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|secret|authorization)\b\s*[:=]\s*[^\s,;]+/gi,
    "$1=[redacted]",
  );
  text = text.replace(
    /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{12,})\b/g,
    "[redacted token]",
  );
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]");
  return text;
}

export function safeMessage(value, maxChars = 320) {
  const text = redactSensitive(value).replace(/\s+/g, " ").trim();
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

export const REDACTION_RULES = [
  // PEM private keys (RSA, EC, OPENSSH, ENCRYPTED, ...), including truncated blocks.
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, "[redacted private key]"],
  // Cloudflare Access service-token headers / fields.
  [/\b(cf-access-client-secret|cf_access_client_secret|access[_-]?client[_-]?secret|client[_-]?secret)(["']?\s*[:=]\s*["']?)[^\s"',;]+/gi, "$1$2[redacted]"],
  [/\b(cf-access-client-id|cf_access_client_id)(["']?\s*[:=]\s*["']?)[^\s"',;]+/gi, "$1$2[redacted]"],
  [/\b(cf-access-jwt-assertion|cf_authorization)(["']?\s*[:=]\s*["']?)[^\s"',;]+/gi, "$1$2[redacted]"],
  // Cloudflare API tokens / global key passed as headers or env.
  [/\b(x-auth-key|x-auth-user-service-key)(["']?\s*[:=]\s*["']?)[^\s"',;]+/gi, "$1$2[redacted]"],
  [/\b((?:CLOUDFLARE|CF)_[A-Z0-9_]*(?:TOKEN|KEY|SECRET)[A-Z0-9_]*)(["']?\s*[:=]\s*["']?)[^\s"',;]+/g, "$1$2[redacted]"],
  // Authorization headers of any scheme.
  [/\b(authorization|proxy-authorization)(["']?\s*[:=]\s*["']?)(?:Bearer|Basic|token|Bot)\s+[^\s"',;]+/gi, "$1$2[redacted]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer [redacted]"],
  // GitHub tokens (classic + fine-grained) and similar vendor-prefixed tokens.
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, "[redacted github token]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "[redacted github token]"],
  [/\b(?:sk|rk|pk)-(?:live-|test-|proj-|ant-)?[A-Za-z0-9_-]{16,}/g, "[redacted token]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, "[redacted token]"],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, "[redacted token]"],
  // AWS access key ids and secret keys.
  [/\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA)[0-9A-Z]{16}\b/g, "[redacted aws key id]"],
  [/\b(aws_secret_access_key|aws_session_token|secretaccesskey)(["']?\s*[:=]\s*["']?)[^\s"',;]+/gi, "$1$2[redacted]"],
  // JWTs (Access assertions, OAuth id tokens).
  // Start at the final scheme character, avoiding repeated unbounded scheme scans.
  [/([a-z0-9+.-]:\/\/)[^\s/:@]+:[^\s/@]+@/gi, "$1[redacted]@"],

];

// Scan complete field names once, then inspect the established credential
// labels. Consuming only the name/delimiter lets nested assignments remain
// visible without a repeated-prefix regex on long ordinary text.
function redactCredentialAssignments(text) {
  const fields = /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]+)(["']?[ \t]*[:=][ \t]*["']?)/g;
  const labels = /(?:^|[_-])(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|CREDENTIALS?|APIKEY)(?:$|[_-])/i;
  const value = /[^\s"',;]+/y;
  let result = "";
  let copiedThrough = 0;
  for (let match; (match = fields.exec(text));) {
    if (!labels.test(match[1]) || text.startsWith("[redacted", fields.lastIndex)) continue;
    value.lastIndex = fields.lastIndex;
    const found = value.exec(text);
    if (!found) continue;
    result += text.slice(copiedThrough, found.index) + "[redacted]";
    copiedThrough = value.lastIndex;
    fields.lastIndex = copiedThrough;
  }
  return copiedThrough ? result + text.slice(copiedThrough) : text;
}

const JWT_CHARACTER = /[\w-]/;

function* jwtSpans(text, minimumSuffix, ignoreCase) {
  const markers = new RegExp("\\.eyJ", ignoreCase ? "gi" : "g");
  const headerPattern = new RegExp(`\\beyJ[\\w-]{${minimumSuffix},}$`, ignoreCase ? "i" : "");
  for (const marker of text.matchAll(markers)) {
    let start = marker.index;
    while (start && JWT_CHARACTER.test(text[start - 1])) start -= 1;
    const header = headerPattern.exec(text.slice(start, marker.index));
    if (!header) continue;
    const payloadStart = marker.index + 4;
    let end = payloadStart;
    while (end < text.length && JWT_CHARACTER.test(text[end])) end += 1;
    if (end - payloadStart < minimumSuffix || text[end] !== ".") continue;
    const signatureStart = ++end;
    while (end < text.length && JWT_CHARACTER.test(text[end])) end += 1;
    if (end - signatureStart >= minimumSuffix) yield [start + header.index, end];
  }
}

export function hasJwt(text) {
  return !jwtSpans(text, 1, true).next().done;
}

export function redactJwt(text) {
  let result = "", copiedThrough = 0;
  for (const [start, end] of jwtSpans(text, 8, false)) {
    if (start < copiedThrough) continue;
    result += text.slice(copiedThrough, start) + "[redacted jwt]";
    copiedThrough = end;
  }
  return copiedThrough ? result + text.slice(copiedThrough) : text;
}

export function redactText(value) {
  let text = String(value ?? "");
  for (const [pattern, replacement] of REDACTION_RULES) text = text.replace(pattern, replacement);
  return redactSensitive(redactJwt(redactCredentialAssignments(text)));
}
