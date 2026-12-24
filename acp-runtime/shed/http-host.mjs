import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { configuredEnv } from "../owner-config.mjs";
import { BridgeError } from "../timeout.mjs";
import { CARD_PREFIX, handleCard } from "./card.mjs";
import { createGrokbotReceiptStore, GROKBOT_PREFIX, handleGrokbotReceipts } from "./grokbot-receipts.mjs";
import { renderSessionHtml, SESSION_ID_PATTERN } from "./sessions.mjs";

// Remote-shed transport: Streamable HTTP on loopback only. The operator
// publishes it through Cloudflare Tunnel + Access or Tailscale Serve with
// bearer authentication in front. Every request must carry a verified caller
// credential (see ../access-auth.mjs), so a tunnel, serve, or ACL
// misconfiguration never yields an open endpoint. acp-runtime has no npm
// dependencies, so the bridge serving the shed passes the MCP SDK's
// StreamableHTTPServerTransport and isInitializeRequest in as `sdk`.
export const TRANSPORT_ENV = "SAARIUS_ACP_TRANSPORT";
export const HTTP_HOST_ENV = "SAARIUS_ACP_HTTP_HOST";
export const HTTP_PORT_ENV = "SAARIUS_ACP_HTTP_PORT";
export const HTTP_PUBLIC_HOST_ENV = "SAARIUS_ACP_HTTP_PUBLIC_HOST";
export const HOP_ARGV_ENV = "SAARIUS_ACP_HOP_ARGV";
export const MCP_PATH = "/mcp";
export const DEFAULT_HTTP_PORT = 8765;
export const MAX_BODY_BYTES = 1024 * 1024;
export const MAX_SESSIONS = 32;
export const SESSION_IDLE_MS = 60 * 60 * 1000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

export function resolveTransport({ argv = [], env = process.env } = {}) {
  const flagIndex = argv.indexOf("--transport");
  const raw = (flagIndex >= 0 ? argv[flagIndex + 1] : env[TRANSPORT_ENV])?.trim() || "stdio";
  if (raw !== "stdio" && raw !== "http") {
    throw new BridgeError("TRANSPORT_INVALID", "transport must be stdio or http", { transport: raw });
  }
  if (raw === "http" && typeof env[HOP_ARGV_ENV] === "string" && env[HOP_ARGV_ENV].trim()) {
    throw new BridgeError("HTTP_HOP_REFUSED", `remote-shed http mode runs the worker locally; unset ${HOP_ARGV_ENV}`);
  }
  return raw;
}

export function parseHostAuthority(raw) {
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase();
  if (!value || value.length > 261) return null;
  let name;
  let rest;
  if (value.startsWith("[")) {
    const close = value.indexOf("]");
    if (close <= 1) return null;
    const ipv6 = value.slice(1, close);
    if (!ipv6.includes(":") || !/^[0-9a-f:.]+$/.test(ipv6)) return null;
    name = value.slice(0, close + 1);
    rest = value.slice(close + 1);
  } else {
    const colon = value.indexOf(":");
    name = colon >= 0 ? value.slice(0, colon) : value;
    rest = colon >= 0 ? value.slice(colon) : "";
    if (
      !name
      || name.length > 253
      || !name.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    ) {
      return null;
    }
  }
  if (!rest) return { name, port: null };
  if (!rest.startsWith(":")) return null;
  const portText = rest.slice(1);
  if (!/^[1-9][0-9]{0,4}$/.test(portText)) return null;
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
  return { name, port };
}

export function resolveHttpConfig(env = process.env) {
  env = configuredEnv(env);
  const host = env[HTTP_HOST_ENV]?.trim() || "127.0.0.1";
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new BridgeError("HTTP_BIND_REFUSED", `${HTTP_HOST_ENV} must be a loopback address; publish through an authenticated tunnel`, { host });
  }
  const portRaw = env[HTTP_PORT_ENV]?.trim();
  const port = portRaw ? Number(portRaw) : DEFAULT_HTTP_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new BridgeError("HTTP_PORT_INVALID", `${HTTP_PORT_ENV} must be a TCP port`, { port: portRaw });
  }
  const publicHosts = [];
  for (const rawEntry of String(env[HTTP_PUBLIC_HOST_ENV] ?? "").split(",")) {
    const trimmed = rawEntry.trim();
    if (!trimmed) continue;
    const parsed = parseHostAuthority(trimmed);
    if (!parsed) {
      throw new BridgeError(
        "HTTP_PUBLIC_HOST_INVALID",
        `${HTTP_PUBLIC_HOST_ENV} entries must be <hostname> or <hostname>:<port>`,
        { entry: trimmed },
      );
    }
    publicHosts.push(parsed.port !== null ? `${parsed.name}:${parsed.port}` : parsed.name);
  }
  return { host, port, publicHosts };
}

export function hostAllowed(hostHeader, { port, publicHosts }) {
  const parsed = parseHostAuthority(hostHeader);
  if (!parsed) return false;
  const exact = parsed.port !== null ? `${parsed.name}:${parsed.port}` : parsed.name;
  for (const allowed of publicHosts) {
    if (allowed === exact || allowed === parsed.name) return true;
  }
  return ["127.0.0.1", "localhost", "[::1]"].includes(parsed.name) && (parsed.port === null || parsed.port === port);
}

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const rpcError = (message) => ({ jsonrpc: "2.0", error: { code: -32000, message }, id: null });

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error("body too large"), { status: 413 });
    chunks.push(chunk);
  }
  if (size === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("invalid JSON"), { status: 400 });
  }
}

export const VIEWER_PREFIX = "/s/";
export const VIEWER_AUTH_PATH = "/s/auth";
const VIEWER_PATH = /^\/s\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\.json)?$/;
const VIEWER_HTML_TARGET = /^\/s\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const MAX_AUTH_FORM_BYTES = 4096;

const escapeViewerHtml = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);

function viewerHeaders(type, extra = {}) {
  return {
    "content-type": type,
    "x-robots-tag": "noindex, nofollow, noarchive, nosnippet",
    "cache-control": "no-store, private, max-age=0",
    pragma: "no-cache",
    "cdn-cache-control": "no-store",
    "cloudflare-cdn-cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    ...extra,
  };
}

function viewerText(res, status, message, extra = {}) {
  res.writeHead(status, viewerHeaders("text/plain; charset=utf-8", extra));
  res.end(`${message}\n`);
}

function isSecureViewerRequest(req) {
  const proto = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim().toLowerCase();
  if (proto === "https") return true;
  const host = parseHostAuthority(req.headers.host);
  if (!host) return true;
  return !["127.0.0.1", "localhost", "[::1]"].includes(host.name);
}

function formatViewerSetCookie({ name, value, maxAgeSeconds, secure }) {
  return `${name}=${value}; Path=/s; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`;
}

function hasCookieName(cookieHeader, name) {
  if (typeof cookieHeader !== "string" || !cookieHeader) return false;
  return cookieHeader.split(";").some((part) => {
    const eq = part.indexOf("=");
    return eq > 0 && part.slice(0, eq).trim() === name;
  });
}

function sameOriginPostAllowed(req) {
  const host = parseHostAuthority(req.headers.host);
  if (!host) return false;
  const expectedAuthority = host.port !== null ? `${host.name}:${host.port}` : host.name;
  const secFetchSite = String(req.headers["sec-fetch-site"] ?? "").trim().toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin") return false;
  const rawOrigin = String(req.headers.origin ?? "").trim();
  let originMatched = false;
  if (rawOrigin) {
    if (rawOrigin.toLowerCase() === "null") return false;
    try {
      const parsed = new URL(rawOrigin);
      if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.host.toLowerCase() !== expectedAuthority) {
        return false;
      }
      originMatched = true;
    } catch {
      return false;
    }
  }
  return originMatched || secFetchSite === "same-origin";
}

async function readFormBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_AUTH_FORM_BYTES) throw Object.assign(new Error("body too large"), { status: 413 });
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

function renderViewerSignInHtml({ nextPath, nonce, errorMessage }) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="robots" content="noindex, nofollow, noarchive, nosnippet">
<meta name="referrer" content="same-origin">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in · Shed session</title>
<style nonce="${nonce}">
body{font:14px/1.45 -apple-system,system-ui,sans-serif;margin:0 auto;max-width:440px;padding:40px 16px;color:#1b1b1b;background:#fafafa}
h1{font-size:18px;margin:0 0 8px}p{color:#555;margin:0 0 16px}
form{background:#fff;border:1px solid #e3e3e3;border-radius:8px;padding:16px}
label{display:block;font-weight:600;margin-bottom:6px}
input[type=password]{width:100%;box-sizing:border-box;padding:8px 10px;border:1px solid #ccc;border-radius:6px;font:14px/1.4 monospace;margin-bottom:12px}
button{background:#1b1b1b;color:#fff;border:0;border-radius:6px;padding:8px 14px;font:600 14px/1.2 -apple-system,system-ui,sans-serif;cursor:pointer}
.err{background:#fce8e6;color:#a50e0e;border:1px solid #fad2cf;border-radius:6px;padding:8px 10px;margin-bottom:12px}
</style></head><body>
<h1>Shed session viewer</h1>
<p>Enter a Tailnet viewer bearer token to view this read-only session.</p>
${errorMessage ? `<div class="err" role="alert">${escapeViewerHtml(errorMessage)}</div>` : ""}
<form method="post" action="${VIEWER_AUTH_PATH}" autocomplete="off">
<input type="hidden" name="next" value="${escapeViewerHtml(nextPath)}">
<label for="token">Viewer token</label>
<input id="token" name="token" type="password" required autocomplete="off" autofocus>
<button type="submit">Open session</button>
</form>
</body></html>`;
}

function sendViewerSignInHtml(res, status, { nextPath, errorMessage, extraHeaders = {} }) {
  const nonce = randomBytes(16).toString("base64");
  res.writeHead(status, viewerHeaders("text/html; charset=utf-8", {
    "referrer-policy": "same-origin",
    "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
    ...extraHeaders,
  }));
  res.end(renderViewerSignInHtml({ nextPath, nonce, errorMessage }));
}

async function handleViewerSignIn(req, res, url, { viewerAuthenticate }) {
  if (typeof viewerAuthenticate?.browserSignIn !== "function") return viewerText(res, 404, "not found");
  if (req.method !== "POST") {
    res.setHeader("allow", "POST");
    return viewerText(res, 405, "method not allowed");
  }
  if (url.search) return viewerText(res, 400, "bad request");
  const contentType = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  if (contentType !== "application/x-www-form-urlencoded") return viewerText(res, 400, "bad request");
  if (!sameOriginPostAllowed(req)) return viewerText(res, 403, "forbidden");
  let params;
  try {
    params = await readFormBody(req);
  } catch (error) {
    return viewerText(res, error?.status === 413 ? 413 : 400, error?.status === 413 ? "body too large" : "bad request");
  }
  const nextPath = String(params.get("next") ?? "").trim();
  const nextMatch = VIEWER_HTML_TARGET.exec(nextPath);
  if (!nextMatch || !SESSION_ID_PATTERN.test(nextMatch[1])) return viewerText(res, 400, "bad request");
  const secure = isSecureViewerRequest(req);
  try {
    const signed = await viewerAuthenticate.browserSignIn(params.get("token") ?? "");
    res.writeHead(303, viewerHeaders("text/plain; charset=utf-8", {
      location: nextPath,
      "set-cookie": formatViewerSetCookie({
        name: signed.cookieName,
        value: signed.cookieValue,
        maxAgeSeconds: signed.maxAgeSeconds,
        secure,
      }),
    }));
    return res.end("redirecting\n");
  } catch (error) {
    const unavailable = error?.code === "ACCESS_UNAVAILABLE";
    process.stderr.write(`${JSON.stringify({ status: "viewer_access_denied", code: error?.code ?? "ERROR", reason: error?.details?.reason ?? null })}\n`);
    const cookieName = viewerAuthenticate.cookieName ?? "shed_viewer";
    const clearHeader = hasCookieName(req.headers.cookie, cookieName)
      ? { "set-cookie": formatViewerSetCookie({ name: cookieName, value: "", maxAgeSeconds: 0, secure }) }
      : {};
    if (unavailable) return viewerText(res, 503, "auth unavailable", clearHeader);
    return sendViewerSignInHtml(res, 401, {
      nextPath,
      errorMessage: "Viewer token was not accepted.",
      extraHeaders: clearHeader,
    });
  }
}

// Read-only session viewer: GET/HEAD on UUID ids (plus POST /s/auth cookie
// exchange when SAARIUS_ACP_TAILNET_VIEWERS is configured), separate viewer
// identity, and no route that starts, cancels or steers tasks.
async function handleViewer(req, res, url, { viewerAuthenticate, viewSession }) {
  if (typeof viewerAuthenticate !== "function" || typeof viewSession !== "function") return viewerText(res, 404, "not found");
  if (url.pathname === VIEWER_AUTH_PATH) return handleViewerSignIn(req, res, url, { viewerAuthenticate });
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.setHeader("allow", "GET, HEAD");
    return viewerText(res, 405, "method not allowed");
  }
  if (url.search) return viewerText(res, 400, "bad request");
  const match = VIEWER_PATH.exec(url.pathname);
  if (!match || !SESSION_ID_PATTERN.test(match[1])) return viewerText(res, 404, "not found");
  try {
    await viewerAuthenticate(req.headers);
  } catch (error) {
    const unavailable = error?.code === "ACCESS_UNAVAILABLE";
    process.stderr.write(`${JSON.stringify({ status: "viewer_access_denied", code: error?.code ?? "ERROR", reason: error?.details?.reason ?? null })}\n`);
    const cookieName = viewerAuthenticate.cookieName ?? "shed_viewer";
    const clearHeader = typeof viewerAuthenticate.browserSignIn === "function" && hasCookieName(req.headers.cookie, cookieName)
      ? { "set-cookie": formatViewerSetCookie({ name: cookieName, value: "", maxAgeSeconds: 0, secure: isSecureViewerRequest(req) }) }
      : {};
    if (!unavailable && req.method === "GET" && !match[2] && typeof viewerAuthenticate.browserSignIn === "function" && /\btext\/html\b/i.test(String(req.headers.accept ?? ""))) {
      return sendViewerSignInHtml(res, 401, { nextPath: url.pathname, extraHeaders: clearHeader });
    }
    return viewerText(res, unavailable ? 503 : 401, unavailable ? "auth unavailable" : "unauthorized", clearHeader);
  }
  const view = await viewSession(match[1]);
  if (!view) return viewerText(res, 404, "not found");
  if (match[2]) {
    res.writeHead(200, viewerHeaders("application/json; charset=utf-8"));
    return res.end(req.method === "HEAD" ? undefined : JSON.stringify(view));
  }
  const nonce = randomBytes(16).toString("base64");
  res.writeHead(200, viewerHeaders("text/html; charset=utf-8", {
    "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  }));
  return res.end(req.method === "HEAD" ? undefined : renderSessionHtml(view, { nonce }));
}

// Verifies the Access caller, or answers 401/503 and returns null.
async function accessCaller(req, res, authenticate, reply) {
  try {
    return await authenticate(req.headers);
  } catch (error) {
    const unavailable = error?.code === "ACCESS_UNAVAILABLE";
    process.stderr.write(`${JSON.stringify({ status: "access_denied", code: error?.code ?? "ERROR", reason: error?.details?.reason ?? error?.data?.reason ?? null })}\n`);
    reply(unavailable ? 503 : 401, unavailable ? "auth unavailable" : "unauthorized");
    return null;
  }
}

// Extra routes for code running in the shed process (such as builder/): an
// exact path mapped to a handler. The host only authenticates the caller the
// same way as /mcp and parses the JSON body; the handler gets
// { method, path, headers, body, caller } and returns { status, body, headers }.
function parseRoutes(routes) {
  const table = new Map();
  for (const [routePath, handler] of Object.entries(routes ?? {})) {
    if (
      !/^\/[A-Za-z0-9._~/-]*$/.test(routePath)
      || routePath.includes("..")
      || routePath === MCP_PATH
      || routePath === "/s" || routePath.startsWith(VIEWER_PREFIX)
      || routePath === "/c" || routePath.startsWith(CARD_PREFIX)
      || routePath === "/grokbot" || routePath.startsWith(GROKBOT_PREFIX)
    ) {
      throw new BridgeError("HTTP_ROUTE_INVALID", `route path ${JSON.stringify(routePath)} must be a plain exact path outside /mcp, /s/, /c/ and /grokbot/`);
    }
    if (typeof handler !== "function") throw new BridgeError("HTTP_ROUTE_INVALID", `route ${routePath} needs a handler function`);
    table.set(routePath, handler);
  }
  return table;
}

async function handleRoute(req, res, url, handler, { authenticate }) {
  const caller = await accessCaller(req, res, authenticate, (status, message) => sendJson(res, status, { error: { code: status === 503 ? "ACCESS_UNAVAILABLE" : "ACCESS_DENIED", message } }));
  if (!caller) return undefined;
  const body = req.method === "GET" || req.method === "HEAD" ? undefined : await readJson(req);
  const reply = await handler({ method: req.method, path: url.pathname, headers: req.headers, body, caller });
  for (const [name, value] of Object.entries(reply?.headers ?? {})) res.setHeader(name, value);
  return sendJson(res, reply?.status ?? 200, reply?.body ?? {});
}

export async function startRemoteShedHost({
  env = process.env,
  createServer: createMcp,
  authenticate,
  viewerAuthenticate,
  viewSession,
  grokbotReceiptAuthenticate,
  grokbotReceiptStore,
  recordGrokbotReceipt,
  routes,
  bridge,
  sdk,
  log = (line) => process.stderr.write(`${line}\n`),
} = {}) {
  const config = resolveHttpConfig(env);
  if (typeof authenticate !== "function") throw new BridgeError("HTTP_AUTH_REQUIRED", "remote-shed host requires an authenticator");
  if (grokbotReceiptAuthenticate !== undefined && grokbotReceiptAuthenticate !== null && typeof grokbotReceiptAuthenticate !== "function") {
    throw new BridgeError("HTTP_AUTH_INVALID", "grokbotReceiptAuthenticate must be a function or null");
  }
  const resolvedReceiptStore =
    typeof grokbotReceiptAuthenticate === "function" && typeof recordGrokbotReceipt !== "function"
      ? (grokbotReceiptStore ?? createGrokbotReceiptStore({ env }))
      : grokbotReceiptStore;
  const receiptRecorder =
    typeof recordGrokbotReceipt === "function"
      ? async (payload, caller, options) => {
          const activeCaller = typeof options?.authorize === "function"
            ? await options.authorize()
            : caller;
          return recordGrokbotReceipt(payload, activeCaller, options);
        }
      : typeof resolvedReceiptStore?.append === "function"
        ? (payload, caller, options) => resolvedReceiptStore.append(payload, caller, options)
        : typeof resolvedReceiptStore?.record === "function"
          ? (payload, caller, options) => resolvedReceiptStore.record(payload, caller, options)
          : null;
  const routeTable = parseRoutes(routes);
  const { StreamableHTTPServerTransport, isInitializeRequest } = sdk ?? {};
  if (typeof StreamableHTTPServerTransport !== "function" || typeof isInitializeRequest !== "function") {
    throw new BridgeError("HTTP_SDK_REQUIRED", "remote-shed host requires the MCP SDK's StreamableHTTPServerTransport and isInitializeRequest");
  }
  const sessions = new Map();

  const closeSession = async (id) => {
    const entry = sessions.get(id);
    if (!entry) return;
    sessions.delete(id);
    await entry.transport.close().catch(() => {});
    await entry.server.close().catch(() => {});
  };

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [id, entry] of sessions) if (now - entry.lastSeen > SESSION_IDLE_MS) void closeSession(id);
  }, 60_000);
  sweep.unref();

  const httpServer = createServer(async (req, res) => {
    try {
      const rawUrl = String(req.url ?? "/");
      const rawPath = rawUrl.split("?")[0];
      const url = new URL(rawUrl, "http://local");
      if (!hostAllowed(req.headers.host, config)) return sendJson(res, 403, rpcError("host not allowed"));
      if (
        url.pathname === "/grokbot"
        || url.pathname.startsWith(GROKBOT_PREFIX)
        || rawPath === "/grokbot"
        || rawPath.startsWith(GROKBOT_PREFIX)
      ) {
        return await handleGrokbotReceipts(req, res, url, {
          grokbotReceiptAuthenticate,
          recordGrokbotReceipt: receiptRecorder,
          bridge,
          log,
        });
      }
      if (url.pathname.startsWith(CARD_PREFIX) || url.pathname === "/c" || rawUrl.startsWith(CARD_PREFIX) || /(\.\.|%2e)/i.test(rawUrl)) return await handleCard(req, res, url, { viewSession });
      if (url.pathname.startsWith(VIEWER_PREFIX) || url.pathname === "/s") return await handleViewer(req, res, url, { viewerAuthenticate, viewSession });
      const route = routeTable.get(url.pathname);
      if (route) return await handleRoute(req, res, url, route, { authenticate });
      if (url.pathname !== MCP_PATH) return sendJson(res, 404, rpcError("not found"));
      const caller = await accessCaller(req, res, authenticate, (status, message) => sendJson(res, status, rpcError(message)));
      if (!caller) return;
      const sessionId = req.headers["mcp-session-id"];
      const body = req.method === "POST" ? await readJson(req) : undefined;
      let entry = typeof sessionId === "string" ? sessions.get(sessionId) : undefined;
      if (!entry) {
        if (sessionId) return sendJson(res, 404, rpcError("unknown session"));
        if (req.method !== "POST" || !isInitializeRequest(body)) return sendJson(res, 400, rpcError("initialize first"));
        if (sessions.size >= MAX_SESSIONS) return sendJson(res, 503, rpcError("too many sessions"));
        const server = createMcp(caller);
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id) => sessions.set(id, entry),
        });
        entry = { server, transport, caller, lastSeen: Date.now() };
        transport.onclose = () => {
          if (transport.sessionId) sessions.delete(transport.sessionId);
        };
        await server.connect(transport);
      }
      // A session belongs to the caller that opened it.
      if (entry.caller.clientId !== caller.clientId || entry.caller.label !== caller.label) return sendJson(res, 403, rpcError("session belongs to another caller"));
      entry.lastSeen = Date.now();
      await entry.transport.handleRequest(req, res, body);
    } catch (error) {
      if (!res.headersSent) sendJson(res, error?.status ?? 500, rpcError(error?.status ? error.message : "internal error"));
      else res.end();
      if (!error?.status) log(JSON.stringify({ status: "error", bridge, code: "HTTP_REQUEST_FAILED" }));
    }
  });

  await new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(config.port, config.host, resolve);
  });
  const address = httpServer.address();
  config.port = address.port; // port 0 binds an ephemeral port; Host checks use the real one
  log(JSON.stringify({ status: "listening", bridge, transport: "http", host: config.host, port: address.port, path: MCP_PATH }));

  return {
    port: address.port,
    sessions,
    close: async () => {
      clearInterval(sweep);
      for (const id of [...sessions.keys()]) await closeSession(id);
      await new Promise((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeIdleConnections?.();
        httpServer.closeAllConnections?.();
      });
    },
  };
}
