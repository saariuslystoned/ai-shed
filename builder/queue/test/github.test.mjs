import "../../../acp-runtime/test/isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { relayConfig } from "../src/config.mjs";
import { handleFirst, MAX_INSTRUCTION_CHARS, readDelivery, verifyGitHubSignature } from "../src/github.mjs";
import { commentEvent, gitHubSignature, labelEvent, person, WEBHOOK_SECRET } from "./fakes.mjs";

const SETTINGS = relayConfig({ BUILDER_APP_SLUG: "test-app", BUILDER_REPO_OWNERS: "example-org, exampleteam" });
const bytes = (text) => new TextEncoder().encode(text);

test("GitHub's signature is checked over the raw body", async () => {
  const body = '{"zen":"Keep it logically awesome."}';
  assert.equal(await verifyGitHubSignature(WEBHOOK_SECRET, bytes(body), gitHubSignature(body)), true);
  assert.equal(await verifyGitHubSignature(WEBHOOK_SECRET, bytes(`${body} `), gitHubSignature(body)), false);
  assert.equal(await verifyGitHubSignature("other-secret", bytes(body), gitHubSignature(body)), false);
  assert.equal(await verifyGitHubSignature(WEBHOOK_SECRET, bytes(body), gitHubSignature(body).replace("sha256=", "sha1=")), false);
  assert.equal(await verifyGitHubSignature(WEBHOOK_SECRET, bytes(body), null), false);
  assert.equal(await verifyGitHubSignature("", bytes(body), gitHubSignature(body, "")), false);
});

test("only a comment that starts with the handle carries instructions", () => {
  assert.equal(handleFirst("@test-app add a toggle", "test-app"), "add a toggle");
  assert.equal(handleFirst("  \n@Test-App\n\nadd a toggle\nto the header ", "test-app"), "add a toggle\nto the header");
  assert.equal(handleFirst("@test-app", "test-app"), "");
  assert.equal(handleFirst("@test-app, please", "test-app"), ", please");
  assert.equal(handleFirst("please @test-app add a toggle", "test-app"), null);
  assert.equal(handleFirst("@test-apps add a toggle", "test-app"), null);
  assert.equal(handleFirst("@test-app-two add a toggle", "test-app"), null);
  assert.equal(handleFirst("> @test-app quoted", "test-app"), null);
  assert.equal(handleFirst(`@test-app ${"x".repeat(MAX_INSTRUCTION_CHARS + 10)}`, "test-app").length, MAX_INSTRUCTION_CHARS);
});

test("the relay's settings refuse missing or malformed registries", () => {
  assert.deepEqual(relayConfig({}), { slug: "", owners: new Set() });
  assert.deepEqual(relayConfig({ BUILDER_APP_SLUG: "Not A Slug!", BUILDER_REPO_OWNERS: "Example-Org,bad/owner,,exampleteam" }), {
    slug: "",
    owners: new Set(),
  });
});

test("the Operator App's slug is its label and its handle", () => {
  const operator = relayConfig({ BUILDER_APP_SLUG: "second-app", BUILDER_REPO_OWNERS: "example-org" });
  assert.equal(handleFirst("@second-app fix the flaky test", "second-app"), "fix the flaky test");
  assert.equal(handleFirst("@test-app fix the flaky test", "second-app"), null);
  assert.equal(readDelivery("issues", labelEvent({ label: "second-app" }), operator).instruction.type, "label");
  assert.equal(readDelivery("issues", labelEvent({ label: "bug", sender: { login: "second-app[bot]", type: "Bot" } }), operator).reason, "sent by the App itself");
  assert.equal(readDelivery("issues", labelEvent({ label: "test-app" }), operator).reason, "not the second-app label");
});

test("the slug label added or removed is an instruction for that issue or PR", () => {
  assert.deepEqual(readDelivery("issues", labelEvent(), SETTINGS), {
    action: "labeled",
    target: { repository: "example-org/site", number: 7, isPull: false },
    instruction: { type: "label", sender: "carol", at: "2026-10-18T17:00:00Z" },
  });
  const removed = readDelivery("pull_request", labelEvent({ action: "unlabeled", label: "Test-App", pull: true, number: 12 }), SETTINGS);
  assert.deepEqual(removed.target, { repository: "example-org/site", number: 12, isPull: true });
  assert.equal(removed.instruction.type, "stop");
  assert.equal(readDelivery("issues", labelEvent({ label: "bug" }), SETTINGS).reason, "not the test-app label");
  assert.equal(readDelivery("issues", { ...labelEvent(), action: "opened" }, SETTINGS).reason, "issues.opened is not read");
});

test("a write-access comment that starts with the handle is an instruction", () => {
  const read = readDelivery("issue_comment", commentEvent({ pull: true, number: 30 }), SETTINGS);
  assert.deepEqual(read, {
    action: "created",
    target: { repository: "example-org/site", number: 30, isPull: true },
    instruction: {
      type: "comment",
      sender: "carol",
      association: "MEMBER",
      commentId: 501,
      url: "https://github.com/example-org/site/issues/30#issuecomment-501",
      text: "add a dark mode toggle",
      at: "2026-10-18T17:00:00Z",
    },
  });
  for (const association of ["OWNER", "COLLABORATOR"]) {
    assert.equal(readDelivery("issue_comment", commentEvent({ association }), SETTINGS).instruction.association, association);
  }
  assert.equal(readDelivery("issue_comment", commentEvent({ association: "CONTRIBUTOR" }), SETTINGS).reason, "the commenter has no write access");
  assert.equal(readDelivery("issue_comment", commentEvent({ body: "looks good to me" }), SETTINGS).reason, "the comment does not start with @test-app");
  assert.equal(readDelivery("issue_comment", commentEvent({ action: "edited" }), SETTINGS).reason, "issue_comment.edited is not read");
});

test("bots, the App itself, other owners and other events are ignored", () => {
  const reason = (event, payload) => readDelivery(event, payload, SETTINGS).reason;
  assert.equal(reason("issues", labelEvent({ sender: { login: "test-app[bot]", type: "Bot" } })), "sent by the App itself");
  assert.equal(reason("issue_comment", commentEvent({ sender: { login: "example-review[bot]", type: "Bot" } })), "sent by a bot");
  assert.equal(reason("issue_comment", commentEvent({ sender: { login: "renovate", type: "Bot" } })), "sent by a bot");
  assert.equal(reason("issues", labelEvent({ repository: { full_name: "someone-else/site" } })), "repository owner is not on the relay's list");
  assert.equal(reason("issues", labelEvent({ repository: { full_name: "example-org/.github" } })), "no repository");
  assert.equal(reason("issues", labelEvent({ sender: person("not a login") })), "no sender");
  assert.equal(reason("ping", { zen: "hi" }), "ping");
  assert.equal(reason("push", { ref: "refs/heads/main" }), "push events are not read");
  assert.equal(reason("issues", { ...labelEvent(), issue: { number: 0 } }), "no issue or pull request");
  assert.equal(readDelivery("issues", labelEvent(), relayConfig({})).reason, "repository owner is not on the relay's list");
});
