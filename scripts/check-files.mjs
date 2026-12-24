#!/usr/bin/env node
// Every tracked file of a checked kind parses: .json (JSON.parse), .jsonc
// (comments and trailing commas stripped outside strings, then JSON.parse),
// .jsonl (one JSON value per non-blank line), .mjs (node --check), .sh (the
// shell its shebang names: `sh -n` for sh or dash, else `bash -n`), .py
// (ast.parse; nothing is compiled to __pycache__), .plist
// (plistlib), and extension-less scripts by shebang: an interpreter path or
// `env` line ending in sh or dash gets `sh -n`, one ending in bash gets
// `bash -n` (counted as `shebang`; bin/verify-ai-shed is one). A tracked file
// that cannot be read (a dangling symlink, a symlink to a directory) is a
// finding, not a crash. Workflow YAML is actionlint's line in
// bin/verify-ai-shed, and actionlint reads only the files directly under
// .github/workflows/; a tracked .yml or .yaml anywhere else (a nested
// workflows subdirectory included) is a finding, because nothing would parse
// it (`yaml` counts every tracked YAML file).
//
//   node scripts/check-files.mjs [root]
// prints `files=ok json=.. jsonc=.. jsonl=.. mjs=.. sh=.. py=.. plist=..` and
// exits 0, or every finding and `files=invalid findings=K` on stderr, exit 1.
import { execFile as execFileCallback, execFileSync } from "node:child_process";
import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);
const PARALLEL = 8;

export const KINDS = Object.freeze(["json", "jsonc", "jsonl", "mjs", "sh", "py", "plist", "shebang", "yaml"]);
const WORKFLOWS_DIR = ".github/workflows/";
// A workflow file actionlint reads: directly under .github/workflows/, not nested.
const isWorkflowFile = (file) => file.startsWith(WORKFLOWS_DIR) && !file.slice(WORKFLOWS_DIR.length).includes("/");

// Which shell checks an extension-less script, from its first line; null when
// the file is not a sh, dash or bash script. Any interpreter directory counts
// (`/bin`, `/usr/bin`, `/usr/local/bin`, `/opt/homebrew/bin`), as does
// `env [-S] <shell>`.
export function shebangShell(firstLine) {
  const match = /^#!\s*(?:\S*\/)?(?:env\s+(?:-S\s+)?)?(sh|bash|dash)(?:\s|$)/.exec(firstLine);
  if (!match) return null;
  return match[1] === "bash" ? "bash" : "sh";
}

// The first line of a file, read without loading the whole file; throws like
// readFileSync when the path cannot be opened or read.
export function readFirstLine(filePath) {
  const fd = openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(512);
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.toString("utf8", 0, bytes).split("\n", 1)[0];
  } finally {
    closeSync(fd);
  }
}

// After a comma: only whitespace and comments (a block comment ends at its
// first `*/`), then a closing brace or bracket.
const TRAILING_COMMA = /^\s*(?:\/\/[^\n]*\n\s*|\/\*(?:[^*]|\*(?!\/))*\*\/\s*)*[}\]]/;
// Before a removable comma: the last character of a completed value or member
// (a closing quote, a digit, the `e` of true/false, the `l` of null, `}` or
// `]`). A comma after `[`, `{`, `:` or another comma is kept, so `[,]` and
// `{,}` reach JSON.parse and fail there.
const VALUE_END = /["0-9el}\]]/;

// Drops // and /* */ comments and trailing commas (a comma after a completed
// value or member, before } or ]) that are outside string literals; the two
// things JSONC allows and JSON.parse does not. A comment is replaced by
// whitespace (a newline for //, a space for /* */), never by nothing, so the
// tokens around it stay apart and `1/* c */2` is still the invalid `1 2`. An
// unterminated block comment is a SyntaxError. Nothing else is rewritten, so
// every other malformation reaches JSON.parse unchanged.
export function stripJsonc(source) {
  let out = "";
  let quoted = false;
  let lastSignificant = "";
  const emit = (text) => {
    out += text;
    const trimmed = text.trimEnd();
    if (trimmed) lastSignificant = trimmed[trimmed.length - 1];
  };
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    if (quoted) {
      if (ch === "\\" && next !== undefined) {
        emit(ch + next);
        i++;
      } else {
        emit(ch);
        if (ch === '"') quoted = false;
      }
    } else if (ch === '"') {
      quoted = true;
      emit(ch);
    } else if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i++;
      out += "\n";
    } else if (ch === "/" && next === "*") {
      const close = source.indexOf("*/", i + 2);
      if (close === -1) throw new SyntaxError(`unterminated block comment at offset ${i}`);
      out += " ";
      i = close + 1;
    } else if (ch === "," && VALUE_END.test(lastSignificant) && TRAILING_COMMA.test(source.slice(i + 1))) {
      // trailing comma: it follows a completed value and the next token after
      // whitespace and comments closes the object or array
    } else {
      emit(ch);
    }
  }
  return out;
}

const PY_PARSE = [
  "import ast, sys",
  "bad = 0",
  "for p in sys.argv[1:]:",
  "    try:",
  "        with open(p, 'rb') as f: ast.parse(f.read(), p)",
  "    except SyntaxError as e:",
  "        bad += 1; print(f'{p}:{e.lineno}: {e.msg}', file=sys.stderr)",
  "sys.exit(1 if bad else 0)",
].join("\n");

const PLIST_PARSE = [
  "import plistlib, sys",
  "bad = 0",
  "for p in sys.argv[1:]:",
  "    try:",
  "        with open(p, 'rb') as f: plistlib.load(f)",
  "    except Exception as e:",
  "        bad += 1; print(f'{p}: {e}', file=sys.stderr)",
  "sys.exit(1 if bad else 0)",
].join("\n");

const firstLine = (text) => String(text ?? "").split("\n").find((l) => l.trim()) ?? "";

async function runEach(files, command, args, cwd) {
  const findings = [];
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const file = files[next++];
      try {
        await execFile(command, [...args, file], { cwd });
      } catch (error) {
        findings.push(`${file}: ${firstLine(error.stderr) || error.message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, files.length) }, worker));
  return findings;
}

async function runBatch(files, script, cwd) {
  if (files.length === 0) return [];
  try {
    await execFile("python3", ["-I", "-c", script, ...files], { cwd, maxBuffer: 16 * 1024 * 1024 });
    return [];
  } catch (error) {
    const lines = String(error.stderr ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
    return lines.length ? lines : [`python3 failed: ${error.message}`];
  }
}

export async function checkFiles(root) {
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\0")
    .filter(Boolean);
  const byKind = Object.fromEntries(KINDS.map((k) => [k, []]));
  const read = (file) => readFileSync(path.join(root, file), "utf8");
  const shebangs = { sh: [], bash: [] };
  const findings = [];
  for (const file of tracked) {
    const kind = path.extname(file).slice(1).toLowerCase();
    if (kind === "yml" || kind === "yaml") {
      byKind.yaml.push(file);
      if (!isWorkflowFile(file)) findings.push(`${file}: YAML outside ${WORKFLOWS_DIR} has no check; actionlint reads only the workflow files directly in that directory`);
    } else if (kind !== "shebang" && kind !== "yaml" && Object.hasOwn(byKind, kind)) {
      byKind[kind].push(file);
    } else if (kind === "") {
      let line;
      try {
        line = readFirstLine(path.join(root, file));
      } catch (error) {
        findings.push(`${file}: ${error.message}`);
        continue;
      }
      const shell = shebangShell(line);
      if (shell) {
        shebangs[shell].push(file);
        byKind.shebang.push(file);
      }
    }
  }
  for (const file of byKind.json) {
    try {
      JSON.parse(read(file));
    } catch (error) {
      findings.push(`${file}: ${error.message}`);
    }
  }
  for (const file of byKind.jsonc) {
    try {
      JSON.parse(stripJsonc(read(file)));
    } catch (error) {
      findings.push(`${file}: ${error.message}`);
    }
  }
  for (const file of byKind.jsonl) {
    let lines;
    try {
      lines = read(file).split("\n");
    } catch (error) {
      findings.push(`${file}: ${error.message}`);
      continue;
    }
    lines.forEach((line, index) => {
      if (!line.trim()) return;
      try {
        JSON.parse(line);
      } catch (error) {
        findings.push(`${file}:${index + 1}: ${error.message}`);
      }
    });
  }
  findings.push(...(await runEach(byKind.mjs, process.execPath, ["--check"], root)));
  const shFiles = { sh: [], bash: [] };
  for (const file of byKind.sh) {
    let shell = "bash";
    try {
      shell = shebangShell(readFirstLine(path.join(root, file))) ?? "bash";
    } catch (error) {
      findings.push(`${file}: ${error.message}`);
      continue;
    }
    shFiles[shell].push(file);
  }
  const shells = { sh: [...shFiles.sh, ...shebangs.sh].sort(), bash: [...shFiles.bash, ...shebangs.bash].sort() };
  findings.push(...(await runEach(shells.sh, "sh", ["-n"], root)));
  findings.push(...(await runEach(shells.bash, "bash", ["-n"], root)));
  findings.push(...(await runBatch(byKind.py, PY_PARSE, root)));
  findings.push(...(await runBatch(byKind.plist, PLIST_PARSE, root)));
  const counts = Object.fromEntries(KINDS.map((k) => [k, byKind[k].length]));
  // `shells` says which shell syntax-checked which script, so a test can
  // assert the routing without depending on the host's `sh` (macOS's is bash
  // in POSIX mode and parses bashisms that dash rejects).
  return { findings, counts, shells };
}

async function main() {
  const root = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
  const { findings, counts } = await checkFiles(root);
  if (findings.length > 0) {
    for (const finding of findings) process.stderr.write(`files: ${finding}\n`);
    process.stderr.write(`files=invalid findings=${findings.length}\n`);
    process.exitCode = 1;
    return;
  }
  const summary = KINDS.map((k) => `${k}=${counts[k]}`).join(" ");
  process.stdout.write(`files=ok ${summary}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
