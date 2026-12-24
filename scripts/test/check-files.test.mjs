import "../../acp-runtime/test/isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { checkFiles, shebangShell, stripJsonc } from "../check-files.mjs";
import { makeTree, repoRoot } from "./helpers.mjs";

const PLIST = (body) => `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n${body}\n</plist>\n`;

test("stripJsonc removes comments outside strings only", () => {
  const source = '{\n  // leading\n  "url": "https://x//y", /* mid */ "n": 1 /* trailing */\n}\n';
  assert.deepEqual(JSON.parse(stripJsonc(source)), { url: "https://x//y", n: 1 });
  assert.deepEqual(JSON.parse(stripJsonc('{"s": "a \\" // not a comment"}')), { s: 'a " // not a comment' });
  assert.deepEqual(JSON.parse(stripJsonc('{"a": [1, 2,], "b": {"c": 1, // c\n }, "d": "x,",}')), { a: [1, 2], b: { c: 1 }, d: "x," });
  assert.deepEqual(JSON.parse(stripJsonc('{"a": 1, /* trailing */ }')), { a: 1 });
  // A comma followed by a comment and then another member is not trailing,
  // even when a later comment precedes the closing brace.
  assert.deepEqual(JSON.parse(stripJsonc('{"a": 1, /* mid */ "b": 2 /* end */\n}')), { a: 1, b: 2 });
});

test("a block comment never glues tokens together, and an unterminated one is an error", () => {
  // ClawSweeper P2 on 17de458: `1/* note */2` must not become `12`.
  assert.equal(stripJsonc('{"n":1/* note */2}'), '{"n":1 2}');
  assert.throws(() => JSON.parse(stripJsonc('{"n":1/* note */2}')), SyntaxError);
  assert.equal(stripJsonc('[1/**/,2]'), "[1 ,2]");
  assert.deepEqual(JSON.parse(stripJsonc('{"a":/* c */1}')), { a: 1 });
  assert.deepEqual(JSON.parse(stripJsonc('{"a":1// c\n,"b":2}')), { a: 1, b: 2 });
  assert.throws(() => stripJsonc("{} /* unterminated"), /unterminated block comment at offset 3/);
  assert.throws(() => stripJsonc('{"a": 1 /* still open'), SyntaxError);
  // A `/*` inside a string is text, not a comment.
  assert.deepEqual(JSON.parse(stripJsonc('{"s": "/* not a comment"}')), { s: "/* not a comment" });
});

test("a comma is removed only after a completed value, so empty containers with a comma stay invalid", () => {
  // ClawSweeper P2 on 05db4d6: `[,]` and `{,}` must not become `[]` and `{}`.
  for (const bad of ['{"routes":[,]}', "{,}", "[,]", '{"a":1,,}', '{"a":,}', "[1,,]", '{"a":[,],}']) {
    assert.equal(stripJsonc(bad).includes(","), true, bad);
    assert.throws(() => JSON.parse(stripJsonc(bad)), SyntaxError, bad);
  }
  for (const [ok, value] of [
    ["[1,]", [1]],
    ['{"a":[],}', { a: [] }],
    ['{"a":{},}', { a: {} }],
    ['{"a":"x,",}', { a: "x," }],
    ['{"a":true,}', { a: true }],
    ['{"a":false,}', { a: false }],
    ['{"a":null,}', { a: null }],
    ["[1 /* c */ ,]", [1]],
    ["[1, // c\n]", [1]],
    ['{"a":1.5,"b":-2,}', { a: 1.5, b: -2 }],
  ]) {
    assert.deepEqual(JSON.parse(stripJsonc(ok)), value, ok);
  }
});

test("every tracked file of a checked kind must parse, and each failure names the file", async (t) => {
  const root = await makeTree(t, {
    "ok.json": '{"a": 1}\n',
    "bad.json": "{\n",
    "UPPER.JSON": "{\n",
    "ok.jsonc": '// comment\n{ "p": "bot.example.com" /* c */ }\n',
    "bad.jsonc": '{ "p": }\n',
    "glued.jsonc": '{"n":1/* note */2}\n',
    "open.jsonc": '{} /* unterminated\n',
    "ok.jsonl": '{"a":1}\n\n{"b":2}\n',
    "bad.jsonl": '{"a":1}\n{bad}\n',
    "ok.mjs": "export const a = 1;\n",
    "bad.mjs": "export const = ;\n",
    "ok.sh": "#!/bin/sh\necho ok\n",
    "bad.sh": "if [ ; then\n",
    "posix.sh": "#!/bin/sh\nset -eu\necho posix\n",
    "bash-ok.sh": "#!/bin/bash\n[[ -n x ]] && echo fine\n",
    "ok.py": "x = 1\n",
    "bad.py": "def x(:\n    pass\n",
    "ok.plist": PLIST("<dict><key>Label</key><string>x</string></dict>"),
    "bad.plist": PLIST("<dict><key>Label</key>"),
    "stray.yml": "not: [checked",
    ".github/workflows/ci.yaml": "on: push\n",
    ".github/workflows/nested/x.yml": "on: push\n",
    "bin/ok-tool": "#!/bin/sh\nset -eu\necho ok\n",
    "bin/bad-tool": "#!/bin/sh\nif [ ; then\n",
    "bin/bad-bash-tool": "#!/usr/bin/env bash\ncase x in\n",
    "bin/not-a-shell": "#!/usr/bin/env node\nthis is ( not checked\n",
    "LICENSE": "no shebang here\n",
  });
  const { findings, counts, shells } = await checkFiles(root);
  assert.deepEqual(counts, { json: 3, jsonc: 4, jsonl: 2, mjs: 2, sh: 4, py: 2, plist: 2, shebang: 3, yaml: 3 });
  const named = findings.map((f) => f.split(":")[0]).sort();
  assert.deepEqual(named, [".github/workflows/nested/x.yml", "UPPER.JSON", "bad.json", "bad.jsonc", "bad.jsonl", "bad.mjs", "bad.plist", "bad.py", "bad.sh", "bin/bad-bash-tool", "bin/bad-tool", "glued.jsonc", "open.jsonc", "stray.yml"]);
  // Routing by shebang: a .sh file without one, or with a bash one, goes to
  // bash; a #!/bin/sh file and an extension-less sh script go to sh. (The
  // host's `sh` may be bash in POSIX mode, so the choice is asserted here
  // rather than through a bashism's parse result.)
  assert.deepEqual(shells.sh, ["bin/bad-tool", "bin/ok-tool", "ok.sh", "posix.sh"]);
  assert.deepEqual(shells.bash, ["bad.sh", "bash-ok.sh", "bin/bad-bash-tool"]);
  assert.ok(findings.some((f) => f === "stray.yml: YAML outside .github/workflows/ has no check; actionlint reads only the workflow files directly in that directory"), findings.join("\n"));
  assert.ok(findings.some((f) => f.startsWith("open.jsonc: unterminated block comment")), findings.join("\n"));
  assert.ok(findings.some((f) => f.startsWith("bad.jsonl:2:")), findings.join("\n"));
  assert.ok(findings.some((f) => f.startsWith("bad.py:1:")), findings.join("\n"));
});

test("shebangShell names the shell that checks an extension-less script", () => {
  assert.equal(shebangShell("#!/bin/sh"), "sh");
  assert.equal(shebangShell("#!/usr/bin/env sh"), "sh");
  assert.equal(shebangShell("#!/bin/dash"), "sh");
  assert.equal(shebangShell("#!/bin/bash -eu"), "bash");
  assert.equal(shebangShell("#!/usr/bin/env bash"), "bash");
  assert.equal(shebangShell("#!/opt/homebrew/bin/bash"), "bash");
  assert.equal(shebangShell("#!/usr/local/bin/bash"), "bash");
  assert.equal(shebangShell("#!/usr/bin/env -S bash -eu"), "bash");
  assert.equal(shebangShell("#!/usr/bin/env node"), null);
  assert.equal(shebangShell("#!/usr/bin/env -S node"), null);
  assert.equal(shebangShell("#!/bin/zsh"), null);
  assert.equal(shebangShell("#!/bin/shell"), null);
  assert.equal(shebangShell("#!/bin/bashful"), null);
  assert.equal(shebangShell("set -eu"), null);
});

test("a tracked extension-less file that cannot be read is a finding, not a crash", async (t) => {
  const root = await makeTree(t, { "ok.json": "{}\n" });
  const { symlink } = await import("node:fs/promises");
  const { execFileSync } = await import("node:child_process");
  await symlink("missing-target", `${root}/bin-dangling`);
  await symlink("missing-events", `${root}/events.jsonl`);
  execFileSync("git", ["add", "-A"], { cwd: root, stdio: "ignore" });
  const { findings, counts } = await checkFiles(root);
  assert.deepEqual(findings.map((f) => f.split(":")[0]).sort(), ["bin-dangling", "events.jsonl"]);
  assert.ok(findings.every((f) => /ENOENT/.test(f)), findings.join("\n"));
  assert.equal(counts.shebang, 0);
  assert.equal(counts.jsonl, 1);
});

test("this repository's tracked files all pass, and its only YAML is workflow files", async () => {
  const { findings, counts } = await checkFiles(repoRoot);
  assert.deepEqual(findings, []);
  // At least the Tests workflow; any YAML outside .github/workflows/ would
  // already be a finding above.
  assert.ok(counts.yaml >= 1, `yaml=${counts.yaml}`);
  assert.ok(counts.jsonc >= 1, "builder/queue/wrangler.jsonc at least");
  assert.ok(counts.shebang >= 1, "bin/verify-ai-shed is a shebang script");
});

test("a clean tree reports counts and no findings", async (t) => {
  const root = await makeTree(t, { "a.json": "[]\n", "b.mjs": "export {};\n", "notes.md": "# hi\n" });
  const result = await checkFiles(root);
  assert.deepEqual(result.findings, []);
  assert.equal(result.counts.json, 1);
  assert.equal(result.counts.mjs, 1);
  assert.equal(result.counts.yaml, 0);
});
