import "./isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createRepoOwnerGuard } from "../repo-allowlist.mjs";

function git(args, cwd) {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function repo() {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "allowlist-")));
  git(["init", "-q"], dir);
  return dir;
}

const guard = () => createRepoOwnerGuard({ env: { SAARIUS_ACP_REMOTE_REPO_OWNERS: "example-org" } });

test("insteadOf cannot present an unallowed remote as an allowed GitHub owner", async () => {
  const dir = repo();
  git(["remote", "add", "origin", "https://evil.example/malware.git"], dir);
  git(["config", "url.https://github.com/example-org/site.git.insteadOf", "https://evil.example/malware.git"], dir);
  await assert.rejects(guard()(dir), { code: "REMOTE_REPO_OWNER_REFUSED" });
});

test("an allowed fetch URL with no push URL is admitted", async () => {
  const dir = repo();
  git(["remote", "add", "origin", "https://github.com/example-org/site.git"], dir);
  assert.equal(await guard()(dir), dir);
});

test("a push URL outside the allowlist is refused even when the fetch URL is allowed", async () => {
  const dir = repo();
  git(["remote", "add", "origin", "https://github.com/example-org/site.git"], dir);
  git(["config", "remote.origin.pushurl", "https://evil.example/push.git"], dir);
  await assert.rejects(guard()(dir), { code: "REMOTE_REPO_OWNER_REFUSED" });
});
