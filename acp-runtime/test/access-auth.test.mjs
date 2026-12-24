import "./isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import {
  createAccessAuthenticator,
  createGrokbotReceiptAuthenticator,
  createRemoteAuthenticator,
  createTailnetAuthenticator,
  createViewerAuthenticator,
  parseTailnetCallers,
  TAILNET_GROKBOT_RECEIPTS_ENV,
} from "../access-auth.mjs";
import { buildAgentCommandEnv, buildAgentUserEnv, resolveAgentUser } from "../agent-user.mjs";
import { hostAllowed, parseHostAuthority, resolveHttpConfig } from "../shed/http-host.mjs";

const sha256Hex = (value) => createHash("sha256").update(value, "utf8").digest("hex");

const TOKEN_A = "tailnet-secret-token-alpha-0123456789";
const TOKEN_B = "tailnet-secret-token-bravo-9876543210";
const VIEWER_TOKEN = "tailnet-viewer-token-owner-abcdef0123";
const RECEIPT_TOKEN = "tailnet-receipt-token-grokbot-55667788";
const DIGEST_A = sha256Hex(TOKEN_A);
const DIGEST_B = sha256Hex(TOKEN_B);
const VIEWER_DIGEST = sha256Hex(VIEWER_TOKEN);
const RECEIPT_DIGEST = sha256Hex(RECEIPT_TOKEN);

const TEAM = "example.cloudflareaccess.com";
const MCP_AUD = "a".repeat(64);
const VIEW_AUD = "b".repeat(64);
const CLIENT_ID = "acprunner0001.access";
const EMAIL = "owner@example.com";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const JWKS = { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256" }] };

function makeJwt(claims = {}) {
  const enc = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const head = enc({ alg: "RS256", kid: "k1", typ: "JWT" });
  const body = enc({ iss: `https://${TEAM}`, aud: [MCP_AUD], exp: now + 300, iat: now, ...claims });
  return `${head}.${body}.${sign("RSA-SHA256", Buffer.from(`${head}.${body}`), privateKey).toString("base64url")}`;
}

test("parseTailnetCallers parses SHA-256 digests, normalizes case, and rejects malformed or duplicate digests", () => {
  const map = parseTailnetCallers(`${DIGEST_A.toUpperCase()}=acp-runner, ${DIGEST_B}=grokbot-ai-shed-connector`);
  assert.equal(map.size, 2);
  assert.equal(map.get(DIGEST_A), "acp-runner");
  assert.equal(map.get(DIGEST_B), "grokbot-ai-shed-connector");

  assert.throws(() => parseTailnetCallers(""), { code: "TAILNET_CALLERS_REQUIRED" });
  assert.throws(() => parseTailnetCallers("   "), { code: "TAILNET_CALLERS_REQUIRED" });
  for (const bad of [
    "short=acp-runner",
    `${"z".repeat(64)}=acp-runner`,
    `${DIGEST_A}=`,
    `=acp-runner`,
    `${DIGEST_A}=bad/label`,
    `${DIGEST_A}=one,${DIGEST_A.toUpperCase()}=two`,
  ]) {
    assert.throws(() => parseTailnetCallers(bad), { code: "TAILNET_CALLERS_INVALID" }, bad);
  }
});

test("createTailnetAuthenticator verifies bearer tokens in constant time without leaking token values", async () => {
  const auth = createTailnetAuthenticator({
    env: {
      SAARIUS_ACP_TAILNET_CALLERS: `${DIGEST_A}=acp-runner,${DIGEST_B}=grokbot`,
    },
    forbiddenDigests: [VIEWER_DIGEST],
  });

  const callerA = await auth({ authorization: `Bearer ${TOKEN_A}` });
  const callerB = await auth({ authorization: `bearer\t${TOKEN_B}` });
  assert.deepEqual(callerA, { label: "acp-runner", clientId: `tailnet-sha256:${DIGEST_A}` });
  assert.deepEqual(callerB, { label: "grokbot", clientId: `tailnet-sha256:${DIGEST_B}` });
  assert.notEqual(callerA.clientId, callerB.clientId);

  const expectDenied = async (headers, reason) => {
    await assert.rejects(auth(headers), (error) => {
      assert.equal(error.code, "ACCESS_DENIED");
      assert.equal(error.details?.reason, reason);
      const serialized = JSON.stringify({ message: error.message, details: error.details });
      for (const secret of [TOKEN_A, TOKEN_B, VIEWER_TOKEN, DIGEST_A, DIGEST_B, VIEWER_DIGEST]) {
        assert.ok(!serialized.includes(secret), `leaked ${secret}`);
      }
      return true;
    });
  };

  await expectDenied({}, "missing");
  await expectDenied({ "tailscale-user-login": EMAIL }, "missing");
  await expectDenied({ authorization: `Basic ${Buffer.from("user:pass").toString("base64")}` }, "scheme");
  await expectDenied({ authorization: "Bearer short" }, "malformed");
  await expectDenied({ authorization: `Bearer ${TOKEN_A} extra` }, "malformed");
  await expectDenied({ authorization: "Bearer unknown-valid-length-token-0000" }, "unknown_caller");
  await expectDenied({ authorization: `Bearer ${VIEWER_TOKEN}` }, "wrong_scope");

  assert.throws(
    () => createTailnetAuthenticator({ callers: new Map([["not-hex", "acp-runner"]]) }),
    { code: "TAILNET_CALLERS_INVALID" },
  );
});

test("createRemoteAuthenticator supports Tailnet-only, Access-only, and dual mode while failing closed on misconfiguration", async () => {
  assert.throws(() => createRemoteAuthenticator({ env: {} }), { code: "REMOTE_AUTH_REQUIRED" });
  // Partial Access config must still fail closed even when Tailnet is configured.
  assert.throws(
    () => createRemoteAuthenticator({
      env: {
        SAARIUS_ACP_ACCESS_TEAM_DOMAIN: TEAM,
        SAARIUS_ACP_TAILNET_CALLERS: `${DIGEST_A}=acp-runner`,
      },
    }),
    { code: "ACCESS_AUD_REQUIRED" },
  );
  // Sharing a digest between /mcp callers and /s/ viewers is refused at startup.
  assert.throws(
    () => createRemoteAuthenticator({
      env: {
        SAARIUS_ACP_TAILNET_CALLERS: `${DIGEST_A}=acp-runner`,
        SAARIUS_ACP_TAILNET_VIEWERS: `${DIGEST_A}=owner`,
      },
    }),
    { code: "TAILNET_CALLERS_INVALID" },
  );

  // Tailnet-only mode never touches JWKS.
  const tailnetOnly = createRemoteAuthenticator({
    env: { SAARIUS_ACP_TAILNET_CALLERS: `${DIGEST_A}=acp-runner` },
    fetchJwks: async () => {
      throw new Error("JWKS must not be fetched in Tailnet-only mode");
    },
  });
  assert.deepEqual(
    await tailnetOnly({ authorization: `Bearer ${TOKEN_A}` }),
    { label: "acp-runner", clientId: `tailnet-sha256:${DIGEST_A}` },
  );

  // Dual mode accepts either leg, never calls JWKS for Bearer requests, and refuses ambiguous dual headers.
  let jwksCalls = 0;
  const dual = createRemoteAuthenticator({
    env: {
      SAARIUS_ACP_ACCESS_TEAM_DOMAIN: TEAM,
      SAARIUS_ACP_ACCESS_AUD: MCP_AUD,
      SAARIUS_ACP_REMOTE_CALLERS: `${CLIENT_ID}=access-runner`,
      SAARIUS_ACP_TAILNET_CALLERS: `${DIGEST_A}=tailnet-runner`,
      SAARIUS_ACP_TAILNET_VIEWERS: `${VIEWER_DIGEST}=owner-viewer`,
    },
    fetchJwks: async () => {
      jwksCalls += 1;
      return JWKS;
    },
  });

  assert.deepEqual(
    await dual({ authorization: `Bearer ${TOKEN_A}` }),
    { label: "tailnet-runner", clientId: `tailnet-sha256:${DIGEST_A}` },
  );
  assert.equal(jwksCalls, 0, "Tailnet bearer leg must not depend on Cloudflare JWKS availability");

  assert.deepEqual(
    await dual({ "cf-access-jwt-assertion": makeJwt({ common_name: CLIENT_ID }) }),
    { label: "access-runner", clientId: CLIENT_ID },
  );
  assert.equal(jwksCalls, 1);

  await assert.rejects(
    dual({
      "cf-access-jwt-assertion": makeJwt({ common_name: CLIENT_ID }),
      authorization: `Bearer ${TOKEN_A}`,
    }),
    (err) => err.code === "ACCESS_DENIED" && err.details?.reason === "ambiguous",
  );
  await assert.rejects(
    dual({ authorization: `Bearer ${VIEWER_TOKEN}` }),
    (err) => err.code === "ACCESS_DENIED" && err.details?.reason === "wrong_scope",
  );
  await assert.rejects(
    dual({}),
    (err) => err.code === "ACCESS_DENIED" && err.details?.reason === "missing",
  );
});

const tamperMac = (cookie) => {
  const parts = cookie.split(".");
  const mac = parts.at(-1);
  parts[parts.length - 1] = `${mac[0] === "A" ? "B" : "A"}${mac.slice(1)}`;
  return parts.join(".");
};

test("createViewerAuthenticator supports Tailnet-only viewers, hybrid Access viewers, and strict caller/viewer token separation", async () => {
  assert.equal(createViewerAuthenticator({ env: {} }), null);

  // Pure Tailnet viewer (no SAARIUS_ACP_ACCESS_* settings at all).
  const tailnetViewer = createViewerAuthenticator({
    env: {
      SAARIUS_ACP_TAILNET_CALLERS: `${DIGEST_A}=acp-runner`,
      SAARIUS_ACP_TAILNET_VIEWERS: `${VIEWER_DIGEST}=maintainer`,
    },
  });
  assert.deepEqual(await tailnetViewer({ authorization: `Bearer ${VIEWER_TOKEN}` }), {
    label: "viewer",
    viewer: "maintainer",
    clientId: `tailnet-viewer-sha256:${VIEWER_DIGEST}`,
  });
  await assert.rejects(
    tailnetViewer({ authorization: `Bearer ${TOKEN_A}` }),
    (err) => err.code === "ACCESS_DENIED" && err.details?.reason === "wrong_scope",
  );

  // Hybrid: /mcp switched to Tailnet-only (no SAARIUS_ACP_ACCESS_AUD or SAARIUS_ACP_REMOTE_CALLERS),
  // while /s/ still uses Cloudflare Access human login. Both authenticators construct cleanly,
  // malformed viewer Access env still fails closed, and a lone team domain without viewer env still throws ACCESS_AUD_REQUIRED.
  const hybridEnv = {
    SAARIUS_ACP_TAILNET_CALLERS: `${DIGEST_A}=acp-runner`,
    SAARIUS_ACP_ACCESS_TEAM_DOMAIN: TEAM,
    SAARIUS_ACP_VIEWER_ACCESS_AUD: VIEW_AUD,
    SAARIUS_ACP_VIEWER_EMAILS: EMAIL,
  };
  const hybridRemote = createRemoteAuthenticator({
    env: hybridEnv,
    fetchJwks: async () => {
      throw new Error("MCP authenticator must not fetch Access JWKS when only viewer uses Access");
    },
  });
  assert.deepEqual(await hybridRemote({ authorization: `Bearer ${TOKEN_A}` }), {
    label: "acp-runner",
    clientId: `tailnet-sha256:${DIGEST_A}`,
  });
  const hybridViewer = createViewerAuthenticator({
    env: hybridEnv,
    fetchJwks: async () => JWKS,
  });
  assert.equal(hybridViewer.browserSignIn, undefined, "Access-only viewer has no bearer cookie sign-in");
  assert.deepEqual(
    await hybridViewer({ "cf-access-jwt-assertion": makeJwt({ aud: [VIEW_AUD], email: EMAIL }) }),
    { label: "viewer", email: EMAIL },
  );
  assert.throws(
    () => createRemoteAuthenticator({ env: { ...hybridEnv, SAARIUS_ACP_ACCESS_TEAM_DOMAIN: "evil.example.com" } }),
    { code: "ACCESS_TEAM_DOMAIN_REQUIRED" },
  );
  assert.throws(
    () => createRemoteAuthenticator({ env: { ...hybridEnv, SAARIUS_ACP_VIEWER_EMAILS: "" } }),
    { code: "VIEWER_EMAILS_REQUIRED" },
  );
  assert.throws(
    () => createRemoteAuthenticator({
      env: {
        SAARIUS_ACP_TAILNET_CALLERS: `${DIGEST_A}=acp-runner`,
        SAARIUS_ACP_ACCESS_TEAM_DOMAIN: TEAM,
      },
    }),
    { code: "ACCESS_AUD_REQUIRED" },
  );

  // Browser cookie exchange + live revocation on Tailnet authenticators.
  let clockMs = 1_790_000_000_000;
  const mutableEnv = {
    SAARIUS_ACP_TAILNET_CALLERS: `${DIGEST_A}=acp-runner,${DIGEST_B}=grokbot-ai-shed-connector`,
    SAARIUS_ACP_TAILNET_VIEWERS: `${VIEWER_DIGEST}=maintainer`,
  };
  const liveRemote = createRemoteAuthenticator({ env: mutableEnv });
  const liveViewer = createViewerAuthenticator({ env: mutableEnv, now: () => clockMs });
  await assert.rejects(
    liveViewer.browserSignIn(TOKEN_A),
    (err) => err.code === "ACCESS_DENIED" && err.details?.reason === "wrong_scope",
  );
  const signed = await liveViewer.browserSignIn(VIEWER_TOKEN);
  assert.equal(signed.cookieName, "shed_viewer");
  assert.ok(!signed.cookieValue.includes(VIEWER_TOKEN));
  assert.ok(!signed.cookieValue.includes(VIEWER_DIGEST));
  assert.deepEqual(
    await liveViewer({ cookie: `shed_viewer=${signed.cookieValue}` }),
    {
      label: "viewer",
      viewer: "maintainer",
      clientId: `tailnet-viewer-sha256:${VIEWER_DIGEST}`,
      via: "cookie",
    },
  );
  await assert.rejects(
    liveViewer({ cookie: `shed_viewer=${signed.cookieValue}; shed_viewer=${signed.cookieValue}` }),
    (err) => err.code === "ACCESS_DENIED" && err.details?.reason === "malformed_cookie",
  );
  await assert.rejects(
    // Tamper with the MAC's first character, which carries a full 6 bits. The
    // last one carries only 4, so swapping it for a fixed "x" decoded to the
    // same MAC whenever it was already one of w, x, y or z (1 run in 16).
    liveViewer({ cookie: `shed_viewer=${tamperMac(signed.cookieValue)}` }),
    (err) => err.code === "ACCESS_DENIED" && err.details?.reason === "invalid_cookie",
  );
  await assert.rejects(
    liveRemote({ cookie: `shed_viewer=${signed.cookieValue}` }),
    (err) => err.code === "ACCESS_DENIED" && err.details?.reason === "missing",
  );

  // Removing a caller or viewer digest from env revokes active credentials immediately.
  mutableEnv.SAARIUS_ACP_TAILNET_CALLERS = `${DIGEST_B}=grokbot-ai-shed-connector`;
  await assert.rejects(
    liveRemote({ authorization: `Bearer ${TOKEN_A}` }),
    (err) => err.code === "ACCESS_DENIED" && err.details?.reason === "unknown_caller",
  );
  assert.equal((await liveRemote({ authorization: `Bearer ${TOKEN_B}` })).label, "grokbot-ai-shed-connector");

  mutableEnv.SAARIUS_ACP_TAILNET_VIEWERS = "";
  await assert.rejects(
    liveViewer({ cookie: `shed_viewer=${signed.cookieValue}` }),
    (err) => err.code === "ACCESS_DENIED" && err.details?.reason === "unknown_caller",
  );
  await assert.rejects(
    liveViewer({ authorization: `Bearer ${VIEWER_TOKEN}` }),
    (err) => err.code === "ACCESS_DENIED" && err.details?.reason === "unknown_caller",
  );

  // Restoring digest still rejects once TTL expires.
  mutableEnv.SAARIUS_ACP_TAILNET_VIEWERS = `${VIEWER_DIGEST}=maintainer`;
  clockMs += 13 * 60 * 60 * 1000;
  await assert.rejects(
    liveViewer({ cookie: `shed_viewer=${signed.cookieValue}` }),
    (err) => err.code === "ACCESS_DENIED" && err.details?.reason === "expired",
  );

  // Backwards compatibility: existing createAccessAuthenticator still works unchanged.
  const legacyAccess = createAccessAuthenticator({
    env: {
      SAARIUS_ACP_ACCESS_TEAM_DOMAIN: TEAM,
      SAARIUS_ACP_ACCESS_AUD: MCP_AUD,
      SAARIUS_ACP_REMOTE_CALLERS: `${CLIENT_ID}=acp-runner`,
    },
    fetchJwks: async () => JWKS,
  });
  assert.deepEqual(
    await legacyAccess({ "cf-access-jwt-assertion": makeJwt({ common_name: CLIENT_ID }) }),
    { label: "acp-runner", clientId: CLIENT_ID },
  );
});

test("host authority parsing and allowlist support port-pinned Tailscale Serve hosts (worker-1:8765) and reject wrong ports", () => {
  assert.deepEqual(parseHostAuthority("Worker-1.Example.ts.net:8765"), { name: "worker-1.example.ts.net", port: 8765 });
  assert.deepEqual(parseHostAuthority("shed.example.invalid"), { name: "shed.example.invalid", port: null });
  assert.deepEqual(parseHostAuthority("[::1]:8765"), { name: "[::1]", port: 8765 });
  for (const invalid of ["", null, undefined, "http://worker-1:8765", ":8765", "worker-1:0", "worker-1:08765", "worker-1:70000", "worker-1:evil", "a..b:8765", "a.-b:8765", "[foo]:8765", "worker-1/mcp"]) {
    assert.equal(parseHostAuthority(invalid), null, String(invalid));
  }

  const pinned = resolveHttpConfig({ SAARIUS_ACP_HTTP_PUBLIC_HOST: "Worker-1.Example.ts.net:8765" });
  assert.deepEqual(pinned.publicHosts, ["worker-1.example.ts.net:8765"]);
  assert.equal(hostAllowed("worker-1.example.ts.net:8765", pinned), true);
  assert.equal(hostAllowed("Worker-1.EXAMPLE.TS.NET:8765", pinned), true);
  assert.equal(hostAllowed("worker-1.example.ts.net", pinned), false, "port-pinned host must reject omitted port");
  assert.equal(hostAllowed("worker-1.example.ts.net:443", pinned), false, "port-pinned host must reject port 443");
  assert.equal(hostAllowed("worker-1.example.ts.net:18789", pinned), false);
  assert.equal(hostAllowed("evil.example:8765", pinned), false);

  const unpinned = resolveHttpConfig({ SAARIUS_ACP_HTTP_PUBLIC_HOST: "Shed.example.invalid" });
  assert.deepEqual(unpinned.publicHosts, ["shed.example.invalid"]);
  assert.equal(hostAllowed("shed.example.invalid", unpinned), true);
  assert.equal(hostAllowed("shed.example.invalid:443", unpinned), true);
  assert.equal(hostAllowed("shed.example.invalid:evil", unpinned), false);

  assert.throws(
    () => resolveHttpConfig({ SAARIUS_ACP_HTTP_PUBLIC_HOST: "https://worker-1.example.ts.net:8765" }),
    { code: "HTTP_PUBLIC_HOST_INVALID" },
  );
});

test("agent-user environment scrubbing excludes Tailnet bearer maps and Grok Bot receipt settings", () => {
  const agentUser = resolveAgentUser(
    { SAARIUS_ACP_AGENT_USER: "shed-agent", HOME: "/Users/worker-1" },
    { ownerUser: "worker-1" },
  );
  const parentEnv = {
    LANG: "en_US.UTF-8",
    SAARIUS_ACP_TAILNET_CALLERS: `${DIGEST_A}=acp-runner`,
    SAARIUS_ACP_TAILNET_VIEWERS: `${VIEWER_DIGEST}=maintainer`,
    SAARIUS_ACP_TAILNET_GROKBOT_RECEIPTS: `${RECEIPT_DIGEST}=grokbot-infra-keeper`,
    SAARIUS_ACP_GROKBOT_RECEIPTS_FILE: "/Users/worker-1/Shed/grokbot-receipts.jsonl",
    SAARIUS_ACP_PERMISSION_MODE: "approve-all",
  };
  const workerEnv = buildAgentUserEnv(agentUser, parentEnv, { execPath: "/opt/homebrew/bin/node" });
  const commandEnv = buildAgentCommandEnv(agentUser, parentEnv, { execPath: "/opt/homebrew/bin/node" });
  for (const childEnv of [workerEnv, commandEnv]) {
    assert.equal(childEnv.SAARIUS_ACP_TAILNET_CALLERS, undefined);
    assert.equal(childEnv.SAARIUS_ACP_TAILNET_VIEWERS, undefined);
    assert.equal(childEnv.SAARIUS_ACP_TAILNET_GROKBOT_RECEIPTS, undefined);
    assert.equal(childEnv.SAARIUS_ACP_GROKBOT_RECEIPTS_FILE, undefined);
    assert.ok(!JSON.stringify(childEnv).includes(DIGEST_A));
    assert.ok(!JSON.stringify(childEnv).includes(VIEWER_DIGEST));
    assert.ok(!JSON.stringify(childEnv).includes(RECEIPT_DIGEST));
  }
});

test("createGrokbotReceiptAuthenticator enforces 3-way digest disjointness, scope isolation, and live reload", async () => {
  assert.equal(TAILNET_GROKBOT_RECEIPTS_ENV, "SAARIUS_ACP_TAILNET_GROKBOT_RECEIPTS");
  assert.equal(createGrokbotReceiptAuthenticator({ env: {} }), null);
  assert.equal(createGrokbotReceiptAuthenticator({ env: { SAARIUS_ACP_TAILNET_GROKBOT_RECEIPTS: "   " } }), null);

  assert.throws(
    () => createGrokbotReceiptAuthenticator({ env: { SAARIUS_ACP_TAILNET_GROKBOT_RECEIPTS: "not-a-digest=grokbot-vm" } }),
    { code: "GROKBOT_RECEIPT_CALLERS_INVALID" },
  );

  // Startup 3-way disjointness across all pairwise collisions.
  assert.throws(
    () => createRemoteAuthenticator({
      env: {
        SAARIUS_ACP_TAILNET_CALLERS: `${DIGEST_A}=acp-runner`,
        SAARIUS_ACP_TAILNET_GROKBOT_RECEIPTS: `${DIGEST_A}=grokbot-vm`,
      },
    }),
    { code: "TAILNET_CALLERS_INVALID" },
  );
  assert.throws(
    () => createViewerAuthenticator({
      env: {
        SAARIUS_ACP_TAILNET_VIEWERS: `${VIEWER_DIGEST}=maintainer`,
        SAARIUS_ACP_TAILNET_GROKBOT_RECEIPTS: `${VIEWER_DIGEST}=grokbot-vm`,
      },
    }),
    { code: "VIEWER_CALLERS_INVALID" },
  );
  assert.throws(
    () => createGrokbotReceiptAuthenticator({
      env: {
        SAARIUS_ACP_TAILNET_CALLERS: `${DIGEST_A}=acp-runner`,
        SAARIUS_ACP_TAILNET_GROKBOT_RECEIPTS: `${DIGEST_A}=grokbot-vm`,
      },
    }),
    { code: "GROKBOT_RECEIPT_CALLERS_INVALID" },
  );
  assert.throws(
    () => createGrokbotReceiptAuthenticator({
      env: {
        SAARIUS_ACP_TAILNET_VIEWERS: `${VIEWER_DIGEST}=maintainer`,
        SAARIUS_ACP_TAILNET_GROKBOT_RECEIPTS: `${VIEWER_DIGEST}=grokbot-vm`,
      },
    }),
    { code: "GROKBOT_RECEIPT_CALLERS_INVALID" },
  );
  assert.throws(
    () => createGrokbotReceiptAuthenticator({
      env: {
        SAARIUS_ACP_TAILNET_CALLERS: `${DIGEST_A}=acp-runner`,
        SAARIUS_ACP_TAILNET_VIEWERS: `${DIGEST_A}=maintainer`,
        SAARIUS_ACP_TAILNET_GROKBOT_RECEIPTS: `${RECEIPT_DIGEST}=grokbot-vm`,
      },
    }),
    { code: "VIEWER_CALLERS_INVALID" },
  );

  // Full 3-way scope isolation across /mcp, /s/, and /grokbot/receipts.
  const mutableEnv = {
    SAARIUS_ACP_TAILNET_CALLERS: `${DIGEST_A}=acp-runner`,
    SAARIUS_ACP_TAILNET_VIEWERS: `${VIEWER_DIGEST}=maintainer`,
    SAARIUS_ACP_TAILNET_GROKBOT_RECEIPTS: `${RECEIPT_DIGEST}=grokbot-infra-keeper`,
  };
  const remoteAuth = createRemoteAuthenticator({ env: mutableEnv });
  const viewerAuth = createViewerAuthenticator({ env: mutableEnv });
  const receiptAuth = createGrokbotReceiptAuthenticator({ env: mutableEnv });

  assert.deepEqual(await receiptAuth({ authorization: `Bearer ${RECEIPT_TOKEN}` }), {
    label: "grokbot-infra-keeper",
    clientId: `tailnet-grokbot-receipt-sha256:${RECEIPT_DIGEST}`,
  });

  // Receipt token is rejected with wrong_scope on /mcp and /s/ (including browserSignIn).
  await assert.rejects(
    remoteAuth({ authorization: `Bearer ${RECEIPT_TOKEN}` }),
    (err) => err.code === "ACCESS_DENIED" && err.details?.reason === "wrong_scope",
  );
  await assert.rejects(
    viewerAuth({ authorization: `Bearer ${RECEIPT_TOKEN}` }),
    (err) => err.code === "ACCESS_DENIED" && err.details?.reason === "wrong_scope",
  );
  await assert.rejects(
    viewerAuth.browserSignIn(RECEIPT_TOKEN),
    (err) => err.code === "ACCESS_DENIED" && err.details?.reason === "wrong_scope",
  );

  // /mcp caller token, /s/ viewer token, and /s/ viewer cookie are rejected on /grokbot/receipts.
  await assert.rejects(
    receiptAuth({ authorization: `Bearer ${TOKEN_A}` }),
    (err) => err.code === "ACCESS_DENIED" && err.details?.reason === "wrong_scope",
  );
  await assert.rejects(
    receiptAuth({ authorization: `Bearer ${VIEWER_TOKEN}` }),
    (err) => err.code === "ACCESS_DENIED" && err.details?.reason === "wrong_scope",
  );
  const viewerCookie = await viewerAuth.browserSignIn(VIEWER_TOKEN);
  await assert.rejects(
    receiptAuth({ cookie: `${viewerCookie.cookieName}=${viewerCookie.cookieValue}` }),
    (err) => err.code === "ACCESS_DENIED" && err.details?.reason === "missing",
  );

  // Hybrid Access-only /mcp and Access-only /s/ still reject receipt bearer tokens with wrong_scope.
  const accessOnlyMcpWithReceipts = createRemoteAuthenticator({
    env: {
      SAARIUS_ACP_ACCESS_TEAM_DOMAIN: TEAM,
      SAARIUS_ACP_ACCESS_AUD: MCP_AUD,
      SAARIUS_ACP_REMOTE_CALLERS: `${CLIENT_ID}=access-runner`,
      SAARIUS_ACP_TAILNET_GROKBOT_RECEIPTS: `${RECEIPT_DIGEST}=grokbot-vm`,
    },
    fetchJwks: async () => JWKS,
  });
  await assert.rejects(
    accessOnlyMcpWithReceipts({ authorization: `Bearer ${RECEIPT_TOKEN}` }),
    (err) => err.code === "ACCESS_DENIED" && err.details?.reason === "wrong_scope",
  );

  const accessOnlyViewerWithReceipts = createViewerAuthenticator({
    env: {
      SAARIUS_ACP_ACCESS_TEAM_DOMAIN: TEAM,
      SAARIUS_ACP_VIEWER_ACCESS_AUD: VIEW_AUD,
      SAARIUS_ACP_VIEWER_EMAILS: EMAIL,
      SAARIUS_ACP_TAILNET_GROKBOT_RECEIPTS: `${RECEIPT_DIGEST}=grokbot-vm`,
    },
    fetchJwks: async () => JWKS,
  });
  assert.equal(accessOnlyViewerWithReceipts.browserSignIn, undefined);
  await assert.rejects(
    accessOnlyViewerWithReceipts({ authorization: `Bearer ${RECEIPT_TOKEN}` }),
    (err) => err.code === "ACCESS_DENIED" && err.details?.reason === "wrong_scope",
  );

  // Dynamic env reload: introducing a shared digest fails closed with misconfigured; clearing revokes.
  mutableEnv.SAARIUS_ACP_TAILNET_GROKBOT_RECEIPTS = `${DIGEST_A}=collision`;
  await assert.rejects(
    receiptAuth({ authorization: `Bearer ${RECEIPT_TOKEN}` }),
    (err) => err.code === "ACCESS_DENIED" && err.details?.reason === "misconfigured",
  );
  await assert.rejects(
    remoteAuth({ authorization: `Bearer ${TOKEN_A}` }),
    (err) => err.code === "ACCESS_DENIED" && err.details?.reason === "misconfigured",
  );

  mutableEnv.SAARIUS_ACP_TAILNET_GROKBOT_RECEIPTS = "";
  await assert.rejects(
    receiptAuth({ authorization: `Bearer ${RECEIPT_TOKEN}` }),
    (err) => err.code === "ACCESS_DENIED" && err.details?.reason === "unknown_caller",
  );
  assert.equal((await remoteAuth({ authorization: `Bearer ${TOKEN_A}` })).label, "acp-runner");
});
