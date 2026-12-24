import "../../acp-runtime/test/isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { evaluate, resolveRoute, describeRoute, fromWire } from "../client.mjs";
import { decodeOpenAI } from "../providers.mjs";

const KEY = "mock_provider_key_never_real";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const batch = {
  state: { event: "Job failed", observed: 2 },
  questions: {
    urgent: { type: "boolean", instructions: "Urgent?", criteria: { true: "blocked", false: "working" } },
    team: { type: "choice", instructions: "Owner?", criteria: { operations: "Runtime failure", product: "Feature request" } },
    severity: { type: "score", instructions: "Severity?", criteria: ["None", "Minor", "Blocked"] },
  },
};
const openaiAnswer = () => ({
  model: "gpt-6-luna",
  answers: [
    { name: "urgent", type: "predicate", probability: 0.85 },
    { name: "team", type: "choice", choice: "operations", confidence: 0.8, probabilities: [{ value: "operations", probability: 0.9 }, { value: "product", probability: 0.1 }] },
    { name: "severity", type: "score", score: 1.1, confidence: 0.7, probabilities: [{ value: 0, label: "0", probability: 0.1 }, { value: 1, label: "1", probability: 0.7 }, { value: 2, label: "2", probability: 0.2 }] },
  ],
  usage: { input_tokens: 100, output_tokens: 3 },
});
const systemAnswer = () => ({
  model: "clef",
  answers: {
    urgent: { type: "noul", noul: 0.85 },
    team: { type: "choice", choice: "operations", confidence: 0.8, probabilities: { operations: 0.9, product: 0.1 } },
    severity: { type: "score", score: 1.1, confidence: 0.7, probabilities: { 0: 0.1, 1: 0.7, 2: 0.2 }, legend: { 0: "None", 1: "Minor", 2: "Blocked" } },
  },
  usage: { input_tokens: 100, output_tokens: 3 },
});
const clefAnswer = () => ({ success: true, result: systemAnswer(), errors: [], messages: [] });
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const openaiEnv = { DECISION_PROVIDER: "openai-decisions", OPENAI_API_KEY: KEY };
const clefEnv = { DECISION_PROVIDER: "cloudflare-clef", CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: KEY };
const route = (env) => resolveRoute(env, async () => assert.fail("new providers must not read unrelated Keychain credentials"));
const assertNoSecret = (result) => assert.ok(!JSON.stringify(result).includes(KEY));

for (const [name, env, answer] of [["OpenAI Decisions", openaiEnv, openaiAnswer], ["Cloudflare Clef", clefEnv, clefAnswer]]) {
  test(`${name}: all question types round-trip with explicit host and provenance`, async () => {
    const selected = await route(env);
    const calls = [];
    const result = await evaluate(batch, selected, async (url, init) => {
      calls.push({ url, init, body: JSON.parse(init.body) });
      return json(answer());
    });
    assert.equal(result.status, "ok");
    assert.deepEqual(result.result.answers.urgent, { type: "boolean", probabilityTrue: 0.85 });
    assert.equal(result.result.answers.team.choice, "operations");
    assert.deepEqual(result.result.answers.team.probabilities, { operations: 0.9, product: 0.1 });
    assert.deepEqual(result.result.answers.severity.probabilities, [0.1, 0.7, 0.2]);
    assert.equal(result.result.answers.severity.score, 1.1);
    assert.deepEqual(result.result.usage, { inputTokens: 100, outputTokens: 3 });
    assert.equal(result.provenance.route, env.DECISION_PROVIDER);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.headers.Authorization, `Bearer ${KEY}`);
    assert.equal(calls[0].init.redirect, "error");
    if (name.startsWith("OpenAI")) {
      assert.equal(calls[0].url, "https://api.openai.com/v1/decisions");
      assert.equal(calls[0].body.model, "gpt-6-luna");
      assert.equal(calls[0].body.input, JSON.stringify(batch.state));
      assert.equal(calls[0].body.questions[0].type, "predicate");
      assert.match(calls[0].body.questions[0].instructions, /True criterion: blocked/);
      assert.deepEqual(calls[0].body.questions[1].choices, [{ value: "operations", description: "Runtime failure" }, { value: "product", description: "Feature request" }]);
      assert.deepEqual(calls[0].body.questions[2].levels, [{ label: "0", description: "None" }, { label: "1", description: "Minor" }, { label: "2", description: "Blocked" }]);
      assert.equal(result.provenance.judge, "openai");
    } else {
      assert.equal(calls[0].url, `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/ai/run/@cf/cloudflare/clef`);
      assert.equal(calls[0].body.model, "clef");
      assert.equal(calls[0].body.questions.urgent.type, "noul");
      assert.deepEqual(calls[0].body.state, batch.state);
      assert.equal(result.provenance.judge, "clef");
    }
    assertNoSecret(result);
    assertNoSecret(describeRoute(selected));
  });
}

test("provider selection is explicit, disabled and missing routes never fall through", async () => {
  for (const [env, reason] of [
    [{ DECISION_PROVIDER: "unknown", TYPESAFE_API_KEY: KEY }, "not-configured"],
    [{ DECISION_PROVIDER: "openai-decisions", TYPESAFE_API_KEY: KEY }, "credentials-unavailable"],
    [{ ...openaiEnv, OPENAI_DECISION_MODEL: "gpt-6.1-sol" }, "not-configured"],
    [{ ...clefEnv, CLOUDFLARE_ACCOUNT_ID: "../../other" }, "not-configured"],
    [{ ...clefEnv, CLOUDFLARE_API_TOKEN: undefined }, "credentials-unavailable"],
    [{ ...openaiEnv, DECISION_DISABLED: "1" }, "disabled"],
    [{ ...clefEnv, DECISION_DISABLED: "1" }, "disabled"],
  ]) {
    const selected = await route(env);
    const result = await evaluate(batch, selected, () => assert.fail("unconfigured provider sent data"));
    assert.equal(result.reason, reason);
    assertNoSecret(result);
  }
  const legacy = await resolveRoute({ TYPESAFE_API_KEY: KEY, OPENAI_API_KEY: KEY }, async () => undefined);
  assert.equal(legacy.kind, "typesafe-hosted");
  assert.equal((await route({ ...openaiEnv, JEV_DISABLED: "1" })).kind, "openai-decisions");
  assert.equal((await route({ ...clefEnv, CLOUDFLARE_API_TOKEN: undefined, CLOUDFLARE_AUTH_TOKEN: KEY })).kind, "cloudflare-clef");
});

test("new providers never retry or silently switch host on failure", async () => {
  for (const env of [openaiEnv, clefEnv]) {
    let calls = 0;
    const selected = await route({ ...env, TYPESAFE_API_KEY: KEY });
    const result = await evaluate(batch, selected, async () => { calls++; return json({ secret: KEY }, 429); });
    assert.equal(result.reason, "rate-limited");
    assert.equal(calls, 1);
    assertNoSecret(result);
  }
});

test("Clef success:false is an unavailable provider error even at HTTP 200", async () => {
  const result = await evaluate(batch, await route(clefEnv), async () => json({ success: false, errors: [{ message: "private request content" }], result: systemAnswer() }));
  assert.equal(result.reason, "provider-error");
  assert.ok(!JSON.stringify(result).includes("private request"));
});

test("OpenAI refusal never becomes a negative boolean or incomplete successful batch", async () => {
  const answer = openaiAnswer();
  answer.answers[0] = { name: "urgent", type: "refusal" };
  const result = await evaluate(batch, await route(openaiEnv), async () => json(answer));
  assert.equal(result.status, "unavailable");
  assert.equal(result.reason, "provider-refusal");
  assert.equal(result.result, undefined);
});

test("OpenAI rejects malformed names, distributions, confidence and score", async () => {
  const mutations = [
    a => { a.answers.pop(); },
    a => { a.answers[0].name = "unknown"; },
    a => { a.answers[1].name = "urgent"; },
    a => { a.answers[0].probability = -0.1; },
    a => { a.answers[0].probability = NaN; },
    a => { a.answers[1].confidence = Infinity; },
    a => { a.answers[1].confidence = 1.1; },
    a => { a.answers[1].probabilities[1].value = "operations"; },
    a => { a.answers[1].probabilities.pop(); },
    a => { a.answers[1].probabilities[1].probability = -1; },
    a => { a.answers[1].probabilities.forEach(p => p.probability = 0); },
    a => { a.answers[1].probabilities.forEach(p => p.probability = 0.9); },
    a => { a.answers[1].choice = "not-requested"; },
    a => { a.answers[2].score = NaN; },
    a => { a.answers[2].score = 3; },
    a => { a.answers[2].probabilities[1].value = 2; },
    a => { a.answers[2].probabilities[1].label = "unknown"; },
    a => { a.usage.input_tokens = -1; },
    a => { a.model = {}; },
  ];
  for (const mutate of mutations) {
    const answer = openaiAnswer(); mutate(answer);
    assert.equal(decodeOpenAI(answer, batch), null, mutate.toString());
    const result = await evaluate(batch, await route(openaiEnv), async () => json(answer));
    assert.equal(result.reason, "invalid-response", mutate.toString());
  }
});

test("System One rejects malformed probabilities, confidence and score for Clef and Jev", () => {
  for (const mutate of [
    a => { a.answers.team.confidence = NaN; },
    a => { a.answers.team.confidence = 2; },
    a => { a.answers.team.probabilities.product = -1; },
    a => { a.answers.team.probabilities.product = 0.9; },
    a => { delete a.answers.team.probabilities.product; },
    a => { a.answers.severity.score = NaN; },
    a => { a.answers.severity.score = Infinity; },
    a => { a.answers.urgent.noul = Infinity; },
  ]) {
    const answer = systemAnswer(); mutate(answer);
    assert.equal(fromWire(answer, batch), null, mutate.toString());
  }
});

test("provider-specific limits fail before any request", async () => {
  const tooMany = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`q${i}`, { type: "boolean" }]));
  const tooManyChoices = Object.fromEntries(Array.from({ length: 256 }, (_, i) => [`c${i}`, "option"]));
  for (const [env, request] of [
    [clefEnv, { state: "x", questions: tooMany }],
    [clefEnv, { state: "x", questions: { "bad id": { type: "boolean" } } }],
    [clefEnv, { state: "x".repeat(32768), questions: { q: { type: "boolean" } } }],
    [clefEnv, { state: null, questions: { q: { type: "boolean" } } }],
    [openaiEnv, { state: "x", questions: { q: { type: "choice", criteria: tooManyChoices } } }],
  ]) {
    const result = await evaluate(request, await route(env), () => assert.fail("unsupported input sent"));
    assert.equal(result.reason, "unsupported-input");
  }
});

test("cycle and BigInt inputs, missing route, and Keychain failure stay unavailable", async () => {
  const state = {}; state.self = state;
  for (const value of [state, { number: 1n }]) {
    const result = await evaluate({ ...batch, state: value }, await route(openaiEnv), () => assert.fail("bad JSON sent"));
    assert.equal(result.reason, "unsupported-input");
  }
  assert.equal((await evaluate(batch, undefined)).reason, "not-configured");
  assert.equal((await resolveRoute({}, async () => { throw new Error(KEY); })).reason, "credentials-unavailable");
});

test("deadline returns even when a fetch ignores abort", { timeout: 1000 }, async () => {
  const selected = { ...await route(openaiEnv), timeoutMs: 20 };
  const started = performance.now();
  const result = await evaluate(batch, selected, () => new Promise(() => {}));
  assert.equal(result.reason, "transport");
  assert.equal(result.detail, "timeout");
  assert.ok(performance.now() - started < 500);
});

test("oversized streamed response is cancelled rather than fully buffered", async () => {
  let cancelled = false;
  let sent = 0;
  const body = new ReadableStream({
    pull(controller) { sent++; controller.enqueue(new Uint8Array(1024 * 1024)); },
    cancel() { cancelled = true; },
  });
  const result = await evaluate(batch, await route(openaiEnv), async () => new Response(body));
  assert.equal(result.reason, "invalid-response");
  assert.equal(cancelled, true);
  assert.ok(sent <= 7, `stream consumed ${sent} MiB`);
});

test("an echoed credential in a successful response is withheld", async () => {
  for (const [env, answer] of [[openaiEnv, openaiAnswer()], [clefEnv, clefAnswer()]]) {
    answer.echoed = KEY;
    const result = await evaluate(batch, await route(env), async () => json(answer));
    assert.equal(result.reason, "invalid-response");
    assertNoSecret(result);
  }
});

test("Clef requires its declared request capabilities instead of silently degrading", async () => {
  const requests = [
    { state: "x", questions: { q: { type: "boolean" } } },
    { state: "x", questions: { q: { type: "boolean", instructions: "   " } } },
    { state: "x", questions: { q: { type: "choice", instructions: "Pick", criteria: { "": "Empty", valid: "Nonempty" } } } },
    { state: "x".repeat(32768), questions: { q: { type: "boolean", instructions: "Is it working?" } } },
    { state: null, questions: { q: { type: "boolean", instructions: "Is it working?" } } },
  ];
  for (const request of requests) {
    assert.equal((await evaluate(request, await route(clefEnv), () => assert.fail("unsupported Clef input sent"))).reason, "unsupported-input");
  }
});

test("Clef refuses malformed envelopes, missing usage and mismatched score legends", async () => {
  for (const mutate of [
    a => { delete a.success; },
    a => { a.errors = [{ code: 1 }]; },
    a => { delete a.result.model; },
    a => { delete a.result.usage; },
    a => { a.result.usage.input_tokens = -1; },
    a => { a.result.usage.output_tokens = "3"; },
    a => { delete a.result.answers.severity.legend; },
    a => { a.result.answers.severity.legend[1] = "Different meaning"; },
    a => { a.result.answers.severity.legend[3] = "Extra"; },
  ]) {
    const answer = clefAnswer(); mutate(answer);
    const result = await evaluate(batch, await route(clefEnv), async () => json(answer));
    assert.equal(result.reason, "invalid-response", mutate.toString());
  }
});

test("answers must agree with their distributions, not just fit the numeric range", () => {
  for (const mutate of [
    a => { a.answers[1].choice = "product"; },
    a => { a.answers[2].score = 1.8; },
  ]) {
    const answer = openaiAnswer(); mutate(answer);
    assert.equal(decodeOpenAI(answer, batch), null);
  }
  for (const mutate of [
    a => { a.answers.team.choice = "product"; },
    a => { a.answers.severity.score = 1.8; },
  ]) {
    const answer = systemAnswer(); mutate(answer);
    assert.equal(fromWire(answer, batch), null);
  }
});

test("new providers accept canonical/snapshot model echoes and reject unexpected models", async () => {
  const dated = openaiAnswer(); dated.model = "gpt-6-luna-2026-10-15";
  const datedRes = await evaluate(batch, await route(openaiEnv), async () => json(dated));
  assert.equal(datedRes.status, "ok");
  assert.equal(datedRes.provenance.model, "gpt-6-luna-2026-10-15");

  const canonicalClef = clefAnswer(); canonicalClef.result.model = "@cf/cloudflare/clef";
  const clefRes = await evaluate(batch, await route(clefEnv), async () => json(canonicalClef));
  assert.equal(clefRes.status, "ok");
  assert.equal(clefRes.provenance.model, "@cf/cloudflare/clef");

  const oaWrong = openaiAnswer(); oaWrong.model = "gpt-6.1-sol";
  const oaVariant = openaiAnswer(); oaVariant.model = "gpt-6-luna-mini";
  const cfWrong = clefAnswer(); cfWrong.result.model = "clef-flash";
  for (const [env, answer] of [[openaiEnv, oaWrong], [openaiEnv, oaVariant], [clefEnv, cfWrong]]) {
    const result = await evaluate(batch, await route(env), async () => json(answer));
    assert.equal(result.reason, "invalid-response");
  }
});

test("OpenAI partial boolean criteria omit absent branches without blank criterion lines", async () => {
  let sent;
  const partialBatch = {
    state: "x",
    questions: { ready: { type: "boolean", instructions: "Is proof attached?", criteria: { true: "Proof artifact linked" } } },
  };
  const oa = { model: "gpt-6-luna", answers: [{ name: "ready", type: "predicate", value: true, probability: 0.9 }] };
  const result = await evaluate(partialBatch, await route(openaiEnv), async (_url, init) => { sent = JSON.parse(init.body); return json(oa); });
  assert.equal(result.status, "ok");
  assert.equal(sent.questions[0].instructions, "Is proof attached?\nTrue criterion: Proof artifact linked");
});

test("optional legacy metadata is validated when present, never invented when absent", () => {
  for (const mutate of [
    a => { a.model = {}; },
    a => { a.model = ""; },
    a => { a.model = "x".repeat(257); },
    a => { a.usage = null; },
    a => { a.usage = []; },
    a => { a.usage.input_tokens = -1; },
    a => { a.usage.output_tokens = NaN; },
    a => { a.usage.output_tokens = "3"; },
  ]) {
    const answer = systemAnswer(); mutate(answer);
    assert.equal(fromWire(answer, batch), null, mutate.toString());
  }
  const answer = systemAnswer(); delete answer.usage;
  const result = fromWire(answer, batch);
  assert.ok(result);
  assert.equal(Object.hasOwn(result, "usage"), false);
});

test("OpenAI missing, null, and empty instructions fail before network", async () => {
  for (const question of [
    { type: "boolean" },
    { type: "boolean", instructions: null },
    { type: "boolean", instructions: "" },
    { type: "boolean", instructions: "   " },
  ]) {
    const result = await evaluate({ state: "x", questions: { q: question } }, await route(openaiEnv), () => assert.fail("missing instructions sent"));
    assert.equal(result.reason, "unsupported-input");
  }
});

test("HTTP 408 carries timeout detail without retrying", async () => {
  let calls = 0;
  const result = await evaluate(batch, await route(clefEnv), async () => { calls++; return json({}, 408); });
  assert.equal(result.reason, "transport");
  assert.equal(result.detail, "timeout");
  assert.equal(calls, 1);
});

test("two-decimal rounded distributions and OpenAI detailed usage payloads succeed cleanly", async () => {
  const roundedBatch = {
    state: "three-way tie and rounded score",
    questions: {
      pick: { type: "choice", instructions: "Pick one.", criteria: { a: "Option A", b: "Option B", c: "Option C" } },
      risk: { type: "score", instructions: "Rate 0..2.", criteria: ["low", "medium", "high"] },
    },
  };
  const sysRounded = {
    model: "jev-1.13.0",
    answers: {
      pick: { type: "choice", choice: "a", confidence: 0, probabilities: { a: 0.33, b: 0.33, c: 0.33 } },
      risk: { type: "score", score: 1.71, confidence: 0.56, legend: { 0: "low", 1: "medium", 2: "high" }, probabilities: { 0: 0.01, 1: 0.26, 2: 0.72 } },
    },
    usage: { input_tokens: 429, output_tokens: 63 },
  };
  const decodedSys = fromWire(sysRounded, roundedBatch);
  assert.ok(decodedSys);
  assert.equal(decodedSys.answers.pick.choice, "a");
  assert.equal(decodedSys.answers.risk.score, 1.71);

  const oaRounded = {
    model: "gpt-6-luna",
    answers: [
      { name: "pick", type: "choice", choice: "a", confidence: 0, probabilities: [{ value: "a", probability: 0.33 }, { value: "b", probability: 0.33 }, { value: "c", probability: 0.33 }] },
      { name: "risk", type: "score", score: 1.71, confidence: 0.56, probabilities: [{ value: 0, label: "0", probability: 0.01 }, { value: 1, label: "1", probability: 0.26 }, { value: 2, label: "2", probability: 0.72 }] },
    ],
    usage: {
      input_tokens: 42,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens: 0,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 42,
    },
  };
  const res = await evaluate(roundedBatch, await route(openaiEnv), async () => json(oaRounded));
  assert.equal(res.status, "ok");
  assert.deepEqual(res.result.usage, { inputTokens: 42, outputTokens: 0 });
});
