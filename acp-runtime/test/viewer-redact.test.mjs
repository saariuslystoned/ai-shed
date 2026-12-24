import "./isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { redactDeep } from "../shed/viewer-redact.mjs";

test("secret-named keys are blanked for hyphenated names and non-string values", () => {
  const out = redactDeep({
    "api-key": "plain",
    "x-api-key": "plain",
    api_key: "plain",
    apiKey: "plain",
    "private-key": { pem: "not-a-pattern" },
    credentials: ["hunter2"],
    note: "visible",
  });
  assert.equal(out["api-key"], "[redacted]");
  assert.equal(out["x-api-key"], "[redacted]");
  assert.equal(out.api_key, "[redacted]");
  assert.equal(out.apiKey, "[redacted]");
  assert.equal(out["private-key"], "[redacted]");
  assert.equal(out.credentials, "[redacted]");
  assert.equal(out.note, "visible");
});
