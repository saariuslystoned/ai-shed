import "./isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { redactSensitive, redactText } from "../redaction.mjs";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { randomUUID } from "node:crypto";
import {
  ACP_CAPTURE_MAX_MESSAGE_BYTES,
  AcpConversationCapture,
  beginAcpConversationCapture,
  validateConversationCapture,
} from "../conversation-capture.mjs";

const jobId = () => randomUUID();

test("captures all four harnesses with complete uncompact assistant text", async () => {
  for (const harness of ["cursor", "antigravity", "grok", "muse"]) {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "acp-capture-")));
    const id = jobId();
    const capture = await beginAcpConversationCapture({
      root, harness, jobId: id, sessionKey: `${harness}-acp:${id}`, prompt: "bounded task",
    });
    capture.appendResponse("visible prefix ");
    capture.appendResponse("visible response after the compact handoff window ".repeat(2_000));
    const result = await capture.finalize("completed");
    assert.equal(result.state, "complete");
    const record = JSON.parse(await readFile(path.join(root, harness, `${id}.json`), "utf8"));
    validateConversationCapture(record);
    assert.equal(record.messages[0].text, "bounded task");
    assert.match(record.messages[1].text, /visible prefix/);
    assert.equal(record.messages[1].text.length > 100_000, true);
    assert.deepEqual(await readdir(path.join(root, harness)), [`${id}.json`]);
  }
});

test("filters thought/tool/error/auth input, split and late secrets", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "acp-capture-")));
  const id = jobId();
  const capture = await beginAcpConversationCapture({
    root, harness: "cursor", jobId: id, sessionKey: `cursor-acp:${id}`,
    prompt: "safe prompt",
  });
  capture.appendResponse("safe ".repeat(5_000));
  capture.appendResponse("api_");
  capture.appendResponse("key=split-secret");
  capture.appendResponse(`${"x".repeat(30_000)}\n`);
  capture.appendResponse("thought/tool/error/auth text must not be passed by the broker");
  const result = await capture.finalize("completed");
  const record = JSON.parse(await readFile(path.join(root, "cursor", `${id}.json`), "utf8"));
  assert.equal(result.state, "filtered");
  assert.equal(record.messages[0].text.includes("prompt-secret"), false);
  assert.equal(record.messages.some((message) => message.text.includes("split-secret")), false);
  assert.equal(record.messages.some((message) => message.text.includes("thought/tool/error/auth")), false);
});

test("overflow never retains a clipped response", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "acp-capture-")));
  const id = jobId();
  const capture = await beginAcpConversationCapture({
    root, harness: "grok", jobId: id, sessionKey: `grok-acp:${id}`, prompt: "task",
  });
  capture.appendResponse("x".repeat(ACP_CAPTURE_MAX_MESSAGE_BYTES + 1));
  const result = await capture.finalize("completed");
  const record = JSON.parse(await readFile(path.join(root, "grok", `${id}.json`), "utf8"));
  assert.equal(result.state, "overflow");
  assert.deepEqual(record.messages, [record.messages[0]]);
  assert.ok(record.issues.includes("capture_overflow"));
});

test("unsafe metadata prevents a capture from being written", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "acp-capture-")));
  const id = jobId();
  const capture = await beginAcpConversationCapture({
    root, harness: "cursor", jobId: id, sessionKey: "token=SYNTHETIC_METADATA_SECRET",
    prompt: "safe prompt",
  });
  await capture.finalize("failed");
  assert.deepEqual(await readdir(root), []);
});

test("pending progress is visible after a crash before finalization", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "acp-capture-")));
  const id = jobId();
  await beginAcpConversationCapture({
    root, harness: "muse", jobId: id, sessionKey: `muse-acp:${id}`, prompt: "safe admitted prompt",
  });
  const pending = JSON.parse(await readFile(path.join(root, "muse", `${id}.pending.json`), "utf8"));
  assert.equal(pending.messages[0].text, "safe admitted prompt");
  assert.equal(pending.messages.length, 1);
  assert.equal((await readdir(path.join(root, "muse"))).length, 1);
});

test("repeated finalize does not replace an existing terminal record", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "acp-capture-")));
  const id = jobId();
  const capture = await beginAcpConversationCapture({
    root, harness: "antigravity", jobId: id, sessionKey: `antigravity-acp:${id}`, prompt: "task",
  });
  capture.appendResponse("first");
  await capture.finalize("completed");
  capture.appendResponse("second");
  await capture.finalize("completed");
  const record = JSON.parse(await readFile(path.join(root, "antigravity", `${id}.json`), "utf8"));
  assert.equal(record.messages[1].text, "first");
});

test("symlink bounds and I/O failures are visible without provider errors", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "acp-capture-")));
  const outside = await realpath(await mkdtemp(path.join(os.tmpdir(), "acp-outside-")));
  await symlink(outside, path.join(root, "grok"));
  const bounded = await beginAcpConversationCapture({
    root, harness: "grok", jobId: jobId(), sessionKey: "grok-acp:x", prompt: "task",
  });
  assert.ok(bounded.issues.includes("capture_path_bounds"));
  const failed = new AcpConversationCapture({
    root: path.join(root, "failed"), harness: "cursor", jobId: jobId(),
    sessionKey: "cursor-acp:x", prompt: "task", write: async () => {
      throw new Error("provider secret should never be echoed");
    },
  });
  const started = await failed.start("task");
  const result = await started.finalize("failed");
  assert.ok(result.issues.includes("capture_io"));
  assert.equal(result.issues.includes("provider secret should never be echoed"), false);
});


test("existing root beneath symlink ancestor is refused", async () => {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "acp-boundary-")));
  await mkdir(path.join(base, "real", "spool"), { recursive: true, mode: 0o700 });
  await symlink(path.join(base, "real"), path.join(base, "alias"));
  const capture = await beginAcpConversationCapture({ root: path.join(base, "alias", "spool"),
    harness: "cursor", jobId: jobId(), sessionKey: "cursor-acp:x", prompt: "task" });
  assert.ok(capture.issues.includes("capture_path_bounds"));
  assert.deepEqual(await readdir(path.join(base, "real", "spool")), []);
});

test("unsafe existing root and harness modes are refused without chmod", async () => {
  for (const target of ["root", "harness"]) {
    for (const mode of [0o755, 0o770, 0o500, 0o1700]) {
      const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "acp-mode-")));
      const directory = target === "root" ? root : path.join(root, "cursor");
      if (target === "harness") await mkdir(directory, { mode: 0o700 });
      await chmod(directory, mode);
      const capture = await beginAcpConversationCapture({ root, harness: "cursor", jobId: jobId(), sessionKey: "cursor-acp:x", prompt: "task" });
      assert.ok(capture.issues.includes("capture_path_bounds"));
      assert.equal((await lstat(directory)).mode & 0o7777, mode);
    }
  }
});

test("foreign root, harness, and file ownership is refused without mutation", async (t) => {
  const uid = process.geteuid();
  for (const [target, checkIndex] of [["root", 1], ["harness", 2], ["file", 3]]) {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "acp-owner-")));
    await mkdir(path.join(root, "cursor"), { mode: 0o700 });
    const id = jobId();
    const file = path.join(root, "cursor", `${id}.json`);
    await writeFile(file, "unchanged", { mode: 0o600 });
    let checks = 0;
    const mocked = t.mock.method(process, "geteuid", () => ++checks === checkIndex ? uid + 1 : uid);
    try {
      const capture = await beginAcpConversationCapture({ root, harness: "cursor", jobId: id, sessionKey: "cursor-acp:x", prompt: "task" });
      assert.ok(capture.issues.includes("capture_path_bounds"), target);
      assert.equal(checks, checkIndex, target);
      assert.equal(await readFile(file, "utf8"), "unchanged");
      assert.equal((await lstat(root)).mode & 0o777, 0o700);
      assert.deepEqual(await readdir(path.join(root, "cursor")), [`${id}.json`]);
    } finally { mocked.mock.restore(); }
  }
});

test("existing terminal and pending files must have exact 0600 mode", async () => {
  for (const suffix of [".json", ".pending.json"]) {
    for (const mode of [0o400, 0o644, 0o700, 0o1600]) {
      const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "acp-file-")));
      await mkdir(path.join(root, "cursor"), { mode: 0o700 });
      const id = jobId();
      const file = path.join(root, "cursor", `${id}${suffix}`);
      await writeFile(file, "unchanged", { mode });
      await chmod(file, mode);
      const capture = await beginAcpConversationCapture({ root, harness: "cursor", jobId: id, sessionKey: "cursor-acp:x", prompt: "task" });
      assert.ok(capture.issues.includes("capture_path_bounds"));
      assert.equal(await readFile(file, "utf8"), "unchanged");
    }
  }
});

test("public validator rejects empty text and reversed partial pairs", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "acp-schema-")));
  const id = jobId();
  const capture = await beginAcpConversationCapture({ root, harness: "cursor", jobId: id, sessionKey: "cursor-acp:x", prompt: "task" });
  capture.appendResponse("answer");
  await capture.finalize("failed");
  const record = JSON.parse(await readFile(path.join(root, "cursor", `${id}.json`), "utf8"));
  assert.throws(() => validateConversationCapture({ ...record, messages: [...record.messages].reverse() }), /order/);
  for (const text of ["", "  "]) assert.throws(() => validateConversationCapture({ ...record, messages: [{ ...record.messages[0], text }] }), /messages/);
  for (const message of record.messages) validateConversationCapture({ ...record, messages: [message] });
});


test("partial normal write publishes only a valid atomic fallback and retains pending", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "acp-atomic-")));
  const id = jobId();
  let terminalAttempts = 0;
  const capture = await beginAcpConversationCapture({ root, harness: "cursor", jobId: id,
    sessionKey: "cursor-acp:x", prompt: "safe prompt", write: async (file, text, options) => {
      assert.notEqual(file, path.join(root, "cursor", `${id}.json`));
      if (file.endsWith(".tmp") && ++terminalAttempts === 1) {
        await writeFile(file, text.slice(0, 12), options);
        throw new Error("injected partial write");
      }
      await writeFile(file, text, options);
    } });
  capture.appendResponse("safe answer");
  await capture.finalize("completed");
  const directory = path.join(root, "cursor");
  const terminal = JSON.parse(await readFile(path.join(directory, `${id}.json`), "utf8"));
  validateConversationCapture(terminal);
  assert.equal(terminal.captureState, "incomplete");
  assert.equal(terminal.messages[0].text, "safe prompt");
  assert.equal(JSON.parse(await readFile(path.join(directory, `${id}.pending.json`), "utf8")).messages[0].text, "safe prompt");
  assert.equal((await readdir(directory)).some(file => file.endsWith(".tmp")), false);
});

test("partial normal and fallback writes leave no terminal and allow retry", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "acp-atomic-retry-")));
  const id = jobId();
  let failWrites = true;
  let partialWrites = 0;
  const capture = await beginAcpConversationCapture({ root, harness: "cursor", jobId: id,
    sessionKey: "cursor-acp:x", prompt: "safe prompt", write: async (file, text, options) => {
      assert.notEqual(file, path.join(root, "cursor", `${id}.json`));
      if (file.endsWith(".tmp") && failWrites) {
        ++partialWrites;
        await writeFile(file, text.slice(0, 12), options);
        throw new Error("injected partial write");
      }
      await writeFile(file, text, options);
    } });
  capture.appendResponse("safe answer");
  await capture.finalize("completed");
  const directory = path.join(root, "cursor");
  assert.equal(partialWrites, 2);
  assert.deepEqual(await readdir(directory), [`${id}.pending.json`]);
  assert.equal(JSON.parse(await readFile(path.join(directory, `${id}.pending.json`), "utf8")).messages[0].text, "safe prompt");
  failWrites = false;
  await capture.finalize("completed");
  const terminal = JSON.parse(await readFile(path.join(directory, `${id}.json`), "utf8"));
  validateConversationCapture(terminal);
  assert.equal(terminal.messages[0].text, "safe prompt");
  assert.equal(terminal.messages[1].text, "safe answer");
  assert.equal((await readdir(directory)).some(file => file.endsWith(".tmp")), false);
});


test("password-bearing URI schemes are filtered across chunks and long tails", async () => {
  // Runtime-only negative fixtures, with a reserved non-resolving host.
  const syntheticUri = (scheme, username = "synthetic-user") => {
    const fixtureValue = ["synthetic", "fixture", "value"].join("-");
    const host = "archive-fixture.invalid";
    return `${scheme}://${username}:${fixtureValue}@${host}/example`;
  };
  const uris = ["postgres", "postgresql", "mysql", "mongodb+srv", "jdbc:postgresql"].map(scheme => syntheticUri(scheme));
  uris.push(syntheticUri("redis", ""));
  for (const uri of uris) {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "acp-uri-")));
    const id = jobId();
    const capture = await beginAcpConversationCapture({ root, harness: "cursor", jobId: id,
      sessionKey: "cursor-acp:x", prompt: "safe prompt" });
    capture.appendResponse("An ordinary sentence. ".repeat(5000) + "DATABASE_URL=");
    const split = uri.indexOf(":" + ["synthetic", "fixture"].join("-"));
    capture.appendResponse(uri.slice(0, split + 4));
    capture.appendResponse(uri.slice(split + 4));
    const result = await capture.finalize("completed");
    assert.equal(result.state, "filtered", uri.split(":")[0]);
    const record = JSON.parse(await readFile(path.join(root, "cursor", `${id}.json`), "utf8"));
    assert.deepEqual(record.messages.map(message => message.text), ["safe prompt"]);
  }
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "acp-uri-safe-")));
  const id = jobId();
  const safe = "https://example.com/path postgresql://archive-fixture.invalid/example mongodb+srv://synthetic-user@archive-fixture.invalid/example redis://archive-fixture.invalid/0";
  const capture = await beginAcpConversationCapture({ root, harness: "cursor", jobId: id,
    sessionKey: "cursor-acp:x", prompt: "safe prompt" });
  capture.appendResponse(safe);
  assert.equal((await capture.finalize("completed")).state, "complete");
  const record = JSON.parse(await readFile(path.join(root, "cursor", `${id}.json`), "utf8"));
  assert.equal(record.messages[1].text, safe);
  assert.throws(() => validateConversationCapture({ ...record,
    messages: [{ ...record.messages[0], text: "password" + "=" + "postgresql://archive-fixture.invalid/example" }] }), /messages/);
});


test("short sensitive assignment values are filtered across chunks", async () => {
  const keys = ["password", "passwd", "secret", "token", "api_key", "api-key", "apikey",
    "private_key", "private-key", "privatekey", "authorization", "DB_PASS", "TLS_KEY",
    "SERVICE_CREDENTIAL", "SERVICE_CREDENTIALS", "X-Auth-Key", "cf-access-client-id", "proxy-authorization"];
  for (const key of keys) {
    for (const size of [1, 2, 3]) {
      const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "acp-short-value-")));
      const id = jobId();
      const capture = await beginAcpConversationCapture({ root, harness: "cursor", jobId: id,
        sessionKey: "cursor-acp:x", prompt: "safe prompt" });
      capture.appendResponse("An ordinary sentence. ".repeat(5000) + key);
      capture.appendResponse("=");
      capture.appendResponse("x".repeat(size));
      assert.equal((await capture.finalize("completed")).state, "filtered", `${key}:${size}`);
      const record = JSON.parse(await readFile(path.join(root, "cursor", `${id}.json`), "utf8"));
      assert.deepEqual(record.messages.map(message => message.text), ["safe prompt"]);
    }
  }
  const prose = "Discuss password and token policies without including any values.";
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "acp-short-prose-")));
  const id = jobId();
  const capture = await beginAcpConversationCapture({ root, harness: "cursor", jobId: id,
    sessionKey: "cursor-acp:x", prompt: prose });
  capture.appendResponse(prose);
  assert.equal((await capture.finalize("completed")).state, "complete");
});


test("capture inherits established standalone credential classes from the redactor", async () => {
  const values = ["ASIA", "AGPA", "AIDA", "AROA", "ANPA"].map(prefix => prefix + "A".repeat(16));
  values.push("AI" + "za" + "x".repeat(30));
  values.push(...["rk", "pk"].map(prefix => prefix + "-" + "a".repeat(20)));
  for (const value of values) {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "acp-redactor-class-")));
    const id = jobId();
    const capture = await beginAcpConversationCapture({ root, harness: "cursor", jobId: id,
      sessionKey: "cursor-acp:x", prompt: "safe prompt" });
    capture.appendResponse("An ordinary sentence. ".repeat(5000) + value);
    assert.equal((await capture.finalize("completed")).state, "filtered");
    const record = JSON.parse(await readFile(path.join(root, "cursor", `${id}.json`), "utf8"));
    assert.deepEqual(record.messages.map(message => message.text), ["safe prompt"]);
  }
});


test("near-limit privacy scans finish within a child watchdog", () => {
  const program = `
    import { AcpConversationCapture } from './acp-runtime/conversation-capture.mjs';
    import { redactSensitive, redactText } from './acp-runtime/redaction.mjs';
    const limit = 8 * 1024 * 1024 - 1024;
    let text;
    for (const unit of ['x', 'x-', 'x.']) {
      text = unit.repeat(Math.floor(limit / unit.length));
      const capture = new AcpConversationCapture({});
      capture.setPrompt(text);
      if (capture.prompt !== text || redactText(text) !== text) throw new Error('ordinary text changed');
    }
    const uri = 'postgresql' + '://' + 'synthetic' + ':' + 'value' + '@' + 'archive-fixture.invalid/example';
    for (const suffix of [uri, 'DB_PASS' + '=' + 'x']) {
      const capture = new AcpConversationCapture({}); capture.setPrompt(text + ' ' + suffix);
      if (capture.prompt || redactText(text + ' ' + suffix) === text + ' ' + suffix) throw new Error('late credential retained');
    }
    const safe = text + ' https://archive-fixture.invalid/path';
    const capture = new AcpConversationCapture({}); capture.setPrompt(safe);
    if (capture.prompt !== safe) throw new Error('safe URL changed');
    console.log('bounded scans passed');
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program], {
    cwd: new URL('../../', import.meta.url), encoding: 'utf8', timeout: 10000,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'bounded scans passed');
});

test("linear generic and URI scans preserve redactor output", () => {
  const value = ['synthetic', 'value'].join('-');
  for (const name of ['DB_PASS', '--DB_PASS', 'SERVICE_CREDENTIALS']) {
    assert.equal(redactText(name + '=' + value), name + '=[redacted]');
    assert.equal(redactText('export ' + name + '=' + value), 'export ' + name + '=[redacted]');
  }
  assert.equal(redactText('NOTE=' + 'DB_PASS' + '=' + value), 'NOTE=DB_PASS=[redacted]');
  const scheme = 'postgresql' + '://';
  assert.equal(redactText(scheme + 'synthetic' + ':' + value + '@archive-fixture.invalid'),
    scheme + '[redacted]@archive-fixture.invalid');
  const safe = 'OTHER=ordinary https://archive-fixture.invalid/path';
  assert.equal(redactText(safe), safe);
});


test("repeated credential labels finish within a child watchdog", () => {
  const program = `
    import { AcpConversationCapture } from './acp-runtime/conversation-capture.mjs';
    let text;
    for (const unit of ['token_', 'KEY_', 'token']) {
      text = unit.repeat(1000000);
      const capture = new AcpConversationCapture({}); capture.setPrompt(text);
      if (capture.prompt !== text) throw new Error('ordinary labels changed');
      const unsafe = new AcpConversationCapture({}); unsafe.setPrompt(text + ' ' + 'DB_PASS' + '=' + 'x');
      if (unsafe.prompt) throw new Error('late assignment retained');
    }
    const blank = 'token' + ' '.repeat(1000000);
    const plain = new AcpConversationCapture({}); plain.setPrompt(blank);
    if (plain.prompt !== blank) throw new Error('ordinary whitespace changed');
    const assigned = new AcpConversationCapture({}); assigned.setPrompt(blank + '=' + 'x');
    if (assigned.prompt) throw new Error('spaced assignment retained');
    const uri = 'POSTGRESQL' + '://' + 'synthetic' + ':' + 'value' + '@' + 'archive-fixture.invalid';
    const unsafe = new AcpConversationCapture({}); unsafe.setPrompt(text + ' ' + uri);
    if (unsafe.prompt) throw new Error('late URI retained');
    console.log('repeated labels passed');
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program], {
    cwd: new URL('../../', import.meta.url), encoding: 'utf8', timeout: 10000,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'repeated labels passed');
});


test("prefixed assignment labels preserve prior policy", () => {
  for (const name of ['mytokenSuffix', 'prefix_passwordSuffix', 'service_api_key_extra',
    'service_private_key_suffix', 'DB_PASS', 'prefix_KEY_suffix', '--DB_PASS']) {
    const capture = new AcpConversationCapture({}); capture.setPrompt(name + '=' + 'synthetic');
    assert.equal(capture.prompt, '', name);
  }
  for (const name of ['monkey', 'passage', 'ordinary', 'credentialish']) {
    const text = name + '=' + 'synthetic';
    const capture = new AcpConversationCapture({}); capture.setPrompt(text);
    assert.equal(capture.prompt, text, name);
  }
  const capture = new AcpConversationCapture({});
  capture.setPrompt('token' + ' \t' + String.fromCharCode(34) + ' \t=' + 'x');
  assert.equal(capture.prompt, '');
});


test("JWT and private-key marker scans finish within a child watchdog", () => {
  const program = String.raw`
    import { AcpConversationCapture } from './acp-runtime/conversation-capture.mjs';
    import { redactSensitive, redactText } from './acp-runtime/redaction.mjs';
    const limit = 8 * 1024 * 1024 - 1024;
    let text;
    for (const unit of ['eyJ-', '-----BEGIN ']) {
      text = unit.repeat(Math.floor(limit / unit.length));
      const capture = new AcpConversationCapture({}); capture.setPrompt(text);
      if (capture.prompt !== text || redactText(text) !== text) throw new Error('ordinary markers changed');
    }
    const part = 'ey' + 'J' + 'a'.repeat(12);
    const jwt = part + '.' + part + '.' + 'b'.repeat(12);
    const header = '-'.repeat(5) + 'BEGIN ' + 'RSA ' + 'PRIVATE ' + 'KEY' + '-'.repeat(5);
    for (const secret of [jwt, header]) {
      const capture = new AcpConversationCapture({}); capture.setPrompt(text + '\n' + secret);
      if (capture.prompt) throw new Error('late credential retained');
    }
    const unclosed = (header + '\n').repeat(100000);
    if (redactSensitive(unclosed) !== unclosed) throw new Error('complete-block policy changed');
    console.log('bounded marker scans passed');
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program], {
    cwd: new URL('../../', import.meta.url), encoding: 'utf8', timeout: 10000,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'bounded marker scans passed');
});

test("bounded JWT and PEM scans preserve thresholds and redaction output", () => {
  const part = 'ey' + 'J' + 'a'.repeat(12), short = 'ey' + 'J' + 'a';
  const jwt = part + '.' + part + '.' + 'b'.repeat(12);
  assert.equal(redactText('context-' + jwt), 'context-[redacted jwt]');
  const shortJwt = short + '.' + short + '.b';
  assert.equal(redactText(shortJwt), shortJwt);
  const capture = new AcpConversationCapture({}); capture.setPrompt(shortJwt);
  assert.equal(capture.prompt, '');
  const header = '-'.repeat(5) + 'BEGIN ' + 'RSA ' + 'PRIVATE ' + 'KEY' + '-'.repeat(5);
  const end = header.replace('BEGIN', 'END');
  const closed = header + '\n' + 'synthetic body' + '\n' + end;
  assert.equal(redactSensitive('before ' + closed + ' after'), 'before [redacted private key] after');
  assert.equal(redactSensitive(header), header);
  assert.equal(redactText(header), '[redacted private key]');
});
