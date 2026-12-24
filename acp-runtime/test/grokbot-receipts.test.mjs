import "./isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createGrokbotReceiptAuthenticator } from "../access-auth.mjs";
import {
  createGrokbotReceiptStore,
  GROKBOT_RECEIPT_SCHEMA,
  GROKBOT_RECEIPTS_FILE_ENV,
  GROKBOT_RECEIPTS_PATH,
  MAX_GROKBOT_RECEIPT_BYTES,
  resolveGrokbotReceiptsFile,
  validateGrokbotReceipt,
} from "../shed/grokbot-receipts.mjs";

test("resolveGrokbotReceiptsFile matches ShedTaskRunner stateDir resolution and rejects relative paths", () => {
  assert.equal(GROKBOT_RECEIPTS_PATH, "/grokbot/receipts");
  assert.equal(GROKBOT_RECEIPTS_FILE_ENV, "SAARIUS_ACP_GROKBOT_RECEIPTS_FILE");
  assert.equal(MAX_GROKBOT_RECEIPT_BYTES, 16_384);
  assert.equal(GROKBOT_RECEIPT_SCHEMA, "ai-shed.grokbot-receipt.v1");

  assert.equal(
    resolveGrokbotReceiptsFile({
      SAARIUS_ACP_GROKBOT_RECEIPTS_FILE: "/var/tmp/custom/receipts.jsonl",
      SAARIUS_ACP_SHED_STATE_DIR: "/var/tmp/ignored-state",
      SAARIUS_ACP_REMOTE_REPOS_ROOT: "/var/tmp/ignored-repos",
    }),
    "/var/tmp/custom/receipts.jsonl",
  );
  assert.equal(
    resolveGrokbotReceiptsFile({
      SAARIUS_ACP_SHED_STATE_DIR: "/var/tmp/shed-state",
      SAARIUS_ACP_REMOTE_REPOS_ROOT: "/var/tmp/ignored-repos",
    }),
    "/var/tmp/shed-state/grokbot-receipts.jsonl",
  );
  assert.equal(
    resolveGrokbotReceiptsFile({
      SAARIUS_ACP_REMOTE_REPOS_ROOT: "/var/tmp/repos",
    }),
    "/var/tmp/repos/.ai-shed/grokbot-receipts.jsonl",
  );

  for (const invalidFile of ["relative/receipts.jsonl", "/var/tmp/dir/", "/"]) {
    assert.throws(
      () => resolveGrokbotReceiptsFile({ SAARIUS_ACP_GROKBOT_RECEIPTS_FILE: invalidFile }),
      { code: "GROKBOT_RECEIPTS_FILE_INVALID" },
      invalidFile,
    );
  }
  assert.throws(
    () => resolveGrokbotReceiptsFile({ SAARIUS_ACP_SHED_STATE_DIR: "relative-state" }),
    { code: "SHED_STATE_DIR_INVALID" },
  );
  assert.throws(
    () => resolveGrokbotReceiptsFile({}),
    { code: "REMOTE_REPOS_ROOT_REQUIRED" },
  );
  assert.throws(
    () => resolveGrokbotReceiptsFile({ SAARIUS_ACP_REMOTE_REPOS_ROOT: "relative-repos" }),
    { code: "REMOTE_REPOS_ROOT_REQUIRED" },
  );
});

test("validateGrokbotReceipt enforces strict schema, normalizes fields, and scrubs sensitive substrings", () => {
  const secretToken = `ghp_${"A1b2".repeat(9)}`;
  const valid = validateGrokbotReceipt({
    bot: "grokbot-infra-keeper",
    routine: "infra/heartbeat:v1",
    status: "ok",
    summary: `  Checked fleet health\r\n\tBearer supersecretvalue123 and ${secretToken}  `,
    run_id: "run_2026-11-07T12:00:00Z",
    observed_at: "2026-11-07T12:00:00.123Z",
    host: "grokbot-vm.01",
    target_repo: "example-org/ai-shed",
    pr_number: 82,
    head_sha: "AE7AF684A7F6A8D4E989633B1BECFB314B2FE47A",
    metrics: {
      duration_ms: 412.5,
      checked_hosts: 3,
      degraded: false,
      neg_zero: -0,
      note: `token=${secretToken} token_count=5`,
    },
    untrusted_content: true,
  });

  assert.equal(valid.bot, "grokbot-infra-keeper");
  assert.equal(valid.routine, "infra/heartbeat:v1");
  assert.equal(valid.status, "ok");
  assert.ok(!valid.summary.includes("\r"));
  assert.ok(valid.summary.includes("\n\t"));
  assert.ok(!valid.summary.includes("supersecretvalue123"));
  assert.ok(!valid.summary.includes(secretToken));
  assert.match(valid.summary, /Bearer \[redacted\]/);
  assert.equal(valid.optional.head_sha, "ae7af684a7f6a8d4e989633b1becfb314b2fe47a");
  assert.equal(Object.is(valid.optional.metrics.neg_zero, 0), true);
  assert.ok(!valid.optional.metrics.note.includes(secretToken));
  assert.match(valid.optional.metrics.note, /token_count=5/);
  assert.equal(valid.optional.untrusted_content, true);

  for (const status of ["ok", "warn", "error", "skipped"]) {
    assert.equal(
      validateGrokbotReceipt({ bot: "b", routine: "r", status, summary: "done" }).status,
      status,
    );
  }

  const base = { bot: "grokbot-vm", routine: "daily.check", status: "ok", summary: "ok" };
  const invalidPayloads = [
    null,
    [],
    "string",
    Object.create(null),
    { ...base, extra_field: 1 },
    JSON.parse('{"bot":"a","routine":"b","status":"ok","summary":"s","__proto__":{"polluted":true}}'),
    JSON.parse('{"bot":"a","routine":"b","status":"ok","summary":"s","constructor":{}}'),
    JSON.parse('{"bot":"a","routine":"b","status":"ok","summary":"s","prototype":{}}'),
    { ...base, bot: "UpperCase" },
    { ...base, bot: "-leading-dash" },
    { ...base, bot: "a".repeat(65) },
    { ...base, routine: "/leading-slash" },
    { ...base, routine: "bad space" },
    { ...base, routine: "a".repeat(129) },
    { ...base, status: "running" },
    { ...base, summary: "   \n\t  " },
    { ...base, summary: "x".repeat(2_001) },
    { ...base, summary: "nul\x00byte" },
    { ...base, summary: "bell\x07char" },
    { ...base, summary: "del\x7fchar" },
    { ...base, run_id: null },
    { ...base, run_id: "bad/slash" },
    { ...base, observed_at: "2026-11-07T12:00:00+00:00" },
    { ...base, observed_at: "2026-02-29T12:00:00Z" },
    { ...base, observed_at: "2026-13-01T00:00:00Z" },
    { ...base, observed_at: "not-a-date" },
    { ...base, host: "BAD_HOST" },
    { ...base, target_repo: "no-slash" },
    { ...base, target_repo: "../ai-shed" },
    { ...base, target_repo: "example-org/.." },
    { ...base, target_repo: "example-org/ai-shed/extra" },
    { ...base, pr_number: 0 },
    { ...base, pr_number: 1_000_001 },
    { ...base, pr_number: 1.5 },
    { ...base, pr_number: true },
    { ...base, head_sha: "abc123" },
    { ...base, head_sha: "g".repeat(40) },
    { ...base, metrics: null },
    { ...base, metrics: [] },
    JSON.parse('{"bot":"a","routine":"b","status":"ok","summary":"s","metrics":{"__proto__":1}}'),
    { ...base, metrics: { constructor: 1 } },
    { ...base, metrics: { prototype: 1 } },
    { ...base, metrics: { UpperKey: 1 } },
    { ...base, metrics: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k_${i}`, i])) },
    { ...base, metrics: { bad_num: Number.NaN } },
    { ...base, metrics: { bad_inf: Number.POSITIVE_INFINITY } },
    { ...base, metrics: { nested: {} } },
    { ...base, metrics: { multiline: "line1\nline2" } },
    { ...base, metrics: { tab_in_metric: "a\tb" } },
    { ...base, metrics: { too_long: "x".repeat(257) } },
    { ...base, untrusted_content: "true" },
  ];

  for (const candidate of invalidPayloads) {
    assert.throws(
      () => validateGrokbotReceipt(candidate),
      { code: "GROKBOT_RECEIPT_INVALID" },
      JSON.stringify(candidate),
    );
  }
});

test("createGrokbotReceiptStore enforces 0700/0600 modes, refuses symlinks and hardlinks without leaking paths, and serializes concurrent writes", async () => {
  const sandbox = await realpath(await mkdtemp(path.join(tmpdir(), "grokbot-receipts-")));
  try {
    const filePath = path.join(sandbox, "state", "grokbot-receipts.jsonl");
    let tick = 0;
    const store = createGrokbotReceiptStore({
      filePath,
      now: () => new Date(Date.UTC(2026, 10, 7, 17, 0, tick++)),
    });

    const concurrentCount = 32;
    const results = await Promise.all(
      Array.from({ length: concurrentCount }, (_, index) =>
        store.append(
          {
            bot: "grokbot-infra-keeper",
            routine: "sweep.queue",
            status: index % 2 === 0 ? "ok" : "skipped",
            summary: `Batch ${index} completed cleanly with payload ${"p".repeat(120)}`,
            metrics: { index, empty: index % 2 === 1 },
          },
          { label: "grokbot-infra-keeper" },
        )),
    );
    assert.equal(results.length, concurrentCount);

    const dirStat = await lstat(path.dirname(filePath));
    const fileStat = await lstat(filePath);
    assert.equal(dirStat.mode & 0o777, 0o700);
    assert.equal(fileStat.mode & 0o777, 0o600);

    const lines = (await readFile(filePath, "utf8")).trim().split("\n");
    assert.equal(lines.length, concurrentCount);
    const parsed = lines.map((line) => JSON.parse(line));
    const seenIndices = new Set(parsed.map((item) => item.metrics.index));
    assert.equal(seenIndices.size, concurrentCount);
    for (const item of parsed) {
      assert.equal(item.schema, GROKBOT_RECEIPT_SCHEMA);
      assert.equal(item.caller, "grokbot-infra-keeper");
      assert.match(item.receipt_id, /^[0-9a-f-]{36}$/);
    }

    // Refuses live symlink target, dangling symlink target, symlinked parent dir, and hardlinked file without leaking sandbox paths.
    const realOutside = path.join(sandbox, "outside.jsonl");
    await writeFile(realOutside, "", { mode: 0o600 });

    const liveSymlinkFile = path.join(sandbox, "live-link.jsonl");
    await symlink(realOutside, liveSymlinkFile);

    const danglingSymlinkFile = path.join(sandbox, "dangling-link.jsonl");
    await symlink(path.join(sandbox, "does-not-exist.jsonl"), danglingSymlinkFile);

    const realDir = path.join(sandbox, "real-dir");
    await mkdir(realDir, { mode: 0o700 });
    const existingNestedUnderReal = path.join(realDir, "existing-nested");
    await mkdir(existingNestedUnderReal, { mode: 0o755 });
    // mkdir's mode is masked by the caller's umask (Firebed uses 077).
    // Establish the deliberately non-0700 fixture so the unchanged-mode
    // assertion below still detects an unsafe chmod through the symlink.
    await chmod(existingNestedUnderReal, 0o755);
    assert.equal((await lstat(existingNestedUnderReal)).mode & 0o777, 0o755);
    const symlinkParentDir = path.join(sandbox, "symlink-parent");
    await symlink(realDir, symlinkParentDir);

    const hardlinkSource = path.join(sandbox, "hardlink-src.jsonl");
    const hardlinkTarget = path.join(sandbox, "hardlink-dst.jsonl");
    await writeFile(hardlinkSource, "", { mode: 0o600 });
    await link(hardlinkSource, hardlinkTarget);

    for (const unsafeTarget of [
      liveSymlinkFile,
      danglingSymlinkFile,
      path.join(symlinkParentDir, "grokbot-receipts.jsonl"),
      path.join(symlinkParentDir, "nested", "grokbot-receipts.jsonl"),
      path.join(symlinkParentDir, "existing-nested", "grokbot-receipts.jsonl"),
      hardlinkTarget,
    ]) {
      const unsafeStore = createGrokbotReceiptStore({ filePath: unsafeTarget });
      await assert.rejects(
        unsafeStore.append(
          { bot: "grokbot-vm", routine: "probe", status: "ok", summary: "probe" },
          { label: "grokbot-vm" },
        ),
        (err) => {
          assert.equal(err.code, "GROKBOT_RECEIPTS_PATH_UNSAFE");
          assert.ok(!JSON.stringify({ message: err.message, details: err.details }).includes(sandbox));
          return true;
        },
        unsafeTarget,
      );
    }
    assert.equal(await readFile(realOutside, "utf8"), "", "symlink target must remain untouched");
    assert.equal(
      (await lstat(existingNestedUnderReal)).mode & 0o777,
      0o755,
      "existing directory reached via symlink ancestor must not be chmodded",
    );

    // Deferred-write revalidation: revoking or reassigning a caller before its queued append runs rejects before filesystem I/O.
    const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");
    const tokKeep = "keep-receipt-token-0001";
    const tokRevoke = "revoke-receipt-token-0002";
    const tokScope = "scope-receipt-token-0003";
    const tokRelabel = "relabel-receipt-token-0004";
    const liveEnv = {
      SAARIUS_ACP_TAILNET_CALLERS: `${"9".repeat(64)}=mcp-runner`,
      SAARIUS_ACP_TAILNET_GROKBOT_RECEIPTS: [
        `${sha(tokKeep)}=grokbot-keep`,
        `${sha(tokRevoke)}=grokbot-revoke`,
        `${sha(tokScope)}=grokbot-scope`,
        `${sha(tokRelabel)}=grokbot-relabel`,
      ].join(","),
    };
    const auth = createGrokbotReceiptAuthenticator({ env: liveEnv });
    const callerKeep = await auth({ authorization: `Bearer ${tokKeep}` });
    const callerRevoke = await auth({ authorization: `Bearer ${tokRevoke}` });
    const callerScope = await auth({ authorization: `Bearer ${tokScope}` });
    const callerRelabel = await auth({ authorization: `Bearer ${tokRelabel}` });

    // 1) Revoked before first write touches disk -> parent directory is not even created.
    const untouchedDir = path.join(sandbox, "untouched-state");
    const untouchedStore = createGrokbotReceiptStore({
      env: liveEnv,
      filePath: path.join(untouchedDir, "grokbot-receipts.jsonl"),
    });
    liveEnv.SAARIUS_ACP_TAILNET_GROKBOT_RECEIPTS = `${sha(tokKeep)}=grokbot-keep,${sha(tokScope)}=grokbot-scope,${sha(tokRelabel)}=grokbot-relabel`;
    await assert.rejects(
      untouchedStore.append({ bot: "grokbot-vm", routine: "check", status: "ok", summary: "revoked" }, callerRevoke),
      (err) => err.code === "ACCESS_DENIED" && err.details?.reason === "unknown_caller",
    );
    assert.equal(existsSync(untouchedDir), false, "revoked deferred write must perform zero filesystem I/O");

    // 2) Queued behind an active write: revoke, scope-move, and relabel all reject at the queued append boundary.
    liveEnv.SAARIUS_ACP_TAILNET_GROKBOT_RECEIPTS = [
      `${sha(tokKeep)}=grokbot-keep`,
      `${sha(tokRevoke)}=grokbot-revoke`,
      `${sha(tokScope)}=grokbot-scope`,
      `${sha(tokRelabel)}=grokbot-relabel`,
    ].join(",");
    const queuedFile = path.join(sandbox, "queued-state", "grokbot-receipts.jsonl");
    const queuedStore = createGrokbotReceiptStore({ env: liveEnv, filePath: queuedFile });
    let releaseHead;
    const headGate = new Promise((resolve) => {
      releaseHead = resolve;
    });
    const pKeep = queuedStore.append(
      { bot: "grokbot-vm", routine: "head", status: "ok", summary: "kept" },
      callerKeep,
      {
        authorize: async () => {
          await headGate;
          return auth({ authorization: `Bearer ${tokKeep}` });
        },
      },
    );
    const pRevoke = queuedStore.append(
      { bot: "grokbot-vm", routine: "queued-revoke", status: "ok", summary: "should fail" },
      callerRevoke,
    );
    const pScope = queuedStore.append(
      { bot: "grokbot-vm", routine: "queued-scope", status: "ok", summary: "should fail" },
      callerScope,
    );
    const pRelabel = queuedStore.append(
      { bot: "grokbot-vm", routine: "queued-relabel", status: "ok", summary: "should fail" },
      callerRelabel,
    );

    liveEnv.SAARIUS_ACP_TAILNET_CALLERS = `${"9".repeat(64)}=mcp-runner,${sha(tokScope)}=promoted-mcp`;
    liveEnv.SAARIUS_ACP_TAILNET_GROKBOT_RECEIPTS = `${sha(tokKeep)}=grokbot-keep,${sha(tokRelabel)}=different-label`;
    releaseHead();

    const keptRecord = await pKeep;
    assert.equal(keptRecord.caller, "grokbot-keep");
    await assert.rejects(pRevoke, (err) => err.code === "ACCESS_DENIED" && err.details?.reason === "unknown_caller");
    await assert.rejects(pScope, (err) => err.code === "ACCESS_DENIED" && err.details?.reason === "wrong_scope");
    await assert.rejects(pRelabel, (err) => err.code === "ACCESS_DENIED" && err.details?.reason === "reassigned_caller");
    const queuedPersisted = (await readFile(queuedFile, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(queuedPersisted.length, 1);
    assert.equal(queuedPersisted[0].caller, "grokbot-keep");
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});
