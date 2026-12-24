import "./isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  OWNER_PRUNE_INTERVAL_MS,
  OWNER_PRUNE_SLOT_PREFIX,
  OWNER_RETENTION_MS,
  collectReferencedOwnerIds,
  pruneOwnerRecords,
  pruneOwnerRecordsIfDue,
  writeOwnerRecord,
} from "../owner-records.mjs";

const NOW = Date.parse("2026-11-08T20:00:00.000Z");
const OLD = new Date(NOW - OWNER_RETENTION_MS - 60_000);
const START = "ps-utc-v1:2026-10-01T00:00:00.000Z";
const OTHER_START = "ps-utc-v1:2026-11-08T19:00:00.000Z";

async function stateRoot(t) {
  const root = await mkdtemp(path.join(tmpdir(), "acp-owner-records-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const dir of ["owners", "jobs", "bindings"]) await mkdir(path.join(root, dir));
  return { root, owners: path.join(root, "owners"), jobs: path.join(root, "jobs"), bindings: path.join(root, "bindings") };
}

async function put(dir, name, contents, mtime = OLD) {
  const file = path.join(dir, name);
  await writeFile(file, typeof contents === "string" ? contents : `${JSON.stringify(contents)}\n`);
  await utimes(file, mtime, mtime);
  return file;
}

const lease = (brokerId, pid, extra = {}) => ({ schema: "saarius.cursor-acp.owner.v1", brokerId, pid, startTime: START, heartbeatAt: "x", released: false, ...extra });
const esrch = () => Object.assign(new Error("no such process"), { code: "ESRCH" });

// pid 100: gone. 200: alive, same start. 300: alive, reused (other start).
// 400: alive, unobservable. Anything else alive and unobservable.
function processTable(calls = []) {
  return {
    exists(pid) {
      if (pid === 100) throw esrch();
      return true;
    },
    async inspectProcess(pid) {
      calls.push(pid);
      if (pid === 200) return { status: "alive", startTime: START };
      if (pid === 300) return { status: "alive", startTime: OTHER_START };
      return { status: "unknown" };
    },
  };
}

test("writeOwnerRecord replaces the record whole and leaves no temporary file", async (t) => {
  const { owners } = await stateRoot(t);
  const file = path.join(owners, "broker-a.json");
  await writeOwnerRecord(file, '{"first":true}\n');
  await writeOwnerRecord(file, '{"second":true}\n');
  assert.equal(await readFile(file, "utf8"), '{"second":true}\n');
  assert.deepEqual(await readdir(owners), ["broker-a.json"]);
});

test("a failed writeOwnerRecord removes its temporary file and keeps the old record", async (t) => {
  const { owners } = await stateRoot(t);
  const blocked = path.join(owners, "broker-b.json");
  // A non-empty directory where the record goes: the rename fails.
  await mkdir(path.join(blocked, "occupied"), { recursive: true });
  await assert.rejects(writeOwnerRecord(blocked, '{"never":true}\n'));
  assert.deepEqual(await readdir(owners), ["broker-b.json"]);
  await assert.rejects(writeOwnerRecord(path.join(owners, "missing-dir", "c.json"), "{}\n"), { code: "ENOENT" });
  assert.deepEqual(await readdir(owners), ["broker-b.json"]);
});

test("prune removes released, dead, reused, unreadable and stale temporary records past retention and keeps the rest", async (t) => {
  const { owners, jobs, bindings } = await stateRoot(t);
  const self = randomUUID();
  const byJob = randomUUID();
  const byBinding = randomUUID();
  const byLock = randomUUID();
  const byRecovery = randomUUID();
  await put(owners, `${self}.json`, lease(self, 100));
  await put(owners, `${byJob}.json`, lease(byJob, 100));
  await put(owners, `${byBinding}.json`, lease(byBinding, 100, { released: true }));
  await put(owners, `${byLock}.json`, "{not json");
  await put(owners, `${byRecovery}.json`, lease(byRecovery, 100));
  await put(jobs, `${randomUUID()}.json`, { jobId: "j", status: "completed", owner: { brokerId: byJob, pid: 100, startTime: START },
    cleanup: { recovery: { recoveredBy: { brokerId: byRecovery, pid: 1, startTime: START } } } });
  await put(bindings, "bind.json", { binderId: byBinding, jobId: "j" });
  const lockDir = path.join(jobs, `${randomUUID()}.json.lock.${randomUUID()}`);
  await mkdir(lockDir);
  await put(lockDir, "owner.json", { brokerId: byLock, pid: 5, startTime: START });
  await put(jobs, "torn.json", "{\"owner\":");

  const removed = {
    released: await put(owners, "released.json", lease("released", 200, { released: true })),
    dead: await put(owners, "dead.json", lease("dead", 100)),
    reused: await put(owners, "reused.json", lease("reused", 300)),
    unreadable: await put(owners, "torn.json", ""),
    incomplete: await put(owners, "incomplete.json", { brokerId: "incomplete", released: false }),
    temporary: await put(owners, `dead.json.4242.${randomUUID()}.tmp`, '{"brokerId":"de'),
  };
  const kept = {
    live: await put(owners, "live.json", lease("live", 200)),
    unknown: await put(owners, "unknown.json", lease("unknown", 400)),
    recentDead: await put(owners, "recent-dead.json", lease("recent-dead", 100), new Date(NOW - 60_000)),
    recentTemporary: await put(owners, `live.json.4242.${randomUUID()}.tmp`, "{", new Date(NOW - 60_000)),
    other: await put(owners, "notes.txt", "operator notes"),
    claim: await put(owners, `${OWNER_PRUNE_SLOT_PREFIX}123`, "x"),
  };
  await mkdir(path.join(owners, "a-directory.json"));

  const calls = [];
  const summary = await pruneOwnerRecords({ ownersRoot: owners, referenceRoots: [jobs, bindings], selfBrokerId: self,
    nowMs: NOW, ...processTable(calls) });

  const left = new Set(await readdir(owners));
  for (const [why, file] of Object.entries(removed)) assert.ok(!left.has(path.basename(file)), `${why} should be removed`);
  for (const [why, file] of Object.entries(kept)) assert.ok(left.has(path.basename(file)), `${why} should stay`);
  for (const id of [self, byJob, byBinding, byLock, byRecovery]) assert.ok(left.has(`${id}.json`), `${id} should stay`);
  assert.ok(left.has("a-directory.json"));
  assert.deepEqual(summary.reasons, { released: 1, dead: 1, reused: 1, unreadable: 2, temporary: 1 });
  assert.equal(summary.removed, 6);
  assert.deepEqual(summary.kept, { self: 1, referenced: 4, recent: 2, live: 1, unknown: 1, other: 2, changed: 0 });
  assert.equal(summary.stopped, null);
  // Only alive pids cost a probe; a released record needs none.
  assert.deepEqual(calls.sort(), [200, 300, 400]);
});

test("a dry run reports the same removals and removes nothing", async (t) => {
  const { owners, jobs } = await stateRoot(t);
  await put(owners, "dead.json", lease("dead", 100));
  await put(owners, "released.json", lease("released", 100, { released: true }));
  const before = (await readdir(owners)).sort();
  const summary = await pruneOwnerRecords({ ownersRoot: owners, referenceRoots: [jobs], nowMs: NOW, dryRun: true, ...processTable() });
  assert.equal(summary.removed, 2);
  assert.equal(summary.dryRun, true);
  assert.ok(summary.removedBytes > 0);
  assert.deepEqual((await readdir(owners)).sort(), before);
});

test("removals and probes are capped per prune", async (t) => {
  const { owners } = await stateRoot(t);
  for (let index = 0; index < 5; index += 1) await put(owners, `dead-${index}.json`, lease(`dead-${index}`, 100));
  const capped = await pruneOwnerRecords({ ownersRoot: owners, nowMs: NOW, maxRemovals: 3, ...processTable() });
  assert.equal(capped.removed, 3);
  assert.equal(capped.stopped, "max_removals");
  assert.equal((await readdir(owners)).length, 2);

  for (let index = 0; index < 4; index += 1) await put(owners, `reused-${index}.json`, lease(`reused-${index}`, 300));
  const calls = [];
  const probed = await pruneOwnerRecords({ ownersRoot: owners, nowMs: NOW, maxProbes: 2, ...processTable(calls) });
  assert.equal(calls.length, 2);
  assert.equal(probed.probes, 2);
  assert.equal(probed.reasons.reused, 2);
  assert.equal(probed.kept.unknown, 2);
});

test("an unreadable reference root stops the prune before anything is removed", async (t) => {
  const { root, owners } = await stateRoot(t);
  await put(owners, "dead.json", lease("dead", 100));
  const notADirectory = await put(root, "jobs-file", "x");
  const summary = await pruneOwnerRecords({ ownersRoot: owners, referenceRoots: [notADirectory], nowMs: NOW, ...processTable() });
  assert.equal(summary.stopped, "references_unreadable");
  assert.equal(summary.removed, 0);
  assert.deepEqual(await readdir(owners), ["dead.json"]);
  // A missing reference root names nothing and does not stop the prune.
  assert.deepEqual(await collectReferencedOwnerIds([path.join(root, "absent")]), new Set());
});

test("pruneOwnerRecordsIfDue prunes once per interval slot, drops spent claims, and never recreates a removed owners directory", async (t) => {
  const { root, owners } = await stateRoot(t);
  await put(owners, "dead.json", lease("dead", 100));
  const now = Date.now();
  const slot = Math.floor(now / OWNER_PRUNE_INTERVAL_MS);
  const first = await pruneOwnerRecordsIfDue({ ownersRoot: owners, nowMs: now, ...processTable() });
  assert.equal(first.removed, 1);
  assert.equal(first.slot, slot);
  await put(owners, "dead-again.json", lease("dead-again", 100));
  assert.deepEqual(await pruneOwnerRecordsIfDue({ ownersRoot: owners, nowMs: now, ...processTable() }), { skipped: "claimed", slot });
  assert.ok((await readdir(owners)).includes("dead-again.json"));
  const later = await pruneOwnerRecordsIfDue({ ownersRoot: owners, nowMs: now + 2 * OWNER_PRUNE_INTERVAL_MS, ...processTable() });
  assert.equal(later.removed, 1);
  assert.equal(later.staleClaimsRemoved, 1);
  assert.deepEqual((await readdir(owners)).filter((name) => name.startsWith(OWNER_PRUNE_SLOT_PREFIX)), [`${OWNER_PRUNE_SLOT_PREFIX}${slot + 2}`]);

  await rm(owners, { recursive: true, force: true });
  assert.equal((await pruneOwnerRecordsIfDue({ ownersRoot: owners, ...processTable() })).skipped, "claim_unwritable");
  assert.deepEqual(await readdir(root), ["bindings", "jobs"]);
});

test("a prune that overlaps the hour boundary keeps the next slot's claim, so that slot still prunes once", async (t) => {
  const { owners } = await stateRoot(t);
  const slot = 1_000_000;
  const inSlot = (n) => n * OWNER_PRUNE_INTERVAL_MS + 1_000;
  await put(owners, "dead-a.json", lease("dead-a", 100));
  await put(owners, `${OWNER_PRUNE_SLOT_PREFIX}${slot - 1}`, "{}");
  // Another broker claimed slot N+1 while this slot-N prune is still running.
  await put(owners, `${OWNER_PRUNE_SLOT_PREFIX}${slot + 1}`, "{}");
  await put(owners, `${OWNER_PRUNE_SLOT_PREFIX}not-a-number`, "{}");
  const late = await pruneOwnerRecordsIfDue({ ownersRoot: owners, nowMs: inSlot(slot), ...processTable() });
  assert.equal(late.slot, slot);
  assert.equal(late.removed, 1);
  assert.equal(late.staleClaimsRemoved, 1);
  assert.deepEqual((await readdir(owners)).filter((name) => name.startsWith(OWNER_PRUNE_SLOT_PREFIX)).sort(),
    [`${OWNER_PRUNE_SLOT_PREFIX}${slot}`, `${OWNER_PRUNE_SLOT_PREFIX}${slot + 1}`, `${OWNER_PRUNE_SLOT_PREFIX}not-a-number`].sort());
  // A third broker in slot N+1 finds it already claimed.
  await put(owners, "dead-b.json", lease("dead-b", 100));
  assert.deepEqual(await pruneOwnerRecordsIfDue({ ownersRoot: owners, nowMs: inSlot(slot + 1), ...processTable() }),
    { skipped: "claimed", slot: slot + 1 });
  assert.ok((await readdir(owners)).includes("dead-b.json"));
  // Overlapping callers on both sides of the boundary: one prune per slot.
  await put(owners, "dead-c.json", lease("dead-c", 100));
  const results = await Promise.all([slot + 2, slot + 3, slot + 2, slot + 3, slot + 2, slot + 3]
    .map((n) => pruneOwnerRecordsIfDue({ ownersRoot: owners, nowMs: inSlot(n), ...processTable() })));
  assert.deepEqual(results.filter((result) => !result.skipped).map((result) => result.slot).sort(), [slot + 2, slot + 3]);
  assert.equal(results.filter((result) => result.skipped === "claimed").length, 4);
  assert.ok((await readdir(owners)).includes(`${OWNER_PRUNE_SLOT_PREFIX}${slot + 3}`));
});

test("simultaneous callers in one process get exactly one prune per slot", async (t) => {
  const { owners } = await stateRoot(t);
  for (let index = 0; index < 4; index += 1) await put(owners, `dead-${index}.json`, lease(`dead-${index}`, 100));
  const results = await Promise.all(Array.from({ length: 8 }, () => pruneOwnerRecordsIfDue({ ownersRoot: owners, ...processTable() })));
  const ran = results.filter((result) => !result.skipped);
  assert.equal(ran.length, 1, JSON.stringify(results));
  assert.equal(ran[0].removed, 4);
  assert.deepEqual(results.filter((result) => result.skipped).map((result) => result.skipped), Array(7).fill("claimed"));
});

test("simultaneous broker processes get exactly one prune per slot", async (t) => {
  const { owners } = await stateRoot(t);
  for (let index = 0; index < 6; index += 1) await put(owners, `released-${index}.json`, lease(`released-${index}`, 100, { released: true }));
  const moduleUrl = new URL("../owner-records.mjs", import.meta.url).href;
  // Each child waits for the same start instant, then claims; released records need no process probe.
  const startAt = Date.now() + 1_500;
  const script = `const m = await import(${JSON.stringify(moduleUrl)});
while (Date.now() < ${startAt}) {}
console.log(JSON.stringify(await m.pruneOwnerRecordsIfDue({ ownersRoot: ${JSON.stringify(owners)} })));`;
  const children = Array.from({ length: 4 }, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.once("error", reject);
    child.once("close", (code) => (code === 0 ? resolve(JSON.parse(out.trim())) : reject(new Error(err))));
  }));
  const results = await Promise.all(children);
  const ran = results.filter((result) => !result.skipped);
  assert.equal(ran.length, 1, JSON.stringify(results));
  assert.equal(ran[0].removed, 6);
  assert.equal(results.filter((result) => result.skipped === "claimed").length, 3);
});

test("a reference file that exists but cannot be read stops the prune before anything is removed", { skip: process.getuid?.() === 0 && "root reads any file" }, async (t) => {
  const { owners, jobs } = await stateRoot(t);
  const referenced = randomUUID();
  await put(owners, `${referenced}.json`, lease(referenced, 100));
  await put(owners, "dead.json", lease("dead", 100));
  const jobFile = await put(jobs, `${randomUUID()}.json`, { jobId: "j", status: "running", owner: { brokerId: referenced, pid: 100, startTime: START } });
  await chmod(jobFile, 0o000);
  t.after(() => chmod(jobFile, 0o600).catch(() => undefined));
  await assert.rejects(collectReferencedOwnerIds([jobs]), { code: "EACCES" });
  const summary = await pruneOwnerRecords({ ownersRoot: owners, referenceRoots: [jobs], nowMs: NOW, ...processTable() });
  assert.equal(summary.stopped, "references_unreadable");
  assert.equal(summary.removed, 0);
  assert.deepEqual((await readdir(owners)).sort(), [`${referenced}.json`, "dead.json"].sort());
});

// Upgrade path: state written by the brokers before this change (owner leases
// as plain identity JSON, a terminal job whose owner is gone, its conversation
// binding, unrelated week-old leases and an interrupted temp write). After a
// broker running this code starts and prunes, the referenced lease is intact
// and conversation recovery still plans and applies.
for (const [lane, className] of [["antigravity", "AntigravityAcpBroker"], ["cursor", "CursorAcpBroker"], ["grok", "GrokAcpBroker"]]) {
  test(`${lane}-acp: existing state still recovers after an upgraded broker prunes`, async (t) => {
    const { root, owners } = await stateRoot(t);
    const { [className]: Broker } = await import(`../../${lane}-acp/broker.mjs`);
    const policy = await import("../host-policy.mjs");
    const broker = new Broker({ stateRoot: root, runtime: {}, processEnv: {}, pid: 400, startTime: "ps-utc-v1:2020-01-01T07:05:34.000Z",
      inspectProcess: async () => ({ status: "missing" }), ownerPrune: { exists: processTable().exists } });
    t.after(() => broker.close?.().catch(() => undefined));
    const jobId = randomUUID();
    const owner = { brokerId: randomUUID(), pid: 100, startTime: "ps-utc-v1:2020-01-01T02:34:23.000Z" };
    const bind = { schema: "saarius.acp.conversation-bind.v1", hostConversationId: "real-conversation", binderId: owner.brokerId,
      jobId, workspace: root, boundAt: "original-time" };
    const runDir = path.join(broker.runsRoot, jobId);
    await mkdir(runDir, { recursive: true });
    const sessionKey = `${lane}-acp:${jobId}`;
    const job = { jobId, status: "failed", owner, binding: bind, sessionKey, workspace: root,
      route: { agent: lane === "grok" ? "grok-build" : lane, model: "fixture" }, request: { promptSha256: "fixture" },
      handle: { sessionKey }, admission: { state: "started" },
      cleanup: { status: "uncertain", observed: "runtime_close_failed", message: "original-error" },
      workers: [{ pid: 100, startedAt: "launch-time", processStartTime: "ps-utc-v1:2020-01-01T18:26:07.000Z", launchId: randomUUID(), scope: { kind: "runtime-session", sessionKey } }],
      runDir, proof: { events: path.join(runDir, "events.jsonl"), state: path.join(runDir, "STATE.md"), proof: path.join(runDir, "PROOF.md") },
      error: { code: "BRIDGE_RESTARTED", message: "original-task-error" } };
    await writeFile(job.proof.events, '{"event":"original"}\n');
    await broker.saveJob(job);
    await put(owners, `${owner.brokerId}.json`, owner);
    await writeFile(policy.conversationBindPath(broker.bindingsRoot, bind.hostConversationId), JSON.stringify(bind));
    await put(owners, "unrelated-dead.json", lease("unrelated-dead", 100));
    await put(owners, "unrelated-released.json", lease("unrelated-released", 100, { released: true }));
    await put(owners, `unrelated-dead.json.4242.${randomUUID()}.tmp`, "{");

    await broker.init();
    const summary = await broker.ownerPrunePromise;
    assert.equal(summary.removed, 3, JSON.stringify(summary));
    assert.equal(summary.kept.referenced, 1, JSON.stringify(summary));
    assert.deepEqual((await readdir(owners)).filter((name) => !name.startsWith(OWNER_PRUNE_SLOT_PREFIX)).sort(),
      [`${broker.brokerId}.json`, `${owner.brokerId}.json`].sort());
    assert.deepEqual((await broker.getJob(jobId)).owner, owner);

    const input = { jobId, hostConversationId: bind.hostConversationId, expectedBinderId: bind.binderId };
    const plan = await broker.recoverConversation(input);
    assert.equal(plan.applied, false);
    const applied = await broker.recoverConversation({ ...input, apply: true });
    assert.equal(applied.applied, true);
    assert.equal((await broker.getJob(jobId)).cleanup.status, "recovered");
  });
}

for (const [lane, className] of [["antigravity", "AntigravityAcpBroker"], ["cursor", "CursorAcpBroker"], ["grok", "GrokAcpBroker"], ["muse", "MuseAcpBroker"]]) {
  test(`${lane}-acp prunes old owner records in the background after init and writes its own lease whole`, async (t) => {
    const { root, owners, jobs } = await stateRoot(t);
    const { [className]: Broker } = await import(`../../${lane}-acp/broker.mjs`);
    const kept = randomUUID();
    await put(owners, "dead.json", lease("dead", 100));
    await put(owners, `${kept}.json`, lease(kept, 100));
    await put(jobs, `${randomUUID()}.json`, { jobId: "j", status: "completed", owner: { brokerId: kept, pid: 100, startTime: START } });
    const options = { stateRoot: root, runtime: {}, processEnv: {}, pid: 4242, startTime: START,
      inspectProcess: async () => ({ status: "missing" }), ownerPrune: { exists: processTable().exists } };
    const broker = new Broker(options);
    t.after(() => broker.close?.().catch(() => undefined));
    await broker.init();
    const summary = await broker.ownerPrunePromise;
    assert.equal(summary.reasons.dead, 1, JSON.stringify(summary));
    const left = (await readdir(owners)).sort();
    assert.deepEqual(left.filter((name) => !name.startsWith(OWNER_PRUNE_SLOT_PREFIX)), [`${broker.brokerId}.json`, `${kept}.json`].sort());
    assert.equal(left.filter((name) => name.startsWith(OWNER_PRUNE_SLOT_PREFIX)).length, 1);
    const own = JSON.parse(await readFile(path.join(owners, `${broker.brokerId}.json`), "utf8"));
    assert.equal(own.brokerId, broker.brokerId);
    assert.equal(own.released, false);

    const disabledRoot = await stateRoot(t);
    await put(disabledRoot.owners, "dead.json", lease("dead", 100));
    const disabled = new Broker({ ...options, stateRoot: disabledRoot.root, ownerPrune: false });
    t.after(() => disabled.close?.().catch(() => undefined));
    await disabled.init();
    assert.equal(await disabled.ownerPrunePromise, null);
    assert.ok((await readdir(disabledRoot.owners)).includes("dead.json"));
  });
}
