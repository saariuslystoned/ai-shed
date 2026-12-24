import "../../acp-runtime/test/isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createAccessAuthenticator, createViewerAuthenticator } from "../../acp-runtime/access-auth.mjs";
import { startRemoteShedHost } from "../shed.mjs";
import {
  deploy,
  findServiceLines,
  lastStartOffset,
  parseLaunchctlPrint,
  probeShed,
  renderPlist,
} from "../../scripts/deploy-service.mjs";

// the worker service files (host-001, host-002, host-004): the serve script, the
// launchd plist template and the deploy step's guards and checks.
const execFile = promisify(execFileCallback);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const serveScript = path.join(repoRoot, "scripts", "shed-serve.sh");
const SECRET = "s3cr3t-value-never-printed";

async function tempDir(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "host-service-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// A fake pinned Node bin: `node --version` prints FAKE_NODE_VERSION and `npm`
// reports what it was started with, so the serve script runs end to end.
async function fakeNodeBin(dir) {
  const bin = path.join(dir, "node-bin");
  await mkdir(bin);
  await writeFile(path.join(bin, "node"), '#!/bin/bash\necho "${FAKE_NODE_VERSION:-v24.21.0}"\n', { mode: 0o755 });
  await writeFile(
    path.join(bin, "npm"),
    [
      "#!/bin/bash",
      'printf "args=%s\\n" "$*"',
      'printf "cwd=%s\\n" "$(pwd -P)"',
      'printf "path=%s\\n" "$PATH"',
      'printf "literal=%s\\n" "$SHED_TEST_LITERAL"',
      'printf "secret=%s\\n" "$SHED_TEST_SECRET"',
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return bin;
}

async function runServe({ envFile, nodeBin, home, args = [], extraEnv = {} }) {
  try {
    const { stdout, stderr } = await execFile("/bin/bash", [serveScript, ...args], {
      env: { HOME: home, PATH: "/usr/bin:/bin", SHED_ENV_FILE: envFile, SHED_NODE_BIN: nodeBin, ...extraEnv },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
  }
}

async function writeEnv(file, text, mode = 0o600) {
  await writeFile(file, text, { mode });
  await chmod(file, mode);
}

const errorCode = (stderr) => JSON.parse(stderr.trim().split("\n").at(-1)).code;

test("shed-serve.sh refuses a missing, symlinked, loose-mode or malformed settings file without printing values", async (t) => {
  const dir = await tempDir(t);
  const nodeBin = await fakeNodeBin(dir);
  const envFile = path.join(dir, "shed.env");

  const missing = await runServe({ envFile, nodeBin, home: dir });
  assert.equal(missing.code, 78);
  assert.equal(errorCode(missing.stderr), "SHED_ENV_MISSING");

  await writeEnv(envFile, `SHED_TEST_SECRET=${SECRET}\n`, 0o644);
  const loose = await runServe({ envFile, nodeBin, home: dir });
  assert.equal(loose.code, 78);
  assert.equal(errorCode(loose.stderr), "SHED_ENV_MODE");
  assert.match(loose.stderr, /mode 644/);

  const link = path.join(dir, "linked.env");
  await chmod(envFile, 0o600);
  await symlink(envFile, link);
  const linked = await runServe({ envFile: link, nodeBin, home: dir });
  assert.equal(errorCode(linked.stderr), "SHED_ENV_SYMLINK");

  await writeEnv(envFile, `# comment\n\nSHED_TEST_SECRET=${SECRET}\nexport OTHER=${SECRET}\n`);
  const malformed = await runServe({ envFile, nodeBin, home: dir });
  assert.equal(malformed.code, 78);
  assert.equal(errorCode(malformed.stderr), "SHED_ENV_INVALID");
  assert.match(malformed.stderr, /line 4/);

  await writeEnv(envFile, `NOT_A_PAIR\n`);
  assert.equal(errorCode((await runServe({ envFile, nodeBin, home: dir })).stderr), "SHED_ENV_INVALID");

  // Lower-case keys would reach the script's own variables (node_bin skips
  // the Node pin); read-only shell variables would end bash with no error.
  await writeEnv(envFile, `node_bin=/usr/bin\n`);
  const lower = await runServe({ envFile, nodeBin, home: dir });
  assert.equal(lower.code, 78);
  assert.equal(errorCode(lower.stderr), "SHED_ENV_INVALID");
  await writeEnv(envFile, `SHED_TEST_LITERAL=x\nUID=${SECRET}\n`);
  const readOnly = await runServe({ envFile, nodeBin, home: dir });
  assert.equal(readOnly.code, 78);
  assert.equal(errorCode(readOnly.stderr), "SHED_ENV_INVALID");
  assert.match(readOnly.stderr, /line 2 sets a read-only/);
  assert.doesNotMatch(readOnly.stderr, new RegExp(SECRET));

  // Error lines stay valid JSON when a path holds a quote or a backslash.
  const oddDir = path.join(dir, 'odd"dir\\x');
  await mkdir(oddDir);
  const oddEnv = path.join(oddDir, "shed.env");
  await writeEnv(oddEnv, "A=1\n", 0o640);
  const odd = JSON.parse((await runServe({ envFile: oddEnv, nodeBin, home: dir })).stderr.trim());
  assert.equal(odd.code, "SHED_ENV_MODE");
  assert.ok(odd.message.includes(oddEnv));

  for (const result of [missing, loose, linked, malformed]) {
    assert.equal(result.stdout, "");
    assert.doesNotMatch(result.stderr, new RegExp(SECRET));
  }
});

test("shed-serve.sh refuses a missing pinned Node or one that is not Node 24", async (t) => {
  const dir = await tempDir(t);
  const nodeBin = await fakeNodeBin(dir);
  const envFile = path.join(dir, "shed.env");
  await writeEnv(envFile, `SHED_TEST_SECRET=${SECRET}\n`);

  const absent = await runServe({ envFile, nodeBin: path.join(dir, "nowhere"), home: dir });
  assert.equal(absent.code, 78);
  assert.equal(errorCode(absent.stderr), "NODE_MISSING");

  const wrong = await runServe({ envFile, nodeBin, home: dir, extraEnv: { FAKE_NODE_VERSION: "v26.11.1" } });
  assert.equal(wrong.code, 78);
  assert.equal(errorCode(wrong.stderr), "NODE_VERSION");
  assert.match(wrong.stderr, /v26\.11\.1/);

  const usage = await runServe({ envFile, nodeBin, home: dir, args: ["--bogus"] });
  assert.equal(usage.code, 64);
});

test("shed-serve.sh --check reports Node and the setting count, never the values", async (t) => {
  const dir = await tempDir(t);
  const nodeBin = await fakeNodeBin(dir);
  const envFile = path.join(dir, "shed.env");
  await writeEnv(envFile, `# settings\nSHED_TEST_SECRET=${SECRET}\nSHED_TEST_LITERAL=x\n`);

  const result = await runServe({ envFile, nodeBin, home: dir, args: ["--check"] });
  assert.equal(result.code, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, "ok");
  assert.equal(report.node, "v24.21.0");
  assert.equal(report.nodeBin, nodeBin);
  assert.equal(report.settings, 2);
  assert.match(report.commit, /^[0-9a-f]{40}$/);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(SECRET));
});

test("shed-serve.sh loads values literally, puts the pinned Node first and runs npm run serve in antigravity-acp", async (t) => {
  const dir = await tempDir(t);
  const nodeBin = await fakeNodeBin(dir);
  const envFile = path.join(dir, "shed.env");
  const literal = `a=b $HOME "quoted" 'single' \`cmd\` $(id) \\n`;
  await writeEnv(envFile, `PATH=/opt/service/bin:/usr/bin:/bin\r\nSHED_TEST_LITERAL=${literal}\nSHED_TEST_SECRET=${SECRET}`);

  const result = await runServe({ envFile, nodeBin, home: dir });
  assert.equal(result.code, 0, result.stderr);
  const out = Object.fromEntries(result.stdout.trim().split("\n").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  assert.equal(out.args, "run serve");
  assert.equal(out.cwd, path.join(await realRepoRoot(), "antigravity-acp"));
  assert.equal(out.path, `${nodeBin}:/opt/service/bin:/usr/bin:/bin`);
  assert.equal(out.literal, literal);
  assert.equal(out.secret, SECRET, "a final line without a newline still loads");

  const start = JSON.parse(result.stderr.trim().split("\n").at(-1));
  assert.equal(start.status, "starting");
  assert.equal(start.node, "v24.21.0");
  assert.equal(start.settings, 3);
  assert.doesNotMatch(result.stderr, new RegExp(SECRET));
});

async function realRepoRoot() {
  const { stdout } = await execFile("/bin/bash", ["-c", 'cd "$1" && pwd -P', "_", repoRoot]);
  return stdout.trim();
}

test("the plist template runs only the serve script and carries no settings", async () => {
  const rendered = await renderPlist({ repo: "/Users/test/Developer/repos/example-org/ai&shed", home: "/Users/test", templateRoot: repoRoot });
  assert.doesNotMatch(rendered, /@[A-Z_]+@/);
  assert.match(rendered, /<string>co\.saarius\.ai-shed<\/string>/);
  assert.match(rendered, /<string>\/bin\/bash<\/string>\s*<string>\/Users\/test\/Developer\/repos\/example-org\/ai&amp;shed\/scripts\/shed-serve\.sh<\/string>/);
  assert.match(rendered, /<string>\/Users\/test\/Shed\/logs\/ai-shed\.out\.log<\/string>/);
  assert.match(rendered, /<string>\/Users\/test\/Shed\/logs\/ai-shed\.err\.log<\/string>/);
  const envKeys = [...rendered.match(/<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/)[1].matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1]);
  assert.deepEqual(envKeys, ["HOME"]);
  assert.doesNotMatch(rendered, /SAARIUS_ACP_/);
});

test("the rendered plist passes plutil -lint", { skip: process.platform !== "darwin" && "plutil is macOS only" }, async (t) => {
  const dir = await tempDir(t);
  const out = path.join(dir, "co.saarius.ai-shed.plist");
  await writeFile(out, await renderPlist({ repo: repoRoot, home: dir }));
  const { stdout } = await execFile("plutil", ["-lint", out]);
  assert.match(stdout, /OK$/m);
});

test("parseLaunchctlPrint keeps state, pid and arguments and nothing from the environment blocks", () => {
  const text = [
    "gui/501/co.saarius.ai-shed = {",
    "\tactive count = 1",
    "\tstate = running",
    "",
    "\tprogram = /bin/bash",
    "\targuments = {",
    "\t\t/bin/bash",
    "\t\t/Users/worker-1/Developer/repos/example-org/ai-shed/scripts/shed-serve.sh",
    "\t}",
    "",
    "\tworking directory = /Users/worker-1/Developer/repos/example-org/ai-shed/antigravity-acp",
    "\tenvironment = {",
    `\t\tSAARIUS_ACP_REMOTE_CALLERS => ${SECRET}=grokbot`,
    "\t\tstate = stopped",
    "\t}",
    "\tinherited environment = {",
    `\t\tSSH_AUTH_SOCK => /private/tmp/${SECRET}`,
    "\t}",
    "\tpid = 4242",
    "\tlast exit code = (never exited)",
    "\tresource coalition = {",
    "\t\tstate = active",
    "\t}",
    "}",
  ].join("\n");
  const job = parseLaunchctlPrint(text);
  assert.deepEqual(job, {
    state: "running",
    pid: 4242,
    program: "/bin/bash",
    arguments: ["/bin/bash", "/Users/worker-1/Developer/repos/example-org/ai-shed/scripts/shed-serve.sh"],
    workingDirectory: "/Users/worker-1/Developer/repos/example-org/ai-shed/antigravity-acp",
    lastExitCode: "(never exited)",
  });
  assert.doesNotMatch(JSON.stringify(job), new RegExp(SECRET));
});

test("findServiceLines takes the latest serve start and the listening line after it", () => {
  const log = [
    '{"status":"starting","service":"shed-serve","node":"v24.20.0","commit":"old","settings":3}',
    '{"status":"listening","bridge":"antigravity-acp","transport":"http","host":"127.0.0.1","port":1111,"path":"/mcp"}',
    "> @ai-shed/antigravity-acp-bridge@0.1.0 serve",
    "not json {",
    '{"status":"starting","service":"shed-serve","node":"v24.21.0","commit":"new","settings":3}',
  ].join("\n");
  assert.deepEqual(findServiceLines(log), { starting: { node: "v24.21.0", commit: "new" }, listening: null });
  const listening = `${log}\n{"status":"listening","bridge":"antigravity-acp","transport":"http","host":"127.0.0.1","port":2222,"path":"/mcp"}\n`;
  assert.deepEqual(findServiceLines(listening).listening, { host: "127.0.0.1", port: 2222, path: "/mcp" });
  assert.deepEqual(findServiceLines('{"status":"listening","transport":"http","host":"127.0.0.1","port":3}'), { starting: null, listening: null });
});

test("lastStartOffset finds the last serve start line across scan chunks", async (t) => {
  const dir = await tempDir(t);
  const log = path.join(dir, "err.log");
  const start = (commit) => `{"status":"starting","service":"shed-serve","node":"v24.21.0","commit":"${commit}","settings":3}\n`;
  const filler = `${"x".repeat(1023)}\n`.repeat(1500); // 1.5 MB, more than one chunk
  const head = `${start("old")}${filler}`;
  await writeFile(log, `${head}${start("new")}${filler}`);
  const offset = await lastStartOffset(log);
  assert.equal(offset, Buffer.byteLength(head));
  assert.equal(findServiceLines((await readFile(log)).subarray(offset).toString()).starting.commit, "new");
  await writeFile(log, filler);
  assert.equal(await lastStartOffset(log), Buffer.byteLength(filler));
  assert.equal(await lastStartOffset(path.join(dir, "missing.log")), 0);
});

const TEAM = "example.cloudflareaccess.com";
const ACCESS_ENV = {
  SAARIUS_ACP_ACCESS_TEAM_DOMAIN: TEAM,
  SAARIUS_ACP_ACCESS_AUD: "a".repeat(64),
  SAARIUS_ACP_REMOTE_CALLERS: "acprunner0001.access=acp-runner",
  SAARIUS_ACP_VIEWER_ACCESS_AUD: "b".repeat(64),
  SAARIUS_ACP_VIEWER_EMAILS: "owner@example.com",
};
const fetchJwks = async () => ({ keys: [] });

async function shedHost(t, overrides = {}) {
  const host = await startRemoteShedHost({
    env: { SAARIUS_ACP_HTTP_PORT: "0" },
    bridge: "test",
    log: () => {},
    authenticate: createAccessAuthenticator({ env: ACCESS_ENV, fetchJwks }),
    viewerAuthenticate: createViewerAuthenticator({ env: ACCESS_ENV, fetchJwks }),
    viewSession: async () => null,
    createServer: () => new McpServer({ name: "test", version: "1" }),
    ...overrides,
  });
  t.after(() => host.close());
  return host;
}

test("probeShed passes a shed whose card is public and whose viewer and MCP refuse without Access", async (t) => {
  const host = await shedHost(t);
  const probes = await probeShed({ host: "127.0.0.1", port: host.port });
  assert.deepEqual(probes.card, { path: "/c/<uuid>", status: 200, ok: true });
  assert.deepEqual(probes.viewer, { path: "/s/<uuid>", status: 401, ok: true });
  assert.deepEqual(probes.mcp, { path: "/mcp initialize", status: 401, message: "unauthorized", ok: true });
});

test("probeShed fails an MCP endpoint that admits anyone, a disabled viewer and a dead listener", async (t) => {
  const open = await shedHost(t, {
    authenticate: async () => ({ label: "anyone", clientId: "anyone" }),
    viewerAuthenticate: undefined,
  });
  const probes = await probeShed({ host: "127.0.0.1", port: open.port });
  assert.equal(probes.card.ok, true);
  assert.equal(probes.viewer.status, 404);
  assert.equal(probes.viewer.ok, false);
  assert.equal(probes.mcp.status, 200);
  assert.equal(probes.mcp.ok, false);

  // A listener that drops every connection stands in for a dead shed without
  // racing for a freed port.
  const dropper = createNetServer((socket) => socket.destroy());
  await new Promise((resolve) => dropper.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => dropper.close(resolve)));
  const dead = await probeShed({ host: "127.0.0.1", port: dropper.address().port });
  for (const probe of [dead.card, dead.viewer, dead.mcp]) {
    assert.equal(probe.status, null);
    assert.equal(probe.ok, false);
    assert.ok(probe.error);
  }
});

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};
const git = async (cwd, ...args) => (await execFile("git", args, { cwd, env: GIT_ENV })).stdout.trim();

// A clone of a local bare "origin" with two commits on main and one commit
// on a side branch that never reached origin.
async function deployClone(t) {
  const dir = await tempDir(t);
  const origin = path.join(dir, "origin.git");
  const clone = path.join(dir, "clone");
  await git(dir, "init", "--quiet", "--bare", "-b", "main", origin);
  await git(dir, "clone", "--quiet", origin, clone);
  await git(clone, "symbolic-ref", "HEAD", "refs/heads/main");
  await writeFile(path.join(clone, "a.txt"), "1\n");
  await git(clone, "add", "a.txt");
  await git(clone, "commit", "--quiet", "-m", "one");
  const first = await git(clone, "rev-parse", "HEAD");
  await writeFile(path.join(clone, "a.txt"), "2\n");
  await git(clone, "commit", "--quiet", "-am", "two");
  const second = await git(clone, "rev-parse", "HEAD");
  await git(clone, "push", "--quiet", "origin", "main");
  await git(clone, "checkout", "--quiet", "-b", "side");
  await writeFile(path.join(clone, "a.txt"), "side\n");
  await git(clone, "commit", "--quiet", "-am", "side");
  const side = await git(clone, "rev-parse", "HEAD");
  await git(clone, "checkout", "--quiet", "--detach", first);
  return { clone, first, second, side };
}

async function deployError(options) {
  try {
    await deploy({ restart: false, ...options });
  } catch (error) {
    return error;
  }
  assert.fail("deploy should have refused");
}

test("deploy refuses a dirty tree, a short or unknown commit and a commit that is not on origin/main", async (t) => {
  const { clone, first, second, side } = await deployClone(t);

  for (const commit of [undefined, "main", second.slice(0, 12)]) {
    const error = await deployError({ repo: clone, commit });
    assert.equal(error.code, "COMMIT_REQUIRED");
  }
  assert.equal((await deployError({ repo: clone, commit: "0".repeat(40) })).code, "COMMIT_UNKNOWN");
  const offMain = await deployError({ repo: clone, commit: side });
  assert.equal(offMain.code, "COMMIT_NOT_ON_BRANCH");
  assert.equal(offMain.receipt.checkedOut, undefined);

  await writeFile(path.join(clone, "stray.txt"), "x\n");
  const dirty = await deployError({ repo: clone, commit: second });
  assert.equal(dirty.code, "DIRTY_TREE");
  assert.deepEqual(dirty.details, { count: 1, first: ["stray.txt"] });
  await rm(path.join(clone, "stray.txt"));

  assert.equal(await git(clone, "rev-parse", "HEAD"), first, "a refused deploy never moves the checkout");
});

test("deploy checks the previous commit out again when a step before the restart fails", async (t) => {
  const { clone, first, second } = await deployClone(t);
  // The test clone has no plist template, so the first step after the
  // checkout fails.
  const error = await deployError({ repo: clone, commit: second });
  assert.equal(error.code, "PLIST_TEMPLATE_MISSING");
  assert.equal(error.receipt.checkedOut, second);
  assert.equal(error.receipt.restoredCheckout, first);
  assert.equal(error.receipt.rollback, `node scripts/deploy-service.mjs ${first}`);
  assert.equal(await git(clone, "rev-parse", "HEAD"), first);
  assert.equal(await git(clone, "status", "--porcelain"), "");
});

test("deploy-service.mjs prints usage errors as JSON and exits non-zero", async () => {
  const script = path.join(repoRoot, "scripts", "deploy-service.mjs");
  for (const args of [[], ["verify", "extra"], ["render-plist"], ["--bogus"], ["--timeout-ms", "x", "verify"]]) {
    const result = await execFile(process.execPath, [script, ...args]).then(
      () => assert.fail(`expected ${args.join(" ")} to fail`),
      (error) => error,
    );
    assert.equal(result.code, 1);
    assert.equal(JSON.parse(result.stderr.trim()).code, "INVALID_ARGUMENT");
  }
});
