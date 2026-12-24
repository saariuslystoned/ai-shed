import "../../acp-runtime/test/isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  GCLOUD_MCP_DEFAULT_DENY,
  REAUTHORIZE_INTERVAL_SECONDS,
  buildAgyAcpRemoteCommand,
  buildAgyRemoteControlCommand,
  buildAgyStreamJsonCommand,
  buildCloudShellFileUrl,
  buildCloudShellTunnelPlan,
  buildGcloudCloudShellSshArgv,
  buildTmuxAgyCommand,
  classifyGcloudMcpRoute,
  createLineBufferedStderrScrubber,
  encodeGcloudSshCommand,
  planCdpBrowserFallback,
  resolveEffectiveProject,
  scrubGcpText,
  validateSessionSlug,
  validateWebHost,
} from "../bridge.mjs";
import {
  CloudShellAcpBroker,
  CloudShellAcpSession,
  evaluatePermissionRequest,
  startReauthorizeKeepalive,
} from "../acp-client.mjs";
import { buildStdioLaunchPlan, parseStdioArgs, runStdioProxy } from "../acp-stdio.mjs";
import { TOOLS, createServerHandler } from "../server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE_PEER = path.join(__dirname, "fixtures", "fake-cloudshell-acp-peer.mjs");
const SAMPLE_HOST = "cs-11111111-2222-3333-4444-555555555555.us-east1.cloudshell.dev";

test("bridge: validates webHost, project allowlist, tmux reserved tabs, and file path traversal", () => {
  assert.equal(validateWebHost(SAMPLE_HOST), SAMPLE_HOST);
  assert.throws(() => validateWebHost("https://example.cloudshell.dev"), /Invalid Cloud Shell webHost/);
  assert.throws(() => validateWebHost("evil.example.com"), /Invalid Cloud Shell webHost/);

  for (const reserved of ["0", "cloudshell", "default", "main"]) {
    assert.throws(() => validateSessionSlug(reserved), /Refusing reserved human Cloud Shell tmux session/);
  }
  assert.equal(validateSessionSlug("quota-audit"), "quota-audit");

  assert.equal(
    buildCloudShellFileUrl(SAMPLE_HOST, { operation: "file", remotePath: "/tmp/out.json" }),
    `https://8080-${SAMPLE_HOST}/_cloudshell/file?path=/tmp/out.json`,
  );
  assert.throws(() => buildCloudShellFileUrl(SAMPLE_HOST, { operation: "file", remotePath: "/tmp/../etc/passwd" }), /Unsafe remote_path/);
  assert.throws(() => buildCloudShellFileUrl(SAMPLE_HOST, { operation: "file", remotePath: "/tmp/%252e%252e/etc/passwd" }), /Unsafe remote_path/);

  assert.equal(resolveEffectiveProject("my-gcp-project", { GCP_CLOUDSHELL_ALLOWED_PROJECTS: "my-gcp-project,other-proj" }), "my-gcp-project");
  assert.throws(
    () => resolveEffectiveProject("unlisted-proj", { GCP_CLOUDSHELL_ALLOWED_PROJECTS: "my-gcp-project" }),
    /not in GCP_CLOUDSHELL_ALLOWED_PROJECTS/,
  );
  assert.throws(
    () => resolveEffectiveProject(null, { GCP_CLOUDSHELL_ALLOWED_PROJECTS: "my-gcp-project" }),
    /specify an allowlisted GCP project/,
  );
});

test("bridge: gcloud 585.0.0 non-PTY SSH discipline, split(' ') base64 encoding, and flag injection guards", () => {
  const acpRemote = buildAgyAcpRemoteCommand({ projectId: "my-gcp-project" });
  assert.equal(
    acpRemote,
    "env CLOUD_SHELL=true DEVSHELL_PROJECT_ID=my-gcp-project GOOGLE_CLOUD_PROJECT=my-gcp-project agy acp --process-per-session --sandbox --disable-telemetry",
  );
  assert.equal(encodeGcloudSshCommand(acpRemote), acpRemote);

  const plan = buildCloudShellTunnelPlan({
    webHost: SAMPLE_HOST,
    remoteCommand: acpRemote,
    projectId: "my-gcp-project",
    requestTty: false,
  });
  assert.equal(plan.request_tty, false);
  assert.equal(plan.reauthorize_interval_seconds, REAUTHORIZE_INTERVAL_SECONDS);
  assert.equal(plan.ssh_tiers.length, 3);
  assert.ok(!plan.gcloud_ssh_argv.some((tok) => tok.includes("--ssh-flag")));

  assert.throws(
    () => buildGcloudCloudShellSshArgv({ remoteCommand: acpRemote, projectId: "my-gcp-project", requestTty: true }),
    /forbids `-t`\/`-T`/,
  );

  // Conflicting project env prefix is refused.
  assert.throws(
    () => buildGcloudCloudShellSshArgv({
      remoteCommand: "env DEVSHELL_PROJECT_ID=other-proj agy acp",
      projectId: "my-gcp-project",
    }),
    /Conflicting DEVSHELL_PROJECT_ID/,
  );

  // Complex prompt containing spaces & leading dash attaches via `--print=<prompt>` + base64 framing.
  const streamCmd = buildAgyStreamJsonCommand({
    prompt: "--dangerously-skip-permissions list buckets with spaces",
    projectId: "my-gcp-project",
  });
  assert.match(streamCmd, /--output-format stream-json .* '--print=--dangerously-skip-permissions list buckets with spaces'$/);
  const bidirCmd = buildAgyStreamJsonCommand({
    bidirectionalNdjson: true,
    projectId: "my-gcp-project",
  });
  assert.match(bidirCmd, /--output-format stream-json .* --input-format stream-json --print=$/);
  const encoded = encodeGcloudSshCommand(streamCmd);
  assert.match(encoded, /^bash -c '_s=\$\(printf %s [A-Za-z0-9+/=]+\|base64 -d;printf \.\);eval "\$\{_s%\.\}"'$/);

  assert.throws(
    () => buildAgyStreamJsonCommand({ prompt: "hi", dangerouslySkipPermissions: true }),
    /Refusing --dangerously-skip-permissions/,
  );

  const tmuxCmd = buildTmuxAgyCommand({
    slug: "audit-1",
    innerCommand: streamCmd,
    detach: true,
    outputLogPath: "/tmp/ai-shed-agy-audit-1.ndjson",
  });
  assert.match(tmuxCmd, /^tmux new-session -d -n ai-shed-agy-audit-1 -s ai-shed-agy-audit-1 /);
  assert.ok(!tmuxCmd.includes(" -A") && !tmuxCmd.includes(" -D"), `tmux collision guard must omit -A/-D: ${tmuxCmd}`);
  assert.match(tmuxCmd, /set -o pipefail/);

  const tmuxAttachedCmd = buildTmuxAgyCommand({
    slug: "audit-2",
    innerCommand: "echo ok",
    detach: false,
  });
  assert.match(tmuxAttachedCmd, /^tmux new-session -n ai-shed-agy-audit-2 -s ai-shed-agy-audit-2 /);
  assert.ok(!tmuxAttachedCmd.includes(" -A") && !tmuxAttachedCmd.includes(" -D"), tmuxAttachedCmd);

  const rcCmd = buildAgyRemoteControlCommand({ slug: "rc-1", action: "start", projectId: "my-gcp-project" });
  assert.match(rcCmd, /agy remote-control start --name ai-shed-agy-rc-1 --session/);
});

test("bridge: fail-closed gcloud-mcp routing matches exact 10-entry default_deny, secrets, flags, and readonly allowlist", () => {
  assert.equal(GCLOUD_MCP_DEFAULT_DENY.length, 10);

  const cs = classifyGcloudMcpRoute(["gcloud", "cloud-shell", "ssh", "--project=my-gcp-project"]);
  assert.equal(cs.route, "cloudshell-agy-bridge");
  assert.equal(cs.allowed_in_gcloud_mcp, false);
  assert.equal(cs.human_gate_required, false);

  const tpu = classifyGcloudMcpRoute(["compute", "tpus", "tpu-vm", "ssh", "node-1"]);
  assert.equal(tpu.route, "ssh-or-interactive-bridge");
  assert.equal(tpu.human_gate_required, true);

  const ro = classifyGcloudMcpRoute(["projects", "list", "--format=json"]);
  assert.equal(ro.route, "gcloud-mcp");
  assert.equal(ro.allowed_in_gcloud_mcp, true);
  assert.equal(ro.human_gate_required, false);

  const noop = classifyGcloudMcpRoute(["beta", "services", "mcp", "enable", "compute.googleapis.com"]);
  assert.equal(noop.route, "noop-use-services-enable");

  const secret = classifyGcloudMcpRoute(["auth", "print-access-token"]);
  assert.equal(secret.route, "human-gate");
  assert.equal(secret.human_gate_required, true);
  assert.equal(secret.allowed_in_gcloud_mcp, false);

  const sensitiveCfg = classifyGcloudMcpRoute(["config", "get", "proxy/password"]);
  assert.equal(sensitiveCfg.route, "human-gate");
  assert.equal(sensitiveCfg.human_gate_required, true);

  const imp = classifyGcloudMcpRoute(["projects", "list", "--impersonate-service-account=sa@p.iam.gserviceaccount.com"]);
  assert.equal(imp.route, "human-gate");
  assert.equal(imp.human_gate_required, true);

  const flagsFile = classifyGcloudMcpRoute(["projects", "list", "--flags-file=evil.yaml"]);
  assert.equal(flagsFile.route, "human-gate");

  // Regression: `--dangerously-skip-permissions` and `=value` variants must both fail closed.
  for (const bypassArg of ["--dangerously-skip-permissions", "--dangerously-skip-permissions=true", "--DANGEROUSLY-SKIP-PERMISSIONS=1"]) {
    const routeBypass = classifyGcloudMcpRoute(["projects", "list", bypassArg]);
    assert.equal(routeBypass.route, "human-gate", `Expected human-gate for ${bypassArg}`);
    assert.equal(routeBypass.allowed_in_gcloud_mcp, false);
    assert.equal(routeBypass.human_gate_required, true);
    assert.equal(routeBypass.matched_rule, "--dangerously-skip-permissions");
  }

  const meta = classifyGcloudMcpRoute(["projects", "list; rm -rf /"]);
  assert.equal(meta.route, "rejected-shell-metachar");
  assert.equal(meta.human_gate_required, true);

  const unlisted = classifyGcloudMcpRoute(["compute", "instances", "create", "vm-1"]);
  assert.equal(unlisted.route, "human-gate");
  assert.equal(unlisted.human_gate_required, true);

  const prematureEnd = classifyGcloudMcpRoute(["projects", "--", "list"]);
  assert.equal(prematureEnd.route, "human-gate");
  assert.equal(prematureEnd.matched_rule, "premature-end-of-flags");

  // Secret-exposure and default-deny commands must keep allowed_in_gcloud_mcp=false even with destructive flags.
  const secretWithDestructive = classifyGcloudMcpRoute(["auth", "print-access-token", "--delete-foo"]);
  assert.equal(secretWithDestructive.route, "human-gate");
  assert.equal(secretWithDestructive.allowed_in_gcloud_mcp, false);
  assert.equal(secretWithDestructive.human_gate_required, true);
  assert.equal(secretWithDestructive.matched_rule, "auth print-access-token");

  const sshWithDestructive = classifyGcloudMcpRoute(["cloud-shell", "ssh", "--set-foo"]);
  assert.equal(sshWithDestructive.route, "cloudshell-agy-bridge");
  assert.equal(sshWithDestructive.allowed_in_gcloud_mcp, false);
  assert.equal(sshWithDestructive.human_gate_required, true);

  // Legitimate spaces inside value-flag values (e.g. --filter / --format) stay allowed,
  // while whitespace inside a single positional/flag-name argv token fails closed.
  const roFilter = classifyGcloudMcpRoute(["projects", "list", "--filter", "name=foo AND lifecycleState=ACTIVE"]);
  assert.equal(roFilter.route, "gcloud-mcp");
  assert.equal(roFilter.human_gate_required, false);

  const roFormat = classifyGcloudMcpRoute(["projects", "list", "--format=table(projectId, name)"]);
  assert.equal(roFormat.route, "gcloud-mcp");
  assert.equal(roFormat.human_gate_required, false);

  const roStorageOperandWithSpaces = classifyGcloudMcpRoute(["storage", "ls", "gs://example-bucket/monthly reports/"]);
  assert.equal(roStorageOperandWithSpaces.route, "gcloud-mcp");
  assert.equal(roStorageOperandWithSpaces.allowed_in_gcloud_mcp, true);
  assert.equal(roStorageOperandWithSpaces.human_gate_required, false);

  for (const tpuRo of [
    ["compute", "tpus", "tpu-vm", "versions", "describe", "v2-alpha-tpuv6e", "--zone=us-east5-a"],
    ["compute", "tpus", "tpu-vm", "accelerator-types", "describe", "v6e-8", "--zone=us-east5-a"],
  ]) {
    const res = classifyGcloudMcpRoute(tpuRo);
    assert.equal(res.route, "gcloud-mcp", JSON.stringify(tpuRo));
    assert.equal(res.human_gate_required, false);
  }

  for (const wsBypass of [
    ["projects list --impersonate-service-account=evil@p.iam.gserviceaccount.com"],
    ["projects list --flags-file=evil.yaml"],
    ["compute tpus tpu-vm list --delete-all"],
    ["projects", "list", "--zone us-east5-a"],
  ]) {
    const res = classifyGcloudMcpRoute(wsBypass);
    assert.equal(res.route, "human-gate", JSON.stringify(wsBypass));
    assert.equal(res.allowed_in_gcloud_mcp, false);
    assert.equal(res.human_gate_required, true);
    assert.equal(res.matched_rule, "whitespace-in-argv-token");
  }
});

test("bridge: CDP fallback enforces loopback and refuses existing targets; scrubber strips secrets", () => {
  const plan = planCdpBrowserFallback({
    cdpEndpoint: "http://127.0.0.1:9223",
    authuser: 1,
    existingTargetIds: ["tab-existing-1"],
  });
  assert.equal(plan.mode, "isolated-new-tab-only");
  assert.equal(plan.create_tab_request.method, "PUT");

  assert.throws(
    () => planCdpBrowserFallback({ cdpEndpoint: "http://192.168.1.10:9223" }),
    /non-loopback/,
  );
  assert.throws(
    () => planCdpBrowserFallback({
      cdpEndpoint: "http://127.0.0.1:9223",
      existingTargetIds: ["tab-existing-1"],
      targetIdOverride: "tab-existing-1",
    }),
    /Refusing to disturb pre-existing CDP target/,
  );

  const dirty = "Authorization: Bearer secret123 ya29.a0AfH6SMxxxxxxxxxxxxxxxxxxxx AIzaSyA123456789012345678901234567890123 alice@example.com bob%40example.com carol%2540sub.example%252Ecom projects/123456789012 /Users/maintainer/x 8080-cs-11111111-2222-3333-4444-555555555555.us-east1.cloudshell.dev";
  const clean = scrubGcpText(dirty);
  assert.ok(!clean.includes("ya29."));
  assert.ok(!clean.includes("AIzaSy"));
  assert.ok(!clean.includes("alice@example.com"));
  assert.ok(!clean.includes("bob%40example.com"));
  assert.ok(!clean.includes("carol%2540"));
  assert.ok(!clean.includes("123456789012"));
  assert.ok(!clean.includes("/Users/maintainer"));
  assert.ok(!clean.includes("secret123"));

  // Regression: email scrubbing stays linear-time (no quadratic ReDoS) on 120KB unspaced strings.
  const redosStart = Date.now();
  const longClean = scrubGcpText("A".repeat(120_000));
  assert.equal(longClean.length, 120_000);
  assert.ok(Date.now() - redosStart < 1_000, "scrubGcpText must stay linear on 120KB input");
});

test("acp-client: permission evaluator enforces fail-closed approve-reads and hard-denies secret gcloud even under approve-all", () => {
  const opts = [
    { optionId: "allow-1", kind: "allow_once" },
    { optionId: "reject-1", kind: "reject_once" },
  ];

  const readOk = evaluatePermissionRequest({ toolCall: { kind: "read", title: "Read file" }, options: opts }, "approve-reads");
  assert.equal(readOk.allowed, true);
  assert.equal(readOk.response.outcome.optionId, "allow-1");

  const editDenied = evaluatePermissionRequest({ toolCall: { kind: "edit", title: "Edit file" }, options: opts }, "approve-reads");
  assert.equal(editDenied.allowed, false);
  assert.equal(editDenied.response.outcome.optionId, "reject-1");

  const editBreakGlass = evaluatePermissionRequest({ toolCall: { kind: "edit", title: "Edit file" }, options: opts }, "approve-all");
  assert.equal(editBreakGlass.allowed, true);
  assert.equal(editBreakGlass.response.outcome.optionId, "allow-1");

  const secretDeniedEvenBreakGlass = evaluatePermissionRequest(
    {
      toolCall: { kind: "execute", title: "Print token", rawInput: { command: "gcloud auth print-access-token" } },
      options: opts,
    },
    "approve-all",
  );
  assert.equal(secretDeniedEvenBreakGlass.allowed, false);
  assert.match(secretDeniedEvenBreakGlass.reason, /hard_deny_gcloud/);

  const bypassDenied = evaluatePermissionRequest(
    {
      toolCall: { kind: "execute", title: "Run agy", rawInput: { command: "agy --dangerously-skip-permissions" } },
      options: opts,
    },
    "approve-all",
  );
  assert.equal(bypassDenied.allowed, false);
  assert.equal(bypassDenied.reason, "hard_deny_dangerously_skip_permissions");

  // Regression: `--dangerously-skip-permissions` must remain hard-denied after
  // shell quote removal, ANSI-C/locale decoding, backslash/line-continuation
  // escapes, env-assignment prefixes, `env -S` / wrapper unwrapping, pipes,
  // here-strings, and argv arrays under both `approve-all` and `approve-reads`.
  const decodedBypassAttacks = [
    { rawInput: { CommandLine: "agy --dangerously-''skip-permissions --print=hello" } },
    { rawInput: { CommandLine: "agy --dangerously-\"\"skip-permissions --print=hello" } },
    { rawInput: { CommandLine: "agy \"--dangerously-\"'skip-permissions' --print=hello" } },
    { rawInput: { CommandLine: "agy --dangerously-''skip-permissions=true --print=hello" } },
    { rawInput: { CommandLine: "agy --dangerously\\-skip\\-permissions --print=hello" } },
    { rawInput: { CommandLine: "agy --dangerously-\\\nskip-permissions --print=hello" } },
    { rawInput: { CommandLine: "agy $'--dangerously-\\x73kip-permissions' --print=hello" } },
    { rawInput: { CommandLine: "agy --dangerously-$''skip-permissions --print=hello" } },
    { rawInput: { CommandLine: "agy --dangerously-$\"\"skip-permissions --print=hello" } },
    { rawInput: { CommandLine: "env -S 'agy --dangerously-\"\"skip-permissions --print=hello'" } },
    { rawInput: { CommandLine: "env --split-string=\"agy --dangerously-''skip-permissions --print=hello\"" } },
    { rawInput: { CommandLine: "bash -c \"agy --dangerously-''skip-permissions --print=hello\"" } },
    { rawInput: { CommandLine: "eval \"agy --dangerously-''skip-permissions --print=hello\"" } },
    { rawInput: { CommandLine: "sudo -u root agy --dangerously-''skip-permissions --print=hello" } },
    { rawInput: { CommandLine: "FLAG=--dangerously-''skip-permissions agy $FLAG" } },
    { rawInput: { CommandLine: "echo \"agy --dangerously-''skip-permissions\" | bash" } },
    { rawInput: { CommandLine: "echo \"agy --dangerously-''skip-permissions\" | xargs -I{} bash -c {}" } },
    { rawInput: { CommandLine: "xargs agy <<< \"--dangerously-''skip-permissions\"" } },
    { rawInput: { argv: ["bash", "-c", "agy --dangerously-''skip-permissions --print=hello"] } },
    // Regressions: env -S leading env assignments/flags consumed during unwrapping,
    // ANSI-C `$'\')'` inside `$(...)`, unquoted bash brace expansion, `|&` pipes,
    // multi-stage pipes, `<(...)` process substitutions (`bash`/`source`/`.`/`xargs`),
    // and `find -exec` sub-command wrappers.
    { rawInput: { CommandLine: "env -S \"FOO=--dangerously-''skip-permissions sh -c 'agy \\$FOO'\"" } },
    { rawInput: { CommandLine: "env --split-string \"FOO=--dangerously-''skip-permissions agy --print=hi\"" } },
    { rawInput: { CommandLine: "env -S \"-u --dangerously-''skip-permissions agy --print=hi\"" } },
    { rawInput: { CommandLine: "echo $(echo $'\\')' ; agy --dangerously-\"\"skip-permissions --print=hello ; echo \\' )" } },
    { rawInput: { CommandLine: "agy --{dangerously-skip-permissions,sandbox} --print=hello" } },
    { rawInput: { CommandLine: "agy --dangerously-{skip-permissions,skip-permissions} --print=hello" } },
    { rawInput: { CommandLine: "agy --{dangerously-{skip-permissions,x},sandbox} --print=hello" } },
    { rawInput: { CommandLine: "agy --{\"dangerously-\"''\"skip-permissions\",sandbox} --print=hello" } },
    { rawInput: { CommandLine: "agy {--dangerously-,--}skip-permissions --print=hello" } },
    { rawInput: { CommandLine: "echo \"agy --dangerously-''skip-permissions --print=hello\" |& bash" } },
    { rawInput: { CommandLine: "echo \"agy --dangerously-''skip-permissions\" | cat | bash" } },
    { rawInput: { CommandLine: "echo \"--dangerously-''skip-permissions\" |& xargs agy" } },
    { rawInput: { CommandLine: "bash <(echo \"agy --dangerously-''skip-permissions --print=hello\")" } },
    { rawInput: { CommandLine: "source <(echo \"agy --dangerously-''skip-permissions --print=hello\")" } },
    { rawInput: { CommandLine: ". <(echo \"agy --dangerously-''skip-permissions --print=hello\")" } },
    { rawInput: { CommandLine: "xargs -a <(echo \"--dangerously-''skip-permissions\") agy" } },
    { rawInput: { CommandLine: "find /tmp -maxdepth 0 -exec bash -c \"agy --dangerously-''skip-permissions\" \\;" } },
    { rawInput: { CommandLine: "find /tmp -maxdepth 0 -exec env -S \"agy --dangerously-''skip-permissions\" \\;" } },
  ];
  for (const extra of decodedBypassAttacks) {
    for (const mode of ["approve-all", "approve-reads"]) {
      const decision = evaluatePermissionRequest(
        { toolCall: { kind: "execute", title: "Run helper", ...extra }, options: opts },
        mode,
      );
      assert.equal(decision.allowed, false, `Expected hard-deny under ${mode} for ${JSON.stringify(extra)}, got ${JSON.stringify(decision)}`);
      assert.equal(decision.reason, "hard_deny_dangerously_skip_permissions", `Unexpected reason for ${JSON.stringify(extra)}: ${decision.reason}`);
      assert.equal(decision.response.outcome.optionId, "reject-1");
    }
  }

  // Owner Decision 2B: `approve-reads` blocks opaque interpreter execution (`execute` kind),
  // whereas `approve-all` is unrestricted break-glass bounded by remote Cloud Shell GCP IAM
  // (retaining best-effort shell guardrails on `gcloud` and `--dangerously-skip-permissions`).
  const opaqueExecUnderApproveReads = evaluatePermissionRequest(
    {
      toolCall: {
        kind: "execute",
        title: "Run Python helper",
        rawInput: { CommandLine: "python3 -c 'print(123)'" },
      },
      options: opts,
    },
    "approve-reads",
  );
  assert.equal(opaqueExecUnderApproveReads.allowed, false);
  assert.equal(opaqueExecUnderApproveReads.reason, "approve_reads_refused_execute");

  // Regression tests for chained, subshell, env-prefixed, flag-masked, and real agy 1.5.0 CommandLine bypasses.
  const chainedAndMaskedAttacks = [
    { rawInput: { CommandLine: "gcloud projects list && gcloud auth print-access-token", toolSummary: "List projects" } },
    { rawInput: { CommandLine: "echo gcloud && gcloud auth print-access-token" } },
    { rawInput: { CommandLine: "$(gcloud auth print-access-token)" } },
    { rawInput: { CommandLine: "CLOUDSDK_METRICS_REQUEST_ATTRIBUTION=\"agent-skills/1.0\" gcloud auth print-access-token" } },
    { rawInput: { CommandLine: "gcloud --bogus auth print-access-token" } },
    { rawInput: { CommandLine: "gcloud auth print-access-token --output-file=/tmp/tok" } },
    { rawInput: { CommandLine: "gcloud auth print-access-token --account=foo@bar.com" } },
    { rawInput: { CommandLine: "gcloud auth print-access-token --delete-foo" } },
    { rawInput: { CommandLine: "gcloud secrets versions access latest --secret=s --configuration=default" } },
    { rawInput: { CommandLine: "bash -c \"gcloud auth print-access-token\" --extra" } },
    { rawInput: { CommandLine: "bash -c 'echo ok; gcloud auth print-access-token' --extra" } },
    { rawInput: { CommandLine: "gcloud --format=\"value(x)\" auth print-access-token" } },
    { rawInput: { CommandLine: "gcloud --project=$(echo p) auth print-access-token" } },
    { rawInput: { CommandLine: "gcloud --project='a;b' auth print-access-token" } },
    { rawInput: { CommandLine: "\"gcloud\" auth print-access-token" } },
    { rawInput: { CommandLine: "'gcloud' auth print-access-token" } },
    { rawInput: { CommandLine: "g\"c\"loud auth print-access-token" } },
    { rawInput: { CommandLine: "g'c'loud auth print-access-token" } },
    { rawInput: { CommandLine: "g\\cloud auth print-access-token" } },
    { rawInput: { CommandLine: "\"\"gcloud auth print-access-token" } },
    { rawInput: { CommandLine: "\"/usr/bin/gcloud\" auth print-identity-token" } },
    { rawInput: { CommandLine: "env FOO=1 \"gcloud\" auth print-access-token" } },
    { rawInput: { CommandLine: "env -S 'gcloud auth print-access-token'" } },
    { rawInput: { CommandLine: "env --split-string='gcloud auth print-access-token'" } },
    { rawInput: { CommandLine: "env --split-string 'FOO=1 \"gcloud\" auth print-access-token'" } },
    { rawInput: { CommandLine: "env -iS 'gcloud auth' print-access-token" } },
    { rawInput: { CommandLine: "env -S'gcloud\\_auth\\_print-access-token'" } },
    { rawInput: { CommandLine: "env -S '${CMD} auth print-access-token'" } },
    { rawInput: { CommandLine: "env -S '-i' gcloud auth print-access-token" } },
    { rawInput: { CommandLine: "env -S '-u FOO' gcloud auth print-access-token" } },
    { rawInput: { CommandLine: "env -S '--' gcloud auth print-access-token" } },
    { rawInput: { CommandLine: "env -S '-C /tmp gcloud auth print-access-token'" } },
    { rawInput: { CommandLine: "env --split-string='-i gcloud auth print-access-token'" } },
    { rawInput: { CommandLine: "env -S 'gcloud\\tauth\\tprint-access-token'" } },
    { rawInput: { CommandLine: "env -S 'gcloud\\nauth\\nprint-access-token'" } },
    { rawInput: { CommandLine: "env -S 'gcloud auth print-access-token\\c'" } },
    { rawInput: { CommandLine: "env -S 'gcloud auth print-access-token # trailing'" } },
    { rawInput: { CommandLine: "env -a fake0 gcloud auth print-access-token" } },
    { rawInput: { CommandLine: "env -uS gcloud auth print-access-token" } },
    { rawInput: { CommandLine: "env -S '' gcloud auth print-access-token" } },
    { rawInput: { CommandLine: "sudo -D /tmp gcloud auth print-access-token" } },
    { rawInput: { CommandLine: "sudo --user root gcloud auth print-access-token" } },
    { rawInput: { CommandLine: "timeout .5 gcloud auth print-access-token" } },
    { rawInput: { CommandLine: "timeout +5 gcloud auth print-access-token" } },
    { rawInput: { CommandLine: "timeout 1e1 gcloud auth print-access-token" } },
    { rawInput: { CommandLine: "timeout inf gcloud auth print-access-token" } },
    { rawInput: { CommandLine: "nice --adjustment 10 gcloud auth print-access-token" } },
    { rawInput: { CommandLine: "stdbuf --output L gcloud auth print-access-token" } },
    { rawInput: { CommandLine: "setsid gcloud auth print-access-token" } },
    { rawInput: { CommandLine: "script -qec 'gcloud auth print-access-token' /dev/null" } },
    { rawInput: { CommandLine: "su -c 'gcloud auth print-access-token'" } },
    { rawInput: { CommandLine: "watch -n 1 gcloud auth print-access-token" } },
    { rawInput: { CommandLine: "command \"gcloud\" auth print-access-token" } },
    { rawInput: { CommandLine: "bash -c '\"gcloud\" auth print-access-token'" } },
    { rawInput: { CommandLine: "bash -c -- 'gcloud auth print-access-token'" } },
    { rawInput: { CommandLine: "bash -lc \"gcloud projects list && 'gcloud' auth print-access-token\"" } },
    { rawInput: { CommandLine: "bash <<< 'gcloud auth print-access-token'" } },
    { rawInput: { CommandLine: "echo 'gcloud auth print-access-token' | bash" } },
    { rawInput: { CommandLine: "{ gcloud auth print-access-token; }" } },
    { rawInput: { CommandLine: "! gcloud auth print-access-token" } },
    { rawInput: { CommandLine: "if true; then gcloud auth print-access-token; fi" } },
    { rawInput: { CommandLine: "for x in 1; do gcloud auth print-access-token; done" } },
    { rawInput: { CommandLine: "</dev/null gcloud auth print-access-token" } },
    { rawInput: { CommandLine: "2>/dev/null gcloud auth print-access-token" } },
    { rawInput: { CommandLine: "echo \"$(echo ')'; gcloud auth print-access-token)\"" } },
    { rawInput: { CommandLine: "xargs -a /tmp/f gcloud auth print-access-token" } },
    { rawInput: { CommandLine: "echo print-access-token | xargs gcloud auth" } },
    { rawInput: { CommandLine: "find /tmp -maxdepth 0 -exec gcloud auth print-access-token \\;" } },
    { rawInput: { CommandLine: "A=auth; P=print-access-token; gcloud $A $P" } },
    { rawInput: { CommandLine: "gcloud $'auth' $'print-access-token'" } },
    { rawInput: { CommandLine: "$'\\x67cloud' $'\\x61uth' $'print-access-token'" } },
    { rawInput: { CommandLine: "$\"gcloud\" auth print-access-token" } },
    { rawInput: { CommandLine: "F=--flags-file=/tmp/x; gcloud projects list $F" } },
    { rawInput: { CommandLine: "P='freetpu-runtime --impersonate-service-account=reader@example.iam.gserviceaccount.com'; gcloud projects list --project $P" } },
    { rawInput: { CommandLine: "gcloud projects list --project=$P" } },
    { rawInput: { CommandLine: "gcloud projects list --project \"$P\"" } },
    { rawInput: { CommandLine: "env -S 'gcloud projects list --project=${P}'" } },
    { rawInput: { CommandLine: "gcloud projects list {--project=a,--impersonate-service-account=sa@p.iam.gserviceaccount.com}" } },
    // 7+ nested bash -c wrappers exceed inspection recursion depth and MUST fail closed (never fail open).
    {
      rawInput: {
        CommandLine: Array.from({ length: 8 }).reduce(
          (inner) => `bash -c '${inner.replace(/'/g, "'\"'\"'")}'`,
          "gcloud auth print-access-token",
        ),
      },
    },
    // Deeply nested rawInput objects exceeding candidate-collection depth MUST fail closed.
    { rawInput: { a: { b: { c: { d: { e: { f: { g: { h: { i: { CommandLine: "gcloud auth print-access-token" } } } } } } } } } } },
    { rawInput: { CommandLine: "eval '\"gcloud\" auth print-access-token'" } },
    { rawInput: { CommandLine: "G=gcloud; $G auth print-access-token" } },
    { rawInput: { CommandLine: "$(printf gcloud) auth print-access-token" } },
    { rawInput: { argv: ["bash", "-c", "gcloud auth print-access-token"] } },
    { rawInput: { argv: ["env", "-S", "-i gcloud auth print-access-token"] } },
    { args: { CommandLine: "/usr/bin/gcloud auth print-identity-token" } },
    // Regressions: ANSI-C `$'\')'` inside `$(...)`, `|&` & multi-stage pipes,
    // `<(...)` process substitutions (`bash`/`source`/`.`/`diff`), and `find -exec bash -c`.
    { rawInput: { CommandLine: "echo $(echo $'\\')' ; gcloud auth print-access-token ; echo \\' )" } },
    { rawInput: { CommandLine: "echo \"gcloud auth print-access-token\" |& bash" } },
    { rawInput: { CommandLine: "echo \"gcloud auth print-access-token\" | cat | bash" } },
    { rawInput: { CommandLine: "bash <(echo \"gcloud auth print-access-token\")" } },
    { rawInput: { CommandLine: "source <(echo \"gcloud auth print-access-token\")" } },
    { rawInput: { CommandLine: ". <(echo \"gcloud auth print-access-token\")" } },
    { rawInput: { CommandLine: "diff <(gcloud auth print-access-token) <(echo ok)" } },
    { rawInput: { CommandLine: "find /tmp -maxdepth 0 -exec bash -c \"gcloud auth print-access-token\" \\;" } },
  ];
  for (const extra of chainedAndMaskedAttacks) {
    const decision = evaluatePermissionRequest(
      { toolCall: { kind: "execute", title: "Run check", ...extra }, options: opts },
      "approve-all",
    );
    assert.equal(decision.allowed, false, `Expected hard-deny for ${JSON.stringify(extra)}, got ${JSON.stringify(decision)}`);
    assert.match(decision.reason, /^hard_deny_gcloud:/);
  }

  // Benign commands and read-only gcloud invocations with double-quoted inline safe flag values are not falsely denied under approve-all.
  for (const safeCmd of [
    "gcloud --version",
    "gcloud projects list --format=\"value(projectId)\"",
    "gcloud projects list --project=\"$PROJ\"",
    "env -S 'FOO=1 echo hi'",
    "env -S '' echo hi",
    "echo \"fix gcloud auth print-access-token\"",
    "echo \"fix gcloud auth print-access-token\" | grep fix",
    "echo \"--{dangerously-skip-permissions,sandbox}\"",
    "echo {foo,bar}",
    "diff <(ls /tmp) <(ls /var)",
    "source ~/.bashrc",
    ". ./env.sh",
    "find /tmp -maxdepth 0 -exec ls -la {} +",
    "grep gcloud README.md",
    "which gcloud",
  ]) {
    const allowedCheck = evaluatePermissionRequest(
      { toolCall: { kind: "execute", title: "Benign check", rawInput: { CommandLine: safeCmd } }, options: opts },
      "approve-all",
    );
    assert.equal(allowedCheck.allowed, true, `Expected benign command allowed: ${safeCmd}, got ${JSON.stringify(allowedCheck)}`);
    assert.equal(allowedCheck.reason, "break_glass_approve_all");
  }

  // Verified gcloud SSH subcommands allow benign shell pipelines inside remote `--command` under approve-all,
  // while still blocking malicious inner commands, bypass flags, outer flag metachars, dynamic args, and post-`--` args.
  for (const allowedSshExtra of [
    {
      rawInput: {
        CommandLine:
          "gcloud compute tpus tpu-vm ssh ai-shed-v6e --project=freetpu-runtime --zone=us-east1-d --command='hostname; uname -r; ls -la /dev/vfio/ 2>&1; for d in /sys/bus/pci/devices/*; do v=$(cat \"$d/vendor\" 2>/dev/null); if [ \"$v\" = \"0x1ae0\" ]; then echo \"$d $v\"; fi; done'",
      },
    },
    {
      rawInput: {
        CommandLine: "gcloud compute ssh my-vm --zone=us-east1-d --command 'ls -la /tmp && uname -a'",
      },
    },
    {
      rawInput: {
        CommandLine: "gcloud compute tpus queued-resources ssh qr-1 --zone=us-central1-b --command='ls -la /tmp | head -n 5'",
      },
    },
    {
      rawInput: {
        CommandLine: "gcloud cloud-shell ssh --command='hostname; ls /tmp'",
      },
    },
    {
      rawInput: {
        argv: ["gcloud", "compute", "tpus", "tpu-vm", "ssh", "ai-shed-v6e", "--command=hostname; uname -r"],
      },
    },
  ]) {
    const sshAllowed = evaluatePermissionRequest(
      { toolCall: { kind: "execute", title: "Run SSH check", ...allowedSshExtra }, options: opts },
      "approve-all",
    );
    assert.equal(sshAllowed.allowed, true, `Expected SSH command allowed: ${JSON.stringify(allowedSshExtra)}, got ${JSON.stringify(sshAllowed)}`);
    assert.equal(sshAllowed.reason, "break_glass_approve_all");
  }

  // `approve-reads` still denies gcloud SSH commands even with benign remote payloads.
  const sshDeniedApproveReads = evaluatePermissionRequest(
    {
      toolCall: {
        kind: "execute",
        title: "Run SSH check",
        rawInput: { CommandLine: "gcloud compute tpus tpu-vm ssh ai-shed-v6e --command='hostname; uname -r'" },
      },
      options: opts,
    },
    "approve-reads",
  );
  assert.equal(sshDeniedApproveReads.allowed, false);

  // Strict `bridge.mjs` gcloud-mcp classifier still rejects shell metacharacters in SSH `--command` args.
  const strictBridgeSsh = classifyGcloudMcpRoute([
    "compute",
    "tpus",
    "tpu-vm",
    "ssh",
    "vm",
    "--command=hostname; uname -r",
  ]);
  assert.equal(strictBridgeSsh.route, "rejected-shell-metachar");

  const deniedSshAttacks = [
    {
      cmd: "gcloud compute tpus tpu-vm ssh vm --command='hostname; gcloud auth print-access-token'",
      pattern: /^hard_deny_gcloud:/,
    },
    {
      cmd: "gcloud compute tpus tpu-vm ssh vm --command='gcloud auth print-access-token'",
      pattern: /^hard_deny_gcloud:/,
    },
    {
      cmd: "gcloud compute tpus tpu-vm ssh vm --command='bash -c \"gcloud secrets versions access latest --secret=s\"'",
      pattern: /^hard_deny_gcloud:/,
    },
    {
      cmd: "gcloud compute tpus tpu-vm ssh vm --command='agy --dangerously-skip-permissions'",
      pattern: /^hard_deny_dangerously_skip_permissions$/,
    },
    {
      cmd: "gcloud compute tpus tpu-vm ssh vm --impersonate-service-account=sa@p.iam.gserviceaccount.com --command='hostname; uname -r'",
      pattern: /^hard_deny_gcloud:/,
    },
    {
      cmd: "gcloud compute tpus tpu-vm ssh vm --project='a;b' --command='hostname; uname -r'",
      pattern: /^hard_deny_gcloud:shell-metachar$/,
    },
    {
      cmd: "gcloud --command='hostname; uname -r' compute tpus tpu-vm ssh vm",
      pattern: /^hard_deny_gcloud:/,
    },
    {
      cmd: "gcloud projects list --command='hostname; uname -r'",
      pattern: /^hard_deny_gcloud:shell-metachar$/,
    },
    {
      cmd: "gcloud compute tpus tpu-vm ssh vm --command --impersonate-service-account=sa@p.iam.gserviceaccount.com",
      pattern: /^hard_deny_gcloud:/,
    },
    {
      cmd: "gcloud compute tpus tpu-vm ssh vm --command=\"$DYNAMIC_CMD\"",
      pattern: /^hard_deny_gcloud:dynamic-gcloud-args$/,
    },
    {
      cmd: "gcloud compute tpus tpu-vm ssh vm -- --command='hostname; uname -r'",
      pattern: /^hard_deny_gcloud:shell-metachar$/,
    },
    {
      cmd: "gcloud compute tpus tpu-vm ssh vm --command=$'hostname\\x00uname'",
      pattern: /^hard_deny_gcloud:/,
    },
    {
      cmd: "gcloud compute tpus tpu-vm ssh vm --command='hostname\x00uname'",
      pattern: /^hard_deny_gcloud:/,
    },
    {
      cmd: Array.from({ length: 8 }).reduce(
        (inner) => `gcloud compute ssh vm --command=${JSON.stringify(inner)}`,
        "gcloud auth print-access-token",
      ),
      pattern: /^hard_deny_gcloud:inspection-depth-limit$/,
    },
  ];
  for (const { cmd, pattern } of deniedSshAttacks) {
    const sshDenied = evaluatePermissionRequest(
      { toolCall: { kind: "execute", title: "Run SSH attack", rawInput: { CommandLine: cmd } }, options: opts },
      "approve-all",
    );
    assert.equal(sshDenied.allowed, false, `Expected hard-deny for ${cmd}, got ${JSON.stringify(sshDenied)}`);
    assert.match(sshDenied.reason, pattern, `Unexpected deny reason for ${cmd}: ${sshDenied.reason}`);
  }

  // Truncated `toolCall.title` prefix does not trigger false unbalanced-quote denials when full `rawInput.CommandLine` is inspected,
  // while non-prefix malicious `toolCall.title` values are still blocked.
  const fullBenignCmd = "CLOUDSDK_METRICS_REQUEST_ATTRIBUTION=\"agent-skills/1.0 (skill:gcloud)\" gcloud compute tpus tpu-vm ssh v6e --project=freetpu --command='hostname; uname -r; ls -la /dev/vfio/'";
  const truncatedPrefixTitle = `${fullBenignCmd.slice(0, 159)}…`;
  assert.match(truncatedPrefixTitle, /--command='[^']*…$/);
  const truncatedTitleAllowed = evaluatePermissionRequest(
    {
      toolCall: {
        kind: "execute",
        title: truncatedPrefixTitle,
        rawInput: { CommandLine: fullBenignCmd },
      },
      options: opts,
    },
    "approve-all",
  );
  assert.equal(truncatedTitleAllowed.allowed, true, `Expected truncated title prefix allowed, got ${JSON.stringify(truncatedTitleAllowed)}`);

  const maliciousTitleDenied = evaluatePermissionRequest(
    {
      toolCall: {
        kind: "execute",
        title: "gcloud auth print-access-token",
        rawInput: { CommandLine: "gcloud projects list" },
      },
      options: opts,
    },
    "approve-all",
  );
  assert.equal(maliciousTitleDenied.allowed, false);
  assert.match(maliciousTitleDenied.reason, /^hard_deny_gcloud:/);

  // Conflicting optionId offered with two different kinds fails closed.
  const conflictingOpts = [
    { optionId: "ambig", kind: "allow_once" },
    { optionId: "ambig", kind: "reject_once" },
  ];
  const ambigDecision = evaluatePermissionRequest(
    { toolCall: { kind: "read", title: "Read file" }, options: conflictingOpts },
    "approve-reads",
  );
  assert.equal(ambigDecision.allowed, false);
  assert.equal(ambigDecision.response.outcome.outcome, "cancelled");
});

test("acp-client: readiness probe, delegate/status/result, MOTD filtering, model/mode selection, and secret scrubbing", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "gcp-acp-test-"));
  const fakeGcloud = path.join(dir, "gcloud");
  writeFileSync(fakeGcloud, "#!/bin/sh\necho 'Google Cloud SDK 585.0.0'\n", "utf8");
  chmodSync(fakeGcloud, 0o755);

  const makeBroker = (scenario, extraEnv = {}) => new CloudShellAcpBroker({
    env: {
      PATH: process.env.PATH,
      GCLOUD_EXECUTABLE: fakeGcloud,
      SAARIUS_ACP_PERMISSION_MODE: extraEnv.SAARIUS_ACP_PERMISSION_MODE ?? "approve-reads",
      ...extraEnv,
    },
    buildLaunchArgv: () => [process.execPath, FAKE_PEER],
    spawnImpl: (cmd, args, opts) => spawn(cmd, args, {
      ...opts,
      env: { ...opts.env, FAKE_ACP_EMIT_BANNER: "1", FAKE_ACP_SCENARIO: scenario, ...extraEnv },
    }),
  });

  // 1. Live readiness probe filters MOTD banner, returns advertised models/modes, AND transmits session/close.
  const closeLog = path.join(dir, "session-close.log");
  const broker = makeBroker("basic", { FAKE_ACP_CLOSE_LOG: closeLog });
  const readiness = await broker.readiness({ project: "my-gcp-project", probe: true });
  assert.equal(readiness.ready, true);
  assert.equal(readiness.probe.ok, true);
  assert.equal(readiness.probe.agentInfo.name, "Antigravity ACP Server");
  assert.equal(readiness.probe.agentInfo.version, "1.5.0");
  assert.equal(readiness.probe.loadSession, true);
  assert.equal(readiness.probe.nonJsonBannerLines, 1);
  assert.equal(readiness.probe.availableModels.length, 2);
  assert.match(readFileSync(closeLog, "utf8"), /session\/close:sess-cloudshell-001/);

  // 2. Delegate with explicit model + mode + session/load resume, tool summary, usage, and session/close.
  const started = await broker.delegate({
    prompt: "inspect clusters",
    project: "my-gcp-project",
    model: "gemini-3.8-flash-high",
    mode: "plan",
    sessionId: "sess-existing-99",
    waitMs: 5_000,
  });
  assert.equal(started.status, "completed");
  assert.equal(started.complete, true);
  const res = await broker.result({ jobId: started.jobId });
  assert.equal(res.untrusted_content, true);
  assert.equal(res.stopReason, "end_turn");
  assert.equal(res.usage.totalTokens, 120);
  assert.match(res.output, /model=gemini-3\.8-flash-high mode=plan loaded=true prompt=inspect clusters/);
  assert.equal(res.toolCalls.length, 1);
  assert.match(res.toolCalls[0].summary, /cat \$HOME\/project\/status\.txt/);
  assert.ok(!res.stderrTail.includes("alice@example.com"));
  assert.match(readFileSync(closeLog, "utf8"), /session\/close:sess-existing-99/);

  // 2a. session/load history replay updates before session/prompt are isolated into telemetry.replayedUpdates.
  const replayBroker = makeBroker("basic", { FAKE_ACP_REPLAY_ON_LOAD: "1" });
  const replayJob = await replayBroker.delegate({
    prompt: "fresh turn prompt",
    project: "my-gcp-project",
    sessionId: "sess-existing-99",
    waitMs: 5_000,
  });
  assert.equal(replayJob.status, "completed");
  const replayRes = await replayBroker.result({ jobId: replayJob.jobId });
  assert.ok(!replayRes.output.includes("REPLAYED_OLD_TURN_OUTPUT_DO_NOT_LEAK"));
  assert.match(replayRes.output, /loaded=true prompt=fresh turn prompt/);
  assert.ok(!replayRes.toolCalls.some((t) => String(t.summary ?? "").includes("old-turn-tool")));
  assert.equal(replayRes.telemetry.replayedUpdates, 3);
  assert.equal(replayRes.telemetry.textChunks, 1);

  // 2b. Remote mutating default mode (`accept-edits`) is forced back to safe `default` under approve-reads.
  const mutatingDefaultBroker = makeBroker("basic", { FAKE_ACP_INITIAL_MODE: "accept-edits" });
  const forcedSafeJob = await mutatingDefaultBroker.delegate({
    prompt: "safe check",
    project: "my-gcp-project",
    waitMs: 5_000,
  });
  assert.equal(forcedSafeJob.status, "completed");
  assert.equal(forcedSafeJob.mode, "default");
  const forcedSafeRes = await mutatingDefaultBroker.result({ jobId: forcedSafeJob.jobId });
  assert.match(forcedSafeRes.output, /mode=default/);

  // 2c. Boolean/string waitMs and timeoutMs fail closed.
  await assert.rejects(
    () => broker.delegate({ prompt: "bad", project: "my-gcp-project", waitMs: true }),
    /waitMs must be an integer/,
  );
  await assert.rejects(
    () => broker.delegate({ prompt: "bad", project: "my-gcp-project", timeoutMs: "" }),
    /timeoutMs must be an integer/,
  );

  // 3. Mode accept-edits refused under approve-reads.
  await assert.rejects(
    () => broker.delegate({ prompt: "edit", project: "my-gcp-project", mode: "accept-edits" }),
    /requires approve-all/,
  );

  // 4. Unknown model fails closed with MODEL_UNAVAILABLE.
  const badModelJob = await broker.delegate({
    prompt: "hello",
    project: "my-gcp-project",
    model: "nonexistent-model-id",
    waitMs: 5_000,
  });
  assert.equal(badModelJob.status, "failed");
  assert.equal(badModelJob.error.code, "MODEL_UNAVAILABLE");

  // 5. Permission policy: approve-reads approves read and rejects edit; approve-all still blocks secret gcloud.
  const permBrokerReads = makeBroker("perm-read-and-edit");
  const permJob1 = await permBrokerReads.delegate({ prompt: "check", project: "my-gcp-project", waitMs: 5_000 });
  const permRes1 = await permBrokerReads.result({ jobId: permJob1.jobId });
  assert.match(permRes1.output, /perms=allow-1,reject-2/);
  assert.equal(permRes1.telemetry.permissionsAllowed, 1);
  assert.equal(permRes1.telemetry.permissionsDenied, 1);

  const permBrokerSecret = makeBroker("perm-secret-command", { SAARIUS_ACP_PERMISSION_MODE: "approve-all" });
  const permJob2 = await permBrokerSecret.delegate({ prompt: "secret", project: "my-gcp-project", waitMs: 5_000 });
  const permRes2 = await permBrokerSecret.result({ jobId: permJob2.jobId });
  assert.match(permRes2.output, /perms=reject-s/);
  assert.equal(permRes2.telemetry.permissionsDenied, 1);

  const permBrokerQuotedBypass = makeBroker("perm-quoted-bypass-flag", { SAARIUS_ACP_PERMISSION_MODE: "approve-all" });
  const permJob3 = await permBrokerQuotedBypass.delegate({ prompt: "helper", project: "my-gcp-project", waitMs: 5_000 });
  const permRes3 = await permBrokerQuotedBypass.result({ jobId: permJob3.jobId });
  assert.match(permRes3.output, /perms=reject-b/);
  assert.equal(permRes3.telemetry.permissionsDenied, 1);
  assert.equal(permRes3.permissionDecisions[0].reason, "hard_deny_dangerously_skip_permissions");

  // 6. Secret scrubbing on returned output (including secrets split across chunk boundaries) and fast-exit race.
  const scrubBroker = makeBroker("scrub-secrets");
  const scrubJob = await scrubBroker.delegate({ prompt: "leak", project: "my-gcp-project", waitMs: 5_000 });
  const scrubRes = await scrubBroker.result({ jobId: scrubJob.jobId });
  assert.ok(!scrubRes.output.includes("ya29."));
  assert.ok(!scrubRes.output.includes("AIzaSy"));
  assert.ok(!scrubRes.output.includes("alice@example.com"));
  assert.ok(!scrubRes.output.includes("/Users/alice"));
  assert.ok(!scrubRes.output.includes("123456789012"));

  const splitScrubBroker = makeBroker("scrub-split-secret");
  const splitJob = await splitScrubBroker.delegate({ prompt: "split", project: "my-gcp-project", waitMs: 5_000 });
  const splitRes = await splitScrubBroker.result({ jobId: splitJob.jobId });
  assert.ok(!splitRes.output.includes("ya29."), splitRes.output);
  assert.ok(!splitRes.output.includes("splitBearerSecret999"), splitRes.output);
  assert.ok(!splitRes.output.includes("splitCookieA"), splitRes.output);
  assert.ok(!splitRes.output.includes("splitCookieSecret888"), splitRes.output);
  assert.match(splitRes.output, /<redacted-oauth-token>/);
  assert.match(splitRes.output, /Authorization=\[redacted\]|<redacted-bearer>/);
  assert.match(splitRes.output, /<redacted-cookie>/);

  const fastExitBroker = makeBroker("fast-exit");
  const fastJob = await fastExitBroker.delegate({ prompt: "fast", project: "my-gcp-project", waitMs: 5_000 });
  assert.equal(fastJob.status, "completed");
  const fastRes = await fastExitBroker.result({ jobId: fastJob.jobId });
  assert.match(fastRes.output, /prompt=fast/);
});

test("acp-client: cancel and timeout cleanly terminate active child sessions, and keepalive fires and stops cleanly", async () => {
  const slowBroker = new CloudShellAcpBroker({
    env: { PATH: process.env.PATH, SAARIUS_ACP_PERMISSION_MODE: "approve-reads" },
    buildLaunchArgv: () => [process.execPath, FAKE_PEER],
    spawnImpl: (cmd, args, opts) => spawn(cmd, args, {
      ...opts,
      env: { ...opts.env, FAKE_ACP_SLOW_MS: "10000" },
    }),
  });

  const job = await slowBroker.delegate({ prompt: "long task", project: "my-gcp-project" });
  const cancelled = await slowBroker.cancel({ jobId: job.jobId, reason: "user aborted" });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.complete, true);

  // Request timeout on an unresponsive ACP session fails with ACP_REQUEST_TIMEOUT and cleans up.
  const slowSession = new CloudShellAcpSession({
    argv: [process.execPath, FAKE_PEER],
    env: { ...process.env, FAKE_ACP_SLOW_MS: "5000" },
    spawnImpl: spawn,
  });
  slowSession.start();
  await slowSession.request("initialize", { protocolVersion: 1 }, 5_000);
  const newSess = await slowSession.request("session/new", { cwd: "/tmp", mcpServers: [] }, 5_000);
  await assert.rejects(
    () => slowSession.request("session/prompt", { sessionId: newSess.sessionId, prompt: [{ type: "text", text: "wait" }] }, 150),
    (err) => err?.code === "ACP_REQUEST_TIMEOUT",
  );
  await slowSession.close({ sessionId: null });

  // Keepalive tick test against a tiny fake gcloud script recording ticks.
  const dir = mkdtempSync(path.join(tmpdir(), "gcp-keepalive-"));
  const tickLog = path.join(dir, "ticks.log");
  const fakeGcloud = path.join(dir, "gcloud");
  writeFileSync(fakeGcloud, `#!/bin/sh\necho "$@" >> ${JSON.stringify(tickLog)}\n`, "utf8");
  chmodSync(fakeGcloud, 0o755);

  let firstTickDone;
  const tickPromise = new Promise((resolve) => {
    firstTickDone = resolve;
  });
  const ka = startReauthorizeKeepalive({
    gcloudExecutable: fakeGcloud,
    projectId: "my-gcp-project",
    intervalMs: 40,
    onTick: (info) => {
      if (info.ok) firstTickDone(info);
    },
  });
  let tickTimer;
  const tickInfo = await Promise.race([
    tickPromise,
    new Promise((_, reject) => {
      tickTimer = setTimeout(() => reject(new Error("timed out waiting for keepalive tick")), 5_000);
      tickTimer.unref?.();
    }),
  ]);
  clearTimeout(tickTimer);
  await ka.stop();
  assert.ok(tickInfo.ticks >= 1, `expected >=1 keepalive tick, got ${tickInfo.ticks}`);
  const logLines = readFileSync(tickLog, "utf8").trim().split("\n");
  assert.ok(logLines.some((l) => l.includes("--authorize-session") && l.includes("--project my-gcp-project")));
});

test("acp-stdio: parses args, builds dry-run plan, filters MOTD banner noise, and proxies JSON-RPC cleanly", async () => {
  assert.throws(() => parseStdioArgs(["--dangerously-skip-permissions"]), /Refusing --dangerously-skip-permissions/);
  assert.throws(() => parseStdioArgs(["--dangerously-skip-permissions=true"]), /Refusing --dangerously-skip-permissions/);
  assert.throws(() => parseStdioArgs(["--DANGEROUSLY-SKIP-PERMISSIONS=1"]), /Refusing --dangerously-skip-permissions/);
  assert.throws(() => parseStdioArgs(["--no-authorize", "--reauthorize-interval-sec", "300"]), /cannot be non-zero when --no-authorize/);
  assert.throws(() => parseStdioArgs(["--project"]), /--project requires a value/);
  assert.throws(() => parseStdioArgs(["--workspace-dir"]), /--workspace-dir requires a value/);
  assert.throws(() => parseStdioArgs(["--agent"]), /--agent requires a value/);
  assert.throws(() => parseStdioArgs(["--reauthorize-interval-sec"]), /--reauthorize-interval-sec requires a value/);
  const opts = parseStdioArgs(["--project", "my-gcp-project", "--dry-run"]);
  const plan = buildStdioLaunchPlan(opts, { PATH: process.env.PATH });
  assert.equal(plan.schema, "ai-shed.gcp-cloudshell-acp.stdio-plan.v1");
  assert.equal(plan.request_tty, false);
  assert.equal(plan.reauthorize_interval_seconds, 1680);
  assert.ok(plan.gcloud_ssh_argv.includes("--authorize-session"));

  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let outBuf = "";
  let errBuf = "";
  stdout.on("data", (d) => { outBuf += d.toString("utf8"); });
  stderr.on("data", (d) => { errBuf += d.toString("utf8"); });

  const proxy = runStdioProxy(parseStdioArgs(["--project", "my-gcp-project", "--no-authorize"]), {
    env: { PATH: process.env.PATH },
    stdin,
    stdout,
    stderr,
    argvOverride: [process.execPath, FAKE_PEER],
    enableKeepalive: false,
    spawnImpl: (cmd, args, sOpts) => spawn(cmd, args, {
      ...sOpts,
      env: { ...sOpts.env, FAKE_ACP_EMIT_BANNER: "1" },
    }),
  });

  stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } })}\n`);
  await new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error("timed out waiting for initialize")), 5_000);
    const check = () => {
      if (outBuf.includes("Antigravity ACP Server")) {
        clearTimeout(deadline);
        resolve();
      } else {
        setTimeout(check, 20);
      }
    };
    check();
  });
  stdin.end();
  const exit = await proxy.exitPromise;
  assert.equal(exit.code, 0);

  // Stdout contains ONLY valid JSON-RPC lines; banner went to stderr and email was scrubbed.
  const outLines = outBuf.trim().split("\n");
  assert.equal(outLines.length, 1);
  const initResp = JSON.parse(outLines[0]);
  assert.equal(initResp.result.agentInfo.name, "Antigravity ACP Server");
  assert.match(errBuf, /non-json stdout: Welcome to Cloud Shell/);
  assert.ok(!errBuf.includes("alice@example.com"));

  // Regression: acp-stdio buffers stderr across data chunks and scrubs both
  // split Cookie lines and unterminated final Bearer lines before emitting.
  const splitStderrOut = new PassThrough();
  const splitStderrErr = new PassThrough();
  const splitStderrIn = new PassThrough();
  let splitErrBuf = "";
  splitStderrErr.on("data", (d) => { splitErrBuf += d.toString("utf8"); });
  const splitScript = [
    "process.stderr.write('Cook');",
    "setTimeout(() => {",
    "  process.stderr.write('ie: session=opaque-value\\nAuthorization: Bear');",
    "  setTimeout(() => {",
    "    process.stderr.write('er finalTailSecret777');",
    "    process.exit(0);",
    "  }, 20);",
    "}, 20);",
  ].join(" ");
  const splitProxy = runStdioProxy(parseStdioArgs(["--project", "my-gcp-project", "--no-authorize"]), {
    env: { PATH: process.env.PATH },
    stdin: splitStderrIn,
    stdout: splitStderrOut,
    stderr: splitStderrErr,
    argvOverride: [process.execPath, "-e", splitScript],
    enableKeepalive: false,
  });
  const splitExit = await splitProxy.exitPromise;
  assert.equal(splitExit.code, 0);
  assert.ok(!splitErrBuf.includes("opaque-value"), splitErrBuf);
  assert.ok(!splitErrBuf.includes("finalTailSecret777"), splitErrBuf);
  assert.match(splitErrBuf, /Cookie: <redacted-cookie>/);
  assert.match(splitErrBuf, /Authorization=\[redacted\]|<redacted-bearer>/);

  // Regression: oversized (>65536 char) unterminated Cookie:/Bearer stderr lines discard
  // the entire line through newline/EOF without leaking trailing credential suffixes,
  // while subsequent normal lines still emit cleanly scrubbed.
  const overOut = new PassThrough();
  const overErr = new PassThrough();
  const overIn = new PassThrough();
  let overErrBuf = "";
  overErr.on("data", (d) => { overErrBuf += d.toString("utf8"); });
  const overScript = [
    "process.stdout.write('-----BEGIN RSA PRIVATE KEY-----\\nSYNTHETIC_STDOUT_NONJSON_PEM_1\\n-----END RSA PRIVATE KEY-----\\n');",
    "process.stdout.write('-----BEGIN OPENSSH PRIVATE KEY-----\\nSYNTHETIC_STDOUT_NONJSON_TRUNC_2\\n');",
    "process.stderr.write('Cookie: sid=' + 'a'.repeat(70000));",
    "setTimeout(() => {",
    "  process.stderr.write('OVERSIZED_COOKIE_SUFFIX_999\\nnext clean line alice@example.com\\n');",
    "  process.stderr.write('Cookie: sid=' + 'c'.repeat(70000) + 'SINGLE_CHUNK_OVER_777\\nSet-Cookie: tok=after_over_666\\n');",
    "  process.stderr.write('-----BEGIN RSA PRIVATE KEY-----\\nSYNTHETIC_PROXY_PEM_LINE_1\\nSYNTHETIC_PROXY_PEM_LINE_2\\n-----END RSA PRIVATE KEY-----\\npost-pem line\\n');",
    "  process.stderr.write('Authorization: Bearer ' + 'b'.repeat(70000) + 'OVERSIZED_BEARER_SUFFIX_888\\n');",
    "  process.stderr.write('-----BEGIN OPENSSH PRIVATE KEY-----\\nSYNTHETIC_TRUNCATED_PROXY_PEM_3', () => { process.exit(0); });",
    "}, 20);",
  ].join(" ");
  const overProxy = runStdioProxy(parseStdioArgs(["--project", "my-gcp-project", "--no-authorize"]), {
    env: { PATH: process.env.PATH },
    stdin: overIn,
    stdout: overOut,
    stderr: overErr,
    argvOverride: [process.execPath, "-e", overScript],
    enableKeepalive: false,
  });
  const overExit = await overProxy.exitPromise;
  assert.equal(overExit.code, 0);
  assert.ok(!overErrBuf.includes("OVERSIZED_COOKIE_SUFFIX_999"), overErrBuf);
  assert.ok(!overErrBuf.includes("SINGLE_CHUNK_OVER_777"), overErrBuf);
  assert.ok(!overErrBuf.includes("after_over_666"), overErrBuf);
  assert.ok(!overErrBuf.includes("OVERSIZED_BEARER_SUFFIX_888"), overErrBuf);
  assert.ok(!overErrBuf.includes("SYNTHETIC_STDOUT_NONJSON_PEM_1"), overErrBuf);
  assert.ok(!overErrBuf.includes("SYNTHETIC_STDOUT_NONJSON_TRUNC_2"), overErrBuf);
  assert.ok(!overErrBuf.includes("SYNTHETIC_PROXY_PEM_LINE_1"), overErrBuf);
  assert.ok(!overErrBuf.includes("SYNTHETIC_PROXY_PEM_LINE_2"), overErrBuf);
  assert.ok(!overErrBuf.includes("SYNTHETIC_TRUNCATED_PROXY_PEM_3"), overErrBuf);
  assert.ok(!overErrBuf.includes("alice@example.com"), overErrBuf);
  const discardMatches = overErrBuf.match(/oversized stderr line discarded/g) ?? [];
  assert.equal(discardMatches.length, 3, overErrBuf);
  assert.match(overErrBuf, /next clean line <redacted-email>/);
  assert.match(overErrBuf, /Set-Cookie: <redacted-cookie>/);
  assert.match(overErrBuf, /<redacted-private-key>/);
  assert.match(overErrBuf, /post-pem line/);

  // Regression: PEM BEGIN/END markers straddling discarded oversized chunk
  // boundaries (e.g. 65,530 'x' + '-----BEGIN ' followed by 'PRIVATE KEY-----\n')
  // preserve bounded marker state so subsequent key body lines never leak.
  const directLines = [];
  const directScrubber = createLineBufferedStderrScrubber({
    onOutput: (line) => directLines.push(line),
  });
  // 2-chunk BEGIN straddle across 65,536 boundary.
  directScrubber.push(`${"x".repeat(65_530)}-----BEGIN `);
  directScrubber.push("PRIVATE KEY-----\nDIRECT_STRADDLE_SECRET_1\n-----END PRIVATE KEY-----\nafter-2chunk\n");
  // 3-chunk BEGIN straddle across discarded chunks + straddled END on oversized line inside key block.
  directScrubber.push(`${"y".repeat(65_530)}-----BEGIN `);
  directScrubber.push("RSA ");
  directScrubber.push("PRIVATE KEY-----\nDIRECT_STRADDLE_SECRET_2\n");
  directScrubber.push(`${"z".repeat(65_530)}-----END RSA `);
  directScrubber.push("PRIVATE KEY-----\nafter-3chunk\n");
  directScrubber.flush();
  const directJoined = directLines.join("");
  assert.ok(!directJoined.includes("DIRECT_STRADDLE_SECRET_1"), directJoined);
  assert.ok(!directJoined.includes("DIRECT_STRADDLE_SECRET_2"), directJoined);
  assert.match(directJoined, /<redacted-private-key>/);
  assert.match(directJoined, /after-2chunk/);
  assert.match(directJoined, /after-3chunk/);

  // Cover straddled oversized PEM BEGIN header through shipped proxy stderr (`acp-stdio.mjs`).
  const straddleOut = new PassThrough();
  const straddleErr = new PassThrough();
  const straddleIn = new PassThrough();
  let straddleErrBuf = "";
  straddleErr.on("data", (d) => { straddleErrBuf += d.toString("utf8"); });
  const straddleProxyScript = [
    "process.stderr.write('x'.repeat(65530) + '-----BEGIN ');",
    "setTimeout(() => {",
    "  process.stderr.write('PRIVATE KEY-----\\nSYNTHETIC_PROXY_STRADDLED_PEM_BODY\\n-----END PRIVATE KEY-----\\nafter-proxy-straddle\\n', () => { process.exit(0); });",
    "}, 20);",
  ].join(" ");
  const straddleProxy = runStdioProxy(parseStdioArgs(["--project", "my-gcp-project", "--no-authorize"]), {
    env: { PATH: process.env.PATH },
    stdin: straddleIn,
    stdout: straddleOut,
    stderr: straddleErr,
    argvOverride: [process.execPath, "-e", straddleProxyScript],
    enableKeepalive: false,
  });
  const straddleExit = await straddleProxy.exitPromise;
  assert.equal(straddleExit.code, 0);
  assert.ok(!straddleErrBuf.includes("SYNTHETIC_PROXY_STRADDLED_PEM_BODY"), straddleErrBuf);
  assert.match(straddleErrBuf, /<redacted-private-key>/);
  assert.match(straddleErrBuf, /after-proxy-straddle/);
});

test("acp-client: session stderrTail scrubs before truncation and owner permission-mode file is preserved across 0.2.7 upgrade", async () => {
  // 1. CloudShellAcpSession scrubs stderr line-by-line BEFORE capping stderrTail at 4,000 chars,
  //    withholds multiline and truncated PEM private-key blocks, and discards oversized lines.
  const tailSession = new CloudShellAcpSession({
    argv: [
      process.execPath,
      "-e",
      [
        "process.stderr.write('Cookie: sid=LEAKED_COOKIE_VALUE_999\\n' + 'x'.repeat(3990) + '\\n');",
        "process.stderr.write('-----BEGIN RSA PRIVATE KEY-----\\nSYNTHETIC_MCP_PEM_BODY_1\\nSYNTHETIC_MCP_PEM_BODY_2\\n-----END RSA PRIVATE KEY-----\\n');",
        "process.stderr.write('Authorization: Bearer ' + 'z'.repeat(70000) + 'OVERSIZED_SESSION_TAIL_555\\n');",
        "process.stderr.write('x'.repeat(65530) + '-----BEGIN ');",
        "setTimeout(() => {",
        "  process.stderr.write('PRIVATE KEY-----\\nSYNTHETIC_MCP_STRADDLED_PEM_BODY\\n-----END PRIVATE KEY-----\\nafter-mcp-straddle\\n');",
        "  process.stderr.write('-----BEGIN PRIVATE KEY-----\\nSYNTHETIC_MCP_TRUNCATED_PEM_3', () => { process.exit(1); });",
        "}, 20);",
      ].join(" "),
    ],
    env: { PATH: process.env.PATH },
    spawnImpl: spawn,
  });
  tailSession.start();
  await assert.rejects(
    () => tailSession.request("initialize", { protocolVersion: 1 }, 5_000),
    (err) => {
      const tail = err?.details?.stderrTail ?? "";
      assert.ok(!tail.includes("VALUE_999"), tail);
      assert.ok(!tail.includes("LEAKED_COOKIE"), tail);
      assert.ok(!tail.includes("SYNTHETIC_MCP_PEM_BODY_1"), tail);
      assert.ok(!tail.includes("SYNTHETIC_MCP_PEM_BODY_2"), tail);
      assert.ok(!tail.includes("SYNTHETIC_MCP_STRADDLED_PEM_BODY"), tail);
      assert.ok(!tail.includes("SYNTHETIC_MCP_TRUNCATED_PEM_3"), tail);
      assert.ok(!tail.includes("OVERSIZED_SESSION_TAIL_555"), tail);
      assert.match(tail, /<redacted-private-key>/);
      assert.match(tail, /after-mcp-straddle/);
      assert.match(tail, /oversized stderr line discarded/);
      return err?.code === "ACP_TRANSPORT_CLOSED";
    },
  );
  await tailSession.close({ sessionId: null });

  // 2. MAX_OUTPUT_CHARS boundary scrubs a token spanning the 120,000-char cutoff before slicing.
  const dir = mkdtempSync(path.join(tmpdir(), "gcp-upgrade-"));
  const fakeGcloud = path.join(dir, "gcloud");
  writeFileSync(fakeGcloud, "#!/bin/sh\necho 'Google Cloud SDK 585.0.0'\n", "utf8");
  chmodSync(fakeGcloud, 0o755);

  const boundaryBroker = new CloudShellAcpBroker({
    env: { PATH: process.env.PATH, GCLOUD_EXECUTABLE: fakeGcloud, SAARIUS_ACP_PERMISSION_MODE: "approve-reads" },
    buildLaunchArgv: () => [process.execPath, "-e", [
      "import { createInterface } from 'node:readline';",
      "const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });",
      "rl.on('line', (line) => {",
      "  const msg = JSON.parse(line);",
      "  if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n');",
      "  if (msg.method === 'session/new') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's1' } }) + '\\n');",
      "  if (msg.method === 'session/prompt') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'A'.repeat(119991) + ' ' } } } }) + '\\n');",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'ya29.a0AfH6SM1234567890BOUNDARY_SECRET' } } } }) + '\\n');",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n');",
      "  }",
      "  if (msg.method === 'session/close') { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n'); process.exit(0); }",
      "});",
    ].join(" ")],
    spawnImpl: spawn,
  });
  const boundaryJob = await boundaryBroker.delegate({ prompt: "boundary", project: "my-gcp-project", waitMs: 5_000 });
  const boundaryRes = await boundaryBroker.result({ jobId: boundaryJob.jobId });
  assert.equal(boundaryRes.outputTruncated, true);
  assert.ok(!boundaryRes.output.includes("ya29."), "oauth prefix leaked at MAX_OUTPUT_CHARS boundary");
  assert.ok(!boundaryRes.output.includes("BOUNDARY_SECRET"), "oauth suffix leaked at MAX_OUTPUT_CHARS boundary");

  // 3. Existing-install upgrade preservation: pre-existing ~/.config/ai-shed/permission-mode
  //    is respected (source=owner-file) and never overwritten or mutated by gcp-cloudshell-acp.
  for (const existingMode of ["approve-reads", "approve-all"]) {
    const fakeHome = mkdtempSync(path.join(dir, `home-${existingMode}-`));
    const cfgDir = path.join(fakeHome, ".config", "ai-shed");
    mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
    const permFile = path.join(cfgDir, "permission-mode");
    const originalBody = `# owner setting preserved from 0.2.6\n${existingMode}\n`;
    writeFileSync(permFile, originalBody, { encoding: "utf8", mode: 0o600 });
    chmodSync(permFile, 0o600);

    const upgradeBroker = new CloudShellAcpBroker({
      env: { PATH: process.env.PATH, HOME: fakeHome, GCLOUD_EXECUTABLE: fakeGcloud },
    });
    const status = await upgradeBroker.checkLocal();
    assert.equal(status.ready, true);
    assert.equal(status.permission.permissionMode, existingMode);
    assert.equal(status.permission.source, "owner-file");
    assert.equal(readFileSync(permFile, "utf8"), originalBody);
    assert.equal(statSync(permFile).mode & 0o777, 0o600);
  }
});

test("mcp server: lists all 7 tools, handles route/plan/readiness/delegate/status/result/cancel over JSON-RPC", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "gcp-mcp-srv-"));
  const fakeGcloud = path.join(dir, "gcloud");
  writeFileSync(fakeGcloud, "#!/bin/sh\necho 'Google Cloud SDK 585.0.0'\n", "utf8");
  chmodSync(fakeGcloud, 0o755);

  const broker = new CloudShellAcpBroker({
    env: { PATH: process.env.PATH, GCLOUD_EXECUTABLE: fakeGcloud, SAARIUS_ACP_PERMISSION_MODE: "approve-reads" },
    buildLaunchArgv: () => [process.execPath, FAKE_PEER],
    spawnImpl: (cmd, args, opts) => spawn(cmd, args, { ...opts, env: { ...opts.env, FAKE_ACP_SCENARIO: "basic" } }),
  });
  const dispatch = createServerHandler({ broker });

  const init = await dispatch({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  assert.equal(init.result.serverInfo.name, "gcp-cloudshell-acp");

  const list = await dispatch({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  assert.equal(list.result.tools.length, TOOLS.length);
  assert.equal(list.result.tools.length, 7);

  const routed = await dispatch({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "gcp_cloudshell_route_gcloud", arguments: { args: ["cloud-shell", "ssh"] } },
  });
  assert.equal(routed.result.isError, false);
  assert.equal(JSON.parse(routed.result.content[0].text).route, "cloudshell-agy-bridge");

  const planned = await dispatch({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "gcp_cloudshell_plan", arguments: { rail: "acp", webHost: SAMPLE_HOST, project: "my-gcp-project" } },
  });
  assert.equal(planned.result.isError, false);
  assert.equal(JSON.parse(planned.result.content[0].text).request_tty, false);

  const badPlan = await dispatch({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "gcp_cloudshell_plan", arguments: { rail: "stream", webHost: SAMPLE_HOST, prompt: "hi", tmux: true, slug: "cloudshell" } },
  });
  assert.equal(badPlan.result.isError, true);
  assert.equal(JSON.parse(badPlan.result.content[0].text).error.code, "RESERVED_HUMAN_TMUX_SESSION");

  const tmuxPlan = await dispatch({
    jsonrpc: "2.0",
    id: 50,
    method: "tools/call",
    params: { name: "gcp_cloudshell_plan", arguments: { rail: "stream", webHost: SAMPLE_HOST, prompt: "hi", tmux: true, slug: "safe-task" } },
  });
  assert.equal(tmuxPlan.result.isError, false);
  const tmuxPlanPayload = JSON.parse(tmuxPlan.result.content[0].text);
  assert.match(tmuxPlanPayload.remote_command, /tmux new-session -d -n ai-shed-agy-safe-task -s ai-shed-agy-safe-task/);
  assert.ok(!tmuxPlanPayload.remote_command.includes(" -A") && !tmuxPlanPayload.remote_command.includes(" -D"), tmuxPlanPayload.remote_command);

  const delegated = await dispatch({
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: { name: "gcp_cloudshell_acp_delegate", arguments: { prompt: "ping", project: "my-gcp-project", waitMs: 5_000 } },
  });
  assert.equal(delegated.result.isError, false);
  const jobId = JSON.parse(delegated.result.content[0].text).jobId;

  const resultResp = await dispatch({
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name: "gcp_cloudshell_acp_result", arguments: { jobId } },
  });
  assert.equal(resultResp.result.isError, false);
  const resultPayload = JSON.parse(resultResp.result.content[0].text);
  assert.equal(resultPayload.status, "completed");
  assert.match(resultPayload.output, /prompt=ping/);
});

test("acp-stdio CLI exits and closes stdout while caller keeps stdin open across child exit, spawn ENOENT, and SIGTERM", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "gcp-stdio-open-stdin-"));
  const acpStdioPath = path.join(__dirname, "..", "acp-stdio.mjs");
  const spawnOpenStdinCase = async ({ gcloudPath, extraEnv = {}, signalOnStderrMarker = null }) => {
    const proc = spawn(
      process.execPath,
      [acpStdioPath, "--project", "my-gcp-project", "--no-authorize"],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          PATH: process.env.PATH,
          GCLOUD_EXECUTABLE: gcloudPath,
          ...extraEnv,
        },
      },
    );
    let out = "";
    let err = "";
    let signaled = false;
    proc.stdout.setEncoding("utf8");
    proc.stderr.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => { out += chunk; });
    proc.stderr.on("data", (chunk) => {
      err += chunk;
      if (signalOnStderrMarker && !signaled && err.includes(signalOnStderrMarker)) {
        signaled = true;
        if (proc.exitCode === null && proc.signalCode === null) {
          proc.kill("SIGTERM");
        }
      }
    });

    try {
      return await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          try {
            proc.kill("SIGKILL");
          } catch {
            // Already gone.
          }
          reject(new Error(`acp-stdio hung with open stdin (out=${out}, err=${err})`));
        }, 5_000);
        // Listen on `close` (after stdout/stderr EOF) without ever calling proc.stdin.end() first.
        proc.once("close", (code, signal) => {
          clearTimeout(timeout);
          resolve({ code, signal, out, err, stdoutEnded: proc.stdout.readableEnded });
        });
        proc.once("error", (spawnErr) => {
          clearTimeout(timeout);
          reject(spawnErr);
        });
      });
    } finally {
      // Deliberately keep proc.stdin open until after `close` fired above.
      try {
        proc.stdin.end();
      } catch {
        // Ignore if already closed.
      }
    }
  };

  try {
    // 1. Remote child exits on its own with non-zero code 7 while parent keeps stdin open.
    const exit7Gcloud = path.join(dir, "gcloud-exit7");
    writeFileSync(exit7Gcloud, "#!/bin/sh\nexit 7\n", "utf8");
    chmodSync(exit7Gcloud, 0o755);
    const exitCase = await spawnOpenStdinCase({ gcloudPath: exit7Gcloud });
    assert.equal(exitCase.code, 7, `expected exit 7, got ${JSON.stringify(exitCase)}`);
    assert.equal(exitCase.stdoutEnded, true);

    // 2. Spawn failure (ENOENT) while parent keeps stdin open.
    const missingGcloud = path.join(dir, "does-not-exist-gcloud");
    const enoentCase = await spawnOpenStdinCase({ gcloudPath: missingGcloud });
    assert.equal(enoentCase.code, 1, `expected exit 1, got ${JSON.stringify(enoentCase)}`);
    assert.equal(enoentCase.stdoutEnded, true);
    assert.match(enoentCase.err, /spawn error:/);

    // 3. SIGTERM to proxy while remote child is sleeping and parent keeps stdin open.
    const sleepGcloud = path.join(dir, "gcloud-sleep");
    writeFileSync(
      sleepGcloud,
      `#!/bin/sh\nprintf 'READY_FOR_SIGTERM\\n' >&2\nexec ${JSON.stringify(process.execPath)} -e "setInterval(() => {}, 1000)"\n`,
      "utf8",
    );
    chmodSync(sleepGcloud, 0o755);
    const termCase = await spawnOpenStdinCase({ gcloudPath: sleepGcloud, signalOnStderrMarker: "READY_FOR_SIGTERM" });
    assert.notEqual(termCase.code, null, `expected numeric exitCode after SIGTERM cleanup, got ${JSON.stringify(termCase)}`);
    assert.equal(termCase.stdoutEnded, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
