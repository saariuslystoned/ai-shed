// Pure data contract shared by Node and the queue Worker. No filesystem or
// ambient environment, and no arbitrary env passthrough from a JSON file.
export const OWNER_PATTERN = /^[a-z0-9][a-z0-9-]{0,38}$/i;
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const label = /^[A-Za-z0-9_.@-]{1,64}$/;
const text = /^[^\s\x00-\x1f][^\x00-\x1f]*$/;
const absolute = /^(?:\/|[A-Za-z]:[\\/])[^\x00-\x1f]+$/;
const host = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i;
const origin = value => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value.replace(/\/$/, "");
  } catch { return false; }
};
const list = pattern => values => Array.isArray(values) &&
  values.every(value => typeof value === "string" && pattern.test(value)) &&
  new Set(values.map(value => value.toLowerCase())).size === values.length;
const schema = {
  version: value => value === 1,
  tenants: list(OWNER_PATTERN),
  originOwners: list(OWNER_PATTERN),
  reposRoot: absolute,
  publicHost: host,
  sessionBaseUrl: origin,
  commitAuthor: /^[^<>\r\n\0]+ <[^<>\s@]+@[^<>\s@]+>$/,
  claudeCallers: list(label),
  registration: { host, user: /^[a-z_][a-z0-9._-]*$/, directory: absolute, labels: list(/^[A-Za-z0-9_.@-]{1,59}$/) },
  builder: {
    appSlug: SLUG_PATTERN, legacyAppSlug: SLUG_PATTERN, callerLabel: label,
    reviewLogins: list(/^[a-z0-9][a-z0-9-]{0,38}(?:\[bot\])?$/i),
    queueUrl: origin, queueHost: SLUG_PATTERN, appId: /^[1-9][0-9]*$/,
  },
  shell: { host, owner: OWNER_PATTERN, oracleRoot: absolute, router: absolute, routerSchema: text, caller: label },
  gatewayConfig: absolute,
  stitch: { account: host, vault: text, item: text },
};

function validate(value, fields, path) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid ${path}`);
  for (const [key, entry] of Object.entries(value)) {
    if (!Object.hasOwn(fields, key)) throw new Error(`Unknown field in ${path}`);
    const rule = fields[key];
    const field = `${path}.${key}`;
    if (rule instanceof RegExp) {
      if (typeof entry !== "string" || !rule.test(entry)) throw new Error(`Invalid ${field}`);
    } else if (typeof rule === "function") {
      if (!rule(entry)) throw new Error(`Invalid ${field}`);
    } else {
      validate(entry, rule, field);
      if (key !== "builder" && !Object.keys(rule).every(k => Object.hasOwn(entry, k))) throw new Error(`Incomplete ${field}`);
    }
  }
}

export function validateConfig(value) {
  validate(value, schema, "config");
  if (value.version !== 1) throw new Error("Expected config.version 1");
  if (value.registration?.labels.length === 0) throw new Error("Empty registration.labels");
  return value;
}
