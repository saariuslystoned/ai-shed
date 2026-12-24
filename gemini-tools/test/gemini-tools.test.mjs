import "../../acp-runtime/test/isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildChildEnv,
  createGeminiToolsClient,
  DEFAULT_KEYCHAIN_ACCOUNT,
  DEFAULT_KEYCHAIN_SERVICE,
  DEFAULT_RESEARCH_AGENT,
  DEFAULT_VIDEO_MODEL,
  ensureTrustedOutputRoot,
  MAX_RESEARCH_AGENT,
  readApiKeyFile,
  resolveCredentials,
  resolveOutputRoot,
  resolveSafeOutputTarget,
  resolveScopePolicy,
  stageAuthorizedInputs,
  validateMediaInput,
} from "../client.mjs";
import { createServerHandler, handle, TOOLS } from "../server.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SERVER_PATH = path.join(REPO_ROOT, "gemini-tools", "server.mjs");

function makeMockExec(handler) {
  const calls = [];
  const execImpl = async (file, args, options) => {
    calls.push({ file, args: [...args], options });
    const res = await handler(file, args, options, calls.length);
    return {
      error: res.error ?? null,
      exitCode: res.exitCode ?? (res.error ? 1 : 0),
      errorCode: res.errorCode ?? null,
      killed: Boolean(res.killed),
      signal: res.signal ?? null,
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
    };
  };
  return { execImpl, calls };
}

async function makeTempDir(prefix = "gemini-tools-test-") {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

test("MCP protocol lifecycle: initialize, ping, tools/list, and error codes", async () => {
  const dispatch = createServerHandler({
    env: { GEMINI_TOOLS_DISABLED: "1" },
    platform: "linux",
  });

  const init = await dispatch({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18" },
  });
  assert.equal(init.result.serverInfo.name, "gemini-tools");
  assert.equal(init.result.protocolVersion, "2025-06-18");

  const ping = await dispatch({ jsonrpc: "2.0", id: 2, method: "ping" });
  assert.deepEqual(ping.result, {});

  const notif = await dispatch({ jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(notif, null);

  const list = await dispatch({ jsonrpc: "2.0", id: 3, method: "tools/list" });
  const names = list.result.tools.map((t) => t.name);
  assert.deepEqual(names, [
    "gemini_tools_readiness",
    "gemini_image",
    "gemini_analyze",
    "gemini_transcribe",
    "gemini_tts",
    "gemini_video",
    "gemini_research_start",
    "gemini_research_status",
  ]);
  assert.equal(list.result.tools.length, TOOLS.length);

  const byName = new Map(list.result.tools.map((t) => [t.name, t]));
  for (const destructiveName of ["gemini_image", "gemini_transcribe", "gemini_tts", "gemini_video"]) {
    assert.equal(byName.get(destructiveName).annotations.destructiveHint, true, `${destructiveName} must be marked destructiveHint: true`);
  }
  for (const nonDestructiveName of ["gemini_tools_readiness", "gemini_analyze", "gemini_research_start", "gemini_research_status"]) {
    assert.equal(byName.get(nonDestructiveName).annotations.destructiveHint, false, `${nonDestructiveName} must remain destructiveHint: false`);
  }

  const unknownTool = await dispatch({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "gemini_nonexistent", arguments: {} },
  });
  assert.equal(unknownTool.error.code, -32602);

  const badArgs = await dispatch({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "gemini_image", arguments: ["not-an-object"] },
  });
  assert.equal(badArgs.error.code, -32602);

  const unknownMethod = await dispatch({ jsonrpc: "2.0", id: 6, method: "resources/list" });
  assert.equal(unknownMethod.error.code, -32601);

  const invalidReq = await dispatch({ id: 7, method: "ping" });
  assert.equal(invalidReq.error.code, -32600);
});

test("readiness reports binary, version, whoami, credential presence without exposing key value", async () => {
  const secretKey = "AIzaSyTestReadinessSecretKey1234567890ABCD";
  const { execImpl, calls } = makeMockExec((file, args) => {
    if (args[0] === "--version") {
      return { stdout: "gemini-api 0.5.0\nBuilt: 2026-11-20T00:48:16Z\n" };
    }
    if (args[0] === "whoami") {
      return {
        stdout: JSON.stringify({
          credentials: { "api-key": { source: "unset", value: "(not set)" } },
          global_parameters: { "api-version": { source: "default", value: "v1beta" } },
        }),
      };
    }
    throw new Error(`Unexpected call: ${file} ${args.join(" ")}`);
  });

  const res = await handle(
    { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "gemini_tools_readiness", arguments: {} } },
    {
      env: {
        GEMINI_API_KEY: secretKey,
        GEMINI_API_BIN: "/opt/bin/gemini-api",
        OPENAI_API_KEY: "sk-proj-should-never-enter-child-env-123456789",
      },
      platform: "linux",
      execImpl,
    },
  );

  assert.equal(res.result.isError, false);
  const payload = res.result.structuredContent;
  assert.equal(payload.ready, true);
  assert.equal(payload.rawValueExposed, false);
  assert.equal(payload.binary.available, true);
  assert.equal(payload.binary.configured, "/opt/bin/gemini-api");
  assert.equal(payload.binary.version, "gemini-api 0.5.0");
  assert.equal(payload.binary.whoamiAvailable, true);
  assert.equal(payload.binary.apiVersion, "v1beta");
  assert.equal(payload.credentials.present, true);
  assert.equal(payload.credentials.source, "env");
  assert.equal(payload.scopes.tts, false);
  assert.equal(payload.scopes.video, false);
  assert.equal(payload.scopes.deepResearchMax, false);
  assert.equal(payload.scopes.maxImageSize, "2K");
  assert.equal(JSON.stringify(payload).includes(secretKey), false);

  // Readiness must NEVER pass GEMINI_API_KEY or unrelated parent secrets into child env.
  assert.equal(calls.length, 2);
  assert.ok(calls[1].args.includes("--no-keyring"));
  for (const call of calls) {
    assert.equal(call.options.env.GEMINI_API_KEY, undefined);
    assert.equal(call.options.env.OPENAI_API_KEY, undefined);
    assert.equal(call.options.env.GEMINI_NO_KEYRING, "true");
  }
});

test("readiness handles missing binary, missing credentials, and disabled flag", async () => {
  const { execImpl } = makeMockExec(() => ({ error: new Error("ENOENT"), errorCode: "ENOENT", exitCode: null }));
  const client = createGeminiToolsClient({
    env: {},
    platform: "linux",
    execImpl,
  });
  const missing = await client.readiness();
  assert.equal(missing.ready, false);
  assert.equal(missing.binary.available, false);
  assert.equal(missing.binary.error, "binary-not-found");
  assert.equal(missing.credentials.present, false);
  assert.equal(missing.credentials.source, "none");

  const disabledClient = createGeminiToolsClient({
    env: { GEMINI_TOOLS_DISABLED: "1", GEMINI_API_KEY: "AIzaSyDisabled1234567890123456789012345" },
    platform: "linux",
    execImpl: makeMockExec(() => ({ stdout: "gemini-api 0.5.0\n" })).execImpl,
  });
  const disabled = await disabledClient.readiness();
  assert.equal(disabled.ready, false);
  assert.equal(disabled.disabled, true);
  assert.equal(disabled.credentials.present, false);
  assert.equal(disabled.credentials.source, "disabled");
});

test("credential resolution supports macOS Keychain defaults and custom service/account", async () => {
  const { execImpl, calls } = makeMockExec((file, args) => {
    assert.equal(file, "/usr/bin/security");
    assert.deepEqual(args, [
      "find-generic-password",
      "-s",
      DEFAULT_KEYCHAIN_SERVICE,
      "-a",
      DEFAULT_KEYCHAIN_ACCOUNT,
      "-w",
    ]);
    return { stdout: "AIzaSyKeychainSecret12345678901234567890\n" };
  });

  const creds = await resolveCredentials({}, { platform: "darwin", execImpl });
  assert.equal(creds.present, true);
  assert.equal(creds.source, "keychain");
  assert.equal(creds.keychainService, DEFAULT_KEYCHAIN_SERVICE);
  assert.equal(creds.keychainAccount, DEFAULT_KEYCHAIN_ACCOUNT);
  assert.equal(creds.apiKey, "AIzaSyKeychainSecret12345678901234567890");
  assert.equal(calls.length, 1);

  const custom = makeMockExec((file, args) => {
    assert.deepEqual(args, ["find-generic-password", "-s", "custom-svc", "-a", "custom-acct", "-w"]);
    return { stdout: "AIzaSyCustomKeychain12345678901234567890\n" };
  });
  const credsCustom = await resolveCredentials(
    { GEMINI_TOOLS_KEYCHAIN_SERVICE: "custom-svc", GEMINI_TOOLS_KEYCHAIN_ACCOUNT: "custom-acct" },
    { platform: "darwin", execImpl: custom.execImpl },
  );
  assert.equal(credsCustom.present, true);
  assert.equal(credsCustom.source, "keychain");
  assert.equal(credsCustom.keychainService, "custom-svc");
  assert.equal(credsCustom.keychainAccount, "custom-acct");

  // Non-darwin platforms never invoke /usr/bin/security.
  let linuxCalled = false;
  const linuxCreds = await resolveCredentials({}, {
    platform: "linux",
    execImpl: async () => {
      linuxCalled = true;
      return { exitCode: 0, stdout: "nope" };
    },
  });
  assert.equal(linuxCalled, false);
  assert.equal(linuxCreds.present, false);
  assert.equal(linuxCreds.source, "none");
});

test("GEMINI_TOOLS_API_KEY_FILE enforces mode 0600 regular non-symlink file and fails closed", async () => {
  const dir = await makeTempDir();
  const validPath = path.join(dir, "gemini.key");
  await fs.writeFile(validPath, "AIzaSyFileKeySecret12345678901234567890\n", { mode: 0o600 });
  await fs.chmod(validPath, 0o600);

  const okCreds = await resolveCredentials({ GEMINI_TOOLS_API_KEY_FILE: validPath }, { platform: "linux" });
  assert.equal(okCreds.present, true);
  assert.equal(okCreds.source, "file");
  assert.equal(okCreds.apiKey, "AIzaSyFileKeySecret12345678901234567890");

  // Insecure permissions (0644) must fail closed even if GEMINI_API_KEY is also set.
  const loosePath = path.join(dir, "loose.key");
  await fs.writeFile(loosePath, "AIzaSyLooseKey1234567890123456789012345\n", { mode: 0o644 });
  await fs.chmod(loosePath, 0o644);
  const looseCreds = await resolveCredentials(
    { GEMINI_TOOLS_API_KEY_FILE: loosePath, GEMINI_API_KEY: "AIzaSyFallbackMustNotBeUsed1234567890" },
    { platform: "linux" },
  );
  assert.equal(looseCreds.present, false);
  assert.equal(looseCreds.reason, "api-key-file-insecure");
  assert.equal(looseCreds.apiKey, null);

  // Symlink must fail closed.
  const linkPath = path.join(dir, "link.key");
  await fs.symlink(validPath, linkPath);
  const linkCreds = await resolveCredentials(
    { GEMINI_TOOLS_API_KEY_FILE: linkPath, GEMINI_API_KEY: "AIzaSyFallbackMustNotBeUsed1234567890" },
    { platform: "linux" },
  );
  assert.equal(linkCreds.present, false);
  assert.equal(linkCreds.reason, "api-key-file-symlink");

  // Relative path fails closed.
  const relRes = await readApiKeyFile("relative/key.txt", { platform: "linux" });
  assert.equal(relRes.ok, false);
  assert.equal(relRes.reason, "api-key-file-invalid");

  // Empty file fails closed.
  const emptyPath = path.join(dir, "empty.key");
  await fs.writeFile(emptyPath, "   \n", { mode: 0o600 });
  await fs.chmod(emptyPath, 0o600);
  const emptyRes = await readApiKeyFile(emptyPath, { platform: "linux" });
  assert.equal(emptyRes.ok, false);
  assert.equal(emptyRes.reason, "api-key-file-empty");

  // Oversized file fails closed.
  const bigPath = path.join(dir, "big.key");
  await fs.writeFile(bigPath, "A".repeat(5000), { mode: 0o600 });
  await fs.chmod(bigPath, 0o600);
  const bigRes = await readApiKeyFile(bigPath, { platform: "linux" });
  assert.equal(bigRes.ok, false);
  assert.equal(bigRes.reason, "api-key-file-too-large");
});

test("buildChildEnv strictly allowlists env vars and never leaks unrelated tokens", () => {
  const child = buildChildEnv(
    {
      PATH: "/usr/bin:/bin",
      HOME: "/tmp/fakehome",
      OPENAI_API_KEY: "sk-proj-leak",
      GITHUB_TOKEN: "ghp_123456789012345678901234567890",
      AWS_SECRET_ACCESS_KEY: "super-secret-aws",
      CF_ACCESS_CLIENT_SECRET: "cf-secret",
      GEMINI_API_VERSION: "v1beta",
    },
    { apiKey: "AIzaSyOnlyGeminiKey12345678901234567890" },
  );
  assert.equal(child.GEMINI_API_KEY, "AIzaSyOnlyGeminiKey12345678901234567890");
  assert.equal(child.GEMINI_NO_KEYRING, "true");
  assert.equal(child.NO_COLOR, "1");
  assert.equal(child.GEMINI_API_VERSION, "v1beta");
  assert.ok(child.PATH.includes("/tmp/fakehome/.local/bin"));
  assert.equal(child.OPENAI_API_KEY, undefined);
  assert.equal(child.GITHUB_TOKEN, undefined);
  assert.equal(child.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(child.CF_ACCESS_CLIENT_SECRET, undefined);
});

test("gemini_image constructs safe argv, blocks flag injection, enforces 4K scope gate and output sandboxing", async () => {
  const outRoot = await makeTempDir("gemini-out-");
  const refPath = path.join(outRoot, "ref.png");
  await fs.writeFile(refPath, Buffer.from("89504e470d0a1a0a", "hex"));
  const secretKey = "AIzaSyImageKeySecret12345678901234567890";
  const { execImpl, calls } = makeMockExec(() => ({
    stdout: JSON.stringify({
      kind: "image",
      path: path.join(outRoot, "sub", "hero.jpg"),
      size_bytes: 20480,
      mime_type: "image/jpeg",
      response_id: "v1_img_123",
      status: "completed",
    }),
  }));

  const client = createGeminiToolsClient({
    env: { GEMINI_API_KEY: secretKey, GEMINI_TOOLS_OUTPUT_DIR: outRoot },
    platform: "linux",
    execImpl,
  });

  // Flag-like prompt is isolated behind `--`.
  const res = await client.image({
    prompt: "--help draw a sunset",
    inputPaths: ["files/abc123", refPath],
    aspectRatio: "16:9",
    imageSize: "2K",
    model: "gemini-nano-banana-2.1",
    outputMimeType: "image/jpeg",
    previousInteractionId: "v1_prev_999",
    outputDir: "sub",
    filename: "hero.jpg",
  });
  assert.equal(res.status, "ok");
  assert.equal(res.responseId, "v1_img_123");
  assert.equal(res.sizeBytes, 20480);
  assert.equal(res.mimeType, "image/jpeg");

  assert.equal(calls.length, 1);
  const { args, options } = calls[0];
  assert.equal(args[0], "image");
  assert.ok(args.includes("--no-keyring"));
  assert.ok(args.includes("--no-interactive"));
  assert.ok(args.includes("--agent-mode"));
  assert.ok(args.includes("-o") && args[args.indexOf("-o") + 1] === "json");
  assert.equal(args[args.indexOf("--aspect-ratio") + 1], "16:9");
  assert.equal(args[args.indexOf("--image-size") + 1], "2K");
  assert.equal(args[args.indexOf("-m") + 1], "gemini-nano-banana-2.1");
  assert.equal(args[args.indexOf("--output-mime-type") + 1], "image/jpeg");
  assert.equal(args[args.indexOf("--previous-interaction-id") + 1], "v1_prev_999");
  const outArg = args[args.indexOf("--out") + 1];
  const expectedSubDir = path.join(await fs.realpath(outRoot), "sub");
  assert.equal(path.dirname(path.dirname(outArg)), expectedSubDir);
  assert.match(path.basename(path.dirname(outArg)), /^\.stage-/);
  assert.equal(path.basename(outArg), "hero.jpg");
  assert.equal(options.cwd, path.dirname(outArg));
  assert.equal(args[args.length - 2], "--");
  assert.equal(args[args.length - 1], "--help draw a sunset");
  assert.equal(args.includes("--api-key"), false);
  assert.equal(options.env.GEMINI_API_KEY, secretKey);

  // 4K image requires elevation.
  const gated4k = await client.image({ prompt: "banner", imageSize: "4K" });
  assert.equal(gated4k.status, "error");
  assert.equal(gated4k.code, "SCOPE_DISABLED");
  assert.equal(gated4k.enableEnv, "GEMINI_TOOLS_ALLOW_4K_IMAGE=1");
  assert.equal(calls.length, 1);

  // Elevated 4K succeeds.
  const elevatedClient = createGeminiToolsClient({
    env: { GEMINI_API_KEY: secretKey, GEMINI_TOOLS_OUTPUT_DIR: outRoot, GEMINI_TOOLS_ALLOW_4K_IMAGE: "1" },
    platform: "linux",
    execImpl,
  });
  const ok4k = await elevatedClient.image({ prompt: "banner", imageSize: "4K" });
  assert.equal(ok4k.status, "ok");
  assert.equal(calls.length, 2);
});

test("output path sandboxing rejects .. traversal, out-of-root paths, bad filenames, and symlink escapes", async () => {
  const outRoot = await makeTempDir("gemini-sandbox-");
  const outsideDir = await makeTempDir("gemini-outside-");
  const env = { GEMINI_TOOLS_OUTPUT_DIR: outRoot };

  for (const badDir of ["../escape", "sub/../../escape", outsideDir, "/etc", "dir\0null"]) {
    const res = await resolveSafeOutputTarget({ outputDir: badDir }, env);
    assert.equal(res.ok, false, `expected rejection for outputDir=${JSON.stringify(badDir)}`);
  }

  for (const badName of ["../evil.png", "a/b.png", "a\\b.png", ".hidden", "..", "-flag.png", "bad\0.png"]) {
    const res = await resolveSafeOutputTarget({ filename: badName }, env);
    assert.equal(res.ok, false, `expected rejection for filename=${JSON.stringify(badName)}`);
  }

  // Symlinked subdirectory inside outRoot pointing outside must be rejected.
  await fs.symlink(outsideDir, path.join(outRoot, "escape-link"));
  const symDirRes = await resolveSafeOutputTarget({ outputDir: "escape-link" }, env);
  assert.equal(symDirRes.ok, false);
  assert.match(symDirRes.error, /symbolic link/);

  // Symlinked target file inside outRoot pointing outside must be rejected.
  const targetOutsideFile = path.join(outsideDir, "secret.txt");
  await fs.writeFile(targetOutsideFile, "keep");
  await fs.symlink(targetOutsideFile, path.join(outRoot, "link.png"));
  const symFileRes = await resolveSafeOutputTarget({ filename: "link.png" }, env);
  assert.equal(symFileRes.ok, false);
  assert.match(symFileRes.error, /symbolic link/);
});

test("gemini_analyze supports analyze mode and schema-constrained generate mode", async () => {
  const secretKey = "AIzaSyAnalyzeKeySecret1234567890123456789";
  const { execImpl, calls } = makeMockExec((_file, args) => {
    if (args[0] === "analyze") {
      return {
        stdout: JSON.stringify({
          id: "v1_an_1",
          status: "completed",
          model: "gemini-4-hydrogen",
          steps: [
            { type: "thought", content: [{ type: "text", text: "internal" }] },
            { type: "model_output", content: [{ type: "text", text: "Summary line 1.\n" }, { type: "text", text: "Summary line 2." }] },
          ],
          usage: { total_tokens: 42 },
        }),
      };
    }
    return {
      stdout: JSON.stringify({
        id: "v1_gen_2",
        status: "completed",
        model: "gemini-4-hydrogen",
        steps: [
          { type: "model_output", content: [{ type: "text", text: '{"findings":["ok"]}' }] },
        ],
      }),
    };
  });

  const inputDir = await makeTempDir("gemini-analyze-in-");
  const reportPdf = path.join(inputDir, "report.pdf");
  await fs.writeFile(reportPdf, "%PDF-1.4\n");

  const client = createGeminiToolsClient({
    env: { GEMINI_API_KEY: secretKey, GEMINI_TOOLS_ALLOWED_INPUT_DIRS: inputDir },
    platform: "linux",
    execImpl,
  });

  const plain = await client.analyze({
    question: "Summarize these inputs",
    inputs: [reportPdf, "files/doc42", "https://youtu.be/dQw4w9WgXcQ"],
    system: "Be concise.",
  });
  assert.equal(plain.status, "ok");
  assert.equal(plain.command, "analyze");
  assert.equal(plain.text, "Summary line 1.\nSummary line 2.");
  assert.deepEqual(plain.usage, { total_tokens: 42 });
  assert.equal(calls[0].args[0], "analyze");
  assert.equal(calls[0].args.includes("--stream=false"), false);
  assert.equal(calls[0].args.includes("--body"), false);
  assert.equal(calls[0].args[calls[0].args.length - 2], "--");

  const structured = await client.analyze({
    question: "Extract findings",
    inputs: ["files/doc42"],
    schema: {
      type: "object",
      properties: { findings: { type: "array", items: { type: "string" } } },
      required: ["findings"],
    },
  });
  assert.equal(structured.status, "ok");
  assert.equal(structured.command, "generate");
  assert.deepEqual(structured.parsedJson, { findings: ["ok"] });
  assert.equal(calls[1].args[0], "generate");
  assert.ok(calls[1].args.includes("--stream=false"));
  const bodyIdx = calls[1].args.indexOf("--body");
  assert.ok(bodyIdx > 0);
  const parsedBody = JSON.parse(calls[1].args[bodyIdx + 1]);
  assert.equal(parsedBody.store, false);
  assert.equal(parsedBody.response_format.mime_type, "application/json");
  assert.deepEqual(parsedBody.response_format.schema.required, ["findings"]);

  // Non-YouTube URL rejected.
  const badUrl = await client.analyze({ question: "Read this", inputs: ["https://example.com/a.pdf"] });
  assert.equal(badUrl.status, "error");
  assert.equal(badUrl.code, "VALIDATION_ERROR");

  // mimeType with >1 input rejected.
  const badMime = await client.analyze({
    question: "Compare",
    inputs: ["files/a", "files/b"],
    mimeType: "image/png",
  });
  assert.equal(badMime.status, "error");
  assert.equal(badMime.code, "VALIDATION_ERROR");
});

test("gemini_transcribe constructs argv and rejects YouTube URLs", async () => {
  const outRoot = await makeTempDir("gemini-transcribe-");
  const { execImpl, calls } = makeMockExec(() => ({
    stdout: JSON.stringify({
      model: "gemini-3.5-transcribe",
      format: "srt",
      results: [
        {
          input: "files/audio123",
          path: path.join(outRoot, "call.srt"),
          size_bytes: 1234,
          model: "gemini-3.5-transcribe",
          mime_type: "text/plain",
        },
      ],
    }),
  }));

  const client = createGeminiToolsClient({
    env: { GEMINI_API_KEY: "AIzaSyTranscribeKey12345678901234567890", GEMINI_TOOLS_OUTPUT_DIR: outRoot },
    platform: "linux",
    execImpl,
  });

  const ok = await client.transcribe({
    input: "files/audio123",
    format: "srt",
    noSpeakers: true,
    noTimestamps: true,
    filename: "call.srt",
  });
  assert.equal(ok.status, "ok");
  assert.equal(ok.format, "srt");
  assert.equal(ok.results.length, 1);
  assert.equal(ok.results[0].sizeBytes, 1234);
  assert.equal(calls[0].args[0], "transcribe");
  assert.ok(calls[0].args.includes("--no-speakers"));
  assert.ok(calls[0].args.includes("--no-timestamps"));
  assert.equal(calls[0].args[calls[0].args.indexOf("--format") + 1], "srt");

  const ytRejected = await client.transcribe({ input: "https://youtu.be/dQw4w9WgXcQ" });
  assert.equal(ytRejected.status, "error");
  assert.equal(ytRejected.code, "VALIDATION_ERROR");
});

test("gemini_tts and gemini_video enforce SCOPE_DISABLED by default and work when opted in", async () => {
  const outRoot = await makeTempDir("gemini-av-");
  const secretKey = "AIzaSyMediaAvSecret12345678901234567890";

  // Disabled by default: both tools return SCOPE_DISABLED without invoking CLI.
  let calledWhenDisabled = false;
  const disabledDispatch = createServerHandler({
    env: { GEMINI_API_KEY: secretKey, GEMINI_TOOLS_OUTPUT_DIR: outRoot },
    platform: "linux",
    execImpl: async () => {
      calledWhenDisabled = true;
      return { exitCode: 0, stdout: "{}" };
    },
  });

  const ttsDisabled = await disabledDispatch({
    jsonrpc: "2.0",
    id: 20,
    method: "tools/call",
    params: { name: "gemini_tts", arguments: { text: "Hello" } },
  });
  assert.equal(ttsDisabled.result.isError, true);
  assert.equal(ttsDisabled.result.structuredContent.code, "SCOPE_DISABLED");
  assert.equal(ttsDisabled.result.structuredContent.enableEnv, "GEMINI_TOOLS_ENABLE_MEDIA_AV=1");
  assert.equal(ttsDisabled.result.structuredContent.enableScope, "tts");

  const videoDisabled = await disabledDispatch({
    jsonrpc: "2.0",
    id: 21,
    method: "tools/call",
    params: { name: "gemini_video", arguments: { prompt: "Ocean waves" } },
  });
  assert.equal(videoDisabled.result.isError, true);
  assert.equal(videoDisabled.result.structuredContent.code, "SCOPE_DISABLED");
  assert.equal(videoDisabled.result.structuredContent.enableEnv, "GEMINI_TOOLS_ENABLE_MEDIA_AV=1");
  assert.equal(videoDisabled.result.structuredContent.enableScope, "video");
  assert.equal(calledWhenDisabled, false);

  // Enabled via GEMINI_TOOLS_ENABLE_MEDIA_AV=1.
  const { execImpl, calls } = makeMockExec((_file, args) => {
    if (args[0] === "tts") {
      return {
        stdout: JSON.stringify({
          model: "gemini-3.8-flash-tts",
          path: path.join(outRoot, "hello.wav"),
          mime_type: "audio/wav",
          size_bytes: 8000,
          sample_rate: 24000,
          channels: 1,
        }),
      };
    }
    if (args[0] === "video" && args.includes("--async")) {
      return { stdout: JSON.stringify({ id: "v1_vid_job_1", status: "queued" }) };
    }
    if (args[0] === "video" && args.includes("--resume")) {
      return {
        stdout: JSON.stringify({
          kind: "video",
          path: path.join(outRoot, "waves.mp4"),
          size_bytes: 990000,
          mime_type: "video/mp4",
          response_id: "v1_vid_job_1",
          status: "completed",
        }),
      };
    }
    throw new Error(`Unexpected: ${args.join(" ")}`);
  });

  const enabledClient = createGeminiToolsClient({
    env: {
      GEMINI_API_KEY: secretKey,
      GEMINI_TOOLS_OUTPUT_DIR: outRoot,
      GEMINI_TOOLS_ENABLE_MEDIA_AV: "1",
    },
    platform: "linux",
    execImpl,
  });

  const ttsOk = await enabledClient.tts({
    text: "Ready to ship.",
    voice: "Kore",
    language: "en-US",
    style: "calm and crisp",
    filename: "hello.wav",
  });
  assert.equal(ttsOk.status, "ok");
  assert.equal(ttsOk.sampleRate, 24000);
  assert.equal(calls[0].args[0], "tts");
  assert.equal(calls[0].args[calls[0].args.indexOf("-v") + 1], "Kore");
  assert.equal(calls[0].args[calls[0].args.length - 2], "--");

  const ttsConflict = await enabledClient.tts({
    text: "Hello",
    voice: "Kore",
    multiSpeaker: "Alice=Kore,Bob=Puck",
  });
  assert.equal(ttsConflict.status, "error");
  assert.equal(ttsConflict.code, "VALIDATION_ERROR");

  const vidAsync = await enabledClient.video({
    prompt: "Ocean waves at dawn",
    aspectRatio: "16:9",
    resolution: "1080p",
  });
  assert.equal(vidAsync.status, "ok");
  assert.equal(vidAsync.mode, "async");
  assert.equal(vidAsync.jobId, "v1_vid_job_1");
  assert.equal(vidAsync.model, DEFAULT_VIDEO_MODEL);
  assert.ok(calls[1].args.includes("--async"));
  assert.equal(calls[1].args[calls[1].args.indexOf("-m") + 1], DEFAULT_VIDEO_MODEL);

  const vid4kGated = await enabledClient.video({ prompt: "Ocean waves", resolution: "4k" });
  assert.equal(vid4kGated.status, "error");
  assert.equal(vid4kGated.code, "SCOPE_DISABLED");
  assert.equal(vid4kGated.enableEnv, "GEMINI_TOOLS_ALLOW_4K_VIDEO=1");

  const vidResume = await enabledClient.video({
    resumeId: "v1_vid_job_1",
    pollTimeout: "2m",
    filename: "waves.mp4",
  });
  assert.equal(vidResume.status, "ok");
  assert.equal(vidResume.mode, "resume");
  assert.equal(vidResume.jobId, "v1_vid_job_1");
  assert.equal(vidResume.mimeType, "video/mp4");
  assert.equal(calls[2].args[calls[2].args.indexOf("--resume") + 1], "v1_vid_job_1");
  assert.equal(calls[2].args[calls[2].args.indexOf("--poll-timeout") + 1], "2m");

  // Both prompt and resumeId -> rejected; neither -> rejected.
  assert.equal((await enabledClient.video({ prompt: "x", resumeId: "v1_abc" })).code, "VALIDATION_ERROR");
  assert.equal((await enabledClient.video({})).code, "VALIDATION_ERROR");
});

test("gemini_research_start and gemini_research_status enforce max gating, runId validation, and extract report text", async () => {
  const secretKey = "AIzaSyResearchSecret12345678901234567890";
  const { execImpl, calls } = makeMockExec((_file, args) => {
    if (args[0] === "agent" && args[1] === "run") {
      return { stdout: JSON.stringify({ id: "v1_dr_run_42", status: "queued" }) };
    }
    if (args[0] === "agent" && args[1] === "status") {
      return {
        stdout: JSON.stringify({
          id: "v1_dr_run_42",
          status: "completed",
          steps: [
            { type: "tool_call", content: [] },
            { type: "model_output", content: [{ type: "text", text: "# Report\n\nPart 1." }] },
            { type: "model_output", content: [{ type: "text", text: " Part 2." }] },
          ],
          usage: { total_input_tokens: 100, total_output_tokens: 500 },
        }),
      };
    }
    throw new Error(`Unexpected: ${args.join(" ")}`);
  });

  const client = createGeminiToolsClient({
    env: { GEMINI_API_KEY: secretKey },
    platform: "linux",
    execImpl,
  });

  const started = await client.researchStart({ prompt: "Compare WebRTC SFU architectures" });
  assert.equal(started.status, "ok");
  assert.equal(started.runId, "v1_dr_run_42");
  assert.equal(started.agent, DEFAULT_RESEARCH_AGENT);
  assert.deepEqual(calls[0].args, [
    "agent",
    "run",
    "--agent",
    DEFAULT_RESEARCH_AGENT,
    "--background",
    "--no-keyring",
    "--no-interactive",
    "--agent-mode",
    "-o",
    "json",
    "--",
    "Compare WebRTC SFU architectures",
  ]);

  // Max agent gated by default.
  const maxBlocked = await client.researchStart({
    prompt: "Deep analysis",
    agent: MAX_RESEARCH_AGENT,
  });
  assert.equal(maxBlocked.status, "error");
  assert.equal(maxBlocked.code, "SCOPE_DISABLED");
  assert.equal(maxBlocked.enableEnv, "GEMINI_TOOLS_ENABLE_DEEP_RESEARCH_MAX=1");
  assert.equal(maxBlocked.enableScope, "deep_research_max");

  // Max agent allowed when opted in.
  const maxClient = createGeminiToolsClient({
    env: { GEMINI_API_KEY: secretKey, GEMINI_TOOLS_ENABLE_DEEP_RESEARCH_MAX: "1" },
    platform: "linux",
    execImpl,
  });
  const maxOk = await maxClient.researchStart({ prompt: "Deep analysis", agent: MAX_RESEARCH_AGENT });
  assert.equal(maxOk.status, "ok");
  assert.equal(maxOk.agent, MAX_RESEARCH_AGENT);

  // Status extracts text, terminal/completed booleans, and usage.
  const status = await client.researchStatus({ runId: "v1_dr_run_42", includeInput: true });
  assert.equal(status.status, "ok");
  assert.equal(status.runId, "v1_dr_run_42");
  assert.equal(status.interactionStatus, "completed");
  assert.equal(status.terminal, true);
  assert.equal(status.completed, true);
  assert.equal(status.text, "# Report\n\nPart 1. Part 2.");
  assert.deepEqual(status.usage, { total_input_tokens: 100, total_output_tokens: 500 });
  assert.ok(calls[2].args.includes("--include-input"));

  // Invalid runIds (flag injection, traversal, spaces, NUL) rejected before CLI call.
  for (const badId of ["--help", "-i", "../v1_abc", "v1_abc def", "v1\0bad", "ab"]) {
    const res = await client.researchStatus({ runId: badId });
    assert.equal(res.status, "error");
    assert.equal(res.code, "VALIDATION_ERROR");
  }
});

test("error handling maps CLI exit codes, timeouts, buffer limits, and redacts leaked secrets", async () => {
  const secretKey = "AIzaSyUltraSecretLeakTest123456789012345";
  const cases = [
    {
      name: "auth error (exit 3) with leaked key and Bearer token",
      mock: {
        exitCode: 3,
        stderr: JSON.stringify({
          error: {
            code: "UNAUTHENTICATED",
            message: `Invalid api_key=${secretKey} and Bearer tok_secret_value_12345`,
          },
        }),
      },
      expectedCode: "AUTH_ERROR",
    },
    {
      name: "CLI validation error (exit 2)",
      mock: { exitCode: 2, stderr: `Bad flag for key ${encodeURIComponent(secretKey)}` },
      expectedCode: "CLI_VALIDATION_ERROR",
    },
    {
      name: "rate limited error (exit 1)",
      mock: { exitCode: 1, stderr: '{"error":{"message":"HTTP 429 quota exceeded"}}' },
      expectedCode: "RATE_LIMITED",
    },
    {
      name: "binary missing ENOENT",
      mock: { error: new Error("spawn ENOENT"), errorCode: "ENOENT", exitCode: null },
      expectedCode: "BINARY_NOT_FOUND",
    },
    {
      name: "timeout",
      mock: { error: new Error("timed out"), errorCode: "ETIMEDOUT", killed: true, signal: "SIGTERM", exitCode: null },
      expectedCode: "TIMEOUT",
    },
    {
      name: "maxBuffer exceeded",
      mock: { error: new Error("maxBuffer"), errorCode: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", exitCode: null },
      expectedCode: "OUTPUT_TOO_LARGE",
    },
    {
      name: "invalid non-JSON stdout on exit 0",
      mock: { exitCode: 0, stdout: "plain text not json" },
      expectedCode: "INVALID_RESPONSE",
    },
  ];

  for (const tc of cases) {
    const client = createGeminiToolsClient({
      env: { GEMINI_API_KEY: secretKey },
      platform: "linux",
      execImpl: makeMockExec(() => tc.mock).execImpl,
    });
    const res = await client.researchStatus({ runId: "v1_err_case_1" });
    assert.equal(res.status, "error", tc.name);
    assert.equal(res.code, tc.expectedCode, tc.name);
    const serialized = JSON.stringify(res);
    assert.equal(serialized.includes(secretKey), false, `${tc.name}: leaked literal key`);
    assert.equal(serialized.includes("tok_secret_value_12345"), false, `${tc.name}: leaked bearer token`);
  }

  // Also verify stdout redaction on exit 0 if upstream somehow echoed the key.
  const leakySuccessClient = createGeminiToolsClient({
    env: { GEMINI_API_KEY: secretKey },
    platform: "linux",
    execImpl: makeMockExec(() => ({
      exitCode: 0,
      stdout: JSON.stringify({
        id: "v1_ok_scrub",
        status: "completed",
        steps: [{ type: "model_output", content: [{ type: "text", text: `Key was ${secretKey}` }] }],
      }),
    })).execImpl,
  });
  const scrubbed = await leakySuccessClient.researchStatus({ runId: "v1_ok_scrub" });
  assert.equal(scrubbed.status, "ok");
  assert.equal(scrubbed.text.includes(secretKey), false);
  assert.match(scrubbed.text, /\[redacted\]/);
});

test("resolveScopePolicy handles GEMINI_TOOLS_SCOPES and GEMINI_TOOLS_DISABLED_SCOPES", () => {
  const defaults = resolveScopePolicy({});
  assert.equal(defaults.image, true);
  assert.equal(defaults.analyze, true);
  assert.equal(defaults.transcribe, true);
  assert.equal(defaults.research, true);
  assert.equal(defaults.tts, false);
  assert.equal(defaults.video, false);
  assert.equal(defaults.deepResearchMax, false);
  assert.equal(defaults.image4k, false);
  assert.equal(defaults.video4k, false);

  const scoped = resolveScopePolicy({
    GEMINI_TOOLS_SCOPES: "tts, deep_research_max, image_4k",
    GEMINI_TOOLS_DISABLED_SCOPES: "transcribe",
  });
  assert.equal(scoped.tts, true);
  assert.equal(scoped.video, false);
  assert.equal(scoped.deepResearchMax, true);
  assert.equal(scoped.image4k, true);
  assert.equal(scoped.maxImageSize, "4K");
  assert.equal(scoped.transcribe, false);
});

test("server.mjs --check runs offline and prints valid JSON without exposing key values", async () => {
  const fakeHome = await makeTempDir("gemini-check-home-");
  const secretKey = "AIzaSyCliCheckNoLeak12345678901234567890";
  const res = spawnSync(process.execPath, [SERVER_PATH, "--check"], {
    encoding: "utf8",
    env: {
      PATH: "/usr/bin:/bin",
      HOME: fakeHome,
      GEMINI_API_BIN: "/nonexistent/gemini-api-check-bin",
      GEMINI_API_KEY: secretKey,
    },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.includes(secretKey), false);
  const report = JSON.parse(res.stdout);
  assert.equal(report.status, "ok");
  assert.equal(report.ready, false);
  assert.equal(report.binary.available, false);
  assert.equal(report.credentials.present, true);
  assert.equal(report.credentials.source, "env");
  assert.equal(report.outputRoot.trusted, true);
  assert.equal(report.rawValueExposed, false);
});

test("GEMINI_TOOLS_DISABLED_SCOPES=all denies tts, video, and every capability before credentials or CLI", async () => {
  const envAllDisabled = {
    GEMINI_TOOLS_DISABLED_SCOPES: "all",
    GEMINI_TOOLS_ENABLE_MEDIA_AV: "1",
    GEMINI_TOOLS_ENABLE_DEEP_RESEARCH_MAX: "1",
    GEMINI_TOOLS_ALLOW_4K_IMAGE: "1",
    GEMINI_TOOLS_ALLOW_4K_VIDEO: "1",
    GEMINI_TOOLS_SCOPES: "all,tts,video,media_av,deep_research_max,image_4k,video_4k",
  };
  const policy = resolveScopePolicy(envAllDisabled);
  assert.equal(policy.image, false);
  assert.equal(policy.image4k, false);
  assert.equal(policy.analyze, false);
  assert.equal(policy.transcribe, false);
  assert.equal(policy.research, false);
  assert.equal(policy.deepResearchMax, false);
  assert.equal(policy.tts, false);
  assert.equal(policy.video, false);
  assert.equal(policy.video4k, false);

  let credCalls = 0;
  let execCalls = 0;
  const client = createGeminiToolsClient({
    env: {
      ...envAllDisabled,
      GEMINI_TOOLS_API_KEY_FILE: "/should/never/be/read",
    },
    platform: "linux",
    readApiKeyFileImpl: async () => {
      credCalls += 1;
      return { ok: true, apiKey: "AIzaSyNeverReached12345678901234567890" };
    },
    readKeychainImpl: async () => {
      credCalls += 1;
      return "AIzaSyNeverReached12345678901234567890";
    },
    execImpl: async () => {
      execCalls += 1;
      return { exitCode: 0, stdout: "{}" };
    },
  });

  const ttsRes = await client.tts({ text: "hello" });
  assert.equal(ttsRes.status, "error");
  assert.equal(ttsRes.code, "SCOPE_DISABLED");

  const videoRes = await client.video({ prompt: "ocean" });
  assert.equal(videoRes.status, "error");
  assert.equal(videoRes.code, "SCOPE_DISABLED");

  const imageRes = await client.image({ prompt: "apple" });
  assert.equal(imageRes.status, "error");
  assert.equal(imageRes.code, "SCOPE_DISABLED");

  const researchRes = await client.researchStart({ prompt: "topic", agent: MAX_RESEARCH_AGENT });
  assert.equal(researchRes.status, "error");
  assert.equal(researchRes.code, "SCOPE_DISABLED");

  assert.equal(credCalls, 0, "credential resolution must not run when scope is disabled");
  assert.equal(execCalls, 0, "CLI must not execute when scope is disabled");
});

test("output root defaults to private per-user ~/.cache/ai-shed/gemini-tools and enforces symlink, mode, and UID trust", async () => {
  const fakeHome = await makeTempDir("gemini-private-home-");
  const defaultSpec = resolveOutputRoot({ HOME: fakeHome });
  assert.equal(defaultSpec.ok, true);
  assert.equal(defaultSpec.source, "default");
  assert.equal(defaultSpec.dir, path.join(fakeHome, ".cache", "ai-shed", "gemini-tools"));
  assert.equal(defaultSpec.dir.includes(path.join(os.tmpdir(), "ai-shed-gemini-tools")), false);

  // Freshly creating default root under private HOME sets mode 0700.
  const created = await ensureTrustedOutputRoot(defaultSpec.dir);
  assert.equal(created.ok, true);
  const createdStat = await fs.lstat(defaultSpec.dir);
  assert.equal(createdStat.mode & 0o777, 0o700);

  // (a) Symlinked output root rejected with UNTRUSTED_OUTPUT_ROOT before credentials or CLI.
  const scratch = await makeTempDir("gemini-root-checks-");
  const realTarget = path.join(scratch, "real-target");
  await fs.mkdir(realTarget, { mode: 0o700 });
  const symlinkRoot = path.join(scratch, "symlink-root");
  await fs.symlink(realTarget, symlinkRoot);

  let credCalls = 0;
  let execCalls = 0;
  const makeGuardedClient = (extraEnv, extraDeps = {}) =>
    createGeminiToolsClient({
      env: { GEMINI_TOOLS_API_KEY_FILE: "/never/read", ...extraEnv },
      platform: "linux",
      readApiKeyFileImpl: async () => {
        credCalls += 1;
        return { ok: true, apiKey: "AIzaSyNeverReached12345678901234567890" };
      },
      execImpl: async () => {
        execCalls += 1;
        return { exitCode: 0, stdout: "{}" };
      },
      ...extraDeps,
    });

  const symImg = await makeGuardedClient({ GEMINI_TOOLS_OUTPUT_DIR: symlinkRoot }).image({ prompt: "test" });
  assert.equal(symImg.status, "error");
  assert.equal(symImg.code, "UNTRUSTED_OUTPUT_ROOT");
  assert.match(symImg.message, /symbolic link/);

  // (b) Group/other accessible (0755, 0775, 0777) output roots rejected — must be owner-only 0700.
  const groupReadable = path.join(scratch, "group-readable-0755");
  await fs.mkdir(groupReadable, { mode: 0o755 });
  await fs.chmod(groupReadable, 0o755);
  const grRes = await makeGuardedClient({ GEMINI_TOOLS_OUTPUT_DIR: groupReadable }).image({ prompt: "test" });
  assert.equal(grRes.status, "error");
  assert.equal(grRes.code, "UNTRUSTED_OUTPUT_ROOT");
  assert.match(grRes.message, /owner-only \(mode 0700\)/);

  const groupWritable = path.join(scratch, "group-writable");
  await fs.mkdir(groupWritable, { mode: 0o775 });
  await fs.chmod(groupWritable, 0o775);
  const gwRes = await makeGuardedClient({ GEMINI_TOOLS_OUTPUT_DIR: groupWritable }).image({ prompt: "test" });
  assert.equal(gwRes.status, "error");
  assert.equal(gwRes.code, "UNTRUSTED_OUTPUT_ROOT");
  assert.match(gwRes.message, /owner-only \(mode 0700\)/);

  const worldWritable = path.join(scratch, "world-writable");
  await fs.mkdir(worldWritable, { mode: 0o777 });
  await fs.chmod(worldWritable, 0o777);
  const wwRes = await makeGuardedClient({ GEMINI_TOOLS_OUTPUT_DIR: worldWritable }).transcribe({ input: "files/a1" });
  assert.equal(wwRes.status, "error");
  assert.equal(wwRes.code, "UNTRUSTED_OUTPUT_ROOT");

  // (c) Foreign-UID output root rejected via mocked lstat uid !== currentUid.
  const privateDir = path.join(scratch, "private-0700");
  await fs.mkdir(privateDir, { mode: 0o700 });
  await fs.chmod(privateDir, 0o700);
  const currentUid = typeof process.getuid === "function" ? process.getuid() : 1000;
  const foreignFs = {
    ...fs,
    lstat: async (p) => {
      const st = await fs.lstat(p);
      return {
        isSymbolicLink: () => st.isSymbolicLink(),
        isDirectory: () => st.isDirectory(),
        mode: 0o040700,
        uid: currentUid + 1,
      };
    },
  };
  const foreignRes = await makeGuardedClient(
    { GEMINI_TOOLS_OUTPUT_DIR: privateDir },
    { fsImpl: foreignFs, uid: currentUid },
  ).image({ prompt: "test" });
  assert.equal(foreignRes.status, "error");
  assert.equal(foreignRes.code, "UNTRUSTED_OUTPUT_ROOT");
  assert.match(foreignRes.message, /not owned by the current user/);

  assert.equal(credCalls, 0, "untrusted output root must fail before reading credentials");
  assert.equal(execCalls, 0, "untrusted output root must fail before executing CLI");

  // (d) Private 0700 owned root is accepted.
  const okCheck = await ensureTrustedOutputRoot(privateDir, { uid: currentUid });
  assert.equal(okCheck.ok, true);
  assert.equal(okCheck.realRoot, await fs.realpath(privateDir));

  // (e) readiness surfaces untrusted existing root as ready=false without mutating disk.
  const badReady = await createGeminiToolsClient({
    env: {
      GEMINI_API_KEY: "AIzaSyReadyRootCheck12345678901234567890",
      GEMINI_TOOLS_OUTPUT_DIR: worldWritable,
    },
    platform: "linux",
    execImpl: makeMockExec(() => ({ stdout: "gemini-api 0.5.0\n" })).execImpl,
  }).readiness();
  assert.equal(badReady.ready, false);
  assert.equal(badReady.outputRoot.trusted, false);
});

async function runStdioSession(messages, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER_PATH], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      const responses = stdout
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      resolve({ code, responses, stdout, stderr });
    });
    for (const msg of messages) {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    }
    child.stdin.end();
  });
}

test("unmocked stdio E2E authority chain: real CLI execution + env confinement, disabled-all denial, and untrusted root denial", async () => {
  const workDir = await makeTempDir("gemini-e2e-");
  const keyFile = path.join(workDir, "api.key");
  const secretKey = "AIzaSyStdioE2ESecretKey12345678901234567";
  await fs.writeFile(keyFile, `${secretKey}\n`, { mode: 0o600 });
  await fs.chmod(keyFile, 0o600);

  const privateOutRoot = path.join(workDir, "private-out");
  await fs.mkdir(privateOutRoot, { mode: 0o700 });
  await fs.chmod(privateOutRoot, 0o700);

  const receiptFile = path.join(workDir, "cli-receipt.json");
  const probeBin = path.join(workDir, "fake-gemini-api.mjs");
  const probeScript = [
    `#!${process.execPath}`,
    'import fs from "node:fs";',
    'import path from "node:path";',
    'const args = process.argv.slice(2);',
    `const receiptPath = ${JSON.stringify(receiptFile)};`,
    'const outIdx = args.indexOf("--out");',
    'const outArg = outIdx >= 0 ? args[outIdx + 1] : null;',
    'let artifactPath = null;',
    'if (outArg) {',
    '  artifactPath = outArg.endsWith(".png") ? outArg : path.join(outArg, "generated.png");',
    '  fs.writeFileSync(artifactPath, Buffer.from("89504e470d0a1a0a", "hex"));',
    '}',
    'const receipt = {',
    '  argv: args,',
    '  envKeys: Object.keys(process.env).sort(),',
    '  hasGeminiApiKey: Boolean(process.env.GEMINI_API_KEY),',
    '  geminiNoKeyring: process.env.GEMINI_NO_KEYRING ?? null,',
    '  artifactPath,',
    '};',
    'fs.writeFileSync(receiptPath, JSON.stringify(receipt));',
    'process.stdout.write(JSON.stringify({',
    '  kind: "image",',
    '  path: artifactPath,',
    '  size_bytes: 8,',
    '  mime_type: "image/png",',
    '  response_id: "v1_e2e_img_1",',
    '  status: "completed",',
    '}) + "\\n");',
    "",
  ].join("\n");
  await fs.writeFile(probeBin, probeScript, { mode: 0o755 });
  await fs.chmod(probeBin, 0o755);

  // Case A: Allowed MCP request reaches real CLI executable, writes artifact, confines env, hides secret.
  const caseA = await runStdioSession(
    [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "gemini_image", arguments: { prompt: "tiny pixel", filename: "pixel.png" } },
      },
    ],
    {
      PATH: process.env.PATH || "/usr/bin:/bin",
      HOME: workDir,
      GEMINI_API_BIN: probeBin,
      GEMINI_TOOLS_API_KEY_FILE: keyFile,
      GEMINI_TOOLS_OUTPUT_DIR: privateOutRoot,
      OPENAI_API_KEY: "sk-proj-must-not-reach-gemini-cli-1234567890",
      GITHUB_TOKEN: "ghp_must_not_reach_gemini_cli_1234567890",
      AWS_SECRET_ACCESS_KEY: "aws_secret_must_not_reach_cli",
    },
  );
  assert.equal(caseA.code, 0, caseA.stderr);
  assert.equal(caseA.stdout.includes(secretKey), false, "MCP stdout must never expose secret key");
  const imgResp = caseA.responses.find((r) => r.id === 2);
  assert.equal(imgResp.result.isError, false);
  assert.equal(imgResp.result.structuredContent.status, "ok");

  const receipt = JSON.parse(await fs.readFile(receiptFile, "utf8"));
  assert.equal(receipt.hasGeminiApiKey, true);
  assert.equal(receipt.geminiNoKeyring, "true");
  assert.ok(receipt.argv.includes("--no-keyring"));
  assert.equal(receipt.argv.includes("--api-key"), false);
  assert.equal(receipt.envKeys.includes("OPENAI_API_KEY"), false);
  assert.equal(receipt.envKeys.includes("GITHUB_TOKEN"), false);
  assert.equal(receipt.envKeys.includes("AWS_SECRET_ACCESS_KEY"), false);
  assert.ok(receipt.envKeys.includes("GEMINI_API_KEY"));
  // Staged artifact was atomically published to privateOutRoot/pixel.png and staging dir was cleaned up.
  const publishedPath = imgResp.result.structuredContent.path;
  assert.equal(publishedPath, path.join(await fs.realpath(privateOutRoot), "pixel.png"));
  assert.equal((await fs.stat(publishedPath)).size, 8);
  await assert.rejects(fs.access(path.dirname(receipt.artifactPath)), { code: "ENOENT" });

  // Clean receipt before negative authority-chain cases.
  await fs.rm(receiptFile);

  // Case A-overwrite: Re-requesting existing pixel.png without overwrite fails closed with ARTIFACT_EXISTS (0 CLI spawns).
  const caseOverwrite = await runStdioSession(
    [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "gemini_image", arguments: { prompt: "collision", filename: "pixel.png" } },
      },
    ],
    {
      PATH: process.env.PATH || "/usr/bin:/bin",
      HOME: workDir,
      GEMINI_API_BIN: probeBin,
      GEMINI_TOOLS_API_KEY_FILE: keyFile,
      GEMINI_TOOLS_OUTPUT_DIR: privateOutRoot,
    },
  );
  assert.equal(caseOverwrite.code, 0, caseOverwrite.stderr);
  assert.equal(caseOverwrite.responses.find((r) => r.id === 2).result.structuredContent.code, "ARTIFACT_EXISTS");
  await assert.rejects(fs.access(receiptFile), { code: "ENOENT" });

  // Case A-attach: Attempting to attach GEMINI_TOOLS_API_KEY_FILE fails closed with ATTACHMENT_OUTSIDE_ALLOWED_ROOT (0 CLI spawns).
  const caseAttach = await runStdioSession(
    [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "gemini_analyze", arguments: { question: "read", inputs: [keyFile] } },
      },
    ],
    {
      PATH: process.env.PATH || "/usr/bin:/bin",
      HOME: workDir,
      GEMINI_API_BIN: probeBin,
      GEMINI_TOOLS_API_KEY_FILE: keyFile,
      GEMINI_TOOLS_OUTPUT_DIR: privateOutRoot,
      GEMINI_TOOLS_ALLOWED_INPUT_DIRS: workDir,
    },
  );
  assert.equal(caseAttach.code, 0, caseAttach.stderr);
  assert.equal(caseAttach.responses.find((r) => r.id === 2).result.structuredContent.code, "ATTACHMENT_OUTSIDE_ALLOWED_ROOT");
  await assert.rejects(fs.access(receiptFile), { code: "ENOENT" });

  // Case B: GEMINI_TOOLS_DISABLED_SCOPES=all + GEMINI_TOOLS_ENABLE_MEDIA_AV=1 blocks tts & video with zero CLI spawns.
  const caseB = await runStdioSession(
    [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "gemini_tts", arguments: { text: "blocked" } } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "gemini_video", arguments: { prompt: "blocked" } } },
    ],
    {
      PATH: process.env.PATH || "/usr/bin:/bin",
      HOME: workDir,
      GEMINI_API_BIN: probeBin,
      GEMINI_TOOLS_API_KEY_FILE: keyFile,
      GEMINI_TOOLS_OUTPUT_DIR: privateOutRoot,
      GEMINI_TOOLS_DISABLED_SCOPES: "all",
      GEMINI_TOOLS_ENABLE_MEDIA_AV: "1",
      GEMINI_TOOLS_SCOPES: "all",
    },
  );
  assert.equal(caseB.code, 0, caseB.stderr);
  assert.equal(caseB.responses.find((r) => r.id === 2).result.structuredContent.code, "SCOPE_DISABLED");
  assert.equal(caseB.responses.find((r) => r.id === 3).result.structuredContent.code, "SCOPE_DISABLED");
  await assert.rejects(fs.access(receiptFile), { code: "ENOENT" });

  // Case C: Symlinked, 0755 group-readable, 0777 world-writable, and 0700-leaf-under-0777-parent roots blocked over real stdio.
  const groupRoot = path.join(workDir, "group-0755");
  await fs.mkdir(groupRoot, { mode: 0o755 });
  await fs.chmod(groupRoot, 0o755);
  const worldRoot = path.join(workDir, "world-0777");
  await fs.mkdir(worldRoot, { mode: 0o777 });
  await fs.chmod(worldRoot, 0o777);
  const leafUnder0777 = path.join(worldRoot, "leaf-0700");
  await fs.mkdir(leafUnder0777, { mode: 0o700 });
  await fs.chmod(leafUnder0777, 0o700);
  const symRoot = path.join(workDir, "sym-root");
  await fs.symlink(privateOutRoot, symRoot);

  for (const untrustedRoot of [groupRoot, worldRoot, leafUnder0777, symRoot]) {
    const caseC = await runStdioSession(
      [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "gemini_image", arguments: { prompt: "blocked", filename: "nope.png" } },
        },
      ],
      {
        PATH: process.env.PATH || "/usr/bin:/bin",
        HOME: workDir,
        GEMINI_API_BIN: probeBin,
        GEMINI_TOOLS_API_KEY_FILE: keyFile,
        GEMINI_TOOLS_OUTPUT_DIR: untrustedRoot,
      },
    );
    assert.equal(caseC.code, 0, caseC.stderr);
    const resp = caseC.responses.find((r) => r.id === 2);
    assert.equal(resp.result.isError, true);
    assert.equal(resp.result.structuredContent.code, "UNTRUSTED_OUTPUT_ROOT");
    await assert.rejects(fs.access(receiptFile), { code: "ENOENT" });
    await assert.rejects(fs.access(path.join(untrustedRoot, "nope.png")), { code: "ENOENT" });
  }
});

test("local attachment allowlist blocks sensitive paths, outside roots, and escaping symlinks before credentials or CLI", async () => {
  const scratch = await makeTempDir("gemini-attach-");
  const allowedDir = path.join(scratch, "allowed");
  const outsideDir = path.join(scratch, "outside");
  const fakeHome = path.join(scratch, "home");
  await fs.mkdir(allowedDir, { mode: 0o700 });
  await fs.mkdir(outsideDir, { mode: 0o700 });
  await fs.mkdir(path.join(fakeHome, ".ssh"), { recursive: true, mode: 0o700 });
  await fs.mkdir(path.join(fakeHome, ".config", "gemini-api"), { recursive: true, mode: 0o700 });

  const goodFile = path.join(allowedDir, "doc.txt");
  const outsideFile = path.join(outsideDir, "secret.txt");
  const keyFile = path.join(allowedDir, "api.key");
  const sshKey = path.join(fakeHome, ".ssh", "id_ed25519");
  const geminiCfg = path.join(fakeHome, ".config", "gemini-api", "config.yaml");
  const escapingLink = path.join(allowedDir, "escape.txt");

  await fs.writeFile(goodFile, "ok");
  await fs.writeFile(outsideFile, "outside");
  await fs.writeFile(keyFile, "AIzaSyAttachKey123456789012345678901234\n", { mode: 0o600 });
  await fs.chmod(keyFile, 0o600);
  await fs.writeFile(sshKey, "private");
  await fs.writeFile(geminiCfg, "api_key: x");
  await fs.symlink(outsideFile, escapingLink);

  let credCalls = 0;
  let execCalls = 0;
  const client = createGeminiToolsClient({
    env: {
      HOME: fakeHome,
      GEMINI_TOOLS_API_KEY_FILE: keyFile,
      GEMINI_TOOLS_ALLOWED_INPUT_DIRS: `${allowedDir}${path.delimiter}${fakeHome}`,
    },
    platform: "linux",
    readApiKeyFileImpl: async () => {
      credCalls += 1;
      return { ok: true, apiKey: "AIzaSyAttachKey123456789012345678901234" };
    },
    execImpl: async () => {
      execCalls += 1;
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          id: "v1_an_ok",
          status: "completed",
          steps: [{ type: "model_output", content: [{ type: "text", text: "parsed" }] }],
        }),
      };
    },
  });

  // All forbidden attachments fail closed before credentials or CLI execution.
  for (const forbidden of [keyFile, sshKey, geminiCfg, outsideFile, escapingLink, "/etc/hosts"]) {
    const res = await client.analyze({ question: "read", inputs: [forbidden] });
    assert.equal(res.status, "error", `expected error for ${forbidden}`);
    assert.equal(res.code, "ATTACHMENT_OUTSIDE_ALLOWED_ROOT", `expected ATTACHMENT_OUTSIDE_ALLOWED_ROOT for ${forbidden}`);
  }
  assert.equal(credCalls, 0);
  assert.equal(execCalls, 0);

  // Authorized file inside allowedDir succeeds and passes canonical realpath.
  const ok = await client.analyze({ question: "read", inputs: [goodFile] });
  assert.equal(ok.status, "ok");
  assert.equal(credCalls, 1);
  assert.equal(execCalls, 1);
});

test("artifact overwrite protection blocks direct and CLI-normalized extension collisions unless overwrite: true", async () => {
  const outRoot = await makeTempDir("gemini-overwrite-");
  await fs.writeFile(path.join(outRoot, "existing.wav"), "RIFF");
  await fs.writeFile(path.join(outRoot, "notes.md"), "# Existing");
  await fs.writeFile(path.join(outRoot, "banner.jpg"), "JPEG");

  let credCalls = 0;
  let execCalls = 0;
  const client = createGeminiToolsClient({
    env: {
      GEMINI_API_KEY: "AIzaSyOverwriteKey123456789012345678901",
      GEMINI_TOOLS_OUTPUT_DIR: outRoot,
      GEMINI_TOOLS_ENABLE_MEDIA_AV: "1",
    },
    platform: "linux",
    readApiKeyFileImpl: async () => {
      credCalls += 1;
      return { ok: true, apiKey: "never" };
    },
    execImpl: async (_file, args) => {
      execCalls += 1;
      const outPath = args[args.indexOf("--out") + 1];
      if (args[0] === "tts") {
        return { exitCode: 0, stdout: JSON.stringify({ model: "gemini-3.8-flash-tts", path: outPath, mime_type: "audio/wav", size_bytes: 10 }) };
      }
      if (args[0] === "transcribe") {
        return { exitCode: 0, stdout: JSON.stringify({ model: "gemini-3.5-transcribe", format: "md", results: [{ path: outPath }] }) };
      }
      return { exitCode: 0, stdout: JSON.stringify({ kind: "image", path: outPath, size_bytes: 10, mime_type: "image/jpeg", response_id: "v1_img" }) };
    },
  });

  // Normalized extension collision: out.mp3 normalizes to existing.wav on tts.
  const ttsNorm = await client.tts({ text: "hi", filename: "existing.mp3" });
  assert.equal(ttsNorm.status, "error");
  assert.equal(ttsNorm.code, "ARTIFACT_EXISTS");

  // Normalized extension collision: notes.raw normalizes to notes.md on transcribe (format: md).
  const trNorm = await client.transcribe({ input: "files/aud1", format: "md", filename: "notes.raw" });
  assert.equal(trNorm.status, "error");
  assert.equal(trNorm.code, "ARTIFACT_EXISTS");

  // Normalized extension collision: banner.png collides with existing banner.jpg when outputMimeType is unspecified.
  const imgNorm = await client.image({ prompt: "draw", filename: "banner.png" });
  assert.equal(imgNorm.status, "error");
  assert.equal(imgNorm.code, "ARTIFACT_EXISTS");

  assert.equal(credCalls, 0);
  assert.equal(execCalls, 0);

  // Explicit overwrite: true succeeds.
  const ttsOverwrite = await client.tts({ text: "hi", filename: "existing.mp3", overwrite: true });
  assert.equal(ttsOverwrite.status, "ok");
  assert.equal(execCalls, 1);

  // Omitted filename generates a collision-free file path inside outRoot.
  const auto1 = await resolveSafeOutputTarget({ artifactKind: "image", defaultExtension: ".png" }, { GEMINI_TOOLS_OUTPUT_DIR: outRoot });
  const auto2 = await resolveSafeOutputTarget({ artifactKind: "image", defaultExtension: ".png" }, { GEMINI_TOOLS_OUTPUT_DIR: outRoot });
  assert.equal(auto1.ok, true);
  assert.equal(auto2.ok, true);
  assert.notEqual(auto1.outPath, auto2.outPath);
  assert.match(path.basename(auto1.outPath), /^gemini-image-\d+-[a-f0-9]{8}\.png$/);
});

test("gemini_research_status preserves failed/cancelled non-zero CLI JSON payloads and honors includeInput", async () => {
  const secretKey = "AIzaSyResearchPollKey1234567890123456789";

  // Non-zero exit 1 with valid failed interaction JSON on stdout is preserved as structured terminal result.
  const failedClient = createGeminiToolsClient({
    env: { GEMINI_API_KEY: secretKey },
    platform: "linux",
    execImpl: makeMockExec(() => ({
      exitCode: 1,
      stdout: JSON.stringify({
        id: "v1_dr_failed_1",
        status: "failed",
        input: `Investigate with leaked ${secretKey}`,
        steps: [{ type: "model_output", content: [{ type: "text", text: "Partial note." }] }],
        usage: { total_tokens: 120 },
        error: { code: "DEADLINE_EXCEEDED", message: "Research timed out on server" },
      }),
      stderr: "interaction failed",
    })).execImpl,
  });

  const failedWithInput = await failedClient.researchStatus({ runId: "v1_dr_failed_1", includeInput: true });
  assert.equal(failedWithInput.status, "ok");
  assert.equal(failedWithInput.runId, "v1_dr_failed_1");
  assert.equal(failedWithInput.interactionStatus, "failed");
  assert.equal(failedWithInput.terminal, true);
  assert.equal(failedWithInput.completed, false);
  assert.equal(failedWithInput.text, "Partial note.");
  assert.deepEqual(failedWithInput.usage, { total_tokens: 120 });
  assert.equal(failedWithInput.error.code, "DEADLINE_EXCEEDED");
  assert.equal(typeof failedWithInput.input, "string");
  assert.equal(failedWithInput.input.includes(secretKey), false);
  assert.match(failedWithInput.input, /\[redacted\]/);

  // includeInput: false omits input even if CLI returned it.
  const failedNoInput = await failedClient.researchStatus({ runId: "v1_dr_failed_1", includeInput: false });
  assert.equal(failedNoInput.status, "ok");
  assert.equal(failedNoInput.interactionStatus, "failed");
  assert.equal("input" in failedNoInput, false);

  // Non-zero exit 1 with cancelled status is preserved cleanly.
  const cancelledClient = createGeminiToolsClient({
    env: { GEMINI_API_KEY: secretKey },
    platform: "linux",
    execImpl: makeMockExec(() => ({
      exitCode: 1,
      stdout: JSON.stringify({ id: "v1_dr_cancel_2", status: "cancelled", reason: "user_cancelled" }),
    })).execImpl,
  });
  const cancelled = await cancelledClient.researchStatus({ runId: "v1_dr_cancel_2" });
  assert.equal(cancelled.status, "ok");
  assert.equal(cancelled.interactionStatus, "cancelled");
  assert.equal(cancelled.terminal, true);
  assert.equal(cancelled.completed, false);
  assert.equal(cancelled.error, "user_cancelled");

  // Genuine auth error (exit 3) still returns AUTH_ERROR even if stdout has JSON.
  const authErrClient = createGeminiToolsClient({
    env: { GEMINI_API_KEY: secretKey },
    platform: "linux",
    execImpl: makeMockExec(() => ({
      exitCode: 3,
      stdout: JSON.stringify({ id: "v1_dr_auth", status: "failed" }),
      stderr: "invalid api key",
    })).execImpl,
  });
  const authErr = await authErrClient.researchStatus({ runId: "v1_dr_auth" });
  assert.equal(authErr.status, "error");
  assert.equal(authErr.code, "AUTH_ERROR");
});

test("0700 output root inside a non-sticky 0777 ancestor is rejected before credentials or CLI", async () => {
  const scratch = await makeTempDir("gemini-anc-");
  const sharedParent = path.join(scratch, "shared-0777");
  await fs.mkdir(sharedParent, { mode: 0o777 });
  await fs.chmod(sharedParent, 0o777);
  const leaf0700 = path.join(sharedParent, "private-leaf");
  await fs.mkdir(leaf0700, { mode: 0o700 });
  await fs.chmod(leaf0700, 0o700);

  const direct = await ensureTrustedOutputRoot(leaf0700);
  assert.equal(direct.ok, false);
  assert.equal(direct.code, "UNTRUSTED_OUTPUT_ROOT");
  assert.match(direct.error, /without sticky bit/);

  let credCalls = 0;
  let execCalls = 0;
  const client = createGeminiToolsClient({
    env: {
      GEMINI_TOOLS_OUTPUT_DIR: leaf0700,
      GEMINI_TOOLS_API_KEY_FILE: "/never/read",
    },
    platform: "linux",
    readApiKeyFileImpl: async () => {
      credCalls += 1;
      return { ok: true, apiKey: "AIzaSyNever12345678901234567890123456" };
    },
    execImpl: async () => {
      execCalls += 1;
      return { exitCode: 0, stdout: "{}" };
    },
  });

  const imgRes = await client.image({ prompt: "blocked" });
  assert.equal(imgRes.status, "error");
  assert.equal(imgRes.code, "UNTRUSTED_OUTPUT_ROOT");
  assert.equal(credCalls, 0);
  assert.equal(execCalls, 0);

  // readiness also flags the untrusted ancestor without mutating disk.
  const readyRes = await createGeminiToolsClient({
    env: { GEMINI_TOOLS_OUTPUT_DIR: leaf0700, GEMINI_API_KEY: "AIzaSyReadyAnc123456789012345678901234" },
    platform: "linux",
    execImpl: makeMockExec(() => ({ stdout: "gemini-api 0.5.0\n" })).execImpl,
  }).readiness();
  assert.equal(readyRes.ready, false);
  assert.equal(readyRes.outputRoot.trusted, false);
});

test("every gemini-api invocation runs in a fresh empty 0700 staging cwd so files/<id> cannot hit local files", async () => {
  const fakeCwd = await makeTempDir("gemini-files-cwd-");
  await fs.mkdir(path.join(fakeCwd, "files"), { mode: 0o700 });
  await fs.writeFile(path.join(fakeCwd, "files", "secret123"), "LOCAL SECRET MUST NOT BE READ");

  let observedCwd = null;
  let filesExistsInObservedCwd = true;
  let observedCwdMode = null;
  const client = createGeminiToolsClient({
    env: { GEMINI_API_KEY: "AIzaSyFilesCwdKey123456789012345678901" },
    cwd: fakeCwd,
    platform: "linux",
    execImpl: async (_file, _args, options) => {
      observedCwd = options.cwd;
      const st = await fs.lstat(observedCwd);
      observedCwdMode = st.mode & 0o777;
      filesExistsInObservedCwd = await fs.access(path.join(observedCwd, "files", "secret123")).then(() => true, () => false);
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          id: "v1_an_files",
          status: "completed",
          steps: [{ type: "model_output", content: [{ type: "text", text: "remote only" }] }],
        }),
      };
    },
  });

  const res = await client.analyze({ question: "describe", inputs: ["files/secret123"] });
  assert.equal(res.status, "ok");
  assert.ok(observedCwd);
  assert.notEqual(observedCwd, fakeCwd);
  assert.equal(observedCwdMode, 0o700);
  assert.equal(filesExistsInObservedCwd, false);
  // Staging cwd is cleaned up after invocation.
  await assert.rejects(fs.access(observedCwd), { code: "ENOENT" });
});

test("extension-appended collisions, atomic fs.link no-overwrite publish, and concurrent reservations prevent overwrites", async () => {
  const outRoot = await makeTempDir("gemini-atomic-");
  const existingAppended = path.join(outRoot, "hero.v2.png");
  await fs.writeFile(existingAppended, "ORIGINAL-V2-PNG");

  // (a) Unknown extension `hero.v2` collides with existing `hero.v2.png` before CLI.
  let cliCalledPre = false;
  const preClient = createGeminiToolsClient({
    env: { GEMINI_API_KEY: "AIzaSyAtomicKey12345678901234567890123", GEMINI_TOOLS_OUTPUT_DIR: outRoot },
    platform: "linux",
    execImpl: async () => {
      cliCalledPre = true;
      return { exitCode: 0, stdout: "{}" };
    },
  });
  const appendedRes = await preClient.image({ prompt: "draw", filename: "hero.v2" });
  assert.equal(appendedRes.status, "error");
  assert.equal(appendedRes.code, "ARTIFACT_EXISTS");
  assert.equal(cliCalledPre, false);
  assert.equal(await fs.readFile(existingAppended, "utf8"), "ORIGINAL-V2-PNG");

  // (b) Atomic fs.link publish refuses to overwrite an unexpected existing extension written by CLI.
  const existingWeird = path.join(outRoot, "hero.v3.tiff");
  await fs.writeFile(existingWeird, "KEEP-EXISTING-TIFF");
  const atomicClient = createGeminiToolsClient({
    env: { GEMINI_API_KEY: "AIzaSyAtomicKey12345678901234567890123", GEMINI_TOOLS_OUTPUT_DIR: outRoot },
    platform: "linux",
    execImpl: async (_file, args) => {
      const stagedArg = args[args.indexOf("--out") + 1];
      const stagedWeird = path.join(path.dirname(stagedArg), "hero.v3.tiff");
      await fs.writeFile(stagedWeird, "NEW-DATA-MUST-NOT-OVERWRITE");
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          kind: "image",
          path: stagedWeird,
          size_bytes: 27,
          mime_type: "image/tiff",
          response_id: "v1_tiff",
          status: "completed",
        }),
      };
    },
  });
  const atomicRes = await atomicClient.image({ prompt: "draw", filename: "hero.v3" });
  assert.equal(atomicRes.status, "error");
  assert.equal(atomicRes.code, "ARTIFACT_EXISTS");
  assert.equal(await fs.readFile(existingWeird, "utf8"), "KEEP-EXISTING-TIFF");

  // (c) Two concurrent calls for the same filename: second fails immediately with ARTIFACT_EXISTS, first publishes cleanly.
  let releaseFirst;
  const firstEntered = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let firstMayFinish;
  const finishGate = new Promise((resolve) => {
    firstMayFinish = resolve;
  });
  let execCount = 0;
  const concurrentClient = createGeminiToolsClient({
    env: { GEMINI_API_KEY: "AIzaSyAtomicKey12345678901234567890123", GEMINI_TOOLS_OUTPUT_DIR: outRoot },
    platform: "linux",
    execImpl: async (_file, args) => {
      execCount += 1;
      const stagedArg = args[args.indexOf("--out") + 1];
      releaseFirst();
      await finishGate;
      await fs.writeFile(stagedArg, "FIRST-WINNER-BYTES");
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          kind: "image",
          path: stagedArg,
          size_bytes: 18,
          mime_type: "image/png",
          response_id: "v1_race_1",
          status: "completed",
        }),
      };
    },
  });

  const p1 = concurrentClient.image({ prompt: "first", filename: "race.png" });
  await firstEntered;
  const p2 = await concurrentClient.image({ prompt: "second", filename: "race.png" });
  assert.equal(p2.status, "error");
  assert.equal(p2.code, "ARTIFACT_EXISTS");
  assert.equal(execCount, 1);

  firstMayFinish();
  const r1 = await p1;
  assert.equal(r1.status, "ok");
  assert.equal(r1.path, path.join(await fs.realpath(outRoot), "race.png"));
  assert.equal(await fs.readFile(r1.path, "utf8"), "FIRST-WINNER-BYTES");

  // Verify no leftover .stage-* directories remain inside outRoot.
  const entries = await fs.readdir(outRoot);
  assert.equal(entries.some((name) => name.startsWith(".stage-")), false);
});

test("local -i attachments are FD-staged to 0600 inside <stagingDir>/.inputs/, isolated from post-staging swaps, and reject oversized/symlink/non-regular files", async () => {
  const scratch = await makeTempDir("gemini-stage-in-");
  const sharedDir = path.join(scratch, "shared");
  await fs.mkdir(sharedDir, { mode: 0o755 });
  const originalFile = path.join(sharedDir, "report.pdf");
  await fs.writeFile(originalFile, "AUTHORIZED-PDF-BYTES");

  let receivedInputArg = null;
  let stagedMode = null;
  let stagedBytesAfterSwap = null;
  let observedStageDir = null;

  const client = createGeminiToolsClient({
    env: {
      GEMINI_API_KEY: "AIzaSyStageInputKey12345678901234567890",
      GEMINI_TOOLS_ALLOWED_INPUT_DIRS: sharedDir,
    },
    platform: "linux",
    execImpl: async (_file, args, options) => {
      observedStageDir = options.cwd;
      receivedInputArg = args[args.indexOf("-i") + 1];
      const st = await fs.lstat(receivedInputArg);
      stagedMode = st.mode & 0o777;
      // Simulate attacker modifying/replacing the original file in sharedDir while CLI runs!
      await fs.writeFile(originalFile, "ATTACKER-SWAPPED-CONTENT");
      stagedBytesAfterSwap = await fs.readFile(receivedInputArg, "utf8");
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          id: "v1_stage_ok",
          status: "completed",
          steps: [{ type: "model_output", content: [{ type: "text", text: "safe" }] }],
        }),
      };
    },
  });

  const ok = await client.analyze({ question: "read", inputs: [originalFile] });
  assert.equal(ok.status, "ok");
  assert.ok(receivedInputArg);
  assert.notEqual(receivedInputArg, originalFile, "CLI must never receive the original shared path");
  assert.equal(path.dirname(receivedInputArg), path.join(observedStageDir, ".inputs"));
  assert.equal(path.extname(receivedInputArg), ".pdf", "staged copy must preserve extension for MIME detection");
  assert.equal(stagedMode, 0o600, "staged attachment must be mode 0600");
  assert.equal(stagedBytesAfterSwap, "AUTHORIZED-PDF-BYTES", "post-staging swap of original file must not affect staged snapshot");
  // Staging dir (including .inputs/) is cleaned up in finally.
  await assert.rejects(fs.access(observedStageDir), { code: "ENOENT" });

  // Oversized file, directory (non-regular), and symlink swapped before staging fail closed before credentials or CLI.
  const bigFile = path.join(sharedDir, "big.bin");
  await fs.writeFile(bigFile, Buffer.alloc(2048, 0x41));
  const subDir = path.join(sharedDir, "subdir");
  await fs.mkdir(subDir, { mode: 0o700 });

  let credCalls = 0;
  let execCalls = 0;
  const guardedClient = createGeminiToolsClient({
    env: {
      GEMINI_TOOLS_API_KEY_FILE: "/never/read",
      GEMINI_TOOLS_ALLOWED_INPUT_DIRS: sharedDir,
      GEMINI_TOOLS_MAX_INPUT_BYTES: "1024",
    },
    platform: "linux",
    readApiKeyFileImpl: async () => {
      credCalls += 1;
      return { ok: true, apiKey: "AIzaSyNever12345678901234567890123456" };
    },
    execImpl: async () => {
      execCalls += 1;
      return { exitCode: 0, stdout: "{}" };
    },
  });

  const bigRes = await guardedClient.analyze({ question: "read", inputs: [bigFile] });
  assert.equal(bigRes.status, "error");
  assert.equal(bigRes.code, "VALIDATION_ERROR");
  assert.match(bigRes.message, /exceeds maximum allowed size/);

  const dirRes = await guardedClient.analyze({ question: "read", inputs: [subDir] });
  assert.equal(dirRes.status, "error");
  assert.equal(dirRes.code, "VALIDATION_ERROR");
  assert.match(dirRes.message, /regular file/);

  assert.equal(credCalls, 0);
  assert.equal(execCalls, 0);

  // Direct stageAuthorizedInputs symlink-swap check (TOCTOU where authorized path becomes symlink before open).
  const stageDir = await makeTempDir("gemini-toctou-");
  const swappedLink = path.join(sharedDir, "swapped.txt");
  await fs.symlink(originalFile, swappedLink);
  const symStage = await stageAuthorizedInputs([{ kind: "local", value: swappedLink }], stageDir, {
    env: { GEMINI_TOOLS_ALLOWED_INPUT_DIRS: sharedDir },
  });
  assert.equal(symStage.ok, false);
  assert.equal(symStage.code, "ATTACHMENT_OUTSIDE_ALLOWED_ROOT");
});

test("intermediate directory swap after validateMediaInput is rejected in stageAuthorizedInputs with zero bytes copied and zero CLI spawns", async () => {
  const scratch = await makeTempDir("gemini-int-swap-");
  const allowedRoot = path.join(scratch, "allowed");
  const jobDir = path.join(allowedRoot, "job");
  const fakeHome = path.join(scratch, "home");
  const sshDir = path.join(fakeHome, ".ssh");
  await fs.mkdir(jobDir, { recursive: true, mode: 0o700 });
  await fs.mkdir(sshDir, { recursive: true, mode: 0o700 });

  const jobFile = path.join(jobDir, "id_ed25519");
  const sshKey = path.join(sshDir, "id_ed25519");
  await fs.writeFile(jobFile, "BENIGN-JOB-DATA");
  await fs.writeFile(sshKey, "PRIVATE-SSH-KEY-SECRET");

  const env = { HOME: fakeHome, GEMINI_TOOLS_ALLOWED_INPUT_DIRS: allowedRoot };

  // Step 1: Authorization passes while `job` is an ordinary broker-owned directory.
  const validated = await validateMediaInput(jobFile, { env });
  assert.equal(validated.ok, true);
  assert.equal(validated.kind, "local");

  // Step 2: Attacker renames `job` and replaces it with a symlink to `~/.ssh` before staging!
  await fs.rename(jobDir, path.join(allowedRoot, "job.orig"));
  await fs.symlink(sshDir, jobDir);

  // Step 3: stageAuthorizedInputs rejects the intermediate symlink with ATTACHMENT_OUTSIDE_ALLOWED_ROOT and copies zero bytes.
  const stageDir = await makeTempDir("gemini-int-stage-");
  const staged = await stageAuthorizedInputs([validated], stageDir, { env });
  assert.equal(staged.ok, false);
  assert.equal(staged.code, "ATTACHMENT_OUTSIDE_ALLOWED_ROOT");
  const inputsDir = path.join(stageDir, ".inputs");
  const stagedFiles = await fs.readdir(inputsDir).catch(() => []);
  assert.deepEqual(stagedFiles, [], "zero files may be copied into .inputs/ on intermediate symlink swap");

  // Step 4: Restore ordinary dir and verify end-to-end client rejects mid-flight swap before credentials or CLI.
  await fs.unlink(jobDir);
  await fs.rename(path.join(allowedRoot, "job.orig"), jobDir);

  let swappedOnce = false;
  let credCalls = 0;
  let execCalls = 0;
  const swapFs = {
    ...fs,
    mkdir: async (p, opts) => {
      const res = await fs.mkdir(p, opts);
      // Trigger the swap right as stageAuthorizedInputs creates `.inputs`.
      if (!swappedOnce && path.basename(p) === ".inputs") {
        swappedOnce = true;
        await fs.rename(jobDir, path.join(allowedRoot, "job.orig2"));
        await fs.symlink(sshDir, jobDir);
      }
      return res;
    },
  };

  const client = createGeminiToolsClient({
    env: { ...env, GEMINI_TOOLS_API_KEY_FILE: "/never/read" },
    fsImpl: swapFs,
    readApiKeyFileImpl: async () => {
      credCalls += 1;
      return { ok: true, apiKey: "AIzaSyNever12345678901234567890123456" };
    },
    execImpl: async () => {
      execCalls += 1;
      return { exitCode: 0, stdout: "{}" };
    },
  });

  const analyzeRes = await client.analyze({ question: "read", inputs: [jobFile] });
  assert.equal(analyzeRes.status, "error");
  assert.equal(analyzeRes.code, "ATTACHMENT_OUTSIDE_ALLOWED_ROOT");
  assert.equal(swappedOnce, true);
  assert.equal(credCalls, 0);
  assert.equal(execCalls, 0);
});

test("group/world-writable or foreign-UID directories inside GEMINI_TOOLS_ALLOWED_INPUT_DIRS are rejected before open", async () => {
  const scratch = await makeTempDir("gemini-shared-in-");
  const worldRoot = path.join(scratch, "shared-0777");
  await fs.mkdir(worldRoot, { mode: 0o777 });
  await fs.chmod(worldRoot, 0o777);
  const worldFile = path.join(worldRoot, "doc.txt");
  await fs.writeFile(worldFile, "shared");

  const privateRoot = path.join(scratch, "private-0700");
  await fs.mkdir(privateRoot, { mode: 0o700 });
  await fs.chmod(privateRoot, 0o700);
  const groupSub = path.join(privateRoot, "job-0775");
  await fs.mkdir(groupSub, { mode: 0o775 });
  await fs.chmod(groupSub, 0o775);
  const groupSubFile = path.join(groupSub, "doc.txt");
  await fs.writeFile(groupSubFile, "group-writable-parent");

  const cleanSub = path.join(privateRoot, "clean-0700");
  await fs.mkdir(cleanSub, { mode: 0o700 });
  await fs.chmod(cleanSub, 0o700);
  const cleanFile = path.join(cleanSub, "doc.txt");
  await fs.writeFile(cleanFile, "clean");

  let openCalled = false;
  const spyFs = {
    ...fs,
    open: async (...args) => {
      openCalled = true;
      return fs.open(...args);
    },
  };

  // (a) 0777 allowed root rejected before open.
  const worldRes = await createGeminiToolsClient({
    env: { GEMINI_API_KEY: "AIzaSySharedIn123456789012345678901234", GEMINI_TOOLS_ALLOWED_INPUT_DIRS: worldRoot },
    fsImpl: spyFs,
    platform: "linux",
  }).analyze({ question: "read", inputs: [worldFile] });
  assert.equal(worldRes.status, "error");
  assert.equal(worldRes.code, "ATTACHMENT_OUTSIDE_ALLOWED_ROOT");

  // (b) 0775 intermediate directory inside private allowed root rejected before open.
  const groupRes = await createGeminiToolsClient({
    env: { GEMINI_API_KEY: "AIzaSySharedIn123456789012345678901234", GEMINI_TOOLS_ALLOWED_INPUT_DIRS: privateRoot },
    fsImpl: spyFs,
    platform: "linux",
  }).analyze({ question: "read", inputs: [groupSubFile] });
  assert.equal(groupRes.status, "error");
  assert.equal(groupRes.code, "ATTACHMENT_OUTSIDE_ALLOWED_ROOT");

  // (c) Foreign-UID intermediate directory rejected before open.
  const currentUid = typeof process.getuid === "function" ? process.getuid() : 1000;
  const realCleanSub = await fs.realpath(cleanSub);
  const foreignSubFs = {
    ...spyFs,
    lstat: async (p) => {
      const st = await fs.lstat(p);
      if (path.resolve(p) === realCleanSub) {
        return {
          isSymbolicLink: () => false,
          isDirectory: () => true,
          isFile: () => false,
          mode: 0o040700,
          uid: currentUid + 1,
        };
      }
      return st;
    },
  };
  const foreignRes = await createGeminiToolsClient({
    env: { GEMINI_API_KEY: "AIzaSySharedIn123456789012345678901234", GEMINI_TOOLS_ALLOWED_INPUT_DIRS: privateRoot },
    fsImpl: foreignSubFs,
    platform: "linux",
    uid: currentUid,
  }).analyze({ question: "read", inputs: [cleanFile] });
  assert.equal(foreignRes.status, "error");
  assert.equal(foreignRes.code, "ATTACHMENT_OUTSIDE_ALLOWED_ROOT");
  assert.equal(openCalled, false, "untrusted attachment directories must fail before open()");
});

test("Linux /proc/self/fd verification rejects sensitive-path or deleted FD targets before copying bytes", async () => {
  const scratch = await makeTempDir("gemini-procfd-");
  const allowedDir = path.join(scratch, "allowed");
  const fakeHome = path.join(scratch, "home");
  await fs.mkdir(allowedDir, { mode: 0o700 });
  await fs.mkdir(path.join(fakeHome, ".ssh"), { recursive: true, mode: 0o700 });
  const okFile = path.join(allowedDir, "note.txt");
  await fs.writeFile(okFile, "AUTHORIZED-BYTES");
  const realOkFile = await fs.realpath(okFile);
  const env = { HOME: fakeHome, GEMINI_TOOLS_ALLOWED_INPUT_DIRS: allowedDir };

  for (const [label, spoofedTarget] of [
    ["sensitive ~/.ssh path", path.join(fakeHome, ".ssh", "id_ed25519")],
    ["deleted fd target", `${realOkFile} (deleted)`],
    ["outside allowed root", "/etc/passwd"],
  ]) {
    const stageDir = await makeTempDir("gemini-procfd-stage-");
    let readCalled = false;
    const mockFs = {
      ...fs,
      open: async (p, flags, mode) => {
        const handle = await fs.open(p, flags, mode);
        if (path.resolve(p) === realOkFile) {
          return {
            fd: handle.fd,
            stat: () => handle.stat(),
            read: async (...rargs) => {
              readCalled = true;
              return handle.read(...rargs);
            },
            close: () => handle.close(),
          };
        }
        return handle;
      },
      readlink: async (p) => {
        if (p.startsWith("/proc/self/fd/")) return spoofedTarget;
        return fs.readlink(p);
      },
    };

    const res = await stageAuthorizedInputs([{ kind: "local", value: realOkFile }], stageDir, {
      env,
      fsImpl: mockFs,
      platform: "linux",
    });
    assert.equal(res.ok, false, label);
    assert.equal(res.code, "ATTACHMENT_OUTSIDE_ALLOWED_ROOT", label);
    assert.equal(readCalled, false, `${label}: must reject before reading a single byte`);
    const stagedEntries = await fs.readdir(path.join(stageDir, ".inputs")).catch(() => []);
    assert.deepEqual(stagedEntries, [], `${label}: zero bytes may be staged`);
  }

  // Matching authorized /proc/self/fd target succeeds.
  const okStageDir = await makeTempDir("gemini-procfd-ok-");
  const okFs = {
    ...fs,
    readlink: async (p) => (p.startsWith("/proc/self/fd/") ? realOkFile : fs.readlink(p)),
  };
  const okRes = await stageAuthorizedInputs([{ kind: "local", value: realOkFile }], okStageDir, {
    env,
    fsImpl: okFs,
    platform: "linux",
  });
  assert.equal(okRes.ok, true);
  assert.equal(await fs.readFile(okRes.values[0], "utf8"), "AUTHORIZED-BYTES");
});

test("explicit disabled-scope denials explain GEMINI_TOOLS_DISABLED_SCOPES without recommending GEMINI_TOOLS_SCOPES", async () => {
  const disabledAllClient = createGeminiToolsClient({
    env: {
      GEMINI_API_KEY: "AIzaSyDisabledMsgKey1234567890123456789",
      GEMINI_TOOLS_DISABLED_SCOPES: "all",
      GEMINI_TOOLS_ENABLE_MEDIA_AV: "1",
      GEMINI_TOOLS_SCOPES: "all",
    },
    platform: "linux",
  });

  const checks = [
    await disabledAllClient.image({ prompt: "draw" }),
    await disabledAllClient.analyze({ question: "q", inputs: ["files/abc123"] }),
    await disabledAllClient.transcribe({ input: "files/aud123" }),
    await disabledAllClient.tts({ text: "hello" }),
    await disabledAllClient.video({ prompt: "sunset" }),
    await disabledAllClient.researchStart({ prompt: "topic" }),
    await disabledAllClient.researchStatus({ runId: "v1_run_123" }),
  ];

  for (const res of checks) {
    assert.equal(res.status, "error");
    assert.equal(res.code, "SCOPE_DISABLED");
    assert.equal(res.reason, "explicit_disabled");
    assert.match(res.message, /GEMINI_TOOLS_DISABLED_SCOPES/);
    assert.doesNotMatch(res.message, /GEMINI_TOOLS_SCOPES=/);
    assert.doesNotMatch(res.message, /disabled by default/i);
    assert.equal("enableEnv" in res, false);
    assert.equal("enableScope" in res, false);
  }

  // Single explicitly disabled sub-scope (e.g. image_4k) also reports explicit_disabled.
  const disabled4kClient = createGeminiToolsClient({
    env: {
      GEMINI_API_KEY: "AIzaSyDisabledMsgKey1234567890123456789",
      GEMINI_TOOLS_ALLOW_4K_IMAGE: "1",
      GEMINI_TOOLS_DISABLED_SCOPES: "image_4k",
    },
    platform: "linux",
  });
  const res4k = await disabled4kClient.image({ prompt: "draw", imageSize: "4K" });
  assert.equal(res4k.status, "error");
  assert.equal(res4k.code, "SCOPE_DISABLED");
  assert.equal(res4k.reason, "explicit_disabled");
  assert.match(res4k.message, /GEMINI_TOOLS_DISABLED_SCOPES/);
  assert.doesNotMatch(res4k.message, /GEMINI_TOOLS_ALLOW_4K_IMAGE/);

  // Contrast with default opt-in gate: reports opt_in_required and includes enable hint.
  const defaultClient = createGeminiToolsClient({
    env: { GEMINI_API_KEY: "AIzaSyDisabledMsgKey1234567890123456789" },
    platform: "linux",
  });
  const optInRes = await defaultClient.tts({ text: "hello" });
  assert.equal(optInRes.status, "error");
  assert.equal(optInRes.code, "SCOPE_DISABLED");
  assert.equal(optInRes.reason, "opt_in_required");
  assert.equal(optInRes.enableEnv, "GEMINI_TOOLS_ENABLE_MEDIA_AV=1");
  assert.equal(optInRes.enableScope, "tts");
  assert.match(optInRes.message, /disabled by default/i);
  assert.match(optInRes.message, /GEMINI_TOOLS_SCOPES/);
});

test("default attachment scope excludes process.cwd() and blocks *.env, .env.*, and broker env files", async () => {
  const scratch = await makeTempDir("gemini-env-block-");
  const outRoot = path.join(scratch, "out");
  const brokerCwd = path.join(scratch, "broker-cwd");
  const allowedDir = path.join(scratch, "allowed");
  const fakeHome = path.join(scratch, "home");
  await fs.mkdir(outRoot, { mode: 0o700 });
  await fs.mkdir(brokerCwd, { mode: 0o700 });
  await fs.mkdir(allowedDir, { mode: 0o700 });
  await fs.mkdir(path.join(fakeHome, "Shed"), { recursive: true, mode: 0o700 });

  const cwdDoc = path.join(brokerCwd, "notes.txt");
  const outDoc = path.join(outRoot, "artifact.txt");
  const allowedDoc = path.join(allowedDir, "ok.txt");
  const dotEnv = path.join(allowedDir, ".env");
  const dotEnvLocal = path.join(allowedDir, ".env.local");
  const appEnv = path.join(allowedDir, "shed.env");
  const appEnvProd = path.join(allowedDir, "broker.env.prod");
  const customBrokerEnv = path.join(allowedDir, "runtime-secrets.conf");
  const homeShedEnv = path.join(fakeHome, "Shed", "shed.env");

  for (const p of [cwdDoc, outDoc, allowedDoc, dotEnv, dotEnvLocal, appEnv, appEnvProd, customBrokerEnv, homeShedEnv]) {
    await fs.writeFile(p, "SECRET_OR_DOC", { mode: 0o600 });
  }

  // (1) Without GEMINI_TOOLS_ALLOWED_INPUT_DIRS, brokerCwd is NOT authorized; only outRoot is.
  const defaultEnv = { HOME: fakeHome, GEMINI_TOOLS_OUTPUT_DIR: outRoot };
  const fromCwd = await validateMediaInput(cwdDoc, { env: defaultEnv, cwd: brokerCwd });
  assert.equal(fromCwd.ok, false);
  assert.equal(fromCwd.code, "ATTACHMENT_OUTSIDE_ALLOWED_ROOT");

  const fromOutRoot = await validateMediaInput(outDoc, { env: defaultEnv, cwd: brokerCwd });
  assert.equal(fromOutRoot.ok, true);
  assert.equal(fromOutRoot.kind, "local");

  // (2) Even when allowedDir and fakeHome/Shed are explicitly in GEMINI_TOOLS_ALLOWED_INPUT_DIRS,
  // .env, .env.*, *.env, *.env.*, ~/Shed/shed.env, and SHED_ENV_FILE are all blocked.
  const explicitEnv = {
    HOME: fakeHome,
    GEMINI_TOOLS_OUTPUT_DIR: outRoot,
    GEMINI_TOOLS_ALLOWED_INPUT_DIRS: [allowedDir, path.join(fakeHome, "Shed")].join(path.delimiter),
    SHED_ENV_FILE: customBrokerEnv,
  };

  const okAllowed = await validateMediaInput(allowedDoc, { env: explicitEnv, cwd: brokerCwd });
  assert.equal(okAllowed.ok, true);

  for (const blockedPath of [dotEnv, dotEnvLocal, appEnv, appEnvProd, customBrokerEnv, homeShedEnv]) {
    const res = await validateMediaInput(blockedPath, { env: explicitEnv, cwd: brokerCwd });
    assert.equal(res.ok, false, `expected ${path.basename(blockedPath)} to be blocked`);
    assert.equal(res.code, "ATTACHMENT_OUTSIDE_ALLOWED_ROOT", `expected ATTACHMENT_OUTSIDE_ALLOWED_ROOT for ${blockedPath}`);
  }
});

test("auto-named gemini_image matches returned MIME type or magic bytes instead of forcing .png", async () => {
  const outRoot = await makeTempDir("gemini-auto-ext-");
  const observedOutArgs = [];

  // (a) Returned mime_type is image/jpeg and CLI writes to staged --out path without forcing .png.
  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  const mimeClient = createGeminiToolsClient({
    env: {
      GEMINI_API_KEY: "AIzaSyAutoExtKey1234567890123456789012",
      GEMINI_TOOLS_OUTPUT_DIR: outRoot,
    },
    platform: "linux",
    execImpl: async (_file, args) => {
      const outArg = args[args.indexOf("--out") + 1];
      observedOutArgs.push(outArg);
      await fs.writeFile(outArg, jpegBytes);
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          kind: "image",
          path: outArg,
          size_bytes: jpegBytes.length,
          mime_type: "image/jpeg",
          response_id: "v1_img_jpg",
          status: "completed",
        }),
      };
    },
  });

  const jpgRes = await mimeClient.image({ prompt: "minimalist logo" });
  assert.equal(jpgRes.status, "ok");
  assert.equal(path.extname(observedOutArgs[0]), "", "auto-named --out must not pre-force .png when outputMimeType is omitted");
  assert.equal(path.extname(jpgRes.path), ".jpg");
  assert.equal(jpgRes.mimeType, "image/jpeg");
  const publishedBytes = await fs.readFile(jpgRes.path);
  assert.deepEqual(publishedBytes, jpegBytes);

  // (b) When CLI omits mime_type in JSON, magic-byte sniffing detects WebP -> .webp.
  const webpBytes = Buffer.from("524946461200000057454250", "hex"); // RIFF....WEBP
  const magicClient = createGeminiToolsClient({
    env: {
      GEMINI_API_KEY: "AIzaSyAutoExtKey1234567890123456789012",
      GEMINI_TOOLS_OUTPUT_DIR: outRoot,
    },
    platform: "linux",
    execImpl: async (_file, args) => {
      const outArg = args[args.indexOf("--out") + 1];
      await fs.writeFile(outArg, webpBytes);
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          kind: "image",
          path: outArg,
          size_bytes: webpBytes.length,
          response_id: "v1_img_webp",
          status: "completed",
        }),
      };
    },
  });

  const webpRes = await magicClient.image({ prompt: "webp graphic" });
  assert.equal(webpRes.status, "ok");
  assert.equal(path.extname(webpRes.path), ".webp");
  assert.deepEqual(await fs.readFile(webpRes.path), webpBytes);
});

test("gemini_research_status preserves upstream v0.5.0 errors array and derives error summary when singular fields are absent", async () => {
  const secretKey = "AIzaSyResearchErrorsKey1234567890123456";
  const client = createGeminiToolsClient({
    env: { GEMINI_API_KEY: secretKey },
    platform: "linux",
    execImpl: makeMockExec(() => ({
      exitCode: 1,
      stdout: JSON.stringify({
        id: "v1_dr_errors_only",
        status: "failed",
        errors: [
          { code: "INTERNAL", message: `Upstream worker failed with ${secretKey}` },
          { code: "RETRY_EXHAUSTED", message: "Max research attempts reached" },
        ],
      }),
      stderr: "interaction failed",
    })).execImpl,
  });

  const res = await client.researchStatus({ runId: "v1_dr_errors_only" });
  assert.equal(res.status, "ok");
  assert.equal(res.runId, "v1_dr_errors_only");
  assert.equal(res.interactionStatus, "failed");
  assert.equal(res.terminal, true);
  assert.equal(res.completed, false);
  assert.ok(Array.isArray(res.errors));
  assert.equal(res.errors.length, 2);
  assert.equal(res.errors[0].code, "INTERNAL");
  assert.equal(res.errors[0].message.includes(secretKey), false);
  assert.match(res.errors[0].message, /\[redacted\]/);
  assert.equal(typeof res.error, "string");
  assert.match(res.error, /INTERNAL: Upstream worker failed/);
  assert.match(res.error, /RETRY_EXHAUSTED: Max research attempts reached/);
  assert.equal(res.error.includes(secretKey), false);
});

test("relative GEMINI_API_BIN paths resolve against broker cwd for both readiness and isolated staging invocations", async () => {
  const brokerDir = await makeTempDir("gemini-rel-bin-");
  const binDir = path.join(brokerDir, "bin");
  await fs.mkdir(binDir, { mode: 0o700 });
  const fakeBin = path.join(binDir, "fake-gemini-api.mjs");
  await fs.writeFile(
    fakeBin,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("gemini-api 0.5.0-reltest\\n");
  process.exit(0);
}
if (args[0] === "whoami") {
  process.stdout.write(JSON.stringify({ global_parameters: { api_version: { value: "v1beta" } } }) + "\\n");
  process.exit(0);
}
if (args[0] === "analyze") {
  process.stdout.write(JSON.stringify({
    id: "v1_rel_bin_ok",
    status: "completed",
    model: "gemini-3.5-flash",
    steps: [{ type: "model_output", content: [{ type: "text", text: "cwd=" + process.cwd() }] }],
  }) + "\\n");
  process.exit(0);
}
process.exit(2);
`,
    { mode: 0o700 },
  );
  const outRoot = path.join(brokerDir, "out");
  await fs.mkdir(outRoot, { mode: 0o700 });

  const client = createGeminiToolsClient({
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      GEMINI_API_BIN: "./bin/fake-gemini-api.mjs",
      GEMINI_API_KEY: "AIzaSyRelBinKey12345678901234567890123",
      GEMINI_TOOLS_OUTPUT_DIR: outRoot,
    },
    cwd: brokerDir,
    platform: process.platform,
  });

  const ready = await client.readiness();
  assert.equal(ready.ready, true);
  assert.equal(ready.binary.available, true);
  assert.equal(ready.binary.configured, fakeBin);
  assert.equal(ready.binary.version, "gemini-api 0.5.0-reltest");

  // Analyze spawns from an isolated .stage-* cwd in os.tmpdir(), NOT brokerDir,
  // yet still executes the relative GEMINI_API_BIN resolved against brokerDir.
  const analyzeRes = await client.analyze({ question: "check cwd", inputs: ["files/abc123"] });
  assert.equal(analyzeRes.status, "ok");
  assert.equal(analyzeRes.interactionId, "v1_rel_bin_ok");
  assert.match(analyzeRes.text, /^cwd=/);
  assert.notEqual(analyzeRes.text, `cwd=${brokerDir}`);
});

test("symlinked or untrusted default output root rejects local attachments in gemini_analyze", async () => {
  const scratch = await makeTempDir("gemini-sym-out-");
  const targetDir = path.join(scratch, "real-dir");
  await fs.mkdir(targetDir, { mode: 0o700 });
  const targetFile = path.join(targetDir, "doc.txt");
  await fs.writeFile(targetFile, "DO-NOT-AUTHORIZE-THROUGH-SYMLINK", { mode: 0o600 });

  // Symlinked GEMINI_TOOLS_OUTPUT_DIR pointing at targetDir must NOT canonicalize and authorize targetDir.
  const symlinkOutRoot = path.join(scratch, "out-link");
  await fs.symlink(targetDir, symlinkOutRoot);

  let credCalls = 0;
  let execCalls = 0;
  const symlinkClient = createGeminiToolsClient({
    env: {
      GEMINI_TOOLS_OUTPUT_DIR: symlinkOutRoot,
      GEMINI_TOOLS_API_KEY_FILE: "/never/read",
    },
    platform: "linux",
    readApiKeyFileImpl: async () => {
      credCalls += 1;
      return { ok: true, apiKey: "AIzaSyNever12345678901234567890123456" };
    },
    execImpl: async () => {
      execCalls += 1;
      return { exitCode: 0, stdout: "{}" };
    },
  });

  // Both the symlinked path and the resolved target path must be rejected before credentials/CLI.
  for (const candidate of [path.join(symlinkOutRoot, "doc.txt"), targetFile]) {
    const res = await symlinkClient.analyze({ question: "read", inputs: [candidate] });
    assert.equal(res.status, "error");
    assert.equal(res.code, "ATTACHMENT_OUTSIDE_ALLOWED_ROOT");
  }
  assert.equal(credCalls, 0);
  assert.equal(execCalls, 0);

  // World/group-readable 0755 default output root is also rejected for local attachments.
  const looseOutRoot = path.join(scratch, "loose-0755");
  await fs.mkdir(looseOutRoot, { mode: 0o755 });
  await fs.chmod(looseOutRoot, 0o755);
  const looseFile = path.join(looseOutRoot, "doc.txt");
  await fs.writeFile(looseFile, "LOOSE-ROOT-FILE", { mode: 0o600 });

  const looseClient = createGeminiToolsClient({
    env: { GEMINI_TOOLS_OUTPUT_DIR: looseOutRoot, GEMINI_API_KEY: "AIzaSyLooseKey12345678901234567890123" },
    platform: "linux",
    execImpl: async () => {
      execCalls += 1;
      return { exitCode: 0, stdout: "{}" };
    },
  });
  const looseRes = await looseClient.analyze({ question: "read", inputs: [looseFile] });
  assert.equal(looseRes.status, "error");
  assert.equal(looseRes.code, "ATTACHMENT_OUTSIDE_ALLOWED_ROOT");
  assert.equal(execCalls, 0);
});

test("gemini_video resume honors requested pollTimeout in subprocess deadline and rejects > 15m", async () => {
  const outRoot = await makeTempDir("gemini-video-poll-");
  const observedTimeouts = [];
  const client = createGeminiToolsClient({
    env: {
      GEMINI_API_KEY: "AIzaSyVideoPollKey12345678901234567890",
      GEMINI_TOOLS_OUTPUT_DIR: outRoot,
      GEMINI_TOOLS_ENABLE_MEDIA_AV: "1",
    },
    platform: "linux",
    execImpl: async (_file, args, options) => {
      observedTimeouts.push(options.timeout);
      const outArg = args[args.indexOf("--out") + 1];
      await fs.writeFile(outArg, "FAKE-MP4");
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          id: "v1_vid_poll",
          kind: "video",
          path: outArg,
          size_bytes: 8,
          mime_type: "video/mp4",
          status: "completed",
        }),
      };
    },
  });

  // 8m pollTimeout must grant >= 8m + 30s (510,000 ms) subprocess timeout.
  const ok8m = await client.video({ resumeId: "v1_vid_poll", pollTimeout: "8m", filename: "clip8m.mp4" });
  assert.equal(ok8m.status, "ok");
  assert.equal(observedTimeouts.length, 1);
  assert.ok(observedTimeouts[0] >= 8 * 60_000 + 30_000, `expected timeout >= 510000ms, got ${observedTimeouts[0]}`);
  assert.equal(observedTimeouts[0], 8 * 60_000 + 30_000);

  // 15m (maximum allowed) grants 15m + 30s (930,000 ms).
  const ok15m = await client.video({ resumeId: "v1_vid_poll", pollTimeout: "15m", filename: "clip15m.mp4" });
  assert.equal(ok15m.status, "ok");
  assert.equal(observedTimeouts[1], 15 * 60_000 + 30_000);

  // 20m exceeds 15m cap -> VALIDATION_ERROR before spawning.
  const bad20m = await client.video({ resumeId: "v1_vid_poll", pollTimeout: "20m", filename: "clip20m.mp4" });
  assert.equal(bad20m.status, "error");
  assert.equal(bad20m.code, "VALIDATION_ERROR");
  assert.match(bad20m.message, /15m/);
  assert.equal(observedTimeouts.length, 2);

  // Zero duration is also rejected before spawning.
  const badZero = await client.video({ resumeId: "v1_vid_poll", pollTimeout: "0s", filename: "clip0.mp4" });
  assert.equal(badZero.status, "error");
  assert.equal(badZero.code, "VALIDATION_ERROR");
  assert.equal(observedTimeouts.length, 2);
});

test("GEMINI_TOOLS_DISABLED=1 fails closed before creating output directories or staging attachments", async () => {
  const scratch = await makeTempDir("gemini-disabled-nofs-");
  const allowedDir = path.join(scratch, "allowed");
  await fs.mkdir(allowedDir, { mode: 0o700 });
  const docPath = path.join(allowedDir, "doc.txt");
  await fs.writeFile(docPath, "SHOULD-NOT-BE-STAGED", { mode: 0o600 });

  const nonexistentOutRoot = path.join(scratch, "never-created-out-root");
  let fsMutated = false;
  let execCalls = 0;
  const spyFs = {
    ...fs,
    mkdir: async (...args) => {
      fsMutated = true;
      return fs.mkdir(...args);
    },
    mkdtemp: async (...args) => {
      fsMutated = true;
      return fs.mkdtemp(...args);
    },
    open: async (...args) => {
      fsMutated = true;
      return fs.open(...args);
    },
  };

  const client = createGeminiToolsClient({
    env: {
      GEMINI_TOOLS_DISABLED: "1",
      GEMINI_API_KEY: "AIzaSyDisabledNoFsKey12345678901234567",
      GEMINI_TOOLS_OUTPUT_DIR: nonexistentOutRoot,
      GEMINI_TOOLS_ALLOWED_INPUT_DIRS: allowedDir,
      GEMINI_TOOLS_ENABLE_MEDIA_AV: "1",
    },
    fsImpl: spyFs,
    platform: "linux",
    execImpl: async () => {
      execCalls += 1;
      return { exitCode: 0, stdout: "{}" };
    },
  });

  const analyzeRes = await client.analyze({ question: "read", inputs: [docPath] });
  assert.equal(analyzeRes.status, "error");
  assert.equal(analyzeRes.code, "DISABLED");

  const imageRes = await client.image({ prompt: "draw", outputDir: "sub" });
  assert.equal(imageRes.status, "error");
  assert.equal(imageRes.code, "DISABLED");

  const transcribeRes = await client.transcribe({ input: docPath });
  assert.equal(transcribeRes.status, "error");
  assert.equal(transcribeRes.code, "DISABLED");

  const ttsRes = await client.tts({ text: "hello" });
  assert.equal(ttsRes.status, "error");
  assert.equal(ttsRes.code, "DISABLED");

  const videoRes = await client.video({ prompt: "clip" });
  assert.equal(videoRes.status, "error");
  assert.equal(videoRes.code, "DISABLED");

  const startRes = await client.researchStart({ prompt: "topic" });
  assert.equal(startRes.status, "error");
  assert.equal(startRes.code, "DISABLED");

  const statusRes = await client.researchStatus({ runId: "v1_run_123" });
  assert.equal(statusRes.status, "error");
  assert.equal(statusRes.code, "DISABLED");

  assert.equal(fsMutated, false, "GEMINI_TOOLS_DISABLED=1 must not create output dirs, .stage-*, or open attachments");
  assert.equal(execCalls, 0);
  await assert.rejects(fs.access(nonexistentOutRoot), { code: "ENOENT" });
});

test("explicitly configured attachment roots are validated before following symlinks", async () => {
  const scratch = await makeTempDir("gemini-cfg-root-sym-");
  const sharedParent = path.join(scratch, "shared-writable");
  await fs.mkdir(sharedParent, { mode: 0o777 });
  await fs.chmod(sharedParent, 0o777);

  const privateTarget = path.join(scratch, "broker-private");
  await fs.mkdir(privateTarget, { mode: 0o700 });
  const secretDoc = path.join(privateTarget, "secret.txt");
  await fs.writeFile(secretDoc, "BROKER-PRIVATE-DATA", { mode: 0o600 });

  // Attacker places a symlink at the configured root path inside a shared writable dir pointing to privateTarget.
  const symlinkedConfiguredRoot = path.join(sharedParent, "uploads");
  await fs.symlink(privateTarget, symlinkedConfiguredRoot);

  let execCalls = 0;
  const client = createGeminiToolsClient({
    env: {
      GEMINI_API_KEY: "AIzaSyCfgRootSymKey1234567890123456789",
      GEMINI_TOOLS_ALLOWED_INPUT_DIRS: symlinkedConfiguredRoot,
    },
    platform: "linux",
    execImpl: async () => {
      execCalls += 1;
      return { exitCode: 0, stdout: "{}" };
    },
  });

  // Both paths (via symlinked root and via resolved private target) must fail closed before CLI execution.
  for (const candidate of [path.join(symlinkedConfiguredRoot, "secret.txt"), secretDoc]) {
    const res = await client.analyze({ question: "read", inputs: [candidate] });
    assert.equal(res.status, "error");
    assert.equal(res.code, "ATTACHMENT_OUTSIDE_ALLOWED_ROOT");
  }
  assert.equal(execCalls, 0);

  // Even a non-symlink 0700 configured root inside a non-sticky 0777 parent is rejected before canonicalization.
  const leafUnderShared = path.join(sharedParent, "leaf-0700");
  await fs.mkdir(leafUnderShared, { mode: 0o700 });
  const leafFile = path.join(leafUnderShared, "note.txt");
  await fs.writeFile(leafFile, "NOTE", { mode: 0o600 });
  const sharedAncClient = createGeminiToolsClient({
    env: {
      GEMINI_API_KEY: "AIzaSyCfgRootSymKey1234567890123456789",
      GEMINI_TOOLS_ALLOWED_INPUT_DIRS: leafUnderShared,
    },
    platform: "linux",
    execImpl: async () => {
      execCalls += 1;
      return { exitCode: 0, stdout: "{}" };
    },
  });
  const sharedAncRes = await sharedAncClient.analyze({ question: "read", inputs: [leafFile] });
  assert.equal(sharedAncRes.status, "error");
  assert.equal(sharedAncRes.code, "ATTACHMENT_OUTSIDE_ALLOWED_ROOT");
  assert.equal(execCalls, 0);
});

test("relative broker env-file paths (DOTENV_CONFIG_PATH, SHED_ENV_FILE) resolve against brokerCwd and are blocked", async () => {
  const scratch = await makeTempDir("gemini-rel-dotenv-");
  const brokerDir = path.join(scratch, "workspace");
  await fs.mkdir(brokerDir, { mode: 0o700 });
  const customCreds = path.join(brokerDir, "custom-creds.txt");
  const relShedFile = path.join(brokerDir, "subdir", "runtime-token.cfg");
  const safeDoc = path.join(brokerDir, "readme.txt");
  await fs.mkdir(path.dirname(relShedFile), { mode: 0o700 });
  await fs.writeFile(customCreds, "TOP_SECRET_CRED=1", { mode: 0o600 });
  await fs.writeFile(relShedFile, "SHED_SECRET=1", { mode: 0o600 });
  await fs.writeFile(safeDoc, "PUBLIC_DOC", { mode: 0o600 });

  const env = {
    GEMINI_API_KEY: "AIzaSyRelDotenvKey12345678901234567890",
    GEMINI_TOOLS_ALLOWED_INPUT_DIRS: brokerDir,
    DOTENV_CONFIG_PATH: "./custom-creds.txt",
    SHED_ENV_FILE: "subdir/runtime-token.cfg",
  };

  let execCalls = 0;
  const client = createGeminiToolsClient({
    env,
    cwd: brokerDir,
    platform: "linux",
    execImpl: async () => {
      execCalls += 1;
      return { exitCode: 0, stdout: JSON.stringify({ id: "v1_ok", status: "completed", text: "ok" }) };
    },
  });

  for (const blocked of [customCreds, "./custom-creds.txt", relShedFile]) {
    const res = await client.analyze({ question: "read", inputs: [blocked] });
    assert.equal(res.status, "error", `expected ${blocked} to be blocked`);
    assert.equal(res.code, "ATTACHMENT_OUTSIDE_ALLOWED_ROOT");
  }
  assert.equal(execCalls, 0);

  // Ordinary sibling file in the allowed dir remains readable.
  const okRes = await client.analyze({ question: "read", inputs: [safeDoc] });
  assert.equal(okRes.status, "ok");
  assert.equal(execCalls, 1);
});

test("gemini_image restricts selectable outputMimeType to image/png and image/jpeg (rejects image/webp)", async () => {
  const imageTool = TOOLS.find((t) => t.name === "gemini_image");
  assert.deepEqual(imageTool.inputSchema.properties.outputMimeType.enum, ["image/png", "image/jpeg"]);

  const outRoot = await makeTempDir("gemini-mime-enum-");
  let execCalls = 0;
  const client = createGeminiToolsClient({
    env: {
      GEMINI_API_KEY: "AIzaSyMimeEnumKey123456789012345678901",
      GEMINI_TOOLS_OUTPUT_DIR: outRoot,
    },
    platform: "linux",
    execImpl: async () => {
      execCalls += 1;
      return { exitCode: 0, stdout: "{}" };
    },
  });

  const webpReq = await client.image({ prompt: "draw", outputMimeType: "image/webp" });
  assert.equal(webpReq.status, "error");
  assert.equal(webpReq.code, "VALIDATION_ERROR");
  assert.match(webpReq.message, /image\/png, image\/jpeg/);
  assert.equal(execCalls, 0);
});

test("gemini_video resume without pollTimeout honors CLI 15-minute default poll window (>= 15m + 30s)", async () => {
  const outRoot = await makeTempDir("gemini-video-default-poll-");
  const observedTimeouts = [];
  const makeClient = (extraEnv = {}) =>
    createGeminiToolsClient({
      env: {
        GEMINI_API_KEY: "AIzaSyVideoDefPollKey12345678901234567",
        GEMINI_TOOLS_OUTPUT_DIR: outRoot,
        GEMINI_TOOLS_ENABLE_MEDIA_AV: "1",
        ...extraEnv,
      },
      platform: "linux",
      execImpl: async (_file, args, options) => {
        observedTimeouts.push(options.timeout);
        const outArg = args[args.indexOf("--out") + 1];
        await fs.writeFile(outArg, "FAKE-MP4");
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            id: "op_1",
            kind: "video",
            path: outArg,
            size_bytes: 8,
            mime_type: "video/mp4",
            status: "completed",
          }),
        };
      },
    });

  // Default resume (no pollTimeout): subprocess deadline >= 15m + 30s (930,000 ms).
  const defaultRes = await makeClient().video({ resumeId: "op_1", filename: "default-resume.mp4" });
  assert.equal(defaultRes.status, "ok");
  assert.equal(observedTimeouts[0], 15 * 60_000 + 30_000);

  // Explicit GEMINI_TOOLS_TIMEOUT_MS higher than 15m + 30s is honored.
  const higherRes = await makeClient({ GEMINI_TOOLS_TIMEOUT_MS: "1200000" }).video({
    resumeId: "op_1",
    filename: "higher-override.mp4",
  });
  assert.equal(higherRes.status, "ok");
  assert.equal(observedTimeouts[1], 1_200_000);
});
