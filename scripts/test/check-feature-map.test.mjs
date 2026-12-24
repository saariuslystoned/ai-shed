import "../../acp-runtime/test/isolated-tmpdir.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { auditFeatureMap, COLUMNS, entryPathWords, normalizePath, parseFeatureMap, quickTierLines, splitCells } from "../check-feature-map.mjs";
import { makeTree, mapText, repoRoot, row, sampleRow, SAMPLE_FILES } from "./helpers.mjs";

const withMap = (rows, extra = {}) => ({ ...SAMPLE_FILES, "FEATURE_MAP.md": mapText(rows), ...extra });

test("this repository's map is clean", () => {
  const result = auditFeatureMap(repoRoot);
  assert.deepEqual(result.findings, []);
  assert.ok(result.surfaces >= 10, `surfaces=${result.surfaces}`);
  assert.ok(result.ownedFiles >= 300, `owned_files=${result.ownedFiles}`);
});

test("a missing map is drift", async (t) => {
  const root = await makeTree(t, SAMPLE_FILES);
  assert.deepEqual(auditFeatureMap(root).findings, ["FEATURE_MAP.md is missing"]);
});

test("an empty, prose-only, header-only or separator-less map is drift", async (t) => {
  const noTable = `FEATURE_MAP.md has no table with the columns: ${COLUMNS.join(" | ")}`;
  for (const text of ["", "# Features\n\nSome prose.\n", `${row(COLUMNS)}\n${row(sampleRow())}\n`]) {
    const root = await makeTree(t, { ...SAMPLE_FILES, "FEATURE_MAP.md": text });
    assert.deepEqual(auditFeatureMap(root).findings, [noTable], JSON.stringify(text));
  }
  const headerOnly = await makeTree(t, withMap([]));
  assert.deepEqual(auditFeatureMap(headerOnly).findings, ["FEATURE_MAP.md has no surface rows"]);
});

test("a table with other columns is not the map", async (t) => {
  const header = [...COLUMNS.slice(0, 6), "Owner"];
  const root = await makeTree(t, { ...SAMPLE_FILES, "FEATURE_MAP.md": mapText([sampleRow()], { header }) });
  assert.equal(auditFeatureMap(root).findings.length, 1);
  assert.match(auditFeatureMap(root).findings[0], /has no table with the columns/);
});

test("a row with the wrong number of cells is named by line", async (t) => {
  const root = await makeTree(t, withMap([sampleRow().slice(0, 6)]));
  const { findings } = auditFeatureMap(root);
  assert.ok(findings.includes("FEATURE_MAP.md:5 has 6 cells, expected 7"), findings.join("\n"));
});

test("surface ids are ai-shed.<slug> and unique", async (t) => {
  const root = await makeTree(t, withMap([sampleRow({ id: "`Sample`" }), sampleRow(), sampleRow({ owned: "`bin/`" })]));
  const { findings } = auditFeatureMap(root);
  assert.ok(findings.includes("FEATURE_MAP.md:5 Surface ID is not ai-shed.<slug>: `Sample`"), findings.join("\n"));
  assert.ok(findings.includes("ai-shed.sample appears twice (lines 6 and 7)"), findings.join("\n"));
});

test("owned paths must exist with the right shape", async (t) => {
  const root = await makeTree(
    t,
    withMap([
      sampleRow({ id: "`ai-shed.missing`", owned: "`lib/gone.mjs`" }),
      sampleRow({ id: "`ai-shed.dir`", owned: "`lib`" }),
      sampleRow({ id: "`ai-shed.file`", owned: "`lib/a.mjs/`" }),
      sampleRow({ id: "`ai-shed.none`", owned: "none" }),
      sampleRow({ id: "`ai-shed.escape`", owned: "`../lib/`" }),
      sampleRow({ id: "`ai-shed.ok`", owned: "`lib/`, `bin/verify-ai-shed`" }),
    ]),
  );
  const { findings } = auditFeatureMap(root);
  for (const expected of [
    "ai-shed.missing: Owned paths names a path the tree does not have: lib/gone.mjs",
    "ai-shed.dir: Owned paths names directory lib without a trailing slash",
    "ai-shed.file: Owned paths names lib/a.mjs/ with a trailing slash, but it is a file",
    "ai-shed.none: Owned paths names no path",
    "ai-shed.escape: Owned paths names a path that is not repository-relative: ../lib/",
  ]) {
    assert.ok(findings.includes(expected), `${expected}\n--\n${findings.join("\n")}`);
  }
  assert.ok(!findings.some((f) => f.startsWith("ai-shed.ok:")), findings.join("\n"));
});

test("every path word of an entry point must be tracked; placeholders, URLs, bare names and other roots are skipped", async (t) => {
  const root = await makeTree(
    t,
    withMap([
      sampleRow({
        owned: "`lib/`, `bin/`, `FEATURE_MAP.md`",
        entry: [
          "`lib/missing.mjs`",
          "`node lib/also-missing.mjs --flag`",
          "`bin/verify-ai-shed quick`",
          "`bin/gone quick`",
          "`https://lib/missing`",
          "`shed_task_run`",
          "`lib/a.mjs`",
          "`python3 lib/a.mjs --out <new-dir>/x --fixture lib/a.test.mjs`",
          "`proof/<slice>-<date>/`",
          "`~/.config/ai-shed/permission-mode`",
          "`GET /v1/stats`",
          "`npm run serve --prefix lib`",
        ].join(", "),
      }),
    ]),
  );
  const { findings } = auditFeatureMap(root);
  assert.deepEqual(findings.sort(), [
    "ai-shed.sample: Entry points names a path the tree does not have: bin/gone",
    "ai-shed.sample: Entry points names a path the tree does not have: lib/also-missing.mjs",
    "ai-shed.sample: Entry points names a path the tree does not have: lib/missing.mjs",
  ]);
  const top = new Set(["lib", "bin", "proof"]);
  assert.deepEqual(entryPathWords("node lib/x.mjs --out <dir>/y proof/<a>/ https://lib/z ./lib//w", top), ["lib/x.mjs", "lib/w"]);
  assert.deepEqual(entryPathWords("npm run serve --prefix lib", top), []);
});

test("the quick verifier is one backticked command that is a non-comment line of the verifier's quick block", async (t) => {
  const root = await makeTree(
    t,
    withMap([
      sampleRow({ id: "`ai-shed.none`", verifier: "node --test lib/*.test.mjs" }),
      sampleRow({ id: "`ai-shed.two`", owned: "`bin/`", verifier: "`node --test lib/*.test.mjs` or `node scripts/check-feature-map.mjs`" }),
      sampleRow({ id: "`ai-shed.comment`", owned: "`lib/a.mjs`", verifier: "`node scripts/commented.mjs`" }),
      sampleRow({ id: "`ai-shed.gone`", owned: "`lib/a.test.mjs`", verifier: "`npm test --prefix lib`" }),
      sampleRow({ id: "`ai-shed.full`", owned: "`FEATURE_MAP.md`", verifier: "`npm ls --prefix lib`" }),
      sampleRow({ id: "`ai-shed.shell`", owned: "`bin/verify-ai-shed`", verifier: "`set -eu`" }),
      sampleRow({ id: "`ai-shed.ok`", owned: "`lib/`", verifier: "`node scripts/check-feature-map.mjs`" }),
    ]),
  );
  const { findings } = auditFeatureMap(root);
  const notQuick = (cmd) => `Quick verifier is not a line of the quick tier of bin/verify-ai-shed: ${cmd}`;
  assert.ok(findings.includes("ai-shed.none: Quick verifier must be exactly one backticked command"), findings.join("\n"));
  assert.ok(findings.includes("ai-shed.two: Quick verifier must be exactly one backticked command"), findings.join("\n"));
  assert.ok(findings.includes(`ai-shed.comment: ${notQuick("node scripts/commented.mjs")}`), findings.join("\n"));
  assert.ok(findings.includes(`ai-shed.gone: ${notQuick("npm test --prefix lib")}`), findings.join("\n"));
  assert.ok(findings.includes(`ai-shed.full: ${notQuick("npm ls --prefix lib")}`), findings.join("\n"));
  assert.ok(findings.includes(`ai-shed.shell: ${notQuick("set -eu")}`), findings.join("\n"));
  assert.ok(!findings.some((f) => f.startsWith("ai-shed.ok:")), findings.join("\n"));
});

test("a verifier without exactly one quick block is one finding and the row checks still run", async (t) => {
  const noBlock = "#!/bin/sh\nset -eu\nnode scripts/check-feature-map.mjs\n";
  const twoBegins = "#!/bin/sh\n# quick: begin\n# quick: begin\nnode x\n# quick: end\n";
  const reversed = "#!/bin/sh\n# quick: end\nnode x\n# quick: begin\n";
  for (const verifier of [noBlock, twoBegins, reversed]) {
    const root = await makeTree(t, withMap([sampleRow({ owned: "`lib/`, `bin/`, `FEATURE_MAP.md`, `lib/gone/`" })], { "bin/verify-ai-shed": verifier }));
    assert.deepEqual(auditFeatureMap(root).findings, [
      "bin/verify-ai-shed has no single quick tier block (# quick: begin … # quick: end)",
      "ai-shed.sample: Owned paths names a path the tree does not have: lib/gone/",
    ]);
  }
});

test("paths are judged by what git tracks, not by the disk", async (t) => {
  const root = await makeTree(
    t,
    withMap(
      [
        sampleRow({ id: "`ai-shed.untracked`", owned: "`lib/`, `bin/`, `FEATURE_MAP.md`, `.gitignore`, `untracked.mjs`" }),
        sampleRow({ id: "`ai-shed.ignored`", owned: "`ignored.log`" }),
        sampleRow({ id: "`ai-shed.emptydir`", owned: "`empty/`" }),
      ],
      { ".gitignore": "ignored.log\n", "ignored.log": "ignored\n" },
    ),
  );
  const { mkdir, writeFile } = await import("node:fs/promises");
  await writeFile(`${root}/untracked.mjs`, "export {};\n");
  await mkdir(`${root}/empty`);
  const { findings } = auditFeatureMap(root);
  assert.deepEqual(findings.sort(), [
    "ai-shed.emptydir: Owned paths names a path the tree does not have: empty/",
    "ai-shed.ignored: Owned paths names a path the tree does not have: ignored.log",
    "ai-shed.untracked: Owned paths names a path the tree does not have: untracked.mjs",
  ]);
});

test("every tracked file needs an owner; the same path in two rows is drift; nesting is fine", async (t) => {
  const root = await makeTree(
    t,
    withMap(
      [
        sampleRow({ id: "`ai-shed.lib`", owned: "`lib/`" }),
        sampleRow({ id: "`ai-shed.deep`", owned: "`lib/a.test.mjs`" }),
        sampleRow({ id: "`ai-shed.again`", owned: "`lib/`" }),
      ],
      { "stray.txt": "unowned\n" },
    ),
  );
  const { findings, surfaces, ownedFiles } = auditFeatureMap(root);
  assert.deepEqual(
    findings.sort(),
    [
      "lib/ is owned by 2 rows: ai-shed.lib, ai-shed.again",
      "no row owns FEATURE_MAP.md",
      "no row owns bin/verify-ai-shed",
      "no row owns stray.txt",
    ].sort(),
  );
  assert.equal(surfaces, 3);
  assert.equal(ownedFiles, 2);
});

test("the same path spelled two ways is still one path owned by two rows", async (t) => {
  const root = await makeTree(
    t,
    withMap([
      sampleRow({ id: "`ai-shed.one`", owned: "`lib/`, `bin/`, `FEATURE_MAP.md`" }),
      sampleRow({ id: "`ai-shed.two`", owned: "`lib//`" }),
      sampleRow({ id: "`ai-shed.three`", owned: "`./lib/`" }),
    ]),
  );
  assert.deepEqual(auditFeatureMap(root).findings, ["lib/ is owned by 3 rows: ai-shed.one, ai-shed.two, ai-shed.three"]);
  assert.equal(normalizePath("lib//"), "lib/");
  assert.equal(normalizePath("./lib/a.mjs"), "lib/a.mjs");
  assert.equal(normalizePath("a///b/"), "a/b/");
});

test("a clean synthetic tree reports its counts", async (t) => {
  const root = await makeTree(t, withMap([sampleRow({ owned: "`lib/`, `bin/`, `FEATURE_MAP.md`" })]));
  assert.deepEqual(auditFeatureMap(root), { findings: [], surfaces: 1, ownedFiles: 4 });
});

test("a missing verifier is one finding and the row checks still run", async (t) => {
  const files = withMap([sampleRow({ owned: "`lib/`, `FEATURE_MAP.md`, `lib/gone/`" })]);
  delete files["bin/verify-ai-shed"];
  const root = await makeTree(t, files);
  const { findings } = auditFeatureMap(root);
  assert.deepEqual(findings, [
    "bin/verify-ai-shed is missing",
    "ai-shed.sample: Owned paths names a path the tree does not have: lib/gone/",
  ]);
});

test("a tree that is not a git repository is one finding", async (t) => {
  const root = await makeTree(t, withMap([sampleRow()]));
  const { rm } = await import("node:fs/promises");
  await rm(`${root}/.git`, { recursive: true, force: true });
  const { findings } = auditFeatureMap(root);
  assert.equal(findings.length, 1);
  assert.match(findings[0], /^git ls-files failed in /);
});

test("cells split on unescaped pipes only", () => {
  assert.deepEqual(splitCells("| a | b \\| c | `d` |"), ["a", "b | c", "`d`"]);
  assert.deepEqual(splitCells("| a | |"), ["a", ""]);
  assert.deepEqual(splitCells("| a | b"), ["a", "b"]);
});

test("parseFeatureMap returns rows with their line numbers, or null without the table", () => {
  const rows = parseFeatureMap(mapText([sampleRow(), sampleRow({ id: "`ai-shed.two`" })]));
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.line), [5, 6]);
  assert.equal(rows[1].cells[0], "`ai-shed.two`");
  assert.equal(parseFeatureMap("nothing"), null);
});

test("quick tier lines are the trimmed non-comment lines between the two markers", () => {
  const text = "#!/bin/sh\nset -eu\n  # quick: begin\n\n# node x\n  node y  \nnode z\n# quick: end\nnpm ls\n";
  assert.deepEqual([...quickTierLines(text)], ["node y", "node z"]);
  assert.equal(quickTierLines("set -eu\nnode y\n"), null);
  assert.equal(quickTierLines("# quick: begin\n# quick: begin\nnode y\n# quick: end\n"), null);
  assert.equal(quickTierLines("# quick: end\nnode y\n# quick: begin\n"), null);
});
