import "./isolated-tmpdir.mjs";
// What a spawned agent actually inherits. Harness-session names (Claude Code
// messaging, SSH agent, tokens, broker settings) are exported with dummy
// values into this broker process, and each lane's default runtime is built
// from that real process environment. Cursor, grok and antigravity spawn a
// recorder through their real default runtime (it takes the agent executable
// as an argument); muse's default runtime always launches its fixed
// muse-agent-acp adapter, so its recorder is spawned through the lane's own
// installed acpx with the lane's exact env options instead. The recorder
// writes the names it inherited, and every name must be in the allowed set:
// acpx's process essentials, the lane's own overlay keys, and acpx auth
// grants. Values are dummies and are never printed.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const HARNESS_ENV = Object.freeze({
  SSH_AUTH_SOCK: "/nonexistent/fixture-agent.sock",
  CLAUDE_CODE_MESSAGING_TOKEN: "fixture-dummy",
  CLAUDE_CODE_MESSAGING_SOCKET: "/nonexistent/fixture-messaging.sock",
  CLAUDE_CODE_SESSION_ID: "fixture-session",
  CLAUDE_CODE_OAUTH_SCOPES: "fixture-scope",
  GITHUB_TOKEN: "fixture-dummy",
  FIXTURE_SERVICE_TOKEN: "fixture-dummy",
  SAARIUS_ACP_SHED_TOKEN: "fixture-dummy",
});
// acpx forwards its documented auth grants even with an empty allowlist: a
// parent ACPX_AUTH_<NAME> passes through and is promoted to <NAME> in the
// child (acpx src/acp/inherited-env.ts and auth-env.ts).
const AUTH_GRANT_PREFIX = "ACPX_AUTH_";
const GRANT_ENV = Object.freeze({ ACPX_AUTH_FIXTURE_TOKEN: "fixture-dummy" });
const PROMOTED_GRANTS = new Set(Object.keys(GRANT_ENV).map((name) => name.slice(AUTH_GRANT_PREFIX.length)));
// acpx's inherited-env essentials on POSIX (src/acp/inherited-env.ts).
const ESSENTIAL_NAMES = new Set(["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LANGUAGE", "TZ", "TMPDIR", "TMP", "TEMP"]);
const ESSENTIAL_PREFIXES = ["LC_", "XDG_"];
// Set by the OS in every new process, not inherited (macOS CoreFoundation).
const OS_SET_NAMES = new Set(process.platform === "darwin" ? ["__CF_USER_TEXT_ENCODING"] : []);
const FORBIDDEN = [/^CLAUDE_CODE_/, /^SSH_AUTH_SOCK$/, /_TOKEN$/];
// The names each lane's own overlay may set, pinned here rather than read
// back from the overlay, so an overlay builder that starts copying another
// broker name fails this test (grok blanks its API key name on purpose;
// muse forwards only its MUSE_* adapter knobs).
const MUSE_OVERLAY_NAMES = new Set([
  "MUSE_EXECUTABLE",
  "MUSE_AGENT_ACP_PROVIDER",
  "MUSE_AGENT_ACP_MODEL",
  "MUSE_AGENT_ACP_SERVE_ARGS",
  "MUSE_AGENT_ACP_PERMISSION_TIMEOUT_MS",
  "MUSE_ACP_PERMISSION_TIMEOUT_MS",
  "MUSE_AGENT_ACP_APPROVAL_TIMEOUT_MS",
  "MUSE_ACP_APPROVAL_TIMEOUT_MS",
  "MUSE_AGENT_ACP_PENDING_APPROVAL_TIMEOUT_MS",
  "MUSE_AGENT_ACP_APPROVAL_POLL_MS",
  "MUSE_ACP_APPROVAL_POLL_MS",
  "MUSE_AGENT_ACP_ERR_LOG",
  "MUSE_ACP_ERR_LOG",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "MUSE_AGENT_ACP_NATIVE_TOOLS",
]);
const LANE_OVERLAY = Object.freeze({
  "cursor-acp": (name) => false,
  "grok-acp": (name) => name === "XAI_API_KEY",
  "antigravity-acp": (name) => ["GEMINI_HOME", "AGY_ACP_FORCE_FILE_STORAGE", "ANTIGRAVITY_HARNESS_PATH"].includes(name),
  // muse-acp/broker.mjs ADAPTER_ENV_KEYS, plus the native-tools allow flag
  // its break-glass sets (explicit opt-in).
  "muse-acp": (name) => MUSE_OVERLAY_NAMES.has(name),
});

function allowedName(name, laneOverlay) {
  return ESSENTIAL_NAMES.has(name) || OS_SET_NAMES.has(name) || ESSENTIAL_PREFIXES.some((prefix) => name.startsWith(prefix)) ||
    laneOverlay(name) || name.startsWith(AUTH_GRANT_PREFIX) || PROMOTED_GRANTS.has(name);
}

function withHarnessEnv(t) {
  const all = { ...HARNESS_ENV, ...GRANT_ENV };
  const saved = Object.fromEntries(Object.keys(all).map((name) => [name, process.env[name]]));
  Object.assign(process.env, all);
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

// An executable Node agent (no shell in between, which would add its own
// variables) that records its inherited env names and exits. The output path
// is baked in because the scrubbed child cannot be told where to write.
function makeRecorder(root) {
  const out = path.join(root, "child-env.json");
  const executable = path.join(root, "fake-agent");
  writeFileSync(executable, `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify(Object.keys(process.env).sort()));\n`);
  chmodSync(executable, 0o755);
  return { executable, out };
}

function assertScrubbed(lane, out, options) {
  assert.ok(existsSync(out), `${lane}: the recorder agent was not spawned`);
  const names = JSON.parse(readFileSync(out, "utf8"));
  assert.ok(names.includes("PATH") && names.includes("HOME"), `${lane}: essentials missing`);
  const laneOverlay = LANE_OVERLAY[lane];
  // The lane's actual overlay stays within its pinned names (essentials aside).
  const extraOverlay = Object.keys(options.agentProcessEnv ?? {}).filter((name) =>
    !ESSENTIAL_NAMES.has(name) && !ESSENTIAL_PREFIXES.some((prefix) => name.startsWith(prefix)) && !laneOverlay(name));
  assert.deepEqual(extraOverlay, [], `${lane} overlay sets unpinned names: ${extraOverlay.join(", ")}`);
  const outside = names.filter((name) => !allowedName(name, laneOverlay));
  assert.deepEqual(outside, [], `${lane} child inherited names outside the allowed set: ${outside.join(", ")}`);
  const banned = names.filter((name) => !name.startsWith(AUTH_GRANT_PREFIX) && !PROMOTED_GRANTS.has(name) &&
    FORBIDDEN.some((pattern) => pattern.test(name)));
  assert.deepEqual(banned, [], `${lane} child inherited: ${banned.join(", ")}`);
  for (const name of Object.keys(HARNESS_ENV)) assert.ok(!names.includes(name), `${lane}: ${name}`);
  for (const name of PROMOTED_GRANTS) assert.ok(names.includes(name), `${lane}: acpx auth grant for ${name} not forwarded`);
}

const REAL_RUNTIME_LANES = [
  ["cursor-acp", "cursor", (m, fake, root, env) => m.createDefaultRuntime({ stateRoot: root, cursorExecutable: fake, timeoutMs: 5_000, processEnv: env })],
  ["grok-acp", "grok-build", (m, fake, root, env) => m.createDefaultRuntime({ stateRoot: root, grokExecutable: fake, timeoutMs: 5_000, processEnv: env })],
  ["antigravity-acp", "antigravity", (m, fake, root, env) => m.createDefaultRuntime({ stateRoot: root, launch: { command: fake, args: [] },
    geminiHome: root, timeoutMs: 5_000, processEnv: env })],
];

for (const [lane, agent, makeDefault] of REAL_RUNTIME_LANES) {
  test(`${lane}: an agent spawned by the lane's real default runtime inherits only allowed names`, { timeout: 60_000 }, async (t) => {
    withHarnessEnv(t);
    const root = mkdtempSync(path.join(tmpdir(), "agent-env-scrub-"));
    const { executable, out } = makeRecorder(root);
    const broker = await import(pathToFileURL(path.join(repoRoot, lane, "broker.mjs")).href);
    // The real process env, minus the one name grok refuses to start with.
    const env = { ...process.env };
    if (lane === "grok-acp") delete env.XAI_API_KEY;
    const runtime = makeDefault(broker, executable, root, env);
    assert.deepEqual(runtime.options.agentProcessEnvAllow, [], `${lane} allowlist`);
    // The recorder exits at once, so session setup fails; only the spawn matters.
    await runtime.ensureSession({ sessionKey: `probe:${lane}`, agent, mode: "persistent", cwd: root }).catch(() => undefined);
    await runtime.shutdown?.();
    assertScrubbed(lane, out, runtime.options);
  });
}

test("muse-acp: an agent spawned with the lane's exact env options inherits only allowed names", { timeout: 60_000 }, async (t) => {
  withHarnessEnv(t);
  const root = mkdtempSync(path.join(tmpdir(), "agent-env-scrub-"));
  const { executable, out } = makeRecorder(root);
  const broker = await import(pathToFileURL(path.join(repoRoot, "muse-acp", "broker.mjs")).href);
  const laneRuntime = broker.createDefaultRuntime({ stateRoot: root, museExecutable: executable, timeoutMs: 5_000, processEnv: { ...process.env } });
  const options = laneRuntime.options;
  assert.deepEqual(options.agentProcessEnvAllow, [], "muse allowlist");
  await laneRuntime.shutdown?.();
  const require = createRequire(path.join(repoRoot, "muse-acp", "package.json"));
  const { createAcpRuntime, createAgentRegistry } = await import(pathToFileURL(require.resolve("acpx/runtime")).href);
  const runtime = createAcpRuntime({
    cwd: root,
    sessionStore: { async load() { return undefined; }, async save() {} },
    agentRegistry: createAgentRegistry({ overrides: { probe: [executable] } }),
    agentProcessEnvAllow: options.agentProcessEnvAllow,
    agentProcessEnvBlock: options.agentProcessEnvBlock,
    agentProcessEnv: options.agentProcessEnv,
    permissionMode: options.permissionMode,
    nonInteractivePermissions: options.nonInteractivePermissions,
    timeoutMs: 5_000,
  });
  await runtime.ensureSession({ sessionKey: "probe:muse-acp", agent: "probe", mode: "persistent", cwd: root }).catch(() => undefined);
  await runtime.shutdown?.();
  assertScrubbed("muse-acp", out, options);
});

test("control: without the allowlist the same spawn inherits those names", { timeout: 60_000 }, async (t) => {
  withHarnessEnv(t);
  const root = mkdtempSync(path.join(tmpdir(), "agent-env-control-"));
  const { executable, out } = makeRecorder(root);
  const require = createRequire(path.join(repoRoot, "cursor-acp", "package.json"));
  const { createAcpRuntime, createAgentRegistry } = await import(pathToFileURL(require.resolve("acpx/runtime")).href);
  const runtime = createAcpRuntime({
    cwd: root,
    sessionStore: { async load() { return undefined; }, async save() {} },
    agentRegistry: createAgentRegistry({ overrides: { probe: [executable] } }),
    permissionMode: "approve-reads",
    nonInteractivePermissions: "fail",
    timeoutMs: 5_000,
  });
  await runtime.ensureSession({ sessionKey: "probe:control", agent: "probe", mode: "persistent", cwd: root }).catch(() => undefined);
  await runtime.shutdown?.();
  const names = JSON.parse(readFileSync(out, "utf8"));
  for (const name of Object.keys(HARNESS_ENV)) assert.ok(names.includes(name), `control expected ${name} to be inherited`);
  assert.ok(names.some((name) => !allowedName(name, LANE_OVERLAY["cursor-acp"])), "control: the allowed-set check must be able to fail");
});
