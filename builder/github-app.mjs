import { execFile as execFileCallback } from "node:child_process";
import { createPrivateKey, createSign } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { configuredEnv } from "../acp-runtime/owner-config.mjs";
import { redactSensitive } from "../acp-runtime/redaction.mjs";
import { BridgeError } from "../acp-runtime/timeout.mjs";

const execFile = promisify(execFileCallback);

// Sign-in as the builder's GitHub App (builder-016): an RS256 JWT for the App,
// then a token per installation, cached and re-minted when under
// TOKEN_REFRESH_MS remains. The private key comes from the macOS Keychain or a
// locked-down PEM file, never from an environment variable's content. It is
// read each time a JWT is signed and not kept; neither the key nor a token
// goes into an error, a log line or anything the agent sees.
export const GITHUB_APP_ID_ENV = "SAARIUS_BUILDER_GITHUB_APP_ID";
export const GITHUB_APP_KEYCHAIN_REF_ENV = "SAARIUS_BUILDER_GITHUB_APP_KEYCHAIN_REF";
export const GITHUB_APP_PEM_PATH_ENV = "SAARIUS_BUILDER_GITHUB_APP_PEM_PATH";
export const GITHUB_API_URL = "https://api.github.com";
export const TOKEN_REFRESH_MS = 5 * 60 * 1000;
export const GITHUB_REQUEST_TIMEOUT_MS = 15_000;
// Comments read per issue or PR (100 a page): enough for the durable
// ClawSweeper comment and the builder's own status comments.
export const MAX_COMMENT_PAGES = 10;
const APP_ID_PATTERN = /^[0-9]{1,12}$/;
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/i;

export class BuilderError extends BridgeError {}

const keyError = (message) => new BuilderError("GITHUB_APP_KEY_UNAVAILABLE", message);

export function parseAppId(value) {
  const id = String(value ?? "").trim();
  if (!APP_ID_PATTERN.test(id)) throw new BuilderError("BUILDER_CONFIG_INVALID", `${GITHUB_APP_ID_ENV} must be the App's numeric ID`);
  return id;
}

// Where the key comes from, checked at startup without reading it.
export function resolveKeySource(env = process.env) {
  env = configuredEnv(env);
  const keychainRef = env[GITHUB_APP_KEYCHAIN_REF_ENV]?.trim();
  const pemPath = env[GITHUB_APP_PEM_PATH_ENV]?.trim();
  if (keychainRef && pemPath) {
    throw new BuilderError("BUILDER_CONFIG_INVALID", `set only one of ${GITHUB_APP_KEYCHAIN_REF_ENV} and ${GITHUB_APP_PEM_PATH_ENV}`);
  }
  if (keychainRef) {
    const [service, account, ...rest] = keychainRef.split(":");
    if (!service || rest.length || /[\0-\x1f]/.test(keychainRef)) {
      throw new BuilderError("BUILDER_CONFIG_INVALID", `${GITHUB_APP_KEYCHAIN_REF_ENV} must be <service> or <service>:<account>`);
    }
    return { kind: "keychain", service, ...(account ? { account } : {}) };
  }
  if (pemPath) {
    if (!path.isAbsolute(pemPath)) throw new BuilderError("BUILDER_CONFIG_INVALID", `${GITHUB_APP_PEM_PATH_ENV} must be an absolute path`);
    return { kind: "pem", path: pemPath };
  }
  throw new BuilderError(
    "BUILDER_CONFIG_INVALID",
    `set ${GITHUB_APP_KEYCHAIN_REF_ENV} (a macOS Keychain item) or ${GITHUB_APP_PEM_PATH_ENV} (an absolute path to the App's PEM file)`,
  );
}

function toPrivateKey(text, from) {
  let key;
  try {
    key = createPrivateKey({ key: text, format: "pem" });
  } catch {
    throw keyError(`${from} does not hold a PEM private key`);
  }
  if (key.asymmetricKeyType !== "rsa") throw keyError(`${from} does not hold an RSA private key`);
  return key;
}

const runSecurity = async (args) => (await execFile("security", args, { timeout: 15_000, maxBuffer: 64 * 1024 })).stdout;

async function readKeychainKey({ service, account }, execSecurity) {
  let out;
  try {
    out = String(await execSecurity(["find-generic-password", "-s", service, ...(account ? ["-a", account] : []), "-w"])).trim();
  } catch (error) {
    // Only the exit status: security's output is never echoed.
    throw keyError(`the Keychain item named by ${GITHUB_APP_KEYCHAIN_REF_ENV} could not be read (${error?.code ?? "error"})`);
  }
  // `security -w` prints a value holding newlines as hex; a value stored on
  // one line may carry literal \n sequences.
  if (/^(?:[0-9a-f]{2})+$/i.test(out)) {
    const decoded = Buffer.from(out, "hex").toString("utf8");
    if (decoded.includes("PRIVATE KEY")) out = decoded;
  }
  return toPrivateKey(out.replace(/\\n/g, "\n"), `the Keychain item named by ${GITHUB_APP_KEYCHAIN_REF_ENV}`);
}

async function readPemFile(pemPath, openFile) {
  let handle;
  try {
    // O_NOFOLLOW refuses a symlink; O_NONBLOCK keeps a FIFO from hanging the open.
    handle = await openFile(pemPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error) {
    throw keyError(error?.code === "ELOOP" ? `${GITHUB_APP_PEM_PATH_ENV} must not be a symlink` : `${GITHUB_APP_PEM_PATH_ENV} could not be opened (${error?.code ?? "error"})`);
  }
  try {
    // Checked on the open file itself, so the path cannot be swapped in between.
    const info = await handle.stat();
    if (!info.isFile()) throw keyError(`${GITHUB_APP_PEM_PATH_ENV} must be a regular file`);
    if (info.mode & 0o077) throw keyError(`${GITHUB_APP_PEM_PATH_ENV} must be readable by its owner only (chmod 600)`);
    return toPrivateKey(await handle.readFile("utf8"), GITHUB_APP_PEM_PATH_ENV);
  } finally {
    await handle.close().catch(() => {});
  }
}

export async function loadGitHubAppPrivateKey({ env = process.env, source = resolveKeySource(env), execSecurity = runSecurity, openFile = open } = {}) {
  return source.kind === "keychain" ? readKeychainKey(source, execSecurity) : readPemFile(source.path, openFile);
}

const base64Url = (value) => Buffer.from(value).toString("base64url");

// iat is backdated a minute for clock drift; GitHub allows at most 10 minutes.
export function signGitHubAppJwt({ appId, privateKey, now = () => Date.now() }) {
  const seconds = Math.floor(now() / 1000);
  const head = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = base64Url(JSON.stringify({ iat: seconds - 60, exp: seconds + 540, iss: parseAppId(appId) }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${head}.${body}`);
  return `${head}.${body}.${signer.sign(privateKey).toString("base64url")}`;
}

const segment = (value) => encodeURIComponent(String(value));

// The GitHub calls the builder makes, all as the App. Repo calls use that
// repo's installation token; `githubToken(owner, repo)` gives the runner a
// function returning the same cached token.
export function createGitHubAppClient({
  appId,
  env = process.env,
  keySource,
  loadPrivateKey,
  fetchImpl = globalThis.fetch,
  apiUrl = GITHUB_API_URL,
  now = () => Date.now(),
  timeoutMs = GITHUB_REQUEST_TIMEOUT_MS,
} = {}) {
  env = configuredEnv(env);
  const id = parseAppId(appId ?? env[GITHUB_APP_ID_ENV]);
  // Checked now, so a missing key setting fails at startup; read only when signing.
  const source = loadPrivateKey ? null : (keySource ?? resolveKeySource(env));
  const loadKey = loadPrivateKey ?? (() => loadGitHubAppPrivateKey({ source }));
  const base = apiUrl.replace(/\/+$/, "");
  const installations = new Map();
  const tokens = new Map();
  const minting = new Map();
  let app;
  let botUser;

  const appJwt = async () => signGitHubAppJwt({ appId: id, privateKey: await loadKey(), now });

  async function request(method, target, { auth, body } = {}) {
    const url = target.startsWith("https://") ? target : `${base}${target}`;
    const route = new URL(url).pathname;
    const scrub = (text) => redactSensitive(auth ? String(text).split(auth).join("[redacted]") : String(text)).replace(/\s+/g, " ").trim().slice(0, 200);
    let res;
    try {
      res = await fetchImpl(url, {
        method,
        headers: {
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "ai-shed-builder",
          ...(auth ? { authorization: `Bearer ${auth}` } : {}),
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new BuilderError("GITHUB_API_UNAVAILABLE", `GitHub ${method} ${route} failed: ${scrub(error?.message ?? "network error")}`);
    }
    // A success the builder cannot read is an outage (retried), never an
    // empty answer: a lost comments page could hide a newer review.
    const unreadable = (what) => new BuilderError("GITHUB_API_UNAVAILABLE", `GitHub ${method} ${route} returned ${what}`);
    let text = "";
    try {
      text = await res.text();
    } catch {
      if (res.ok) throw unreadable("a body that could not be read");
    }
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      if (res.ok) throw unreadable("malformed JSON");
    }
    if (!res.ok) {
      // A rate limit (429, or 403 with no requests left or a retry-after) is
      // a wait, not a refusal: retryAt is when GitHub says to try again.
      const header = (name) => res.headers?.get?.(name) ?? null;
      const retryAfter = Number(header("retry-after"));
      const reset = Number(header("x-ratelimit-reset"));
      if (res.status === 429 || (res.status === 403 && (header("x-ratelimit-remaining") === "0" || Number.isFinite(retryAfter) && header("retry-after") !== null))) {
        const retryAt = Number.isFinite(retryAfter) && header("retry-after") !== null
          ? now() + retryAfter * 1000
          : Number.isFinite(reset) && reset > 0 ? reset * 1000 : now() + 60_000;
        throw new BuilderError("GITHUB_RATE_LIMITED", `GitHub ${method} ${route} was rate limited (${res.status})`, { status: res.status, retryAt });
      }
      throw new BuilderError("GITHUB_API_ERROR", `GitHub ${method} ${route} failed (${res.status}): ${scrub(data?.message ?? "")}`, { status: res.status });
    }
    if (data === null && res.status !== 204) throw unreadable("an empty body");
    return { data, link: res.headers?.get?.("link") ?? "" };
  }

  // The installation id per repo; concurrent callers share one lookup.
  function installationFor(owner, repo) {
    const key = `${owner}/${repo}`.toLowerCase();
    if (!installations.has(key)) {
      const lookup = (async () => {
        let found;
        try {
          found = (await request("GET", `/repos/${segment(owner)}/${segment(repo)}/installation`, { auth: await appJwt() })).data;
        } catch (error) {
          if (error?.details?.status === 404) throw new BuilderError("GITHUB_APP_NOT_INSTALLED", `the GitHub App is not installed on ${owner}/${repo}`);
          throw error;
        }
        if (!Number.isSafeInteger(found?.id)) throw new BuilderError("GITHUB_APP_NOT_INSTALLED", `the GitHub App is not installed on ${owner}/${repo}`);
        return found.id;
      })();
      installations.set(key, lookup);
      lookup.catch(() => {
        if (installations.get(key) === lookup) installations.delete(key);
      });
    }
    return installations.get(key);
  }

  async function installationToken(owner, repo) {
    const installation = await installationFor(owner, repo);
    const cached = tokens.get(installation);
    if (cached && cached.expiresAt - now() > TOKEN_REFRESH_MS) return cached.token;
    if (minting.has(installation)) return minting.get(installation);
    const mint = (async () => {
      let minted;
      try {
        minted = (await request("POST", `/app/installations/${segment(installation)}/access_tokens`, { auth: await appJwt() })).data;
      } catch (error) {
        // A reinstalled App gets a new installation id; look it up again next time.
        if (error?.details?.status === 404) installations.delete(`${owner}/${repo}`.toLowerCase());
        throw error;
      }
      const token = typeof minted?.token === "string" ? minted.token.trim() : "";
      const expiresAt = Date.parse(minted?.expires_at ?? "");
      if (!token || !Number.isFinite(expiresAt)) throw new BuilderError("GITHUB_TOKEN_MINT_FAILED", `GitHub returned no installation token for ${owner}/${repo}`);
      tokens.set(installation, { token, expiresAt });
      return token;
    })();
    minting.set(installation, mint);
    try {
      return await mint;
    } finally {
      minting.delete(installation);
    }
  }

  const repoCall = async (owner, repo, method, route, body) =>
    (await request(method, `/repos/${segment(owner)}/${segment(repo)}${route}`, { auth: await installationToken(owner, repo), ...(body !== undefined ? { body } : {}) })).data;

  return {
    appId: id,
    githubToken: (owner, repo) => () => installationToken(owner, repo),

    // The App's slug, from which its bot login, mention and labels follow.
    async appIdentity() {
      if (!app) {
        const data = (await request("GET", "/app", { auth: await appJwt() })).data;
        if (typeof data?.slug !== "string" || !SLUG_PATTERN.test(data.slug)) throw new BuilderError("GITHUB_API_ERROR", "GitHub returned no App slug");
        app = { slug: data.slug, botLogin: `${data.slug}[bot]` };
      }
      return app;
    },

    // The bot's commit identity: its [bot] user's noreply address.
    async commitAuthor(owner, repo) {
      if (!botUser) {
        const { botLogin } = await this.appIdentity();
        const user = (await request("GET", `/users/${segment(botLogin)}`, { auth: await installationToken(owner, repo) })).data;
        if (!Number.isSafeInteger(user?.id)) throw new BuilderError("GITHUB_API_ERROR", `GitHub returned no user id for ${botLogin}`);
        botUser = { name: botLogin, email: `${user.id}+${botLogin}@users.noreply.github.com` };
      }
      return botUser;
    },

    async permission(owner, repo, login) {
      return (await repoCall(owner, repo, "GET", `/collaborators/${segment(login)}/permission`))?.permission ?? "none";
    },
    getRepo: (owner, repo) => repoCall(owner, repo, "GET", ""),
    getIssue: (owner, repo, number) => repoCall(owner, repo, "GET", `/issues/${segment(number)}`),
    getPull: (owner, repo, number) => repoCall(owner, repo, "GET", `/pulls/${segment(number)}`),

    // Every comment, or an error: a partial list could hide a newer review.
    async listComments(owner, repo, number) {
      const comments = [];
      let target = `/repos/${segment(owner)}/${segment(repo)}/issues/${segment(number)}/comments?per_page=100`;
      for (let page = 0; target; page++) {
        if (page === MAX_COMMENT_PAGES) {
          throw new BuilderError("GITHUB_COMMENTS_TOO_MANY", `${owner}/${repo}#${number} has more than ${MAX_COMMENT_PAGES * 100} comments`);
        }
        const { data, link } = await request("GET", target, { auth: await installationToken(owner, repo) });
        if (!Array.isArray(data)) throw new BuilderError("GITHUB_API_UNAVAILABLE", "GitHub returned a comments page that is not a list");
        comments.push(...data);
        const next = /<([^>]+)>;\s*rel="next"/.exec(link)?.[1];
        // Follow only GitHub's own next-page link, so the token never leaves the API host.
        if (next && !next.startsWith(`${base}/`)) throw new BuilderError("GITHUB_API_ERROR", "GitHub's next-page link left the API host");
        target = next ?? null;
      }
      return comments;
    },
    createComment: (owner, repo, number, body) => repoCall(owner, repo, "POST", `/issues/${segment(number)}/comments`, { body }),
    editComment: (owner, repo, commentId, body) => repoCall(owner, repo, "PATCH", `/issues/comments/${segment(commentId)}`, { body }),
    addLabel: (owner, repo, number, label) => repoCall(owner, repo, "POST", `/issues/${segment(number)}/labels`, { labels: [label] }),
    async removeLabel(owner, repo, number, label) {
      try {
        await repoCall(owner, repo, "DELETE", `/issues/${segment(number)}/labels/${segment(label)}`);
      } catch (error) {
        if (error?.details?.status !== 404) throw error;
      }
    },
  };
}
