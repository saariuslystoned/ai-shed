import "./isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// Every ACP bridge server receives SAARIUS_ACP_PERMISSION_MODE via the Claude
// manifest so the operator can set the break-glass env var on the parent
// process without editing plugin.json. Unset passes through empty, so the
// launcher can apply the machine owner's default (perm-001) before the
// brokers' own approve-reads.
const ACP_SERVERS = new Set(["cursor-acp", "antigravity-acp", "grok-acp", "muse-acp"]);
const PERMISSION_MODE_ENV = "SAARIUS_ACP_PERMISSION_MODE";
const PERMISSION_MODE_DEFAULT = "${SAARIUS_ACP_PERMISSION_MODE:-}";
const TIMEOUT_ENV = "SAARIUS_ACP_TIMEOUT_MS";
const TIMEOUT_DEFAULT = "${SAARIUS_ACP_TIMEOUT_MS:-3600000}";

async function readJson(relativePath) {
  return JSON.parse(await readFile(path.join(repoRoot, relativePath), "utf8"));
}

function normalizeClaudeArg(arg) {
  return arg.replace(/^\$\{CLAUDE_PLUGIN_ROOT\}\//, "");
}

function normalizeCursorArg(arg) {
  return arg.replace(/^\$\{CURSOR_PLUGIN_ROOT\}\//, "");
}

function extractExcludedBackends(args) {
  const excluded = [];
  const baseArgs = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--exclude-backend" && i + 1 < args.length) {
      excluded.push(args[++i]);
    } else {
      baseArgs.push(args[i]);
    }
  }
  return { baseArgs, excluded: new Set(excluded) };
}

// Cursor does not get a route to itself: cursor-acp delegates to Cursor, so the
// Cursor manifest carries every other server (as AI Shed' did).
const CURSOR_EXCLUDED = new Set(["cursor-acp"]);

// Antigravity does not delegate to itself either. Its plugin loader resolves
// relative paths and cwd against the plugin folder, as Codex does, and reads
// only these runtime fields. The two public metadata URLs are for discovery.
const ANTIGRAVITY_EXCLUDED = new Set(["antigravity-acp"]);
const ANTIGRAVITY_PLUGIN_FIELDS = new Set(["$schema", "name", "displayName", "version", "description", "logo", "suggestedPrompts", "disabled"]);

// Values pointing into a local user home (e.g. /Users/<name>/... or /home/<name>/...)
// are machine-specific. Every manifest here ships in the plugin, so none may carry one.
function isMachineLocal(value) {
  return typeof value === "string" && /^\/(?:Users|home)\//.test(value);
}

test("all plugin manifests point to the public project", async () => {
  for (const file of ["plugin.json", ".claude-plugin/plugin.json", ".codex-plugin/plugin.json", ".cursor-plugin/plugin.json"]) {
    const manifest = await readJson(file);
    assert.equal(manifest.homepage, "https://github.com/saariuslystoned/ai-shed");
    assert.equal(manifest.repository, manifest.homepage);
  }
});

test("Claude plugin manifest mcpServers stay in lockstep with Codex .codex-plugin/mcp.json", async () => {
  const claude = await readJson(".claude-plugin/plugin.json");
  const codex = await readJson(".codex-plugin/mcp.json");

  assert.ok(claude.mcpServers && typeof claude.mcpServers === "object", ".claude-plugin/plugin.json must declare mcpServers");
  assert.ok(codex.mcpServers && typeof codex.mcpServers === "object", ".codex-plugin/mcp.json must declare mcpServers");

  const claudeNames = Object.keys(claude.mcpServers).sort();
  const codexNames = Object.keys(codex.mcpServers).sort();
  assert.deepEqual(claudeNames, codexNames, "mcpServers key set must match between .claude-plugin/plugin.json and .codex-plugin/mcp.json");

  for (const name of codexNames) {
    const claudeEntry = claude.mcpServers[name];
    const codexEntry = codex.mcpServers[name];

    assert.equal(claudeEntry.command, codexEntry.command, `${name}: command mismatch`);
    assert.ok(Array.isArray(claudeEntry.args) && claudeEntry.args.length > 0, `${name}: claude args must be non-empty array`);
    for (const arg of claudeEntry.args) {
      assert.ok(!arg.startsWith("./") && !arg.startsWith("../"), `${name}: claude arg "${arg}" must not use a CWD-relative path`);
    }
    assert.ok(
      claudeEntry.args[0].startsWith("${CLAUDE_PLUGIN_ROOT}/"),
      `${name}: first arg "${claudeEntry.args[0]}" must be anchored with \${CLAUDE_PLUGIN_ROOT}/`,
    );
    assert.deepEqual(
      claudeEntry.args.map(normalizeClaudeArg),
      codexEntry.args,
      `${name}: args must match .codex-plugin/mcp.json once \${CLAUDE_PLUGIN_ROOT}/ is stripped`,
    );

    const env = claudeEntry.env ?? {};
    for (const [key, value] of Object.entries(env)) {
      assert.ok(!isMachineLocal(value), `${name}: claude env ${key}="${value}" must not hardcode a machine-local home path`);
    }
    const codexEnv = codexEntry.env ?? {};
    for (const [key, value] of Object.entries(codexEnv)) {
      assert.ok(!isMachineLocal(value), `${name}: .codex-plugin/mcp.json env ${key}="${value}" must not hardcode a machine-local home path`);
    }
    const portable = Object.keys(codexEnv).sort();
    if (ACP_SERVERS.has(name)) {
      assert.equal(
        env[PERMISSION_MODE_ENV],
        PERMISSION_MODE_DEFAULT,
        `${name}: must forward ${PERMISSION_MODE_ENV} with an empty default`,
      );
      assert.equal(
        env[TIMEOUT_ENV],
        TIMEOUT_DEFAULT,
        `${name}: claude manifest must forward ${TIMEOUT_ENV} with 3600000 default`,
      );
      assert.equal(
        codexEnv[TIMEOUT_ENV],
        TIMEOUT_DEFAULT,
        `${name}: .codex-plugin/mcp.json must forward ${TIMEOUT_ENV} with 3600000 default`,
      );
      const expected = [...new Set([...portable, PERMISSION_MODE_ENV])].sort();
      assert.deepEqual(
        Object.keys(env).sort(),
        expected,
        `${name}: claude env keys must equal portable .codex-plugin/mcp.json keys plus ${PERMISSION_MODE_ENV}`,
      );
    } else {
      assert.equal(
        env[PERMISSION_MODE_ENV],
        undefined,
        `${name}: non-ACP server must not receive ${PERMISSION_MODE_ENV}`,
      );
      assert.equal(
        env[TIMEOUT_ENV],
        undefined,
        `${name}: non-ACP server must not receive ${TIMEOUT_ENV}`,
      );
      assert.equal(
        codexEnv[TIMEOUT_ENV],
        undefined,
        `${name}: non-ACP server in .codex-plugin/mcp.json must not receive ${TIMEOUT_ENV}`,
      );
      assert.deepEqual(
        Object.keys(env).sort(),
        portable,
        `${name}: claude env keys must equal portable .codex-plugin/mcp.json keys`,
      );
    }
  }
});

test("Cursor mcp.json matches .codex-plugin/mcp.json minus cursor-acp, anchored at the plugin root", async () => {
  const codex = await readJson(".codex-plugin/mcp.json");
  const cursor = await readJson(".cursor-plugin/mcp.json");

  assert.ok(cursor.mcpServers && typeof cursor.mcpServers === "object", ".cursor-plugin/mcp.json must declare mcpServers");
  assert.deepEqual(
    Object.keys(cursor.mcpServers).sort(),
    Object.keys(codex.mcpServers).filter((name) => !CURSOR_EXCLUDED.has(name)).sort(),
    "Cursor mcpServers must be the .codex-plugin/mcp.json key set minus cursor-acp",
  );

  for (const [name, entry] of Object.entries(cursor.mcpServers)) {
    const codexEntry = codex.mcpServers[name];
    assert.equal(entry.command, codexEntry.command, `${name}: command mismatch`);
    assert.ok(
      entry.args[0].startsWith("${CURSOR_PLUGIN_ROOT}/"),
      `${name}: first arg "${entry.args[0]}" must be anchored with \${CURSOR_PLUGIN_ROOT}/`,
    );
    const normalized = entry.args.map(normalizeCursorArg);
    if (name === "tool-gateway") {
      const { baseArgs, excluded } = extractExcludedBackends(normalized);
      assert.deepEqual(baseArgs, codexEntry.args, `${name}: base args must match .codex-plugin/mcp.json`);
      for (const reqExcluded of CURSOR_EXCLUDED) {
        assert.ok(excluded.has(reqExcluded), `Cursor tool-gateway must exclude self-delegation backend "${reqExcluded}"`);
      }
    } else {
      assert.deepEqual(
        normalized,
        codexEntry.args,
        `${name}: args must match .codex-plugin/mcp.json once \${CURSOR_PLUGIN_ROOT}/ is stripped`,
      );
    }
  }
});

test("Antigravity mcp_config.json matches .codex-plugin/mcp.json minus antigravity-acp", async () => {
  const codex = await readJson(".codex-plugin/mcp.json");
  const antigravity = await readJson("mcp_config.json");

  assert.ok(antigravity.mcpServers && typeof antigravity.mcpServers === "object", "mcp_config.json must declare mcpServers");
  assert.deepEqual(
    Object.keys(antigravity.mcpServers).sort(),
    Object.keys(codex.mcpServers).filter((name) => !ANTIGRAVITY_EXCLUDED.has(name)).sort(),
    "Antigravity mcpServers must be the .codex-plugin/mcp.json key set minus antigravity-acp",
  );
  for (const [name, entry] of Object.entries(antigravity.mcpServers)) {
    const codexEntry = codex.mcpServers[name];
    assert.equal(entry.command, codexEntry.command, `${name}: command mismatch`);
    if (name === "tool-gateway") {
      const { baseArgs, excluded } = extractExcludedBackends(entry.args);
      assert.deepEqual(baseArgs, codexEntry.args, `${name}: base args must match .codex-plugin/mcp.json`);
      for (const reqExcluded of ANTIGRAVITY_EXCLUDED) {
        assert.ok(excluded.has(reqExcluded), `Antigravity tool-gateway must exclude self-delegation backend "${reqExcluded}"`);
      }
    } else {
      assert.deepEqual(entry.args, codexEntry.args, `${name}: args must match .codex-plugin/mcp.json (both plugin-relative)`);
    }
    assert.equal(entry.cwd, ".", `${name}: cwd must be the plugin root`);
    for (const [key, value] of Object.entries(entry.env ?? {})) {
      assert.ok(!isMachineLocal(value), `${name}: mcp_config.json env ${key}="${value}" must not hardcode a machine-local home path`);
    }
  }
});

test("every script referenced by a plugin manifest exists on disk", async () => {
  const manifests = [
    [".claude-plugin/plugin.json", normalizeClaudeArg],
    [".codex-plugin/mcp.json", (arg) => arg],
    [".cursor-plugin/mcp.json", normalizeCursorArg],
    ["mcp_config.json", (arg) => arg],
  ];
  for (const [file, normalize] of manifests) {
    const { mcpServers } = await readJson(file);
    for (const [name, entry] of Object.entries(mcpServers)) {
      const script = normalize(entry.args[0]);
      assert.ok(!script.startsWith("$"), `${file} ${name}: unexpected root variable in "${entry.args[0]}"`);
      await access(path.join(repoRoot, script));
      // Broker routes name a bridge directory the launcher prepares a runtime for.
      if (script === "acp-runtime/launcher.mjs") {
        await access(path.join(repoRoot, entry.args[1], "package.json"));
      }
      if (entry.cwd !== undefined) {
        assert.equal(entry.cwd, ".", `${file} ${name}: cwd must be the plugin root`);
      }
    }
  }
});

test("plugin entry files name ai-shed, point at the server manifests, and ship no skills", async () => {
  const claude = await readJson(".claude-plugin/plugin.json");
  const codex = await readJson(".codex-plugin/plugin.json");
  const cursor = await readJson(".cursor-plugin/plugin.json");

  for (const [file, manifest] of [
    [".claude-plugin/plugin.json", claude],
    [".codex-plugin/plugin.json", codex],
    [".cursor-plugin/plugin.json", cursor],
  ]) {
    assert.equal(manifest.name, "ai-shed", `${file}: plugin name`);
    assert.equal(manifest.skills, undefined, `${file}: ai-shed ships MCP servers only; skills live in ai-shed`);
  }
  assert.equal(codex.mcpServers, "./.codex-plugin/mcp.json");
  assert.equal(cursor.mcpServers, "./.cursor-plugin/mcp.json");
  assert.equal(claude.version, codex.version, "Claude and Codex plugin versions must match");
  const antigravity = await readJson("plugin.json");
  assert.equal(antigravity.$schema, "https://antigravity.google/schemas/v1/plugin.json", "plugin.json: Antigravity schema");
  assert.equal(antigravity.name, "ai-shed", "plugin.json: plugin name");
  assert.equal(antigravity.version, claude.version, "Antigravity and Claude plugin versions must match");
  for (const field of Object.keys(antigravity)) {
    if (["homepage", "repository"].includes(field)) continue;
    assert.ok(ANTIGRAVITY_PLUGIN_FIELDS.has(field), `plugin.json: Antigravity drops the "${field}" field`);
  }
  // Antigravity reads a root plugin.json before .antigravity-plugin/; keep the canonical root manifest only.
  await assert.rejects(access(path.join(repoRoot, ".antigravity-plugin", "plugin.json")), { code: "ENOENT" });
  // A root .mcp.json would also register every broker as plugin and project servers.
  await assert.rejects(access(path.join(repoRoot, ".mcp.json")), { code: "ENOENT" });

  const claudeMarket = await readJson(".claude-plugin/marketplace.json");
  const codexMarket = await readJson(".agents/plugins/marketplace.json");
  assert.deepEqual(claudeMarket.plugins.map((plugin) => [plugin.name, plugin.source]), [["ai-shed", "./"]]);
  assert.deepEqual(
    codexMarket.plugins.map((plugin) => [plugin.name, plugin.source]),
    [["ai-shed", { source: "local", path: "./" }]],
  );
});

test("Cursor and Codex manifests do not carry dead GEMINI_HOME env overrides", async () => {
  // GEMINI_HOME is resolved inside antigravity-acp/contract.mjs to the
  // same default path when unset. And Cursor's .cursor-plugin/mcp.json does not
  // expand ${HOME}, so setting "${HOME}/..." there spawns the child with a
  // literal "${HOME}" directory name. Keep both manifests free of GEMINI_HOME.
  const codex = await readJson(".codex-plugin/mcp.json");
  const cursor = await readJson(".cursor-plugin/mcp.json");

  assert.equal(
    codex.mcpServers["antigravity-acp"].env?.GEMINI_HOME,
    undefined,
    ".codex-plugin/mcp.json antigravity-acp env must not set dead GEMINI_HOME config",
  );
  assert.equal(
    cursor.mcpServers["antigravity-acp"].env,
    undefined,
    ".cursor-plugin/mcp.json must not pass unexpanded ${HOME} to antigravity-acp",
  );
});

test("0.2.5 staged namespace transition registers canonical decision-switch alongside compatibility jev-decision", async () => {
  const claude = await readJson(".claude-plugin/plugin.json");
  const codex = await readJson(".codex-plugin/mcp.json");
  const cursor = await readJson(".cursor-plugin/mcp.json");
  const antigravity = await readJson("mcp_config.json");

  for (const [label, servers] of [
    ["claude", claude.mcpServers],
    ["codex", codex.mcpServers],
    ["cursor", cursor.mcpServers],
    ["antigravity", antigravity.mcpServers],
  ]) {
    assert.ok(servers["decision-switch"], `${label}: must register canonical decision-switch`);
    assert.ok(servers["jev-decision"], `${label}: must retain jev-decision compatibility alias during 0.2.5 deprecation`);
    assert.ok(servers["notebooklm-mcp"], `${label}: must register notebooklm-mcp`);
    assert.ok(servers["gcp-cloudshell-acp"], `${label}: must register gcp-cloudshell-acp`);
    assert.ok(servers["gemini-tools"], `${label}: must register gemini-tools`);
    assert.ok(servers["tool-gateway"], `${label}: must register tool-gateway`);
  }
});
