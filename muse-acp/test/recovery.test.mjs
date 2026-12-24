import "../../acp-runtime/test/isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { MuseAcpBroker } from "../broker.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const brokerModule = new URL("../broker.mjs", import.meta.url).href;
const DEAD_PID = 8_888_888;

async function waitUntil(predicate, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(10);
  }
  assert.fail("condition did not become true before timeout");
}

async function makeState() {
  const root = await mkdtemp(path.join(os.tmpdir(), "ai-shed-muse-acp-recovery-"));
  return { root, stateRoot: path.join(root, "state") };
}

async function writeOwnerLease(stateRoot, owner, { released = false } = {}) {
  if (!owner?.brokerId) return;
  const ownersRoot = path.join(stateRoot, "owners");
  await mkdir(ownersRoot, { recursive: true, mode: 0o700 });
  await writeFile(
    path.join(ownersRoot, `${owner.brokerId}.json`),
    `${JSON.stringify({ schema: "saarius.muse-acp.owner.v1", ...owner, heartbeatAt: new Date().toISOString(), released }, null, 2)}\n`,
  );
}

async function writeSyntheticJob(stateRoot, {
  jobId = "11111111-1111-4111-8111-111111111111",
  status = "running",
  owner,
  error,
  handoff,
  writeLease = Boolean(owner),
} = {}) {
  const runDir = path.join(stateRoot, "runs", jobId);
  await mkdir(runDir, { recursive: true, mode: 0o700 });
  await mkdir(path.join(stateRoot, "jobs"), { recursive: true, mode: 0o700 });
  const job = {
    schema: "saarius.muse-acp.job.v1",
    jobId,
    status,
    workspace: stateRoot,
    runDir,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    route: { agent: "muse", transport: "acp", executable: "synthetic", argv: ["synthetic"], model: "synthetic" },
    request: { promptSha256: "synthetic", promptChars: 9 },
    owner,
    proof: {
      state: path.join(runDir, "STATE.md"),
      events: path.join(runDir, "events.jsonl"),
      proof: path.join(runDir, "PROOF.md"),
    },
  };
  if (error) job.error = error;
  if (handoff) job.handoff = handoff;
  await writeFile(path.join(stateRoot, "jobs", `${jobId}.json`), `${JSON.stringify(job, null, 2)}\n`);
  if (writeLease && owner) await writeOwnerLease(stateRoot, owner);
  return job;
}

async function readJob(stateRoot, jobId) {
  return JSON.parse(await readFile(path.join(stateRoot, "jobs", `${jobId}.json`), "utf8"));
}

function makeSecondBroker(stateRoot, extras = {}) {
  return new MuseAcpBroker({
    stateRoot,
    runtime: {},
    museExecutable: process.execPath,
    execFile: async (_exe, args) => ({ stdout: args?.includes("serve") ? "muse serve \u2014 serve an MSP session host over stdio\n" : "2026.08.11-e8db854\n", stderr: "" }),
    ...extras,
  });
}

async function spawnOwnerProcess({ stateRoot, mode }) {
  const readyPath = path.join(stateRoot, `ready-${mode}.json`);
  const jobId = mode === "stay"
    ? "22222222-2222-4222-8222-222222222222"
    : "33333333-3333-4333-8333-333333333333";
  const script = `
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { MuseAcpBroker } from ${JSON.stringify(brokerModule)};

const stateRoot = process.env.STATE_ROOT;
const readyPath = process.env.READY_PATH;
const jobId = process.env.JOB_ID;
const broker = await new MuseAcpBroker({
  stateRoot,
  runtime: {},
  museExecutable: process.execPath,
}).init();
const runDir = path.join(stateRoot, "runs", jobId);
await mkdir(runDir, { recursive: true, mode: 0o700 });
const job = {
  schema: "saarius.muse-acp.job.v1",
  jobId,
  status: "running",
  workspace: stateRoot,
  runDir,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  route: { agent: "muse", transport: "acp", executable: "synthetic", argv: ["synthetic"], model: "synthetic" },
  request: { promptSha256: "synthetic", promptChars: 9 },
  owner: broker.ownerIdentity(),
  proof: {
    state: path.join(runDir, "STATE.md"),
    events: path.join(runDir, "events.jsonl"),
    proof: path.join(runDir, "PROOF.md"),
  },
};
await broker.saveJob(job);
// Publish the ready record atomically so the parent never reads a partial file.
const readyTmp = readyPath + "." + process.pid + ".tmp";
await writeFile(readyTmp, JSON.stringify({ owner: job.owner, pid: process.pid }) + "\\n");
await rename(readyTmp, readyPath);
if (process.env.CHILD_MODE === "exit") process.exit(0);
await new Promise((resolve) => {
  process.stdin.on("end", resolve);
  process.stdin.resume();
});
process.exit(0);
`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      TMPDIR: os.tmpdir(),
      HOME: os.homedir(),
      STATE_ROOT: stateRoot,
      READY_PATH: readyPath,
      JOB_ID: jobId,
      CHILD_MODE: mode,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const stderr = [];
  child.stderr.on("data", (chunk) => stderr.push(chunk));
  child.stdin.on("error", () => {});
  try {
    let ready;
    const readyIsValid = () => Boolean(ready?.owner && Number.isInteger(ready?.pid));
    await waitUntil(async () => {
      try {
        ready = JSON.parse(await readFile(readyPath, "utf8"));
      } catch {
        ready = undefined;
      }
      return readyIsValid() || child.exitCode !== null || child.signalCode !== null;
    }, 8_000);
    if (!readyIsValid()) assert.fail("owner child exited without a valid ready file");
    return { child, jobId, ready, stderr };
  } catch (error) {
    stopOwner(child);
    // A new error, because reporters print the stack captured with the original message.
    throw new Error(`${error.message}\nowner child stderr: ${Buffer.concat(stderr).toString("utf8")}`, { cause: error });
  }
}

// Release a spawned owner unconditionally: the child waits for stdin end, so a
// leaked one keeps its pipes open and hangs the whole `node --test` run.
function stopOwner(child) {
  if (!child) return;
  child.stdin.end();
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

test("unknown ownership is left unchanged during initialization", async () => {
  const { stateRoot } = await makeState();
  const written = await writeSyntheticJob(stateRoot, { owner: undefined });
  const broker = makeSecondBroker(stateRoot);
  await broker.init();
  const after = await readJob(stateRoot, written.jobId);
  assert.equal(after.status, "running");
  assert.equal(after.error, undefined);
  await broker.close();
});

test("incomplete owner identity with a missing PID is left unchanged", async () => {
  const { stateRoot } = await makeState();
  const written = await writeSyntheticJob(stateRoot, {
    owner: { brokerId: "incomplet-0000-4000-8000-000000000001", pid: DEAD_PID },
  });
  const broker = makeSecondBroker(stateRoot);
  await broker.init();
  const after = await readJob(stateRoot, written.jobId);
  assert.equal(after.status, "running");
  assert.equal(after.error, undefined);
  await broker.close();
});

test("a demonstrably dead owner is recovered as BRIDGE_RESTARTED", async () => {
  const { stateRoot } = await makeState();
  const written = await writeSyntheticJob(stateRoot, {
    owner: { brokerId: "dead0000-0000-4000-8000-000000000001", pid: DEAD_PID, startTime: "ps-utc-v1:2020-01-01T21:32:17.000Z" },
  });
  const broker = makeSecondBroker(stateRoot);
  await broker.init();
  const after = await broker.result({ jobId: written.jobId });
  assert.equal(after.status, "failed");
  assert.equal(after.error.code, "BRIDGE_RESTARTED");
  await broker.close();
});

test("a dead PID without a matching owner lease is left unchanged", async () => {
  const { stateRoot } = await makeState();
  const written = await writeSyntheticJob(stateRoot, {
    owner: { brokerId: "nolease0-0000-4000-8000-000000000001", pid: DEAD_PID, startTime: "ps-utc-v1:2020-01-01T21:32:17.000Z" },
    writeLease: false,
  });
  const broker = makeSecondBroker(stateRoot);
  await broker.init();
  const after = await readJob(stateRoot, written.jobId);
  assert.equal(after.status, "running");
  assert.equal(after.error, undefined);
  await broker.close();
});

test("a lease that does not match the job owner is left unchanged", async () => {
  const { stateRoot } = await makeState();
  const owner = { brokerId: "mismatch-0000-4000-8000-000000000001", pid: DEAD_PID, startTime: "ps-utc-v1:2020-01-01T21:32:17.000Z" };
  const written = await writeSyntheticJob(stateRoot, { owner, writeLease: false });
  await writeOwnerLease(stateRoot, { ...owner, startTime: "ps-utc-v1:2020-01-01T14:13:25.000Z" });
  const broker = makeSecondBroker(stateRoot);
  await broker.init();
  const after = await readJob(stateRoot, written.jobId);
  assert.equal(after.status, "running");
  assert.equal(after.error, undefined);
  await broker.close();
});

test("proven PID reuse with a mismatched start time is recovered as BRIDGE_RESTARTED", async () => {
  const { stateRoot } = await makeState();
  const written = await writeSyntheticJob(stateRoot, {
    owner: {
      brokerId: "reuse000-0000-4000-8000-000000000001",
      pid: process.pid,
      startTime: "ps-utc-v1:2020-01-01T15:03:28.000Z",
    },
  });
  const broker = makeSecondBroker(stateRoot);
  await broker.init();
  const after = await broker.result({ jobId: written.jobId });
  assert.equal(after.status, "failed");
  assert.equal(after.error.code, "BRIDGE_RESTARTED");
  await broker.close();
});

test("proven PID reuse without a matching owner lease is left unchanged", async () => {
  const { stateRoot } = await makeState();
  const written = await writeSyntheticJob(stateRoot, {
    owner: {
      brokerId: "reusenol-0000-4000-8000-000000000001",
      pid: process.pid,
      startTime: "ps-utc-v1:2020-01-01T15:03:28.000Z",
    },
    writeLease: false,
  });
  const broker = makeSecondBroker(stateRoot);
  await broker.init();
  const after = await readJob(stateRoot, written.jobId);
  assert.equal(after.status, "running");
  assert.equal(after.error, undefined);
  await broker.close();
});

test("PID reuse cannot be proved from bare PID existence and fails safe", async () => {
  const { stateRoot } = await makeState();
  const written = await writeSyntheticJob(stateRoot, {
    owner: { brokerId: "opaque00-0000-4000-8000-000000000001", pid: process.pid, startTime: "ps-utc-v1:2020-01-01T03:03:15.000Z" },
  });
  const broker = makeSecondBroker(stateRoot, {
    startTime: "ps-utc-v1:2020-01-01T05:23:31.000Z",
    inspectProcess: async (pid) => {
      if (pid === process.pid) return { status: "alive" };
      return { status: "unknown" };
    },
  });
  await broker.init();
  const after = await readJob(stateRoot, written.jobId);
  assert.equal(after.status, "running");
  assert.equal(after.error, undefined);
  await broker.close();
});

test("already-terminal jobs stay terminal even when their owner is dead", async () => {
  const { stateRoot } = await makeState();
  const cases = [
    { jobId: "aaaaaaa1-0000-4000-8000-000000000001", status: "completed", handoff: "done" },
    { jobId: "aaaaaaa2-0000-4000-8000-000000000002", status: "failed", error: { code: "TIMEOUT", message: "expired" } },
    { jobId: "aaaaaaa3-0000-4000-8000-000000000003", status: "cancelled", handoff: "stopped" },
    { jobId: "aaaaaaa4-0000-4000-8000-000000000004", status: "needs-input", error: { code: "INPUT_REQUIRED", message: "login" } },
  ];
  const deadOwner = { brokerId: "deadterm-0000-4000-8000-000000000001", pid: DEAD_PID, startTime: "ps-utc-v1:2020-01-01T10:54:35.000Z" };
  for (const item of cases) await writeSyntheticJob(stateRoot, { ...item, owner: deadOwner });
  const broker = makeSecondBroker(stateRoot);
  await broker.init();
  for (const item of cases) {
    const after = await readJob(stateRoot, item.jobId);
    assert.equal(after.status, item.status);
    assert.notEqual(after.error?.code, "BRIDGE_RESTARTED");
  }
  await broker.close();
});

test("recovery loses a terminal-state race instead of overwriting completion", { timeout: 8_000 }, async () => {
  const { stateRoot } = await makeState();
  const writer = makeSecondBroker(stateRoot, { brokerId: "writer00-0000-4000-8000-000000000001", startTime: "ps-utc-v1:2020-01-01T11:14:14.000Z" });
  await writer.init();
  const written = await writeSyntheticJob(stateRoot, {
    owner: { brokerId: "racer000-0000-4000-8000-000000000001", pid: DEAD_PID, startTime: "ps-utc-v1:2020-01-01T12:25:29.000Z" },
  });
  let releaseInspect;
  const inspectGate = new Promise((resolve) => {
    releaseInspect = resolve;
  });
  let sawDeadOwner;
  const started = new Promise((resolve) => {
    sawDeadOwner = resolve;
  });
  const recovering = makeSecondBroker(stateRoot, {
    brokerId: "recover0-0000-4000-8000-000000000001",
    startTime: "ps-utc-v1:2020-01-01T15:39:14.000Z",
    inspectProcess: async (pid) => {
      if (pid === DEAD_PID) {
        sawDeadOwner();
        await inspectGate;
        return { status: "missing" };
      }
      return { status: "alive", startTime: "ps-utc-v1:2020-01-01T15:39:14.000Z" };
    },
  });
  const initPromise = recovering.init();
  await Promise.race([
    started,
    sleep(3_000).then(() => {
      throw new Error("recovery inspect did not observe the dead owner");
    }),
  ]);
  const current = await writer.getJob(written.jobId);
  current.status = "completed";
  current.handoff = "finished before recovery";
  delete current.error;
  await writer.saveJob(current);
  releaseInspect();
  await initPromise;
  const after = await readJob(stateRoot, written.jobId);
  assert.equal(after.status, "completed");
  assert.equal(after.handoff, "finished before recovery");
  assert.equal(after.error, undefined);
  await writer.close();
  await recovering.close();
});

test("status and result observe another live owner; cancel stays owner-local", async () => {
  const { stateRoot } = await makeState();
  const first = makeSecondBroker(stateRoot, { brokerId: "live0000-0000-4000-8000-000000000001" });
  await first.init();
  const written = await writeSyntheticJob(stateRoot, {
    owner: first.ownerIdentity(),
  });
  const second = makeSecondBroker(stateRoot, { brokerId: "other000-0000-4000-8000-000000000001" });
  await second.init();
  const status = await second.status({ jobId: written.jobId });
  assert.equal(status.status, "running");
  assert.equal(status.error, undefined);
  const result = await second.result({ jobId: written.jobId });
  assert.equal(result.status, "running");
  assert.equal(result.complete, false);
  await assert.rejects(
    () => second.cancel({ jobId: written.jobId }),
    (error) => error.code === "JOB_NOT_ACTIVE",
  );
  const afterCancel = await readJob(stateRoot, written.jobId);
  assert.equal(afterCancel.status, "running");
  await first.close();
  await second.close();
});

test("separate OS broker processes preserve a live owner and recover a dead one", { timeout: 20_000 }, async () => {
  const { stateRoot } = await makeState();
  await mkdir(stateRoot, { recursive: true });
  let live;
  let dead;
  try {
    live = await spawnOwnerProcess({ stateRoot, mode: "stay" });
    const observer = makeSecondBroker(stateRoot);
    await observer.init();
    const preserved = await readJob(stateRoot, live.jobId);
    assert.equal(preserved.status, "running");
    assert.equal(preserved.error, undefined);
    assert.equal(preserved.owner.pid, live.ready.pid);
    live.child.stdin.end();
    await new Promise((resolve, reject) => {
      live.child.once("exit", resolve);
      live.child.once("error", reject);
    });
    await observer.close();

    dead = await spawnOwnerProcess({ stateRoot, mode: "exit" });
    await new Promise((resolve, reject) => {
      if (dead.child.exitCode !== null) return resolve(dead.child.exitCode);
      dead.child.once("exit", resolve);
      dead.child.once("error", reject);
    });
    const recoverer = makeSecondBroker(stateRoot);
    await recoverer.init();
    const recovered = await readJob(stateRoot, dead.jobId);
    assert.equal(recovered.status, "failed");
    assert.equal(recovered.error.code, "BRIDGE_RESTARTED");
    const stillPreserved = await readJob(stateRoot, live.jobId);
    assert.equal(stillPreserved.status, "failed");
    assert.equal(stillPreserved.error.code, "BRIDGE_RESTARTED");
    await recoverer.close();
  } finally {
    stopOwner(live?.child);
    stopOwner(dead?.child);
  }
});

test("same observer recovers owner death after init without a third broker", { timeout: 20_000 }, async () => {
  const { stateRoot } = await makeState();
  await mkdir(stateRoot, { recursive: true });
  let owner;
  const observer = makeSecondBroker(stateRoot);
  try {
    owner = await spawnOwnerProcess({ stateRoot, mode: "stay" });
    await observer.init();
    const live = await observer.status({ jobId: owner.jobId });
    assert.equal(live.status, "running");
    assert.equal(live.error, undefined);
    owner.child.stdin.end();
    await new Promise((resolve, reject) => {
      owner.child.once("exit", resolve);
      owner.child.once("error", reject);
    });
    assert.equal((await observer.probeOwner((await observer.readJobRecord(owner.jobId)).owner)).status, "missing");
    const status = await observer.status({ jobId: owner.jobId });
    assert.equal(status.status, "failed");
    assert.equal(status.error.code, "BRIDGE_RESTARTED");
    const result = await observer.result({ jobId: owner.jobId });
    assert.equal(result.status, "failed");
    assert.equal(result.complete, false);
    assert.equal(result.taskComplete, true);
    assert.equal(result.cleanupReady, false);
    assert.equal(result.error.code, "BRIDGE_RESTARTED");
  } finally {
    stopOwner(owner?.child);
    await observer.close();
  }
});

test("owner death during a bounded result wait is observed by the same observer", { timeout: 20_000 }, async () => {
  const { stateRoot } = await makeState();
  await mkdir(stateRoot, { recursive: true });
  let owner;
  const observer = makeSecondBroker(stateRoot);
  try {
    owner = await spawnOwnerProcess({ stateRoot, mode: "stay" });
    await observer.init();
    assert.equal((await observer.status({ jobId: owner.jobId })).status, "running");
    const pending = observer.result({ jobId: owner.jobId, waitMs: 4_000 });
    await sleep(50);
    owner.child.stdin.end();
    await new Promise((resolve, reject) => {
      owner.child.once("exit", resolve);
      owner.child.once("error", reject);
    });
    const after = await pending;
    assert.equal(after.status, "failed");
    assert.equal(after.complete, false);
    assert.equal(after.taskComplete, true);
    assert.equal(after.cleanupReady, false);
    assert.equal(after.waitExpired, true);
    assert.equal(after.error.code, "BRIDGE_RESTARTED");
  } finally {
    stopOwner(owner?.child);
    await observer.close();
  }
});

test("a later status and result still preserve a live foreign owner", { timeout: 20_000 }, async () => {
  const { stateRoot } = await makeState();
  await mkdir(stateRoot, { recursive: true });
  let owner;
  const observer = makeSecondBroker(stateRoot);
  try {
    owner = await spawnOwnerProcess({ stateRoot, mode: "stay" });
    await observer.init();
    const status = await observer.status({ jobId: owner.jobId, waitMs: 200 });
    assert.equal(status.status, "running");
    assert.equal(status.error, undefined);
    const result = await observer.result({ jobId: owner.jobId, waitMs: 200 });
    assert.equal(result.status, "running");
    assert.equal(result.complete, false);
    assert.equal(result.waitExpired, true);
    const raw = await readJob(stateRoot, owner.jobId);
    assert.equal(raw.status, "running");
    assert.equal(raw.error, undefined);
    assert.equal(raw.owner.pid, owner.ready.pid);
  } finally {
    stopOwner(owner?.child);
    await observer.close();
  }
});

test("observer recovery loses a terminal-state race instead of overwriting completion", { timeout: 8_000 }, async () => {
  const { stateRoot } = await makeState();
  const writer = makeSecondBroker(stateRoot, { brokerId: "obswrite-0000-4000-8000-000000000001", startTime: "ps-utc-v1:2020-01-01T11:14:14.000Z" });
  await writer.init();
  const written = await writeSyntheticJob(stateRoot, {
    owner: { brokerId: "obsracer-0000-4000-8000-000000000001", pid: DEAD_PID, startTime: "ps-utc-v1:2020-01-01T12:25:29.000Z" },
  });
  let initDone = false;
  let releaseInspect;
  const inspectGate = new Promise((resolve) => {
    releaseInspect = resolve;
  });
  let sawObserveProbe;
  const started = new Promise((resolve) => {
    sawObserveProbe = resolve;
  });
  const observer = makeSecondBroker(stateRoot, {
    brokerId: "observer-0000-4000-8000-000000000001",
    startTime: "ps-utc-v1:2020-01-01T00:49:33.000Z",
    inspectProcess: async (pid) => {
      if (pid === DEAD_PID) {
        if (!initDone) return { status: "alive", startTime: "ps-utc-v1:2020-01-01T12:25:29.000Z" };
        sawObserveProbe();
        await inspectGate;
        return { status: "missing" };
      }
      return { status: "alive", startTime: "ps-utc-v1:2020-01-01T00:49:33.000Z" };
    },
  });
  await observer.init();
  initDone = true;
  const resultPromise = observer.result({ jobId: written.jobId });
  await Promise.race([
    started,
    sleep(3_000).then(() => {
      throw new Error("observer inspect did not observe the dead owner");
    }),
  ]);
  const current = await writer.getJob(written.jobId);
  current.status = "completed";
  current.handoff = "finished before observer recovery";
  delete current.error;
  await writer.saveJob(current);
  releaseInspect();
  const after = await resultPromise;
  assert.equal(after.status, "completed");
  assert.equal(after.handoff, "finished before observer recovery");
  assert.equal(after.error, undefined);
  const raw = await readJob(stateRoot, written.jobId);
  assert.equal(raw.status, "completed");
  assert.equal(raw.error, undefined);
  await writer.close();
  await observer.close();
});
