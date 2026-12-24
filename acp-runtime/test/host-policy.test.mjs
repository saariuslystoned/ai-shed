import "./isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { access, mkdtemp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { applyOwnerPermissionDefault, ownerConfigDir } from "../owner-config.mjs";
import {
  ADMISSION_STATE_BOUND,
  ADMISSION_STATE_RELEASED,
  ADMISSION_STATE_STARTING,
  ADMISSION_STATE_STARTED,
  ADMISSION_STATE_UNSTARTED,
  BREAK_GLASS_PERMISSION_MODE,
  BINDER_ENV,
  CONVERSATION_BIND_SCHEMA,
  DEFAULT_MAX_WORKERS_PER_CONVERSATION,
  HostPolicyError,
  LIVE_NON_INTERACTIVE_PERMISSIONS,
  LIVE_PERMISSION_MODE,
  MAX_WORKERS_PER_CONVERSATION_CEILING,
  MAX_WORKERS_PER_CONVERSATION_ENV,
  WORKSPACE_SCOPED_MULTI_ACTIVE_JOB_ID,
  canRebindConversation,
  canonicalizeWorkspacePath,
  canonicalizeWorkspacePathSync,
  claimConversationBind,
  classifyConversationAdmission,
  conversationBindPath,
  decideConversationRebind,
  describeLivePermissionMode,
  isReadinessRed,
  listConversationBindings,
  livePermissionDecision,
  loadConversationBind,
  refuseUnlessReady,
  resolveBinderId,
  resolveHostConversationId,
  resolveLivePermissionMode,
  resolveMaxWorkersPerConversation,
  sameWorkspacePath,
} from "../host-policy.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

test("bridges import the shared policy modules instead of carrying copies", async () => {
  for (const bridge of ["antigravity-acp", "cursor-acp", "grok-acp", "muse-acp"]) {
    for (const file of ["host-policy.mjs", "access-auth.mjs", "repo-allowlist.mjs"]) {
      await assert.rejects(access(path.join(here, "../..", bridge, file)), { code: "ENOENT" }, `${bridge}/${file}`);
    }
  }
});

test("live permission default is approve-reads + fail; approve-all is break-glass only", () => {
  assert.deepEqual(resolveLivePermissionMode({}), {
    permissionMode: LIVE_PERMISSION_MODE,
    nonInteractivePermissions: LIVE_NON_INTERACTIVE_PERMISSIONS,
    breakGlass: false,
  });
  assert.equal(resolveLivePermissionMode({}).permissionMode, "approve-reads");
  const glass = resolveLivePermissionMode({ SAARIUS_ACP_PERMISSION_MODE: BREAK_GLASS_PERMISSION_MODE });
  assert.equal(glass.permissionMode, "approve-all");
  assert.equal(glass.breakGlass, true);
  assert.throws(
    () => resolveLivePermissionMode({ SAARIUS_ACP_PERMISSION_MODE: "allow_once" }),
    (error) => error instanceof HostPolicyError && error.code === "INVALID_PERMISSION_MODE",
  );
});

test("readiness permission description reports the resolved mode and warns on approve-reads", () => {
  const everyday = describeLivePermissionMode({});
  assert.equal(everyday.permissionMode, "approve-reads");
  assert.equal(everyday.breakGlass, false);
  assert.equal(everyday.source, "default");
  const explicit = describeLivePermissionMode({ SAARIUS_ACP_PERMISSION_MODE: "approve-reads" });
  assert.equal(explicit.permissionMode, "approve-reads");
  assert.equal(explicit.breakGlass, false);
  assert.equal(explicit.source, "SAARIUS_ACP_PERMISSION_MODE");
  assert.match(explicit.warning, /PERMISSION_PROMPT_UNAVAILABLE/);
  assert.match(everyday.warning, /PERMISSION_PROMPT_UNAVAILABLE/);
  assert.match(everyday.warning, /SAARIUS_ACP_PERMISSION_MODE=approve-all/);
  const glass = describeLivePermissionMode({ SAARIUS_ACP_PERMISSION_MODE: BREAK_GLASS_PERMISSION_MODE });
  assert.equal(glass.permissionMode, "approve-all");
  assert.equal(glass.breakGlass, true);
  assert.equal(glass.source, "SAARIUS_ACP_PERMISSION_MODE");
  assert.equal(glass.warning, undefined);
  assert.equal(glass.error, undefined);
  const invalid = describeLivePermissionMode({ SAARIUS_ACP_PERMISSION_MODE: "allow_once" });
  assert.equal(invalid.permissionMode, null);
  assert.equal(invalid.error.code, "INVALID_PERMISSION_MODE");
  assert.equal(invalid.source, "SAARIUS_ACP_PERMISSION_MODE");
});

test("readiness names the machine owner's file as the source of an owner default (perm-001)", () => {
  const owner = describeLivePermissionMode({ SAARIUS_ACP_PERMISSION_MODE: "approve-all", SAARIUS_ACP_PERMISSION_SOURCE: "owner-file" });
  assert.equal(owner.permissionMode, "approve-all");
  assert.equal(owner.breakGlass, true);
  assert.equal(owner.source, "owner-file");
  const invalid = describeLivePermissionMode({ SAARIUS_ACP_PERMISSION_MODE: "yes", SAARIUS_ACP_PERMISSION_SOURCE: "owner-file" });
  assert.equal(invalid.permissionMode, null);
  assert.equal(invalid.error.code, "INVALID_PERMISSION_MODE");
  assert.equal(invalid.source, "owner-file");
  // A stray source marker without a mode is still the built-in default.
  assert.equal(describeLivePermissionMode({ SAARIUS_ACP_PERMISSION_SOURCE: "owner-file" }).source, "default");
  assert.match(describeLivePermissionMode({}).warning, /~\/\.config\/ai-shed\/permission-mode/);
});

test("the owner config dir follows SAARIUS_ACP_CONFIG_DIR, then XDG_CONFIG_HOME, then HOME", () => {
  assert.equal(ownerConfigDir({ SAARIUS_ACP_CONFIG_DIR: "/etc/shed", XDG_CONFIG_HOME: "/x", HOME: "/h" }), "/etc/shed");
  assert.equal(ownerConfigDir({ XDG_CONFIG_HOME: "/x", HOME: "/h" }), "/x/ai-shed");
  assert.equal(ownerConfigDir({ HOME: "/h" }), "/h/.config/ai-shed");
  // A harness that drops HOME still finds the account's home.
  assert.equal(ownerConfigDir({}, { homedir: () => "/account" }), "/account/.config/ai-shed");
  assert.equal(ownerConfigDir({}, { homedir: () => "" }), null);
  assert.equal(applyOwnerPermissionDefault({ PATH: "/bin" }, { homedir: () => "/account", readFile: () => "approve-all\n" }).SAARIUS_ACP_PERMISSION_MODE, "approve-all");
  // With no config dir at all nothing is read and the env is returned as is.
  const env = { PATH: "/bin" };
  assert.equal(applyOwnerPermissionDefault(env, { homedir: () => "", readFile: () => { throw new Error("must not read"); } }), env);
  const fromFile = applyOwnerPermissionDefault({ HOME: "/h" }, { readFile: () => "approve-all\n" });
  assert.equal(fromFile.SAARIUS_ACP_PERMISSION_MODE, "approve-all");
  assert.equal(fromFile.SAARIUS_ACP_PERMISSION_SOURCE, "owner-file");
  const explicit = { HOME: "/h", SAARIUS_ACP_PERMISSION_MODE: "approve-reads" };
  assert.equal(applyOwnerPermissionDefault(explicit, { readFile: () => "approve-all\n" }), explicit);
});

test("live permission decision never grants one-path allow_once", () => {
  assert.deepEqual(
    livePermissionDecision({ raw: { toolCall: { toolCallId: "fs_write_file" } } }),
    { defer: true, reason: "approve_reads_fail" },
  );
  assert.deepEqual(
    livePermissionDecision(
      { raw: { toolCall: { toolCallId: "interaction_1" } } },
      { isInteractionQuestion: (request) => request.raw.toolCall.toolCallId.startsWith("interaction_") },
    ),
    { outcome: "cancel", reason: "interaction_question" },
  );
});

test("readiness red refuses instead of advising", () => {
  assert.equal(isReadinessRed({ ready: true }), false);
  assert.equal(isReadinessRed({ ready: false, error: { code: "RUNTIME_MISSING" } }), true);
  assert.throws(
    () => refuseUnlessReady({ ready: false, error: { code: "AUTH_FALLBACK_FORBIDDEN", message: "blocked" } }),
    (error) => error instanceof HostPolicyError && error.code === "AUTH_FALLBACK_FORBIDDEN",
  );
});

test("conversation bind is owner-gated and does not lock cwd", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "saarius-host-policy-"));
  const bindingsRoot = path.join(root, "bindings");
  await mkdir(bindingsRoot, { recursive: true });
  assert.throws(
    () => resolveHostConversationId(undefined, {}, null),
    (error) => error instanceof HostPolicyError && error.code === "HOST_CONVERSATION_REQUIRED",
  );
  assert.equal(resolveBinderId(undefined, { USER: "maintainer" }), "maintainer");
  const first = await claimConversationBind(bindingsRoot, {
    hostConversationId: "conv-parent",
    binderId: "owner-a",
    jobId: "11111111-1111-4111-8111-111111111111",
    workspace: "/tmp/one",
  });
  assert.equal(first.binderId, "owner-a");
  assert.equal(canRebindConversation(first, "owner-b").ok, false);
  await assert.rejects(
    () => claimConversationBind(bindingsRoot, {
      hostConversationId: "conv-parent",
      binderId: "owner-b",
      jobId: "22222222-2222-4222-8222-222222222222",
      workspace: "/tmp/one",
    }),
    (error) => error instanceof HostPolicyError && error.code === "CONVERSATION_REBIND_FORBIDDEN",
  );
  const rebound = await claimConversationBind(bindingsRoot, {
    hostConversationId: "conv-parent",
    binderId: "owner-a",
    jobId: "33333333-3333-4333-8333-333333333333",
    workspace: "/tmp/two",
  });
  assert.equal(rebound.jobId, "33333333-3333-4333-8333-333333333333");
  assert.equal(rebound.workspace, "/tmp/two");
  const other = await claimConversationBind(bindingsRoot, {
    hostConversationId: "conv-other",
    binderId: "owner-b",
    jobId: "44444444-4444-4444-8444-444444444444",
    workspace: "/tmp/two",
  });
  assert.equal(other.hostConversationId, "conv-other");
  assert.equal(other.workspace, "/tmp/two");
});

test("configured host conversation identity cannot be overridden by a request label", () => {
  assert.equal(resolveHostConversationId("conv-explicit", {}, null), "conv-explicit");
  assert.equal(resolveHostConversationId(undefined, {}, "conv-default"), "conv-default");
  assert.equal(
    resolveHostConversationId("conv-host", { SAARIUS_ACP_HOST_CONVERSATION_ID: "conv-host" }, null),
    "conv-host",
  );
  assert.throws(
    () => resolveHostConversationId("conv-foreign", { SAARIUS_ACP_HOST_CONVERSATION_ID: "conv-host" }, null),
    (error) => error instanceof HostPolicyError && error.code === "HOST_CONVERSATION_NOT_HOST_CONTROLLED",
  );
  assert.throws(
    () => resolveHostConversationId("conv-foreign", {}, "conv-host"),
    (error) => error instanceof HostPolicyError && error.code === "HOST_CONVERSATION_NOT_HOST_CONTROLLED",
  );
});

test("binder labels cannot override host authority and unsafe rebinds fail closed", async () => {
  assert.throws(
    () => resolveBinderId("system", { [BINDER_ENV]: "host-owner" }),
    (error) => error instanceof HostPolicyError && error.code === "BINDER_ID_NOT_HOST_CONTROLLED",
  );
  assert.equal(canRebindConversation({ binderId: "system" }, "other-owner").ok, false);

  const root = await mkdtemp(path.join(os.tmpdir(), "saarius-host-policy-rebind-"));
  const bindingsRoot = path.join(root, "bindings");
  await mkdir(bindingsRoot, { recursive: true });
  await claimConversationBind(bindingsRoot, {
    hostConversationId: "conv-active",
    binderId: "host-owner",
    jobId: "55555555-5555-4555-8555-555555555555",
    workspace: "/tmp/one",
  });
  await assert.rejects(
    () => claimConversationBind(bindingsRoot, {
      hostConversationId: "conv-active",
      binderId: "host-owner",
      jobId: "66666666-6666-4666-8666-666666666666",
      workspace: "/tmp/one",
    }, { inspectExisting: async () => ({ ok: false, reason: "active" }) }),
    (error) => error instanceof HostPolicyError && error.code === "CONVERSATION_REBIND_UNSAFE",
  );
  // A distinct workspace under the same conversation admits while /tmp/one stays active.
  const parallel = await claimConversationBind(bindingsRoot, {
    hostConversationId: "conv-active",
    binderId: "host-owner",
    jobId: "66666666-6666-4666-8666-666666666666",
    workspace: "/tmp/two",
  }, { inspectExisting: async () => ({ ok: false, reason: "active" }) });
  assert.equal(parallel.workspace, "/tmp/two");
  assert.deepEqual(parallel.concurrency, { active: 2, max: DEFAULT_MAX_WORKERS_PER_CONVERSATION });
});

test("conversation claims serialize across concurrent callers", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "saarius-host-policy-race-"));
  const bindingsRoot = path.join(root, "bindings");
  await mkdir(bindingsRoot, { recursive: true });
  const record = (jobId) => ({
    hostConversationId: "conv-race",
    binderId: "host-owner",
    jobId,
    workspace: "/tmp/race",
  });
  const first = claimConversationBind(bindingsRoot, record("77777777-7777-4777-8777-777777777777"), {
    atomicWrite: async (target, serialized) => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      await writeFile(target, serialized);
    },
  });
  const second = claimConversationBind(bindingsRoot, record("88888888-8888-4888-8888-888888888888"));
  const settled = await Promise.allSettled([first, second]);
  assert.equal(settled.filter((item) => item.status === "fulfilled").length, 1);
  assert.equal(
    settled.filter((item) => item.status === "rejected")[0].reason.code,
    "CONVERSATION_BIND_BUSY",
  );
});

test("conversation claim recovers only a lock owned by a provably dead process", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "saarius-host-policy-crash-recovery-"));
  const bindingsRoot = path.join(root, "bindings");
  await mkdir(bindingsRoot, { recursive: true });
  const hostConversationId = "conv-crash-recovery";
  const target = conversationBindPath(bindingsRoot, hostConversationId);
  const lockPath = `${target}.lock`;
  const deadOwner = { brokerId: "dead-owner", pid: 424242, startTime: "old-start" };
  await mkdir(lockPath, { mode: 0o700 });
  await writeFile(path.join(lockPath, "owner.json"), `${JSON.stringify(deadOwner)}\n`);

  const recovered = await claimConversationBind(bindingsRoot, {
    hostConversationId,
    binderId: "owner-a",
    jobId: "99999999-9999-4999-8999-999999999999",
    workspace: "/tmp/recovered",
  }, {
    owner: { brokerId: "new-owner", pid: 424243, startTime: "new-start" },
    inspectOwner: async (owner) => owner.brokerId === deadOwner.brokerId
      ? { status: "missing" }
      : { status: "alive", startTime: owner.startTime },
  });
  assert.equal(recovered.jobId, "99999999-9999-4999-8999-999999999999");

  await mkdir(lockPath, { mode: 0o700 });
  const liveOwner = { brokerId: "live-owner", pid: 424244, startTime: "live-start" };
  await writeFile(path.join(lockPath, "owner.json"), `${JSON.stringify(liveOwner)}\n`);
  await assert.rejects(
    () => claimConversationBind(bindingsRoot, {
      hostConversationId,
      binderId: "owner-a",
      jobId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      workspace: "/tmp/live-lock",
    }, {
      owner: { brokerId: "new-owner", pid: 424243, startTime: "new-start" },
      inspectOwner: async () => ({ status: "alive", startTime: liveOwner.startTime }),
    }),
    (error) => error instanceof HostPolicyError && error.code === "CONVERSATION_BIND_BUSY",
  );
});

test("overlapping stale-lock reclaimers serialize before deleting the canonical lock", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "saarius-host-policy-reclaim-race-"));
  const bindingsRoot = path.join(root, "bindings");
  await mkdir(bindingsRoot, { recursive: true });
  const hostConversationId = "conv-reclaim-race";
  const target = conversationBindPath(bindingsRoot, hostConversationId);
  const lockPath = `${target}.lock`;
  const deadOwner = { brokerId: "dead-owner", pid: 525252, startTime: "old-start" };
  await mkdir(lockPath, { mode: 0o700 });
  await writeFile(path.join(lockPath, "owner.json"), `${JSON.stringify(deadOwner)}\n`);

  let releaseFirstProbe;
  let firstProbeEntered;
  const firstProbe = new Promise((resolve) => { firstProbeEntered = resolve; });
  const release = new Promise((resolve) => { releaseFirstProbe = resolve; });
  let firstDeadProbe = true;
  const inspectOwner = async (owner) => {
    if (owner.brokerId === deadOwner.brokerId && firstDeadProbe) {
      firstDeadProbe = false;
      firstProbeEntered();
      await release;
    }
    return owner.brokerId === deadOwner.brokerId
      ? { status: "missing" }
      : { status: "alive", startTime: owner.startTime };
  };
  const claim = (binderId, brokerId, jobId) => claimConversationBind(bindingsRoot, {
    hostConversationId,
    binderId,
    jobId,
    workspace: "/tmp/reclaim-race",
  }, {
    owner: { brokerId, pid: brokerId === "new-a" ? 525253 : 525254, startTime: brokerId },
    inspectOwner,
  });

  const first = claim("owner-a", "new-a", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
  await firstProbe;
  const second = claim("owner-b", "new-b", "cccccccc-cccc-4ccc-8ccc-cccccccccccc");
  const settledPromise = Promise.allSettled([first, second]);
  await new Promise((resolve) => setTimeout(resolve, 10));
  releaseFirstProbe();
  const settled = await settledPromise;
  assert.equal(settled.filter((item) => item.status === "fulfilled").length, 1);
  assert.equal(
    settled.filter((item) => item.status === "rejected")[0].reason.code,
    "CONVERSATION_BIND_RECOVERY_REQUIRED",
  );
});

test("an existing reclaim fence is preserved and requires owner recovery", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "saarius-host-policy-reclaim-fence-"));
  const bindingsRoot = path.join(root, "bindings");
  await mkdir(bindingsRoot, { recursive: true });
  const hostConversationId = "conv-reclaim-fence";
  const target = conversationBindPath(bindingsRoot, hostConversationId);
  const lockPath = `${target}.lock`;
  const reclaimPath = `${lockPath}.reclaim`;
  const deadOwner = { brokerId: "dead-owner", pid: 626262, startTime: "old-start" };
  await mkdir(lockPath, { mode: 0o700 });
  await writeFile(path.join(lockPath, "owner.json"), `${JSON.stringify(deadOwner)}\n`);
  await mkdir(reclaimPath, { mode: 0o700 });
  await writeFile(path.join(reclaimPath, "owner.json"), `${JSON.stringify(deadOwner)}\n`);

  await assert.rejects(
    () => claimConversationBind(bindingsRoot, {
      hostConversationId,
      binderId: "owner-a",
      jobId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      workspace: "/tmp/reclaim-fence",
    }, {
      owner: { brokerId: "new-owner", pid: 626263, startTime: "new-start" },
      inspectOwner: async () => ({ status: "missing" }),
    }),
    (error) => error instanceof HostPolicyError && error.code === "CONVERSATION_BIND_RECOVERY_REQUIRED",
  );
  await assert.rejects(
    () => mkdir(reclaimPath),
    (error) => error?.code === "EEXIST",
  );
});

test("conversation admission classification keeps unstarted, released, and started distinct", () => {
  assert.deepEqual(classifyConversationAdmission(null), { kind: "unreadable" });
  assert.deepEqual(
    classifyConversationAdmission({
      jobId: "11111111-1111-4111-8111-111111111111",
      admission: { state: ADMISSION_STATE_UNSTARTED },
    }),
    { kind: "unstarted" },
  );
  assert.deepEqual(
    classifyConversationAdmission({
      jobId: "11111111-1111-4111-8111-111111111111",
      admission: { state: ADMISSION_STATE_BOUND },
    }),
    { kind: "unstarted" },
  );
  assert.deepEqual(
    classifyConversationAdmission({
      jobId: "11111111-1111-4111-8111-111111111111",
      admission: { state: ADMISSION_STATE_RELEASED },
    }),
    { kind: "released" },
  );
  assert.deepEqual(
    classifyConversationAdmission({
      jobId: "11111111-1111-4111-8111-111111111111",
      admission: { state: ADMISSION_STATE_STARTED },
      handle: { sessionKey: "worker" },
    }),
    { kind: "started" },
  );
  assert.deepEqual(
    classifyConversationAdmission({
      jobId: "11111111-1111-4111-8111-111111111111",
      admission: { state: ADMISSION_STATE_STARTING },
    }),
    { kind: "started" },
  );
  assert.deepEqual(
    classifyConversationAdmission({
      jobId: "11111111-1111-4111-8111-111111111111",
      status: "completed",
    }),
    { kind: "legacy_terminal" },
  );
});

test("rebind stays fail-closed for live, unobservable, or started workers", () => {
  assert.deepEqual(
    decideConversationRebind({ classification: { kind: "unreadable" } }),
    { ok: false, reason: "previous_job_unreadable" },
  );
  assert.deepEqual(
    decideConversationRebind({
      classification: { kind: "unstarted" },
      ownerState: "live",
    }),
    { ok: false, reason: "previous_admission_in_progress" },
  );
  assert.deepEqual(
    decideConversationRebind({
      classification: { kind: "unstarted" },
      ownerState: "unknown",
    }),
    { ok: false, reason: "previous_admission_owner_unobservable" },
  );
  assert.deepEqual(
    decideConversationRebind({
      classification: { kind: "started" },
      ownerState: "dead",
      jobTerminal: false,
    }),
    { ok: false, reason: "previous_job_nonterminal" },
  );
  assert.deepEqual(
    decideConversationRebind({
      classification: { kind: "started" },
      isActive: true,
      ownerState: "dead",
      jobTerminal: true,
      cleanupComplete: true,
    }),
    { ok: false, reason: "previous_job_active" },
  );
});

test("confirmed unstarted or released admissions can rebind without guessing", () => {
  assert.deepEqual(
    decideConversationRebind({
      classification: { kind: "released" },
      ownerState: "live",
    }),
    { ok: true, reason: "previous_admission_released" },
  );
  assert.deepEqual(
    decideConversationRebind({
      classification: { kind: "unstarted" },
      ownerState: "dead",
    }),
    { ok: true, reason: "previous_admission_unstarted_owner_gone" },
  );
  assert.deepEqual(
    decideConversationRebind({
      classification: { kind: "unstarted" },
      ownerState: "reused",
    }),
    { ok: true, reason: "previous_admission_unstarted_owner_gone" },
  );
  assert.deepEqual(
    decideConversationRebind({
      classification: { kind: "started" },
      jobTerminal: true,
      cleanupComplete: true,
    }),
    { ok: true, reason: "previous_job_terminal_cleanup_complete" },
  );
});

test("permission capability reports distinguish supported, effective, and invalid modes", async () => {
  const { describeLivePermissionMode: describe } = await import("../host-policy.mjs");
  for (const [mode, expected] of [
    [undefined, { read: true, write: false, exec: false }],
    ["approve-reads", { read: true, write: false, exec: false }],
    ["approve-all", { read: true, write: true, exec: true }],
    ["invented", { read: false, write: false, exec: false }],
  ]) {
    const report = describe(mode ? { SAARIUS_ACP_PERMISSION_MODE: mode } : {});
    assert.deepEqual(report.supportedModes, ["approve-reads", "approve-all"]);
    assert.deepEqual(report.toolApproval, expected);
    assert.deepEqual(report.configuration, {
      environmentVariable: "SAARIUS_ACP_PERMISSION_MODE",
      scope: "server-process",
      perJobOverride: false,
      restartRequired: true,
    });
  }
});

test("resolveMaxWorkersPerConversation defaults to 4 and fails closed on invalid values", () => {
  assert.equal(resolveMaxWorkersPerConversation({}), DEFAULT_MAX_WORKERS_PER_CONVERSATION);
  assert.equal(resolveMaxWorkersPerConversation({ [MAX_WORKERS_PER_CONVERSATION_ENV]: "1" }), 1);
  assert.equal(resolveMaxWorkersPerConversation({ [MAX_WORKERS_PER_CONVERSATION_ENV]: "8" }), 8);
  assert.equal(
    resolveMaxWorkersPerConversation({ [MAX_WORKERS_PER_CONVERSATION_ENV]: String(MAX_WORKERS_PER_CONVERSATION_CEILING) }),
    MAX_WORKERS_PER_CONVERSATION_CEILING,
  );
  assert.equal(resolveMaxWorkersPerConversation({}, 3), 3);
  for (const invalid of ["0", "-1", "17", "abc", "2.5", "04", "+2"]) {
    assert.throws(
      () => resolveMaxWorkersPerConversation({ [MAX_WORKERS_PER_CONVERSATION_ENV]: invalid }),
      (error) => error instanceof HostPolicyError && error.code === "INVALID_CONVERSATION_CONCURRENCY_LIMIT",
      `expected rejection for env=${invalid}`,
    );
  }
  for (const invalid of [0, -2, MAX_WORKERS_PER_CONVERSATION_CEILING + 1, 1.5, Number.NaN, "4"]) {
    assert.throws(
      () => resolveMaxWorkersPerConversation({}, invalid),
      (error) => error instanceof HostPolicyError && error.code === "INVALID_CONVERSATION_CONCURRENCY_LIMIT",
      `expected rejection for explicit=${String(invalid)}`,
    );
  }
});

test("workspace canonicalization collapses symlinks, trailing slashes, and dot segments", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "saarius-host-policy-canon-"));
  const realDir = path.join(root, "real-wt");
  await mkdir(realDir);
  const linkDir = path.join(root, "link-wt");
  await symlink(realDir, linkDir);

  const canonReal = await canonicalizeWorkspacePath(realDir);
  const canonSlash = await canonicalizeWorkspacePath(`${realDir}/`);
  const canonDots = await canonicalizeWorkspacePath(path.join(realDir, ".", "sub", ".."));
  const canonLink = await canonicalizeWorkspacePath(linkDir);
  const canonLinkSlash = await canonicalizeWorkspacePath(`${linkDir}/`);
  assert.equal(canonSlash, canonReal);
  assert.equal(canonDots, canonReal);
  assert.equal(canonLink, canonReal);
  assert.equal(canonLinkSlash, canonReal);
  assert.equal(canonicalizeWorkspacePathSync(linkDir), canonReal);
  assert.equal(sameWorkspacePath(realDir, linkDir), true);

  // Non-existent children under a symlinked parent still collapse identically.
  assert.equal(
    await canonicalizeWorkspacePath(path.join(linkDir, "future", "leaf")),
    await canonicalizeWorkspacePath(path.join(realDir, "future", "leaf")),
  );

  // Significant trailing/leading whitespace in real directory names must be preserved
  // so direct path and symlink target produce identical canonical identities.
  const spaceDir = path.join(root, "worktree ");
  await mkdir(spaceDir);
  const spaceLink = path.join(root, "worktree-link");
  await symlink(spaceDir, spaceLink);
  assert.equal(await canonicalizeWorkspacePath(spaceDir), await canonicalizeWorkspacePath(spaceLink));
  assert.equal(canonicalizeWorkspacePathSync(spaceDir), canonicalizeWorkspacePathSync(spaceLink));
  assert.equal(sameWorkspacePath(spaceDir, spaceLink), true);

  for (const invalid of ["", "relative/path", "  ", null, "/tmp/bad\u0000path"]) {
    await assert.rejects(
      () => canonicalizeWorkspacePath(invalid),
      (error) => error instanceof HostPolicyError && error.code === "INVALID_WORKSPACE",
    );
  }
});

test("same-worktree aliases fence strictly while distinct worktrees admit concurrently up to cap", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "saarius-host-policy-fanout-"));
  const bindingsRoot = path.join(root, "bindings");
  await mkdir(bindingsRoot, { recursive: true });
  const wsA = path.join(root, "wt-a");
  const wsB = path.join(root, "wt-b");
  const wsC = path.join(root, "wt-c");
  const wsALink = path.join(root, "wt-a-link");
  await Promise.all([mkdir(wsA), mkdir(wsB), mkdir(wsC)]);
  await symlink(wsA, wsALink);

  const activeJobs = new Set();
  const inspectExisting = async (existing) => (
    activeJobs.has(existing.jobId)
      ? { ok: false, reason: "previous_job_active" }
      : { ok: true, reason: "previous_job_terminal_cleanup_complete" }
  );

  const jobA = "11111111-1111-4111-8111-111111111111";
  const jobB = "22222222-2222-4222-8222-222222222222";
  const jobC = "33333333-3333-4333-8333-333333333333";
  const jobAlias = "44444444-4444-4444-8444-444444444444";

  const bindA = await claimConversationBind(bindingsRoot, {
    hostConversationId: "conv-fanout",
    binderId: "owner-a",
    jobId: jobA,
    workspace: wsA,
  }, { inspectExisting, env: { [MAX_WORKERS_PER_CONVERSATION_ENV]: "2" } });
  activeJobs.add(jobA);
  assert.deepEqual(bindA.concurrency, { active: 1, max: 2 });

  // Symlink and trailing-slash aliases of wsA collide with jobA and stay strictly fenced.
  for (const alias of [wsALink, `${wsA}/`, `${wsALink}/`]) {
    await assert.rejects(
      () => claimConversationBind(bindingsRoot, {
        hostConversationId: "conv-fanout",
        binderId: "owner-a",
        jobId: jobAlias,
        workspace: alias,
      }, { inspectExisting, env: { [MAX_WORKERS_PER_CONVERSATION_ENV]: "2" } }),
      (error) => error instanceof HostPolicyError &&
        error.code === "CONVERSATION_REBIND_UNSAFE" &&
        error.details?.jobId === jobA,
    );
  }

  // Foreign binder on a different workspace of the same conversation is still refused.
  await assert.rejects(
    () => claimConversationBind(bindingsRoot, {
      hostConversationId: "conv-fanout",
      binderId: "owner-foreign",
      jobId: jobB,
      workspace: wsB,
    }, { inspectExisting, env: { [MAX_WORKERS_PER_CONVERSATION_ENV]: "2" } }),
    (error) => error instanceof HostPolicyError && error.code === "CONVERSATION_REBIND_FORBIDDEN",
  );

  // Distinct workspace wsB admits concurrently under the same conversation.
  const bindB = await claimConversationBind(bindingsRoot, {
    hostConversationId: "conv-fanout",
    binderId: "owner-a",
    jobId: jobB,
    workspace: wsB,
  }, { inspectExisting, env: { [MAX_WORKERS_PER_CONVERSATION_ENV]: "2" } });
  activeJobs.add(jobB);
  assert.notEqual(bindB.bindingKey, bindA.bindingKey);
  assert.deepEqual(bindB.concurrency, { active: 2, max: 2 });

  const bindABytes = await readFile(conversationBindPath(bindingsRoot, "conv-fanout", wsA), "utf8");
  const bindBBytes = await readFile(conversationBindPath(bindingsRoot, "conv-fanout", wsB), "utf8");

  // 3rd concurrent workspace hits cap=2 cleanly without touching existing bindings.
  await assert.rejects(
    () => claimConversationBind(bindingsRoot, {
      hostConversationId: "conv-fanout",
      binderId: "owner-a",
      jobId: jobC,
      workspace: wsC,
    }, { inspectExisting, env: { [MAX_WORKERS_PER_CONVERSATION_ENV]: "2" } }),
    (error) => error instanceof HostPolicyError &&
      error.code === "CONVERSATION_CONCURRENCY_LIMIT" &&
      error.details?.activeCount === 2 &&
      error.details?.maxWorkers === 2 &&
      error.details?.activeBindings?.length === 2,
  );
  assert.equal(await readFile(conversationBindPath(bindingsRoot, "conv-fanout", wsA), "utf8"), bindABytes);
  assert.equal(await readFile(conversationBindPath(bindingsRoot, "conv-fanout", wsB), "utf8"), bindBBytes);
  assert.equal(await loadConversationBind(bindingsRoot, "conv-fanout", wsC), null);

  // Once wsA finishes and cleans up, wsC admits cleanly while wsB remains active.
  activeJobs.delete(jobA);
  const bindC = await claimConversationBind(bindingsRoot, {
    hostConversationId: "conv-fanout",
    binderId: "owner-a",
    jobId: jobC,
    workspace: wsC,
  }, { inspectExisting, env: { [MAX_WORKERS_PER_CONVERSATION_ENV]: "2" } });
  activeJobs.add(jobC);
  assert.deepEqual(bindC.concurrency, { active: 2, max: 2 });
  assert.equal((await listConversationBindings(bindingsRoot, "conv-fanout")).length, 3);
});

test("legacy single-key binding fences same workspace, counts toward cap, and migrates cleanly", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "saarius-host-policy-legacy-"));
  const bindingsRoot = path.join(root, "bindings");
  await mkdir(bindingsRoot, { recursive: true });
  const wsA = path.join(root, "wt-a");
  const wsB = path.join(root, "wt-b");
  const wsALink = path.join(root, "wt-a-link");
  await Promise.all([mkdir(wsA), mkdir(wsB)]);
  await symlink(wsA, wsALink);

  const legacyJobId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const legacyPath = conversationBindPath(bindingsRoot, "conv-legacy");
  const legacyRecord = {
    schema: CONVERSATION_BIND_SCHEMA,
    hostConversationId: "conv-legacy",
    binderId: "owner-a",
    jobId: legacyJobId,
    workspace: wsA,
    boundAt: "2026-01-01T00:00:00.000Z",
    recoveries: [{ schema: "saarius.acp.recovery.v1", jobId: legacyJobId }],
  };
  await writeFile(legacyPath, `${JSON.stringify(legacyRecord, null, 2)}\n`);

  let legacyActive = true;
  const inspectExisting = async (existing) => (
    existing.jobId === legacyJobId && legacyActive
      ? { ok: false, reason: "previous_job_active" }
      : { ok: true, reason: "previous_job_terminal_cleanup_complete" }
  );

  // Legacy binding is visible via loadConversationBind for wsA and its symlink alias, not wsB.
  assert.equal((await loadConversationBind(bindingsRoot, "conv-legacy", wsALink))?.jobId, legacyJobId);
  assert.equal(await loadConversationBind(bindingsRoot, "conv-legacy", wsB), null);

  // Same workspace via symlink alias stays fenced by the legacy binding.
  await assert.rejects(
    () => claimConversationBind(bindingsRoot, {
      hostConversationId: "conv-legacy",
      binderId: "owner-a",
      jobId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      workspace: wsALink,
    }, { inspectExisting, env: { [MAX_WORKERS_PER_CONVERSATION_ENV]: "2" } }),
    (error) => error instanceof HostPolicyError &&
      error.code === "CONVERSATION_REBIND_UNSAFE" &&
      error.details?.jobId === legacyJobId &&
      error.details?.legacy === true,
  );

  // Legacy active binding counts toward concurrency cap=1 when admitting wsB.
  await assert.rejects(
    () => claimConversationBind(bindingsRoot, {
      hostConversationId: "conv-legacy",
      binderId: "owner-a",
      jobId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      workspace: wsB,
    }, { inspectExisting, env: { [MAX_WORKERS_PER_CONVERSATION_ENV]: "1" } }),
    (error) => error instanceof HostPolicyError &&
      error.code === "CONVERSATION_CONCURRENCY_LIMIT" &&
      error.details?.activeCount === 1 &&
      error.details?.activeBindings?.[0]?.legacy === true,
  );

  // With cap=2, wsB admits concurrently; legacy wsA is migrated to its scoped file
  // and <conversationHash>.json becomes a backwards-readable multi-active fence
  // so concurrent pre-upgrade legacy readers stay blocked for both ownership and concurrency.
  const bindB = await claimConversationBind(bindingsRoot, {
    hostConversationId: "conv-legacy",
    binderId: "owner-a",
    jobId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    workspace: wsB,
  }, { inspectExisting, env: { [MAX_WORKERS_PER_CONVERSATION_ENV]: "2" } });
  assert.deepEqual(bindB.concurrency, { active: 2, max: 2 });
  const multiFence = JSON.parse(await readFile(legacyPath, "utf8"));
  assert.equal(multiFence.workspaceScopedFence, true);
  assert.equal(multiFence.binderId, "owner-a");
  assert.equal(multiFence.jobId, WORKSPACE_SCOPED_MULTI_ACTIVE_JOB_ID);
  assert.equal(multiFence.activeWorkspaces.length, 2);
  assert.equal((await loadConversationBind(bindingsRoot, "conv-legacy", wsA))?.jobId, legacyJobId);

  // Once the legacy job finishes cleanup, rebinding wsA replaces the migrated record
  // preserving replacedJobId and recoveries, while keeping <conversationHash>.json fenced.
  legacyActive = false;
  const migratedA = await claimConversationBind(bindingsRoot, {
    hostConversationId: "conv-legacy",
    binderId: "owner-a",
    jobId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    workspace: wsA,
  }, { inspectExisting, env: { [MAX_WORKERS_PER_CONVERSATION_ENV]: "2" } });
  assert.equal(migratedA.replacedJobId, legacyJobId);
  assert.equal(migratedA.recoveries.length, 1);
  const singleFence = JSON.parse(await readFile(legacyPath, "utf8"));
  assert.equal(singleFence.workspaceScopedFence, true);
  assert.equal(singleFence.binderId, "owner-a");
  assert.equal(singleFence.jobId, migratedA.jobId);
  assert.equal((await loadConversationBind(bindingsRoot, "conv-legacy", wsA))?.jobId, migratedA.jobId);
});

test("direct path with trailing whitespace collides with symlink pointing to it", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "saarius-host-policy-ws-space-"));
  const bindingsRoot = path.join(root, "bindings");
  await mkdir(bindingsRoot, { recursive: true });
  const spaceDir = path.join(root, "worktree ");
  const spaceLink = path.join(root, "worktree-link");
  await mkdir(spaceDir);
  await symlink(spaceDir, spaceLink);

  const jobA = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const jobB = "ffffffff-ffff-4fff-8fff-ffffffffffff";
  const first = await claimConversationBind(bindingsRoot, {
    hostConversationId: "conv-space",
    binderId: "owner-a",
    jobId: jobA,
    workspace: spaceDir,
  }, { inspectExisting: async () => ({ ok: false, reason: "previous_job_active" }) });
  assert.equal(first.workspace, spaceDir);
  await assert.rejects(
    () => claimConversationBind(bindingsRoot, {
      hostConversationId: "conv-space",
      binderId: "owner-a",
      jobId: jobB,
      workspace: spaceLink,
    }, { inspectExisting: async () => ({ ok: false, reason: "previous_job_active" }) }),
    (error) => error instanceof HostPolicyError &&
      error.code === "CONVERSATION_REBIND_UNSAFE" &&
      error.details?.jobId === jobA,
  );
});

test("rolling upgrade preserves newer active legacy job when an older completed scoped file exists", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "saarius-host-policy-rolling-"));
  const bindingsRoot = path.join(root, "bindings");
  await mkdir(bindingsRoot, { recursive: true });
  const wsA = path.join(root, "wt-a");
  const wsB = path.join(root, "wt-b");
  const wsC = path.join(root, "wt-c");
  await Promise.all([mkdir(wsA), mkdir(wsB), mkdir(wsC)]);

  const jobA = "11111111-1111-4111-8111-111111111111";
  const jobB = "22222222-2222-4222-8222-222222222222";
  const jobC = "33333333-3333-4333-8333-333333333333";
  const jobD = "44444444-4444-4444-8444-444444444444";

  const activeJobs = new Set();
  const inspectExisting = async (existing) => (
    activeJobs.has(existing.jobId)
      ? { ok: false, reason: "previous_job_active" }
      : { ok: true, reason: "previous_job_terminal_cleanup_complete" }
  );

  // 1. New runtime runs jobA in wsA, then jobA completes & cleans up.
  await claimConversationBind(bindingsRoot, {
    hostConversationId: "conv-rolling",
    binderId: "owner-a",
    jobId: jobA,
    workspace: wsA,
  }, { inspectExisting, env: { [MAX_WORKERS_PER_CONVERSATION_ENV]: "2" } });

  // 2. Pre-upgrade legacy broker replaces the completed single-job fence with active jobB in wsA.
  const legacyPath = conversationBindPath(bindingsRoot, "conv-rolling");
  await writeFile(legacyPath, `${JSON.stringify({
    schema: CONVERSATION_BIND_SCHEMA,
    hostConversationId: "conv-rolling",
    binderId: "owner-a",
    jobId: jobB,
    workspace: wsA,
    boundAt: "2026-01-02T00:00:00.000Z",
  }, null, 2)}\n`);
  activeJobs.add(jobB);

  // 3. New runtime admits jobC in wsB -> MUST preserve active jobB in wsA's scoped file!
  const bindC = await claimConversationBind(bindingsRoot, {
    hostConversationId: "conv-rolling",
    binderId: "owner-a",
    jobId: jobC,
    workspace: wsB,
  }, { inspectExisting, env: { [MAX_WORKERS_PER_CONVERSATION_ENV]: "2" } });
  activeJobs.add(jobC);
  assert.deepEqual(bindC.concurrency, { active: 2, max: 2 });

  const preservedA = await loadConversationBind(bindingsRoot, "conv-rolling", wsA);
  assert.equal(preservedA?.jobId, jobB);
  assert.equal(preservedA?.replacedJobId, jobA);

  // 4. Another attempt into wsA stays fenced by jobB, and wsC hits cap=2!
  await assert.rejects(
    () => claimConversationBind(bindingsRoot, {
      hostConversationId: "conv-rolling",
      binderId: "owner-a",
      jobId: jobD,
      workspace: wsA,
    }, { inspectExisting, env: { [MAX_WORKERS_PER_CONVERSATION_ENV]: "2" } }),
    (error) => error instanceof HostPolicyError &&
      error.code === "CONVERSATION_REBIND_UNSAFE" &&
      error.details?.jobId === jobB,
  );
  await assert.rejects(
    () => claimConversationBind(bindingsRoot, {
      hostConversationId: "conv-rolling",
      binderId: "owner-a",
      jobId: jobD,
      workspace: wsC,
    }, { inspectExisting, env: { [MAX_WORKERS_PER_CONVERSATION_ENV]: "2" } }),
    (error) => error instanceof HostPolicyError &&
      error.code === "CONVERSATION_CONCURRENCY_LIMIT" &&
      error.details?.activeCount === 2,
  );
});

test("conflicting active scoped and legacy bindings for the same workspace fail closed", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "saarius-host-policy-conflict-"));
  const bindingsRoot = path.join(root, "bindings");
  await mkdir(bindingsRoot, { recursive: true });
  const wsA = path.join(root, "wt-a");
  const wsB = path.join(root, "wt-b");
  await Promise.all([mkdir(wsA), mkdir(wsB)]);

  const jobA = "11111111-1111-4111-8111-111111111111";
  const jobB = "22222222-2222-4222-8222-222222222222";
  const jobC = "33333333-3333-4333-8333-333333333333";

  await claimConversationBind(bindingsRoot, {
    hostConversationId: "conv-conflict",
    binderId: "owner-a",
    jobId: jobA,
    workspace: wsA,
  });
  await writeFile(conversationBindPath(bindingsRoot, "conv-conflict"), `${JSON.stringify({
    schema: CONVERSATION_BIND_SCHEMA,
    hostConversationId: "conv-conflict",
    binderId: "owner-a",
    jobId: jobB,
    workspace: wsA,
    boundAt: "2026-01-02T00:00:00.000Z",
  }, null, 2)}\n`);

  await assert.rejects(
    () => claimConversationBind(bindingsRoot, {
      hostConversationId: "conv-conflict",
      binderId: "owner-a",
      jobId: jobC,
      workspace: wsB,
    }, { inspectExisting: async () => ({ ok: false, reason: "previous_job_active" }) }),
    (error) => error instanceof HostPolicyError &&
      error.code === "CONVERSATION_REBIND_UNSAFE" &&
      error.details?.reason === "conflicting_active_legacy_and_scoped_bindings",
  );
  // Neither wsB nor wsA was overwritten on failure.
  assert.equal(await loadConversationBind(bindingsRoot, "conv-conflict", wsB), null);
  assert.equal((await loadConversationBind(bindingsRoot, "conv-conflict", wsA))?.jobId, jobA);
});

test("interrupted migration duplicate copies recover cleanly while conflicting duplicates reject", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "saarius-host-policy-dup-rec-"));
  const bindingsRoot = path.join(root, "bindings");
  await mkdir(bindingsRoot, { recursive: true });
  const wsA = path.join(root, "wt-a");
  const wsB = path.join(root, "wt-b");
  await Promise.all([mkdir(wsA), mkdir(wsB)]);

  const jobId = "55555555-5555-4555-8555-555555555555";
  const legacyPath = conversationBindPath(bindingsRoot, "conv-dup");
  const scopedPath = conversationBindPath(bindingsRoot, "conv-dup", wsA);
  const legacyRecord = {
    schema: CONVERSATION_BIND_SCHEMA,
    hostConversationId: "conv-dup",
    binderId: "old-binder",
    jobId,
    workspace: wsA,
    boundAt: "2026-01-01T00:00:00.000Z",
  };
  await writeFile(legacyPath, `${JSON.stringify(legacyRecord, null, 2)}\n`);
  await writeFile(scopedPath, `${JSON.stringify({
    ...legacyRecord,
    canonicalWorkspace: await canonicalizeWorkspacePath(wsA),
    bindingKey: path.basename(scopedPath, ".json"),
  }, null, 2)}\n`);

  // Recovery without workspace reconciles matching migration copies cleanly.
  const recovered = await claimConversationBind(bindingsRoot, {
    hostConversationId: "conv-dup",
    binderId: "new-binder",
    jobId,
  }, {
    recoverExisting: async (existing) => {
      assert.equal(existing?.jobId, jobId);
      return { ...existing, binderId: "new-binder" };
    },
  });
  assert.equal(recovered.binderId, "new-binder");
  assert.equal(JSON.parse(await readFile(scopedPath, "utf8")).binderId, "new-binder");
  const reconciledFence = JSON.parse(await readFile(legacyPath, "utf8"));
  assert.equal(reconciledFence.workspaceScopedFence, true);
  assert.equal(reconciledFence.binderId, "new-binder");
  assert.equal(reconciledFence.jobId, jobId);

  // Genuinely conflicting duplicates (different workspaces referencing same jobId) still reject.
  const conflictLegacy = conversationBindPath(bindingsRoot, "conv-bad-dup");
  const conflictScoped = conversationBindPath(bindingsRoot, "conv-bad-dup", wsA);
  await writeFile(conflictLegacy, `${JSON.stringify({ ...legacyRecord, hostConversationId: "conv-bad-dup", workspace: wsB }, null, 2)}\n`);
  await writeFile(conflictScoped, `${JSON.stringify({ ...legacyRecord, hostConversationId: "conv-bad-dup", workspace: wsA }, null, 2)}\n`);
  await assert.rejects(
    () => claimConversationBind(bindingsRoot, {
      hostConversationId: "conv-bad-dup",
      binderId: "new-binder",
      jobId,
    }, { recoverExisting: async () => null }),
    (error) => error instanceof HostPolicyError && error.code === "CONVERSATION_BIND_INVALID",
  );
});

test("interrupted duplicate-migration recovery stays restartable across both write boundaries", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "saarius-host-policy-dup-crash-"));
  const bindingsRoot = path.join(root, "bindings");
  await mkdir(bindingsRoot, { recursive: true });
  const wsA = path.join(root, "wt-a");
  await mkdir(wsA);
  const canonicalA = await canonicalizeWorkspacePath(wsA);

  // Case 1: crash after step 1 (legacy converted to fence with old binder) and before step 2 (scoped update).
  const job1 = "66666666-6666-4666-8666-666666666666";
  const legacy1 = conversationBindPath(bindingsRoot, "conv-crash-1");
  const scoped1 = conversationBindPath(bindingsRoot, "conv-crash-1", wsA);
  const record1 = {
    schema: CONVERSATION_BIND_SCHEMA,
    hostConversationId: "conv-crash-1",
    binderId: "old-binder",
    jobId: job1,
    workspace: wsA,
    boundAt: "2026-01-01T00:00:00.000Z",
  };
  await writeFile(legacy1, `${JSON.stringify(record1, null, 2)}\n`);
  await writeFile(scoped1, `${JSON.stringify({ ...record1, canonicalWorkspace: canonicalA, bindingKey: path.basename(scoped1, ".json") }, null, 2)}\n`);

  let writes1 = 0;
  await assert.rejects(
    () => claimConversationBind(bindingsRoot, {
      hostConversationId: "conv-crash-1",
      binderId: "new-binder",
      jobId: job1,
    }, {
      atomicWrite: async (filePath, text) => {
        writes1 += 1;
        if (writes1 === 2) throw new Error("simulated crash before scoped publish");
        await writeFile(filePath, text, "utf8");
      },
      recoverExisting: async (existing) => {
        assert.equal(existing?.binderId, "old-binder");
        return { ...existing, binderId: "new-binder" };
      },
    }),
    /simulated crash before scoped publish/,
  );

  // After crash: legacy is a fence carrying old-binder, scoped still carries old-binder.
  const midFence1 = JSON.parse(await readFile(legacy1, "utf8"));
  const midScoped1 = JSON.parse(await readFile(scoped1, "utf8"));
  assert.equal(midFence1.workspaceScopedFence, true);
  assert.equal(midFence1.binderId, "old-binder");
  assert.equal(midScoped1.binderId, "old-binder");

  // Retry with the original expected old-binder succeeds and updates both scoped and fence!
  const retry1 = await claimConversationBind(bindingsRoot, {
    hostConversationId: "conv-crash-1",
    binderId: "new-binder",
    jobId: job1,
  }, {
    recoverExisting: async (existing) => {
      assert.equal(existing?.binderId, "old-binder");
      return { ...existing, binderId: "new-binder" };
    },
  });
  assert.equal(retry1.binderId, "new-binder");
  assert.equal(JSON.parse(await readFile(scoped1, "utf8")).binderId, "new-binder");
  const finalFence1 = JSON.parse(await readFile(legacy1, "utf8"));
  assert.equal(finalFence1.workspaceScopedFence, true);
  assert.equal(finalFence1.binderId, "new-binder");

  // Case 2: crash after step 2 (scoped updated to new-binder) and before step 3 (fence binderId sync).
  const job2 = "77777777-7777-4777-8777-777777777777";
  const legacy2 = conversationBindPath(bindingsRoot, "conv-crash-2");
  const scoped2 = conversationBindPath(bindingsRoot, "conv-crash-2", wsA);
  const record2 = { ...record1, hostConversationId: "conv-crash-2", jobId: job2 };
  await writeFile(legacy2, `${JSON.stringify(record2, null, 2)}\n`);
  await writeFile(scoped2, `${JSON.stringify({ ...record2, canonicalWorkspace: canonicalA, bindingKey: path.basename(scoped2, ".json") }, null, 2)}\n`);

  let writes2 = 0;
  await assert.rejects(
    () => claimConversationBind(bindingsRoot, {
      hostConversationId: "conv-crash-2",
      binderId: "new-binder",
      jobId: job2,
    }, {
      atomicWrite: async (filePath, text) => {
        writes2 += 1;
        if (writes2 === 3) throw new Error("simulated crash before fence binder sync");
        await writeFile(filePath, text, "utf8");
      },
      recoverExisting: async (existing) => ({ ...existing, binderId: "new-binder" }),
    }),
    /simulated crash before fence binder sync/,
  );

  // Scoped already migrated to new-binder; fence still holds stale old-binder.
  assert.equal(JSON.parse(await readFile(scoped2, "utf8")).binderId, "new-binder");
  assert.equal(JSON.parse(await readFile(legacy2, "utf8")).binderId, "old-binder");

  // Dry-run (healFence: false) MUST NOT mutate disk.
  await claimConversationBind(bindingsRoot, {
    hostConversationId: "conv-crash-2",
    binderId: "new-binder",
    jobId: job2,
  }, { healFence: false, recoverExisting: async () => null });
  assert.equal(JSON.parse(await readFile(legacy2, "utf8")).binderId, "old-binder");

  // Apply retry (healFence: true) heals the stale fence binderId cleanly.
  await claimConversationBind(bindingsRoot, {
    hostConversationId: "conv-crash-2",
    binderId: "new-binder",
    jobId: job2,
  }, { healFence: true, recoverExisting: async () => null });
  assert.equal(JSON.parse(await readFile(legacy2, "utf8")).binderId, "new-binder");
});

test("expectedJobId fails closed when a newer non-fence legacy job supersedes a retained scoped binding", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "saarius-host-policy-legacy-exp-"));
  const bindingsRoot = path.join(root, "bindings");
  await mkdir(bindingsRoot, { recursive: true });
  const wsA = path.join(root, "wt-a");
  await mkdir(wsA);

  const jobA = "11111111-1111-4111-8111-111111111111";
  const jobB = "22222222-2222-4222-8222-222222222222";
  const jobC = "33333333-3333-4333-8333-333333333333";

  // 1. New runtime binds jobA in wsA, then jobA completes & cleans up.
  await claimConversationBind(bindingsRoot, {
    hostConversationId: "conv-legacy-exp",
    binderId: "owner-a",
    jobId: jobA,
    workspace: wsA,
  });

  // 2. Pre-upgrade legacy broker runs completed jobB in wsA, overwriting <conv>.json.
  await writeFile(conversationBindPath(bindingsRoot, "conv-legacy-exp"), `${JSON.stringify({
    schema: CONVERSATION_BIND_SCHEMA,
    hostConversationId: "conv-legacy-exp",
    binderId: "owner-a",
    jobId: jobB,
    workspace: wsA,
    boundAt: "2026-01-02T00:00:00.000Z",
  }, null, 2)}\n`);

  // 3. Fallback expecting jobA MUST fail closed with CONVERSATION_BIND_CHANGED!
  await assert.rejects(
    () => claimConversationBind(bindingsRoot, {
      hostConversationId: "conv-legacy-exp",
      binderId: "owner-a",
      jobId: jobC,
      workspace: wsA,
      expectedJobId: jobA,
    }, { inspectExisting: async () => ({ ok: true, reason: "previous_job_terminal_cleanup_complete" }) }),
    (error) => error instanceof HostPolicyError && error.code === "CONVERSATION_BIND_CHANGED",
  );

  // 4. Normal rebind without expectedJobId records replacedJobId = jobB (the newer authoritative job).
  const next = await claimConversationBind(bindingsRoot, {
    hostConversationId: "conv-legacy-exp",
    binderId: "owner-a",
    jobId: jobC,
    workspace: wsA,
  }, { inspectExisting: async () => ({ ok: true, reason: "previous_job_terminal_cleanup_complete" }) });
  assert.equal(next.replacedJobId, jobB);
});
