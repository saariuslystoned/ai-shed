import "./isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, linkSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRemoteAuthenticator, TAILNET_CALLERS_ENV as key } from "../access-auth.mjs";
import { mergeRegistration } from "../caller-registration.mjs";

const hash = value => createHash("sha256").update(value).digest("hex");
const [prior, shell, grok, sandbox] = ["P", "S", "G", "X"].map(c => c.repeat(48));
const extra = hash(shell) + "=example-shell," + hash(grok) + "=example-runner";
function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "callers-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "shed-callers.active");
  const env = { [key]: hash(prior) + "=prior" };
  return { dir, file, env, load: () => mergeRegistration(env, dir, process.getuid(), ["example-shell", "example-runner"]) };
}

test("pending is inert, activation preserves prior callers, sandbox cannot enter Shed", async t => {
  const { dir, file, env, load } = fixture(t);
  writeFileSync(join(dir, "shed-callers.pending"), extra, { mode: 0o400 });
  load();
  assert.equal(env[key], hash(prior) + "=prior");
  writeFileSync(file, extra, { mode: 0o400 });
  load();
  const auth = createRemoteAuthenticator({ env });
  for (const [value, label] of [[prior, "prior"], [shell, "example-shell-live"], [grok, "example-runner-live"]]) {
    assert.equal((await auth({ authorization: "Bearer " + value })).label, label);
  }
  await assert.rejects(auth({ authorization: "Bearer " + sandbox }));
});

test("registration refuses unsafe files, collisions and cross-scope reuse atomically", t => {
  const { dir, file, env, load } = fixture(t);
  writeFileSync(file, extra, { mode: 0o400 });
  for (const overrides of [
    { [key]: hash(prior) + "=example-shell-live" }, { [key]: hash(prior) + "=example-runner-live" }, { [key]: hash(shell) + "=old" },
    { SAARIUS_ACP_TAILNET_VIEWERS: hash(shell) + "=viewer" },
    { SAARIUS_ACP_TAILNET_GROKBOT_RECEIPTS: hash(grok) + "=receipt" },
  ]) {
    const candidate = { ...env, ...overrides };
    assert.throws(() => mergeRegistration(candidate, dir, process.getuid(), ["example-shell", "example-runner"]), /SHED_CALLER_REGISTRATION_INVALID/);
    assert.deepEqual(candidate, { ...env, ...overrides });
  }
  assert.throws(() => mergeRegistration(env, dir, process.getuid()+1, ["example-shell", "example-runner"]));
  chmodSync(file, 0o600);
  assert.throws(load);
  chmodSync(file, 0o400);
  linkSync(file, file+".other");
  assert.throws(load);
  rmSync(file);
  symlinkSync(file+".other", file);
  assert.throws(load);
  rmSync(file);
  writeFileSync(file, extra + ",extra", { mode: 0o400 });
  assert.throws(load);
  assert.equal(env[key], hash(prior) + "=prior");
});

test("legacy caller retains its own identity and never shares the new label", async t => {
  const { file, env, load } = fixture(t);
  env[key] = hash(prior) + "=example-runner";
  writeFileSync(file, extra, { mode: 0o400 });
  load();
  const auth = createRemoteAuthenticator({ env });
  const existing = await auth({ authorization: "Bearer " + prior });
  const fresh = await auth({ authorization: "Bearer " + grok });
  assert.equal(existing.label, "example-runner");
  assert.equal(fresh.label, "example-runner-live");
  assert.notEqual(existing.clientId, fresh.clientId);
});
