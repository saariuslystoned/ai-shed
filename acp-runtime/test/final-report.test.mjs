import "./isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  compactHandoff,
  FINAL_REPORT_PROMPT,
  HANDOFF_CLOSE_MARKER,
  HANDOFF_OPEN_MARKER,
} from "../final-report.mjs";

const empty = "bridge completed without a textual handoff.";
const frame = (body) => `${HANDOFF_OPEN_MARKER}\n${body}\n${HANDOFF_CLOSE_MARKER}`;

test("selects one terminal nonempty framed report and redacts it", () => {
  const output = `progress before\n${frame("Changed files: secret=ghp_12345678901234567890")}`;
  assert.equal(compactHandoff(output, empty), "Changed files: secret=[redacted]");
});

test("redacts a PEM block that crosses the framing boundary before extraction", () => {
  const output = [
    "progress",
    "-----BEGIN RSA PRIVATE KEY-----",
    `${frame("report\n-----END RSA PRIVATE KEY-----")}`,
  ].join("\n");
  const result = compactHandoff(output, empty);
  assert.equal(result.includes("-----BEGIN RSA PRIVATE KEY-----"), false);
  assert.equal(result.includes("-----END RSA PRIVATE KEY-----"), false);
  assert.match(result, /\[redacted private key\]/);
});

test("extracts a unique framed report when transport joins progress to the opener", () => {
  const joined = `Progress: checking fixture.${HANDOFF_OPEN_MARKER}\nsource...\n${HANDOFF_CLOSE_MARKER}\n`;
  assert.equal(compactHandoff(joined, empty), "source...");

  const prefixed = `progress ${HANDOFF_OPEN_MARKER}\nreport\n${HANDOFF_CLOSE_MARKER}`;
  assert.equal(compactHandoff(prefixed, empty), "report");
});

test("falls back to the redacted whole-output tail for ambiguous framing", () => {
  const cases = [
    "progress without markers",
    `Progress: checking fixture.${HANDOFF_OPEN_MARKER}source...\n${HANDOFF_CLOSE_MARKER}\n`,
    `${HANDOFF_OPEN_MARKER}\nreport`,
    `${HANDOFF_OPEN_MARKER}\n\n${HANDOFF_CLOSE_MARKER}`,
    `${frame("one")}\n${frame("two")}`,
    `${HANDOFF_OPEN_MARKER}\n${HANDOFF_OPEN_MARKER}\ninner\n${HANDOFF_CLOSE_MARKER}`,
    `${frame("report")}\ntrailing text`,
  ];
  for (const output of cases) {
    assert.equal(compactHandoff(output, empty), output.replaceAll(HANDOFF_OPEN_MARKER, HANDOFF_OPEN_MARKER).trim());
  }
});

test("falls back when the framed report exceeds the existing bound", () => {
  const oversized = frame("x".repeat(2_401));
  const result = compactHandoff(`progress\n${oversized}`, empty);
  assert.equal(result.length, 2_400);
  assert.match(result, /<\/ai-shed-handoff>$/);
});

test("redacts a JWT inside the framed handoff", () => {
  const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
  const output = frame(`report ${jwt}`);
  const result = compactHandoff(output, empty);
  assert.equal(result.includes(jwt), false);
  assert.match(result, /\[redacted jwt\]/);
});

test("preserves empty output and keeps the framing prompt explicit", () => {
  assert.equal(compactHandoff("", empty), empty);
  assert.match(FINAL_REPORT_PROMPT, /Never put progress, thoughts, or tool output inside/);
});
