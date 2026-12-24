import "./isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { AntigravityAcpBroker } from "../../antigravity-acp/broker.mjs";
import { brokerProcessLifecycle } from "../lifecycle.mjs";
import { CONVERSATION_BIND_SCHEMA, conversationBindPath } from "../host-policy.mjs";
import { buildView, loadSession, renderSessionHtml, saveSession } from "../shed/sessions.mjs";

// Immutable pre-change on-disk bytes. Session JSON is what origin's session
// writer emitted for this record (no trailing newline). Job JSON uses the v1
// record shape; {{stateRoot}} and {{runDir}} are bound to the temp broker.
function jsonFixture(text) {
  const body = text.replace(/^\n/, "").trimEnd();
  const indent = body.match(/^[ \t]*/)[0].length;
  return body.split("\n").map((line) => line.slice(indent)).join("\n");
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

const PRE_UPGRADE_SESSION_JSON = jsonFixture(`
  {
    "sessionId": "11111111-2222-4333-8444-555555555555",
    "harness": "antigravity",
    "task": {
      "taskId": "shed-20260101T000000-abc123",
      "status": "pr_opened",
      "repo": "example-org/site",
      "forge": "github",
      "baseBranch": "main",
      "branch": "shed/pre-upgrade",
      "requestedBy": "acp-runner",
      "prUrl": "https://github.com/example-org/site/pull/9",
      "headSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "createdAt": "2026-01-01T00:00:00.000Z",
      "updatedAt": "2026-01-01T00:01:00.000Z",
      "summary": "Fixed the typo"
    },
    "transcript": {
      "prompt": "Fix the README typo",
      "entries": [
        {
          "at": "2026-01-01T00:00:30.000Z",
          "kind": "message",
          "text": "Updated the heading"
        }
      ],
      "plan": [
        {
          "content": "Edit README",
          "status": "done"
        }
      ],
      "result": "Fixed the typo",
      "droppedEntries": 0,
      "version": 2
    }
  }
`);
const PRE_UPGRADE_SESSION = deepFreeze(JSON.parse(PRE_UPGRADE_SESSION_JSON));

const PRE_UPGRADE_RUNNING_WORKER_JSON = jsonFixture(`
  {
    "pid": 600,
    "startedAt": "launch-time",
    "launchId": "cccccccc-3333-4333-8333-333333333333",
    "scope": {
      "kind": "runtime-session",
      "sessionKey": "antigravity-acp:aaaaaaaa-1111-4111-8111-111111111111"
    },
    "processStartTime": "ps-utc-v1:2020-01-01T18:26:07.000Z"
  }
`);
const PRE_UPGRADE_RUNNING_WORKER = deepFreeze(JSON.parse(PRE_UPGRADE_RUNNING_WORKER_JSON));

const PRE_UPGRADE_RUNNING_JOB_JSON = jsonFixture(`
  {
    "schema": "saarius.antigravity-acp.job.v1",
    "jobId": "aaaaaaaa-1111-4111-8111-111111111111",
    "status": "running",
    "createdAt": "2026-01-01T00:00:00.000Z",
    "updatedAt": "2026-01-01T00:01:00.000Z",
    "route": {
      "agent": "antigravity",
      "executable": "agy",
      "version": "pinned",
      "model": "gemini-fixture"
    },
    "workspace": "{{stateRoot}}",
    "timeoutMs": 3600000,
    "owner": {
      "brokerId": "pre-upgrade-owner-running",
      "pid": 500,
      "startTime": "ps-utc-v1:2020-01-01T02:34:23.000Z"
    },
    "admission": {
      "state": "started",
      "hostConversationId": "existing-conversation",
      "binderId": "old-binder"
    },
    "request": {
      "promptSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "promptChars": 20
    },
    "permission": {
      "permissionMode": "approve-reads"
    },
    "auth": {
      "status": "ready"
    },
    "sessionKey": "antigravity-acp:aaaaaaaa-1111-4111-8111-111111111111",
    "runDir": "{{runDir}}",
    "proof": {
      "state": "{{runDir}}/STATE.md",
      "events": "{{runDir}}/events.jsonl",
      "proof": "{{runDir}}/PROOF.md"
    },
    "handle": {
      "sessionKey": "antigravity-acp:aaaaaaaa-1111-4111-8111-111111111111"
    },
    "workers": [
      {
        "pid": 600,
        "startedAt": "launch-time",
        "launchId": "cccccccc-3333-4333-8333-333333333333",
        "scope": {
          "kind": "runtime-session",
          "sessionKey": "antigravity-acp:aaaaaaaa-1111-4111-8111-111111111111"
        },
        "processStartTime": "ps-utc-v1:2020-01-01T18:26:07.000Z"
      }
    ],
    "eventCount": 2,
    "toolCallCount": 1
  }
`);

const PRE_UPGRADE_COMPLETED_JOB_JSON = jsonFixture(`
  {
    "schema": "saarius.antigravity-acp.job.v1",
    "jobId": "bbbbbbbb-2222-4222-8222-222222222222",
    "status": "completed",
    "createdAt": "2026-01-01T00:00:00.000Z",
    "updatedAt": "2026-01-01T00:01:00.000Z",
    "route": {
      "agent": "antigravity",
      "executable": "agy",
      "version": "pinned",
      "model": "gemini-fixture"
    },
    "workspace": "{{stateRoot}}",
    "timeoutMs": 3600000,
    "owner": {
      "brokerId": "pre-upgrade-owner-completed",
      "pid": 500,
      "startTime": "ps-utc-v1:2020-01-01T02:34:23.000Z"
    },
    "admission": {
      "state": "started",
      "hostConversationId": "existing-conversation",
      "binderId": "old-binder"
    },
    "request": {
      "promptSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "promptChars": 20
    },
    "permission": {
      "permissionMode": "approve-reads"
    },
    "auth": {
      "status": "ready"
    },
    "sessionKey": "antigravity-acp:bbbbbbbb-2222-4222-8222-222222222222",
    "runDir": "{{runDir}}",
    "proof": {
      "state": "{{runDir}}/STATE.md",
      "events": "{{runDir}}/events.jsonl",
      "proof": "{{runDir}}/PROOF.md"
    },
    "handle": {
      "sessionKey": "antigravity-acp:bbbbbbbb-2222-4222-8222-222222222222"
    },
    "workers": [
      {
        "pid": 600,
        "startedAt": "launch-time",
        "launchId": "dddddddd-4444-4444-8444-444444444444",
        "scope": {
          "kind": "runtime-session",
          "sessionKey": "antigravity-acp:bbbbbbbb-2222-4222-8222-222222222222"
        },
        "processStartTime": "ps-utc-v1:2020-01-01T18:26:07.000Z"
      }
    ],
    "eventCount": 2,
    "toolCallCount": 1,
    "handoff": "Fixed the README typo",
    "cleanup": {
      "status": "completed",
      "observed": "runtime_close_returned"
    }
  }
`);

function brokerFixture() {
  return mkdtemp(path.join(tmpdir(), "pre-upgrade-job-")).then(async (root) => {
    const broker = new AntigravityAcpBroker({
      stateRoot: root,
      runtime: {},
      processEnv: {},
      ownerPrune: false,
      pid: 400,
      startTime: "ps-utc-v1:2020-01-01T07:05:34.000Z",
      inspectProcess: async () => ({ status: "missing" }),
    });
    await mkdir(broker.jobsRoot, { recursive: true });
    return broker;
  });
}

function bindJob(json, broker) {
  const jobId = JSON.parse(json).jobId;
  const runDir = path.join(broker.runsRoot, jobId);
  const bound = json.replaceAll("{{stateRoot}}", broker.stateRoot).replaceAll("{{runDir}}", runDir);
  return { json: bound, job: JSON.parse(bound) };
}

async function writePreUpgradeJob(broker, json) {
  const bound = bindJob(json, broker);
  await mkdir(bound.job.runDir, { recursive: true });
  await writeFile(bound.job.proof.events, "{\"event\":\"original\"}\n");
  const file = path.join(broker.jobsRoot, `${bound.job.jobId}.json`);
  await writeFile(file, `${bound.json}\n`);
  return { ...bound, file };
}

test("pre-upgrade session JSON loads and round-trips", async () => {
  assert.equal(PRE_UPGRADE_SESSION_JSON, JSON.stringify(PRE_UPGRADE_SESSION, null, 2));
  assert.deepEqual(Object.keys(PRE_UPGRADE_SESSION).sort(), ["harness", "sessionId", "task", "transcript"]);
  const dir = await mkdtemp(path.join(tmpdir(), "pre-upgrade-session-"));
  const sessionId = PRE_UPGRADE_SESSION.sessionId;
  const file = path.join(dir, `${sessionId}.json`);
  await writeFile(file, PRE_UPGRADE_SESSION_JSON);
  const raw = await readFile(file, "utf8");
  assert.equal(raw, PRE_UPGRADE_SESSION_JSON);
  const parsed = JSON.parse(raw);
  assert.deepEqual(parsed, PRE_UPGRADE_SESSION);
  const loaded = await loadSession(dir, sessionId);
  assert.deepEqual(loaded, parsed);
  assert.equal(loaded.sessionId, sessionId);
  assert.equal(loaded.harness, "antigravity");
  assert.equal(loaded.task.status, "pr_opened");
  assert.equal(loaded.task.prUrl, PRE_UPGRADE_SESSION.task.prUrl);
  assert.equal(loaded.task.headSha, PRE_UPGRADE_SESSION.task.headSha);
  assert.equal(loaded.transcript.prompt, "Fix the README typo");
  assert.equal(loaded.transcript.entries[0].text, "Updated the heading");
  assert.equal(loaded.transcript.entries[0].kind, "message");
  assert.deepEqual(loaded.transcript.plan, [{ content: "Edit README", status: "done" }]);
  assert.equal(loaded.transcript.result, "Fixed the typo");
  const view = buildView({ sessionId, harness: loaded.harness, task: loaded.task, transcript: loaded.transcript, now: new Date("2026-01-01T00:02:00.000Z") });
  assert.equal(view.sessionId, sessionId);
  assert.equal(view.harness, "antigravity");
  assert.equal(view.task.status, "pr_opened");
  assert.equal(view.prompt, "Fix the README typo");
  assert.equal(view.result, "Fixed the typo");
  assert.match(renderSessionHtml(view, { nonce: "pre-upgrade" }), /pr_opened/);
  assert.match(renderSessionHtml(view, { nonce: "pre-upgrade" }), /Updated the heading/);
  await saveSession(dir, sessionId, loaded);
  assert.deepEqual(await loadSession(dir, sessionId), loaded);
});

test("pre-upgrade job and worker JSON loads through the current broker and spawn updater", async () => {
  assert.equal(PRE_UPGRADE_RUNNING_WORKER_JSON, JSON.stringify(PRE_UPGRADE_RUNNING_WORKER, null, 2));
  assert.equal(JSON.stringify(JSON.parse(PRE_UPGRADE_RUNNING_JOB_JSON).workers[0]), JSON.stringify(PRE_UPGRADE_RUNNING_WORKER));
  assert.deepEqual(Object.keys(PRE_UPGRADE_RUNNING_WORKER).sort(), ["launchId", "pid", "processStartTime", "scope", "startedAt"]);
  const broker = await brokerFixture();
  const { job, file } = await writePreUpgradeJob(broker, PRE_UPGRADE_RUNNING_JOB_JSON);
  const onDisk = JSON.parse(await readFile(file, "utf8"));
  assert.equal(Object.hasOwn(onDisk, "workers"), true);
  assert.equal(onDisk.workers.length, 1);
  assert.deepEqual(onDisk.workers[0], PRE_UPGRADE_RUNNING_WORKER);
  const loaded = await broker.getJob(job.jobId);
  assert.deepEqual(loaded, onDisk);
  assert.equal(loaded.schema, "saarius.antigravity-acp.job.v1");
  assert.equal(loaded.status, "running");
  assert.deepEqual(loaded.owner, job.owner);
  assert.deepEqual(loaded.request, job.request);
  assert.deepEqual(loaded.workers, [PRE_UPGRADE_RUNNING_WORKER]);
  assert.equal((await readFile(job.proof.events, "utf8")), "{\"event\":\"original\"}\n");
  const observed = await broker.result({ jobId: job.jobId, waitMs: 0 });
  assert.equal(observed.status, "running");
  assert.equal(observed.complete, false);
  assert.deepEqual(await broker.getJob(job.jobId), loaded);

  const lifecycle = brokerProcessLifecycle(broker);
  await lifecycle.onSpawned({
    pid: 4242,
    startedAt: "launch-new",
    launchId: randomUUID(),
    scope: { kind: "runtime-session", sessionKey: job.sessionKey },
  });
  const updated = await broker.getJob(job.jobId);
  assert.equal(updated.status, "running");
  assert.equal(updated.updatedAt, job.updatedAt);
  assert.deepEqual(updated.owner, job.owner);
  assert.deepEqual(updated.request, job.request);
  assert.deepEqual(updated.admission, job.admission);
  assert.equal(updated.eventCount, 2);
  assert.equal(updated.toolCallCount, 1);
  assert.deepEqual(updated.workers[0], PRE_UPGRADE_RUNNING_WORKER);
  assert.equal(updated.workers[1].pid, 4242);
  assert.equal(updated.workers[1].startedAt, "launch-new");
  assert.equal(await readFile(job.proof.events, "utf8"), "{\"event\":\"original\"}\n");

  const roundTrip = structuredClone(updated);
  await broker.saveJob(updated);
  assert.deepEqual(updated, roundTrip);
  assert.deepEqual(await broker.getJob(job.jobId), roundTrip);
});

test("pre-upgrade completed job JSON round-trips through result and saveJob", async () => {
  const broker = await brokerFixture();
  const { job } = await writePreUpgradeJob(broker, PRE_UPGRADE_COMPLETED_JOB_JSON);
  const loaded = await broker.getJob(job.jobId);
  assert.deepEqual(loaded.workers, job.workers);
  assert.equal(loaded.handoff, "Fixed the README typo");
  assert.deepEqual(loaded.cleanup, job.cleanup);
  const receipt = await broker.result({ jobId: job.jobId, waitMs: 0 });
  assert.equal(receipt.status, "completed");
  assert.equal(receipt.complete, true);
  assert.equal(receipt.cleanupReady, true);
  assert.deepEqual(await broker.getJob(job.jobId), loaded);
  const roundTrip = structuredClone(loaded);
  await broker.saveJob(loaded);
  assert.deepEqual(await broker.getJob(job.jobId), roundTrip);
  assert.equal(await readFile(job.proof.events, "utf8"), "{\"event\":\"original\"}\n");
});

const PRE_UPGRADE_CONVERSATION_BIND_JSON = jsonFixture(`
  {
    "schema": "saarius.acp.conversation-bind.v1",
    "hostConversationId": "existing-conversation",
    "binderId": "old-binder",
    "jobId": "bbbbbbbb-2222-4222-8222-222222222222",
    "workspace": "{{stateRoot}}",
    "boundAt": "2026-01-01T00:00:00.000Z"
  }
`);

test("pre-upgrade single-key conversation bind JSON enforces owner fencing and migrates on rebind", async () => {
  const broker = await brokerFixture();
  await mkdir(broker.bindingsRoot, { recursive: true });
  const { job } = await writePreUpgradeJob(broker, PRE_UPGRADE_COMPLETED_JOB_JSON);
  const rawBind = PRE_UPGRADE_CONVERSATION_BIND_JSON.replaceAll("{{stateRoot}}", broker.stateRoot);
  const legacyPath = conversationBindPath(broker.bindingsRoot, "existing-conversation");
  await writeFile(legacyPath, `${rawBind}\n`);
  const parsed = JSON.parse(rawBind);
  assert.equal(parsed.schema, CONVERSATION_BIND_SCHEMA);

  // Foreign binder cannot bypass the pre-upgrade single-key binding.
  await assert.rejects(
    () => broker.bindConversation({
      hostConversationId: "existing-conversation",
      binderId: "foreign-binder",
      jobId: randomUUID(),
      workspace: broker.stateRoot,
    }),
    { code: "CONVERSATION_REBIND_FORBIDDEN" },
  );

  // Same owner replaces the completed pre-upgrade binding into a workspace-scoped record
  // while keeping <conversationHash>.json present as a backwards-readable fence.
  const nextJobId = randomUUID();
  const rebound = await broker.bindConversation({
    hostConversationId: "existing-conversation",
    binderId: "old-binder",
    jobId: nextJobId,
    workspace: broker.stateRoot,
  });
  assert.equal(rebound.replacedJobId, job.jobId);
  assert.equal(rebound.jobId, nextJobId);
  const fence = JSON.parse(await readFile(legacyPath, "utf8"));
  assert.equal(fence.workspaceScopedFence, true);
  assert.equal(fence.binderId, "old-binder");
  assert.equal(fence.jobId, nextJobId);
});
