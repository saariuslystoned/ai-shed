#!/usr/bin/env node
// Drift check for FEATURE_MAP.md, the first line of `bin/verify-ai-shed quick`.
//
// It decides only what needs no shell semantics. Paths are judged by what git
// tracks (`git ls-files`), so a clean CI checkout and a developer's working
// tree agree on them: an untracked or ignored path, or a directory with no
// tracked file under it, does not count as present. The map and the verifier
// themselves are read from the working tree, so a developer checks the text
// they are editing; CI's working tree is its checkout.
//   - FEATURE_MAP.md exists, has the table with the expected columns and at
//     least one surface row (an empty, prose-only or header-only map is drift);
//   - every Surface ID is `ai-shed.<slug>` and unique;
//   - every backticked path in Owned paths is tracked: `dir/` must have a
//     tracked file under it, anything else must be a tracked file. In Entry
//     points, every path word of a backticked token (a whitespace-delimited
//     word that contains `/`, holds no placeholder or shell character, is not
//     a URL, and whose first segment is a tracked top-level file or directory)
//     must be tracked the same way, so `bin/verify-ai-shed quick` checks
//     `bin/verify-ai-shed`;
//   - every tracked file is owned by at least one row: a row owns the paths it
//     names and everything under a directory it names. Two rows naming the
//     same path is drift; nesting is fine (the deeper path is the specific
//     owner);
//   - every row's Quick verifier is exactly one backticked command that is a
//     line of the verifier's quick tier: the block of bin/verify-ai-shed
//     between the marker lines `# quick: begin` and `# quick: end`, trimmed,
//     comments excluded. The script must have exactly one such block.
//
// The last check binds the map to the verifier's text, so a renamed or
// deleted check, or a row pointing at a full- or live-tier line, shows up
// here. It makes no claim about what CI or the verifier executes: the required
// status check on main and scripts/test/verify-ai-shed.test.mjs, which runs
// the real verifier in a drifted tree, carry that (README, "Verify").
//
//   node scripts/check-feature-map.mjs [root]
// prints `feature_map=clean surfaces=N owned_files=M` and exits 0, or prints
// every finding and `feature_map=drift findings=K` on stderr and exits 1.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const MAP_FILE = "FEATURE_MAP.md";
export const VERIFIER_FILE = "bin/verify-ai-shed";
export const QUICK_BEGIN = "# quick: begin";
export const QUICK_END = "# quick: end";
export const COLUMNS = Object.freeze([
  "Surface ID",
  "Responsibility",
  "Owned paths",
  "Entry points",
  "Driver commands",
  "Observable success states",
  "Quick verifier",
]);
export const ID_PATTERN = /^ai-shed\.[a-z0-9]+(?:-[a-z0-9]+)*$/;

const BACKTICKED = /`([^`]+)`/g;
const SEPARATOR_CELL = /^:?-{3,}:?$/;

// "| a | b \| c |" -> ["a", "b | c"]. A backslash-escaped pipe is text; the
// outer pipes contribute no cells.
export function splitCells(line) {
  const cells = [];
  let cell = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\\" && line[i + 1] === "|") {
      cell += "|";
      i++;
    } else if (ch === "|") {
      cells.push(cell);
      cell = "";
    } else {
      cell += ch;
    }
  }
  cells.push(cell);
  if (cells.length && cells[0].trim() === "") cells.shift();
  if (cells.length && cells[cells.length - 1].trim() === "") cells.pop();
  return cells.map((c) => c.trim());
}

export const backticked = (cell) => [...cell.matchAll(BACKTICKED)].map((m) => m[1].trim()).filter(Boolean);

// One spelling per path, so `lib//` and `lib/` are the same owned path:
// repeated slashes collapse, a leading `./` goes, a directory keeps one slash.
export const normalizePath = (token) => token.replace(/\/{2,}/g, "/").replace(/^\.\//, "");

// The words of an Entry points token that name repository paths: they hold
// a `/`, no placeholder or shell character (`<>$*{}()[]|;&"'`), no `://`,
// and their first segment is a tracked top-level file or directory.
export function entryPathWords(token, topLevel) {
  return token
    .split(/\s+/)
    .filter(Boolean)
    .map(normalizePath)
    .filter((word) => word.includes("/") && !word.includes("://") && !/[<>$*{}()[\]|;&"']/.test(word))
    .filter((word) => topLevel.has(word.split("/")[0]));
}

// The first table whose header is exactly COLUMNS, as rows of cells.
export function parseFeatureMap(text) {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith("|")) continue;
    const header = splitCells(line);
    if (header.length !== COLUMNS.length || header.some((h, k) => h !== COLUMNS[k])) continue;
    const separator = lines[i + 1] ? splitCells(lines[i + 1].trim()) : [];
    if (separator.length !== COLUMNS.length || !separator.every((c) => SEPARATOR_CELL.test(c))) continue;
    const rows = [];
    for (let j = i + 2; j < lines.length; j++) {
      const rowLine = lines[j].trim();
      if (!rowLine.startsWith("|")) break;
      rows.push({ line: j + 1, cells: splitCells(rowLine) });
    }
    return rows;
  }
  return null;
}

// The quick tier's lines: trimmed, non-blank, non-comment lines between the
// one `# quick: begin` and the one `# quick: end` marker. Null without exactly
// one well-ordered pair.
export function quickTierLines(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const begins = lines.flatMap((l, i) => (l === QUICK_BEGIN ? [i] : []));
  const ends = lines.flatMap((l, i) => (l === QUICK_END ? [i] : []));
  if (begins.length !== 1 || ends.length !== 1 || begins[0] >= ends[0]) return null;
  return new Set(lines.slice(begins[0] + 1, ends[0]).filter((l) => l && !l.startsWith("#")));
}

function trackedFiles(root) {
  const out = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return out.split("\0").filter(Boolean);
}

// Every directory that has a tracked file somewhere under it.
function trackedDirectories(tracked) {
  const dirs = new Set();
  for (const file of tracked) {
    const parts = file.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
  }
  return dirs;
}

function pathFinding(tracked, dirs, token, column, id) {
  if (token.startsWith("/") || token.split("/").includes("..")) {
    return `${id}: ${column} names a path that is not repository-relative: ${token}`;
  }
  const bare = token.replace(/\/+$/, "");
  const isFile = tracked.has(bare);
  const isDirectory = dirs.has(bare);
  if (token.endsWith("/")) {
    if (isDirectory) return null;
    if (isFile) return `${id}: ${column} names ${token} with a trailing slash, but it is a file`;
    return `${id}: ${column} names a path the tree does not have: ${token}`;
  }
  if (isFile) return null;
  if (isDirectory) return `${id}: ${column} names directory ${token} without a trailing slash`;
  return `${id}: ${column} names a path the tree does not have: ${token}`;
}

const ownsFile = (ownedPath, file) => ownedPath === file || (ownedPath.endsWith("/") && file.startsWith(ownedPath));

export function auditFeatureMap(root) {
  const findings = [];
  const mapPath = path.join(root, MAP_FILE);
  if (!existsSync(mapPath)) {
    return { findings: [`${MAP_FILE} is missing`], surfaces: 0, ownedFiles: 0 };
  }
  const rows = parseFeatureMap(readFileSync(mapPath, "utf8"));
  if (rows === null) {
    return { findings: [`${MAP_FILE} has no table with the columns: ${COLUMNS.join(" | ")}`], surfaces: 0, ownedFiles: 0 };
  }
  if (rows.length === 0) {
    return { findings: [`${MAP_FILE} has no surface rows`], surfaces: 0, ownedFiles: 0 };
  }

  let trackedList;
  try {
    trackedList = trackedFiles(root);
  } catch (error) {
    return { findings: [`git ls-files failed in ${root}: ${error.message.split("\n")[0]}`], surfaces: rows.length, ownedFiles: 0 };
  }
  const tracked = new Set(trackedList);
  // A downstream checkout can own extra files without making them mandatory
  // in the public tree. Validate both tables together, including collisions.
  const supplement = "FEATURE_MAP.local.md";
  if (tracked.has(supplement)) {
    const extra = parseFeatureMap(readFileSync(path.join(root, supplement), "utf8"));
    if (!extra?.length) findings.push(`${supplement} has no valid feature table`);
    else rows.push(...extra);
  }
  const dirs = trackedDirectories(trackedList);
  const topLevel = new Set(trackedList.map((file) => file.split("/")[0]));

  const verifierPath = path.join(root, VERIFIER_FILE);
  let quickLines = null;
  if (!existsSync(verifierPath)) {
    findings.push(`${VERIFIER_FILE} is missing`);
  } else {
    quickLines = quickTierLines(readFileSync(verifierPath, "utf8"));
    if (quickLines === null) findings.push(`${VERIFIER_FILE} has no single quick tier block (${QUICK_BEGIN} … ${QUICK_END})`);
  }

  const seenIds = new Map();
  const ownersByPath = new Map();
  let surfaces = 0;
  for (const row of rows) {
    if (row.cells.length !== COLUMNS.length) {
      findings.push(`${MAP_FILE}:${row.line} has ${row.cells.length} cells, expected ${COLUMNS.length}`);
      continue;
    }
    const [idCell, , ownedCell, entryCell, , , verifierCell] = row.cells;
    const id = backticked(idCell)[0] ?? idCell;
    if (!ID_PATTERN.test(id)) findings.push(`${MAP_FILE}:${row.line} Surface ID is not ai-shed.<slug>: ${idCell}`);
    if (seenIds.has(id)) findings.push(`${id} appears twice (lines ${seenIds.get(id)} and ${row.line})`);
    seenIds.set(id, row.line);

    const owned = backticked(ownedCell).map(normalizePath);
    if (owned.length === 0) findings.push(`${id}: Owned paths names no path`);
    for (const token of owned) {
      const finding = pathFinding(tracked, dirs, token, "Owned paths", id);
      if (finding) findings.push(finding);
      if (!ownersByPath.has(token)) ownersByPath.set(token, []);
      if (!ownersByPath.get(token).includes(id)) ownersByPath.get(token).push(id);
    }

    for (const token of backticked(entryCell)) {
      for (const word of entryPathWords(token, topLevel)) {
        const finding = pathFinding(tracked, dirs, word, "Entry points", id);
        if (finding) findings.push(finding);
      }
    }

    const verifier = backticked(verifierCell);
    if (verifier.length !== 1) {
      findings.push(`${id}: Quick verifier must be exactly one backticked command`);
    } else if (quickLines && !quickLines.has(verifier[0])) {
      findings.push(`${id}: Quick verifier is not a line of the quick tier of ${VERIFIER_FILE}: ${verifier[0]}`);
    }
    surfaces++;
  }

  for (const [owned, ids] of ownersByPath) {
    if (ids.length > 1) findings.push(`${owned} is owned by ${ids.length} rows: ${ids.join(", ")}`);
  }

  let ownedFiles = 0;
  const ownedPaths = [...ownersByPath.keys()];
  for (const file of trackedList) {
    if (ownedPaths.some((p) => ownsFile(p, file))) ownedFiles++;
    else findings.push(`no row owns ${file}`);
  }

  return { findings, surfaces, ownedFiles };
}

function main() {
  const root = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
  const { findings, surfaces, ownedFiles } = auditFeatureMap(root);
  if (findings.length > 0) {
    for (const finding of findings) process.stderr.write(`feature_map: ${finding}\n`);
    process.stderr.write(`feature_map=drift findings=${findings.length}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`feature_map=clean surfaces=${surfaces} owned_files=${ownedFiles}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
