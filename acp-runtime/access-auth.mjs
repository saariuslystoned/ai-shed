import { createHash, createHmac, createPublicKey, randomBytes, timingSafeEqual, verify as verifySignature } from "node:crypto";
import { BridgeError } from "./timeout.mjs";

// Per-caller authentication for remote-shed mode. Callers reach the loopback
// HTTP shed through either:
// 1. Cloudflare Tunnel + Access: Access admits a service token and forwards a
//    signed RS256 JWT in Cf-Access-Jwt-Assertion whose common_name maps to a
//    caller label in SAARIUS_ACP_REMOTE_CALLERS.
// 2. Tailscale Serve over a narrow tailnet grant: callers present an
//    Authorization: Bearer <token> header whose SHA-256 hex digest maps to a
//    caller label in SAARIUS_ACP_TAILNET_CALLERS. Spoofable proxy headers
//    (such as Tailscale-User-Login) are never trusted on loopback because
//    untrusted local agent users (shed-agent) can reach 127.0.0.1 directly.
// Either mode or both modes may be configured; unset auth refuses to start.
// Only caller labels are ever logged; tokens, secrets, and presented digests never are.
export const ACCESS_TEAM_DOMAIN_ENV = "SAARIUS_ACP_ACCESS_TEAM_DOMAIN";
export const ACCESS_AUD_ENV = "SAARIUS_ACP_ACCESS_AUD";
export const REMOTE_CALLERS_ENV = "SAARIUS_ACP_REMOTE_CALLERS";
export const TAILNET_CALLERS_ENV = "SAARIUS_ACP_TAILNET_CALLERS";
export const TAILNET_VIEWERS_ENV = "SAARIUS_ACP_TAILNET_VIEWERS";
export const TAILNET_GROKBOT_RECEIPTS_ENV = "SAARIUS_ACP_TAILNET_GROKBOT_RECEIPTS";
export const VIEWER_ACCESS_AUD_ENV = "SAARIUS_ACP_VIEWER_ACCESS_AUD";
export const VIEWER_EMAILS_ENV = "SAARIUS_ACP_VIEWER_EMAILS";
export const ACCESS_JWT_HEADER = "cf-access-jwt-assertion";
export const AUTHORIZATION_HEADER = "authorization";
export const VIEWER_COOKIE_NAME = "shed_viewer";
export const VIEWER_COOKIE_TTL_S = 12 * 60 * 60;
const TEAM_DOMAIN_PATTERN = /^[a-z0-9-]+\.cloudflareaccess\.com$/;
// Caller labels (and the shed's requested_by) share this shape.
export const CALLER_LABEL_PATTERN = /^[A-Za-z0-9_.@-]{1,64}$/;
const CLIENT_ID_PATTERN = /^[A-Za-z0-9._-]{8,128}$/;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/i;
const BEARER_TOKEN_PATTERN = /^Bearer[ \t]+([A-Za-z0-9._~+/=-]{16,512})$/i;
const EMAIL_PATTERN = /^[^\s@,]{1,64}@[a-z0-9.-]{1,253}$/;
const JWKS_TTL_MS = 10 * 60 * 1000;
const CLOCK_SKEW_S = 60;

export function parseRemoteCallers(raw) {
  const callers = new Map();
  for (const entry of String(raw ?? "").split(/[\s,]+/).filter(Boolean)) {
    const index = entry.indexOf("=");
    const clientId = entry.slice(0, index);
    const label = entry.slice(index + 1);
    if (index <= 0 || !CLIENT_ID_PATTERN.test(clientId) || !CALLER_LABEL_PATTERN.test(label)) {
      throw new BridgeError("REMOTE_CALLERS_INVALID", `${REMOTE_CALLERS_ENV} entries must be <access-client-id>=<label>`);
    }
    callers.set(clientId, label);
  }
  if (callers.size === 0) {
    throw new BridgeError("REMOTE_CALLERS_REQUIRED", `${REMOTE_CALLERS_ENV} must name at least one Access service token`);
  }
  return callers;
}

export function parseTailnetCallers(
  raw,
  {
    envName = TAILNET_CALLERS_ENV,
    invalidCode = "TAILNET_CALLERS_INVALID",
    requiredCode = "TAILNET_CALLERS_REQUIRED",
  } = {},
) {
  const callers = new Map();
  for (const entry of String(raw ?? "").split(/[\s,]+/).filter(Boolean)) {
    const index = entry.indexOf("=");
    const rawDigest = entry.slice(0, index);
    const label = entry.slice(index + 1);
    if (index <= 0 || !SHA256_HEX_PATTERN.test(rawDigest) || !CALLER_LABEL_PATTERN.test(label)) {
      throw new BridgeError(invalidCode, `${envName} entries must be <token-sha256-hex>=<label>`);
    }
    const digestHex = rawDigest.toLowerCase();
    if (callers.has(digestHex)) {
      throw new BridgeError(invalidCode, `${envName} must not repeat the same token digest`);
    }
    callers.set(digestHex, label);
  }
  if (callers.size === 0) {
    throw new BridgeError(requiredCode, `${envName} must name at least one bearer token digest`);
  }
  return callers;
}

function resolveAccessTeamDomain(env = process.env) {
  const teamDomain = env[ACCESS_TEAM_DOMAIN_ENV]?.trim().toLowerCase().replace(/^https:\/\//, "").replace(/\/+$/, "");
  if (!teamDomain || !TEAM_DOMAIN_PATTERN.test(teamDomain)) {
    throw new BridgeError("ACCESS_TEAM_DOMAIN_REQUIRED", `${ACCESS_TEAM_DOMAIN_ENV} must be <team>.cloudflareaccess.com`);
  }
  return { teamDomain, issuer: `https://${teamDomain}` };
}

export function resolveAccessConfig(env = process.env) {
  const { teamDomain, issuer } = resolveAccessTeamDomain(env);
  const audiences = String(env[ACCESS_AUD_ENV] ?? "").split(/[\s,]+/).filter(Boolean);
  if (audiences.length === 0 || audiences.some((aud) => !/^[a-f0-9]{32,128}$/i.test(aud))) {
    throw new BridgeError("ACCESS_AUD_REQUIRED", `${ACCESS_AUD_ENV} must be the Access application's AUD tag`);
  }
  return { teamDomain, issuer, audiences, callers: parseRemoteCallers(env[REMOTE_CALLERS_ENV]) };
}

function hasAnyAccessViewerEnv(env = process.env) {
  return Boolean(
    env[VIEWER_ACCESS_AUD_ENV]?.trim()
    || env[VIEWER_EMAILS_ENV]?.trim(),
  );
}

// SAARIUS_ACP_ACCESS_TEAM_DOMAIN is shared between MCP Access and viewer Access.
// When SAARIUS_ACP_ACCESS_AUD and SAARIUS_ACP_REMOTE_CALLERS are unset and
// viewer Access settings are present, the team domain serves only the viewer;
// without viewer Access settings, a lone team domain still fails closed as an
// incomplete MCP Access configuration.
function hasAnyAccessCallerEnv(env = process.env) {
  if (env[ACCESS_AUD_ENV]?.trim() || env[REMOTE_CALLERS_ENV]?.trim()) return true;
  if (!env[ACCESS_TEAM_DOMAIN_ENV]?.trim()) return false;
  return !hasAnyAccessViewerEnv(env);
}

const b64urlJson = (part) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));

export function createAccessAuthenticator({ env = process.env, config = resolveAccessConfig(env), fetchJwks, now = () => Date.now(), identify } = {}) {
  const loadJwks = fetchJwks ?? (async () => {
    const response = await fetch(`${config.issuer}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`certs ${response.status}`);
    return response.json();
  });
  let cache = { keys: new Map(), fetchedAt: 0 };

  async function keyFor(kid) {
    const fresh = now() - cache.fetchedAt < JWKS_TTL_MS;
    if (!fresh || !cache.keys.has(kid)) {
      const jwks = await loadJwks();
      const keys = new Map();
      for (const jwk of jwks?.keys ?? []) {
        if (jwk?.kid && jwk.kty === "RSA") keys.set(jwk.kid, createPublicKey({ key: jwk, format: "jwk" }));
      }
      cache = { keys, fetchedAt: now() };
    }
    return cache.keys.get(kid);
  }

  const refuse = (reason) => {
    throw new BridgeError("ACCESS_DENIED", "Cloudflare Access identity was not accepted", { reason });
  };

  // Returns { label, clientId } or throws ACCESS_DENIED.
  return async function authenticate(headers) {
    const token = headers?.[ACCESS_JWT_HEADER];
    if (typeof token !== "string" || token.length > 8_192) refuse("missing");
    const parts = token.split(".");
    if (parts.length !== 3) refuse("malformed");
    let header;
    let claims;
    try {
      header = b64urlJson(parts[0]);
      claims = b64urlJson(parts[1]);
    } catch {
      refuse("malformed");
    }
    if (header.alg !== "RS256" || typeof header.kid !== "string") refuse("algorithm");
    let key;
    try {
      key = await keyFor(header.kid);
    } catch {
      throw new BridgeError("ACCESS_UNAVAILABLE", "Cloudflare Access public keys could not be loaded");
    }
    if (!key) refuse("unknown_key");
    const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
    if (!verifySignature("RSA-SHA256", signed, key, Buffer.from(parts[2], "base64url"))) refuse("signature");
    const nowS = Math.floor(now() / 1000);
    if (claims.iss !== config.issuer) refuse("issuer");
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.some((value) => config.audiences.includes(value))) refuse("audience");
    if (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_S < nowS) refuse("expired");
    if (typeof claims.nbf === "number" && claims.nbf - CLOCK_SKEW_S > nowS) refuse("not_yet_valid");
    if (identify) return identify(claims, refuse);
    const clientId = claims.common_name;
    const label = typeof clientId === "string" ? config.callers.get(clientId) : undefined;
    if (!label) refuse("unknown_caller");
    return { label, clientId };
  };
}

function compileDigestState(callersMap, forbiddenHexes, { invalidCode = "TAILNET_CALLERS_INVALID", envName = TAILNET_CALLERS_ENV } = {}) {
  const entries = [...callersMap.entries()].map(([digestHex, label]) => {
    if (!SHA256_HEX_PATTERN.test(String(digestHex)) || !CALLER_LABEL_PATTERN.test(String(label))) {
      throw new BridgeError(invalidCode, `${envName} entries must be <token-sha256-hex>=<label>`);
    }
    const normalized = String(digestHex).toLowerCase();
    return {
      digestHex: normalized,
      digest: Buffer.from(normalized, "hex"),
      label: String(label),
    };
  });
  const forbidden = [...forbiddenHexes].map((hex) => {
    if (!SHA256_HEX_PATTERN.test(String(hex))) {
      throw new BridgeError(invalidCode, "forbidden bearer digests must be 64-character SHA-256 hex");
    }
    const normalized = String(hex).toLowerCase();
    return { digestHex: normalized, digest: Buffer.from(normalized, "hex") };
  });
  return { entries, forbidden };
}

// Deferred Claude work must still belong to the same live registration.
// Keep the check process-local. Never capture the request or bearer.
const liveCallers = new WeakMap();
export function currentTailnetCaller(caller) {
  const state = liveCallers.get(caller);
  if (!state) return false;
  try {
    return state.resolveState(() => { throw new Error(); }).entries.some(entry =>
      entry.digestHex === state.digestHex && entry.label === state.label && entry.label === caller.label);
  } catch {
    return false;
  }
}

export function createTailnetAuthenticator({
  env = process.env,
  callers,
  forbiddenDigests = [],
  resolveState,
  clientIdPrefix = "tailnet-sha256",
  identify,
} = {}) {
  const staticState = resolveState
    ? null
    : (() => {
        const resolved = callers ?? parseTailnetCallers(env[TAILNET_CALLERS_ENV]);
        const compiled = compileDigestState(resolved, forbiddenDigests);
        if (compiled.entries.length === 0) {
          throw new BridgeError("TAILNET_CALLERS_REQUIRED", `${TAILNET_CALLERS_ENV} must name at least one bearer token digest`);
        }
        return compiled;
      })();

  const refuse = (reason) => {
    throw new BridgeError("ACCESS_DENIED", "Tailnet bearer identity was not accepted", { reason });
  };

  return async function authenticate(headers) {
    const raw = headers?.[AUTHORIZATION_HEADER];
    if (raw === undefined || raw === null || raw === "") refuse("missing");
    if (typeof raw !== "string" || raw.length > 4_096) refuse("malformed");
    const trimmed = raw.trim();
    if (!/^Bearer(?:\s|$)/i.test(trimmed)) refuse("scheme");
    const match = BEARER_TOKEN_PATTERN.exec(trimmed);
    if (!match) refuse("malformed");
    const presented = createHash("sha256").update(match[1], "utf8").digest();

    const state = resolveState ? resolveState(refuse) : staticState;

    let isForbidden = false;
    for (const item of state.forbidden) {
      if (timingSafeEqual(presented, item.digest)) isForbidden = true;
    }

    let matched = null;
    for (const entry of state.entries) {
      if (timingSafeEqual(presented, entry.digest)) matched = entry;
    }

    if (isForbidden) refuse("wrong_scope");
    if (!matched) refuse("unknown_caller");
    if (identify) return identify(matched, refuse);
    const caller = { label: matched.label, clientId: `${clientIdPrefix}:${matched.digestHex}` };
    if (resolveState && clientIdPrefix === "tailnet-sha256") {
      liveCallers.set(caller, { resolveState, digestHex: matched.digestHex, label: matched.label });
    }
    return caller;
  };
}

function combineAuthenticators(accessAuth, tailnetAuth) {
  if (accessAuth && !tailnetAuth) return accessAuth;
  if (tailnetAuth && !accessAuth) return tailnetAuth;
  return async function authenticate(headers) {
    const hasAccessHeader = headers?.[ACCESS_JWT_HEADER] !== undefined && headers?.[ACCESS_JWT_HEADER] !== "";
    const hasBearerHeader = headers?.[AUTHORIZATION_HEADER] !== undefined && headers?.[AUTHORIZATION_HEADER] !== "";
    if (hasAccessHeader && hasBearerHeader) {
      throw new BridgeError("ACCESS_DENIED", "Ambiguous authentication headers", { reason: "ambiguous" });
    }
    if (hasAccessHeader) return accessAuth(headers);
    if (hasBearerHeader) return tailnetAuth(headers);
    throw new BridgeError("ACCESS_DENIED", "Caller identity was not accepted", { reason: "missing" });
  };
}

const TAILNET_ROLE_SPECS = Object.freeze({
  callers: Object.freeze({
    envName: TAILNET_CALLERS_ENV,
    invalidCode: "TAILNET_CALLERS_INVALID",
    requiredCode: "TAILNET_CALLERS_REQUIRED",
  }),
  viewers: Object.freeze({
    envName: TAILNET_VIEWERS_ENV,
    invalidCode: "VIEWER_CALLERS_INVALID",
    requiredCode: "VIEWER_CALLERS_REQUIRED",
  }),
  receipts: Object.freeze({
    envName: TAILNET_GROKBOT_RECEIPTS_ENV,
    invalidCode: "GROKBOT_RECEIPT_CALLERS_INVALID",
    requiredCode: "GROKBOT_RECEIPT_CALLERS_REQUIRED",
  }),
});

function hasSharedDigest(left, right) {
  for (const digestHex of left.keys()) {
    if (right.has(digestHex)) return true;
  }
  return false;
}

function parseDisjointTailnetTriple(callersRaw, viewersRaw, receiptsRaw, { primary = "callers", allowEmptyPrimary = false } = {}) {
  const rawByRole = { callers: callersRaw, viewers: viewersRaw, receipts: receiptsRaw };
  const primarySpec = TAILNET_ROLE_SPECS[primary];
  if (!primarySpec) {
    throw new BridgeError("TAILNET_CALLERS_INVALID", `unknown tailnet auth role: ${primary}`);
  }
  const otherRoles = ["callers", "viewers", "receipts"].filter((role) => role !== primary);

  const parseRole = (role, isPrimary) => {
    const spec = TAILNET_ROLE_SPECS[role];
    const raw = String(rawByRole[role] ?? "").trim();
    if (raw) return parseTailnetCallers(raw, spec);
    if (isPrimary && !allowEmptyPrimary) {
      throw new BridgeError(spec.requiredCode, `${spec.envName} must name at least one bearer token digest`);
    }
    return new Map();
  };

  const maps = { [primary]: parseRole(primary, true) };
  for (const role of otherRoles) {
    maps[role] = parseRole(role, false);
  }

  for (const role of otherRoles) {
    if (hasSharedDigest(maps[primary], maps[role])) {
      const otherSpec = TAILNET_ROLE_SPECS[role];
      throw new BridgeError(
        primarySpec.invalidCode,
        `${primarySpec.envName} and ${otherSpec.envName} must not share token digests`,
      );
    }
  }

  const [firstOther, secondOther] = otherRoles;
  if (hasSharedDigest(maps[firstOther], maps[secondOther])) {
    const firstSpec = TAILNET_ROLE_SPECS[firstOther];
    const secondSpec = TAILNET_ROLE_SPECS[secondOther];
    throw new BridgeError(
      secondSpec.invalidCode,
      `${secondSpec.envName} and ${firstSpec.envName} must not share token digests`,
    );
  }

  const forbidden = new Set([
    ...maps[firstOther].keys(),
    ...maps[secondOther].keys(),
  ]);
  return compileDigestState(maps[primary], forbidden, {
    invalidCode: primarySpec.invalidCode,
    envName: primarySpec.envName,
  });
}

export function createRemoteAuthenticator({ env = process.env, fetchJwks, now } = {}) {
  const hasAccess = hasAnyAccessCallerEnv(env);
  const tailnetRaw = String(env[TAILNET_CALLERS_ENV] ?? "").trim();
  const viewersRaw = String(env[TAILNET_VIEWERS_ENV] ?? "").trim();
  const receiptsRaw = String(env[TAILNET_GROKBOT_RECEIPTS_ENV] ?? "").trim();
  const hasTailnet = Boolean(tailnetRaw);
  if (!hasAccess && !hasTailnet) {
    throw new BridgeError(
      "REMOTE_AUTH_REQUIRED",
      `Set ${TAILNET_CALLERS_ENV} or ${ACCESS_TEAM_DOMAIN_ENV}, ${ACCESS_AUD_ENV} and ${REMOTE_CALLERS_ENV}`,
    );
  }
  // In hybrid mode (/mcp on Tailnet, /s/ on Cloudflare Access), validate the
  // viewer Access settings eagerly so malformed team domains or incomplete
  // viewer settings still fail closed at startup.
  if (!hasAccess && hasAnyAccessViewerEnv(env)) {
    resolveAccessTeamDomain(env);
    resolveViewerConfig(env);
  }
  const accessAuth = hasAccess ? createAccessAuthenticator({ env, fetchJwks, now }) : null;
  let tailnetAuth = null;
  if (hasTailnet || viewersRaw || receiptsRaw) {
    let cachedCallers = tailnetRaw;
    let cachedViewers = viewersRaw;
    let cachedReceipts = receiptsRaw;
    let cachedState = parseDisjointTailnetTriple(cachedCallers, cachedViewers, cachedReceipts, {
      primary: "callers",
      allowEmptyPrimary: !hasTailnet,
    });
    tailnetAuth = createTailnetAuthenticator({
      resolveState: (refuse) => {
        const nextCallers = String(env[TAILNET_CALLERS_ENV] ?? "").trim();
        const nextViewers = String(env[TAILNET_VIEWERS_ENV] ?? "").trim();
        const nextReceipts = String(env[TAILNET_GROKBOT_RECEIPTS_ENV] ?? "").trim();
        if (nextCallers !== cachedCallers || nextViewers !== cachedViewers || nextReceipts !== cachedReceipts) {
          try {
            cachedState = parseDisjointTailnetTriple(nextCallers, nextViewers, nextReceipts, {
              primary: "callers",
              allowEmptyPrimary: true,
            });
            cachedCallers = nextCallers;
            cachedViewers = nextViewers;
            cachedReceipts = nextReceipts;
          } catch {
            refuse("misconfigured");
          }
        }
        return cachedState;
      },
    });
  }
  return combineAuthenticators(accessAuth, tailnetAuth);
}

// Session viewer (GET /s/<id>): admits either a separate Cloudflare Access
// application (<host>/s/* human login with AUD + email allowlist) or a
// dedicated Tailnet viewer bearer token (SAARIUS_ACP_TAILNET_VIEWERS), with an
// HttpOnly SameSite=Strict /s cookie exchange for browser navigation and live
// .json polling. MCP service/caller tokens and Grok Bot receipt tokens are
// refused here, and viewer tokens/cookies are refused on /mcp and
// /grokbot/receipts. Unset config => viewer disabled (404).
export function resolveViewerConfig(env = process.env) {
  const audRaw = String(env[VIEWER_ACCESS_AUD_ENV] ?? "").trim();
  const emailsRaw = String(env[VIEWER_EMAILS_ENV] ?? "").trim();
  if (!audRaw && !emailsRaw) return null;
  const audiences = audRaw.split(/[\s,]+/).filter(Boolean);
  if (audiences.length === 0 || audiences.some((aud) => !/^[a-f0-9]{32,128}$/i.test(aud))) {
    throw new BridgeError("VIEWER_AUD_REQUIRED", `${VIEWER_ACCESS_AUD_ENV} must be the viewer Access application's AUD tag`);
  }
  const emails = new Set(emailsRaw.split(/[\s,]+/).filter(Boolean).map((e) => e.toLowerCase()));
  if (emails.size === 0 || [...emails].some((e) => !EMAIL_PATTERN.test(e))) {
    throw new BridgeError("VIEWER_EMAILS_REQUIRED", `${VIEWER_EMAILS_ENV} must list the allowed viewer emails`);
  }
  return { audiences, emails };
}

function readSingleCookie(cookieHeader, name) {
  if (typeof cookieHeader !== "string" || !cookieHeader || cookieHeader.length > 8_192) return null;
  const matches = [];
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === name) matches.push(part.slice(eq + 1).trim());
  }
  if (matches.length === 0) return null;
  if (matches.length > 1) return { duplicate: true };
  return { value: matches[0] };
}

export function createViewerAuthenticator({ env = process.env, accessConfig, viewerConfig = resolveViewerConfig(env), fetchJwks, now = () => Date.now() } = {}) {
  const tailnetViewersRaw = String(env[TAILNET_VIEWERS_ENV] ?? "").trim();
  const tailnetCallersRaw = String(env[TAILNET_CALLERS_ENV] ?? "").trim();
  const tailnetReceiptsRaw = String(env[TAILNET_GROKBOT_RECEIPTS_ENV] ?? "").trim();
  if (!viewerConfig && !tailnetViewersRaw) return null;

  let accessViewerAuth = null;
  if (viewerConfig) {
    const base = accessConfig ?? { ...resolveAccessTeamDomain(env), callers: new Map() };
    accessViewerAuth = createAccessAuthenticator({
      config: { ...base, audiences: viewerConfig.audiences },
      fetchJwks,
      now,
      identify: (claims, refuse) => {
        if (claims.common_name || claims.type === "app" && !claims.email) refuse("service_token");
        const email = typeof claims.email === "string" ? claims.email.toLowerCase() : "";
        if (!email || !viewerConfig.emails.has(email)) refuse("email_not_allowed");
        return { label: "viewer", email };
      },
    });
  }

  if (!tailnetViewersRaw) {
    if (!tailnetCallersRaw && !tailnetReceiptsRaw) return accessViewerAuth;
    let cachedCallers = tailnetCallersRaw;
    let cachedReceipts = tailnetReceiptsRaw;
    let cachedState = parseDisjointTailnetTriple(cachedCallers, "", cachedReceipts, {
      primary: "viewers",
      allowEmptyPrimary: true,
    });
    const forbiddenBearerViewerAuth = createTailnetAuthenticator({
      clientIdPrefix: "tailnet-viewer-sha256",
      resolveState: (refuse) => {
        const nextCallers = String(env[TAILNET_CALLERS_ENV] ?? "").trim();
        const nextReceipts = String(env[TAILNET_GROKBOT_RECEIPTS_ENV] ?? "").trim();
        if (nextCallers !== cachedCallers || nextReceipts !== cachedReceipts) {
          try {
            cachedState = parseDisjointTailnetTriple(nextCallers, "", nextReceipts, {
              primary: "viewers",
              allowEmptyPrimary: true,
            });
            cachedCallers = nextCallers;
            cachedReceipts = nextReceipts;
          } catch {
            refuse("misconfigured");
          }
        }
        return cachedState;
      },
    });
    return combineAuthenticators(accessViewerAuth, forbiddenBearerViewerAuth);
  }

  let cachedViewers = tailnetViewersRaw;
  let cachedCallers = tailnetCallersRaw;
  let cachedReceipts = tailnetReceiptsRaw;
  let cachedState = parseDisjointTailnetTriple(cachedCallers, cachedViewers, cachedReceipts, { primary: "viewers" });
  const cookieSecret = randomBytes(32);

  const refuseViewer = (reason) => {
    throw new BridgeError("ACCESS_DENIED", "Tailnet viewer identity was not accepted", { reason });
  };

  const currentViewerState = (refuse = refuseViewer) => {
    const nextViewers = String(env[TAILNET_VIEWERS_ENV] ?? "").trim();
    const nextCallers = String(env[TAILNET_CALLERS_ENV] ?? "").trim();
    const nextReceipts = String(env[TAILNET_GROKBOT_RECEIPTS_ENV] ?? "").trim();
    if (nextViewers !== cachedViewers || nextCallers !== cachedCallers || nextReceipts !== cachedReceipts) {
      try {
        cachedState = parseDisjointTailnetTriple(nextCallers, nextViewers, nextReceipts, {
          primary: "viewers",
          allowEmptyPrimary: true,
        });
        cachedViewers = nextViewers;
        cachedCallers = nextCallers;
        cachedReceipts = nextReceipts;
      } catch {
        refuse("misconfigured");
      }
    }
    return cachedState;
  };

  const subjectTag = (digestHex) => createHmac("sha256", cookieSecret).update(`viewer:${digestHex}`).digest();

  const mintViewerCookie = (digestHex) => {
    const expS = Math.floor(now() / 1000) + VIEWER_COOKIE_TTL_S;
    const subject = subjectTag(digestHex).toString("base64url");
    const sig = createHmac("sha256", cookieSecret).update(`${expS}.${subject}`).digest("base64url");
    return `${expS}.${subject}.${sig}`;
  };

  const verifyViewerCookie = (cookieRead) => {
    if (cookieRead?.duplicate) refuseViewer("malformed_cookie");
    const raw = cookieRead?.value;
    if (typeof raw !== "string") refuseViewer("missing");
    const parts = raw.split(".");
    if (parts.length !== 3 || !/^[1-9][0-9]{8,11}$/.test(parts[0]) || !/^[A-Za-z0-9_-]{43}$/.test(parts[1]) || !/^[A-Za-z0-9_-]{43}$/.test(parts[2])) {
      refuseViewer("malformed_cookie");
    }
    const expectedSig = createHmac("sha256", cookieSecret).update(`${parts[0]}.${parts[1]}`).digest();
    const actualSig = Buffer.from(parts[2], "base64url");
    if (actualSig.length !== expectedSig.length || !timingSafeEqual(expectedSig, actualSig)) {
      refuseViewer("invalid_cookie");
    }
    const nowS = Math.floor(now() / 1000);
    if (Number(parts[0]) < nowS) refuseViewer("expired");

    const presentedSubject = Buffer.from(parts[1], "base64url");
    if (presentedSubject.length !== 32) refuseViewer("malformed_cookie");
    const state = currentViewerState();

    let isForbidden = false;
    for (const item of state.forbidden) {
      if (timingSafeEqual(presentedSubject, subjectTag(item.digestHex))) isForbidden = true;
    }

    let matched = null;
    for (const entry of state.entries) {
      if (timingSafeEqual(presentedSubject, subjectTag(entry.digestHex))) matched = entry;
    }

    if (isForbidden) refuseViewer("wrong_scope");
    if (!matched) refuseViewer("unknown_caller");
    return {
      label: "viewer",
      viewer: matched.label,
      clientId: `tailnet-viewer-sha256:${matched.digestHex}`,
      via: "cookie",
    };
  };

  const tailnetViewerAuth = createTailnetAuthenticator({
    resolveState: currentViewerState,
    clientIdPrefix: "tailnet-viewer-sha256",
    identify: (matched) => ({
      label: "viewer",
      viewer: matched.label,
      clientId: `tailnet-viewer-sha256:${matched.digestHex}`,
      digestHex: matched.digestHex,
    }),
  });

  const headerAuth = combineAuthenticators(accessViewerAuth, async (headers) => {
    const out = await tailnetViewerAuth(headers);
    return { label: out.label, viewer: out.viewer, clientId: out.clientId };
  });

  const viewerAuthenticate = async function authenticateViewer(headers) {
    const hasAccessHeader = headers?.[ACCESS_JWT_HEADER] !== undefined && headers?.[ACCESS_JWT_HEADER] !== "";
    const hasBearerHeader = headers?.[AUTHORIZATION_HEADER] !== undefined && headers?.[AUTHORIZATION_HEADER] !== "";
    if (hasAccessHeader || hasBearerHeader) return headerAuth(headers);
    const cookieRead = readSingleCookie(headers?.cookie, VIEWER_COOKIE_NAME);
    if (cookieRead) return verifyViewerCookie(cookieRead);
    throw new BridgeError("ACCESS_DENIED", "Viewer identity was not accepted", { reason: "missing" });
  };

  viewerAuthenticate.cookieName = VIEWER_COOKIE_NAME;
  viewerAuthenticate.browserSignIn = async (rawToken) => {
    const trimmed = typeof rawToken === "string" ? rawToken.trim() : "";
    const verified = await tailnetViewerAuth({ [AUTHORIZATION_HEADER]: trimmed ? `Bearer ${trimmed}` : "" });
    return {
      viewer: verified.viewer,
      clientId: verified.clientId,
      cookieName: VIEWER_COOKIE_NAME,
      cookieValue: mintViewerCookie(verified.digestHex),
      maxAgeSeconds: VIEWER_COOKIE_TTL_S,
    };
  };

  return viewerAuthenticate;
}

// Append-only Grok Bot receipts (POST /grokbot/receipts): dedicated Tailnet
// bearer token map (SAARIUS_ACP_TAILNET_GROKBOT_RECEIPTS) disjoint from both
// /mcp callers and /s/ viewers. Unset/empty config => endpoint disabled (404).
export function createGrokbotReceiptAuthenticator({ env = process.env } = {}) {
  const receiptsRaw = String(env[TAILNET_GROKBOT_RECEIPTS_ENV] ?? "").trim();
  if (!receiptsRaw) return null;

  let cachedReceipts = receiptsRaw;
  let cachedCallers = String(env[TAILNET_CALLERS_ENV] ?? "").trim();
  let cachedViewers = String(env[TAILNET_VIEWERS_ENV] ?? "").trim();
  let cachedState = parseDisjointTailnetTriple(cachedCallers, cachedViewers, cachedReceipts, {
    primary: "receipts",
  });

  return createTailnetAuthenticator({
    clientIdPrefix: "tailnet-grokbot-receipt-sha256",
    resolveState: (refuse) => {
      const nextReceipts = String(env[TAILNET_GROKBOT_RECEIPTS_ENV] ?? "").trim();
      const nextCallers = String(env[TAILNET_CALLERS_ENV] ?? "").trim();
      const nextViewers = String(env[TAILNET_VIEWERS_ENV] ?? "").trim();
      if (nextReceipts !== cachedReceipts || nextCallers !== cachedCallers || nextViewers !== cachedViewers) {
        try {
          cachedState = parseDisjointTailnetTriple(nextCallers, nextViewers, nextReceipts, {
            primary: "receipts",
            allowEmptyPrimary: true,
          });
          cachedReceipts = nextReceipts;
          cachedCallers = nextCallers;
          cachedViewers = nextViewers;
        } catch {
          refuse("misconfigured");
        }
      }
      return cachedState;
    },
  });
}

// Revalidates an already-authenticated Grok Bot receipt caller identity against
// live env right before a deferred/queued filesystem append executes.
export function verifyGrokbotReceiptCaller(caller, { env = process.env } = {}) {
  const refuse = (reason) => {
    throw new BridgeError("ACCESS_DENIED", "Tailnet bearer identity was not accepted", { reason });
  };
  const clientId = typeof caller?.clientId === "string" ? caller.clientId : "";
  const match = /^tailnet-grokbot-receipt-sha256:([0-9a-f]{64})$/.exec(clientId);
  if (!match || typeof caller?.label !== "string") {
    refuse("unknown_caller");
  }
  const presentedDigest = Buffer.from(match[1], "hex");
  let state;
  try {
    state = parseDisjointTailnetTriple(
      String(env[TAILNET_CALLERS_ENV] ?? "").trim(),
      String(env[TAILNET_VIEWERS_ENV] ?? "").trim(),
      String(env[TAILNET_GROKBOT_RECEIPTS_ENV] ?? "").trim(),
      { primary: "receipts", allowEmptyPrimary: true },
    );
  } catch {
    refuse("misconfigured");
  }

  let isForbidden = false;
  for (const item of state.forbidden) {
    if (timingSafeEqual(presentedDigest, item.digest)) isForbidden = true;
  }
  let matched = null;
  for (const entry of state.entries) {
    if (timingSafeEqual(presentedDigest, entry.digest)) matched = entry;
  }
  if (isForbidden) refuse("wrong_scope");
  if (!matched) refuse("unknown_caller");
  if (matched.label !== caller.label) refuse("reassigned_caller");
  return {
    label: matched.label,
    clientId: `tailnet-grokbot-receipt-sha256:${matched.digestHex}`,
  };
}
