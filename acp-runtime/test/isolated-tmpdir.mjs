// Every ai-shed test file imports this module first, before any module that
// may read os.tmpdir():
//
//   import "../../acp-runtime/test/isolated-tmpdir.mjs";
//
// `node --test` runs each test file in a process of its own. Importing this
// module points that process's TMPDIR at one fresh directory, so every
// temporary path the file creates lands under it: a fixture's mkdtemp, a state
// root a broker makes from os.tmpdir(), and anything a child process makes
// when it inherits the environment. The directory is removed when the process
// exits, whether the tests passed, failed an assertion or threw, so a test run
// leaves nothing in the caller's TMPDIR. scripts/test/tmp-hygiene.test.mjs
// requires the import in every test file, and `bin/verify-ai-shed quick` fails
// when a check leaves an entry behind.
//
// Limit: a file killed outright (SIGKILL, or a runner timeout) skips the exit
// hook and leaves this one ai-shed-test-* directory instead of one entry per
// fixture.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export const TEST_TMP_PREFIX = "ai-shed-test-";

// The TMPDIR this process started with, for a test that needs a path outside
// the file's own root.
export const callerTmpdir = tmpdir();

export const testTmpRoot = mkdtempSync(path.join(callerTmpdir, TEST_TMP_PREFIX));
process.env.TMPDIR = testTmpRoot;

process.once("exit", () => {
  try {
    rmSync(testTmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    // Best effort at exit; the guard in bin/verify-ai-shed reports what stays.
  }
});
