// Live ACP JSON-RPC 2.0 client, 28-minute AuthorizeEnvironment keepalive,
// fail-closed permission evaluator, and async job manager for GCP Cloud Shell
// `agy acp` over raw non-PTY `gcloud cloud-shell ssh` stdio.

import { spawn, execFile as execFileCallback } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import {
  BREAK_GLASS_PERMISSION_MODE,
  LIVE_PERMISSION_MODE,
  describeLivePermissionMode,
  resolveLivePermissionMode,
} from "../acp-runtime/host-policy.mjs";
import { MAX_PROMPT_CHARS, formatAge, summarizeToolCall } from "../acp-runtime/job-text.mjs";
import { applyOwnerPermissionDefault } from "../acp-runtime/owner-config.mjs";
import {
  ALLOWED_PROJECTS_ENV,
  BridgePolicyError,
  GCLOUD_EXECUTABLE_ENV,
  PROJECT_ENV,
  REAUTHORIZE_INTERVAL_SECONDS,
  buildAgyAcpRemoteCommand,
  buildGcloudCloudShellSshArgv,
  classifyGcloudMcpRoute,
  createLineBufferedStderrScrubber,
  parseAllowedProjects,
  resolveEffectiveProject,
  scrubGcpText,
  shellQuote,
  validateProjectId,
  validateSafeOptionValue,
} from "./bridge.mjs";

const execFile = promisify(execFileCallback);

export const ACP_PROTOCOL_VERSION = 1;
export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
export const MIN_TIMEOUT_MS = 5_000;
export const MAX_TIMEOUT_MS = 60 * 60 * 1000;
export const DEFAULT_PROBE_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_CONCURRENT_JOBS = 3;
export const MAX_RETAINED_JOBS = 50;
export const MAX_OUTPUT_CHARS = 120_000;
export const MAX_STDERR_TAIL_CHARS = 4_000;
export const MAX_TOOL_EVENTS = 100;
export const MAX_PERMISSION_DECISIONS = 50;
export const KILL_GRACE_MS = 2_000;

const READ_ONLY_TOOL_KINDS = new Set(["read", "search", "think"]);
const TERMINAL_JOB_STATUSES = new Set(["completed", "failed", "cancelled"]);
const ALLOWED_MODES_UNDER_APPROVE_READS = new Set(["plan", "default"]);

const ALLOWED_CHILD_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "CLOUDSDK_CONFIG",
  "CLOUDSDK_ACTIVE_CONFIG_NAME",
  "CLOUDSDK_PYTHON",
  "CLOUDSDK_PYTHON_SITEPACKAGES",
  "SSH_AUTH_SOCK",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "REQUESTS_CA_BUNDLE",
];

const GCLOUD_SAFE_META_FLAGS = new Set(["-v", "--version", "-h", "--help"]);
const GCLOUD_EXEC_RE = /^(?:.*\/)?gcloud(?:\.py)?$/i;
const SHELL_INTERPRETER_RE = /^(?:.*\/)?(?:sh|bash|zsh|dash|ksh|ash)$/i;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const MAX_OFFERED_OPTIONS = 256;
const COMMAND_PRIORITY_KEYS = new Set(["CommandLine", "command", "cmd", "script", "args", "argv", "code", "input"]);
const GCLOUD_SSH_COMMAND_SUBCOMMANDS = new Set([
  "compute ssh",
  "compute tpus tpu-vm ssh",
  "compute tpus queued-resources ssh",
  "cloud-shell ssh",
  "workstations ssh",
  "app instances ssh",
]);

export function buildCleanGcloudEnv(env = process.env, extraEnv = null) {
  const clean = { TERM: "dumb" };
  for (const key of ALLOWED_CHILD_ENV_KEYS) {
    const val = env?.[key];
    if (typeof val === "string" && val.length > 0 && !val.includes("\x00")) {
      clean[key] = val;
    }
  }
  if (extraEnv && typeof extraEnv === "object") {
    for (const [key, val] of Object.entries(extraEnv)) {
      if (typeof key === "string" && typeof val === "string" && !key.includes("\x00") && !val.includes("\x00")) {
        clean[key] = val;
      }
    }
  }
  return clean;
}

export function resolveGcloudExecutable(env = process.env) {
  const configured = env?.[GCLOUD_EXECUTABLE_ENV];
  if (typeof configured === "string" && configured.trim()) {
    const cleaned = configured.trim();
    if (cleaned.includes("\x00") || /[\r\n]/.test(cleaned)) {
      throw new BridgePolicyError("INVALID_EXECUTABLE", `${GCLOUD_EXECUTABLE_ENV} contains invalid control characters`);
    }
    return cleaned;
  }
  return "gcloud";
}

export function killProcessGroup(child, graceMs = KILL_GRACE_MS) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let done = false;
    let killTimer = null;
    const finish = () => {
      if (done) return;
      done = true;
      if (killTimer) clearTimeout(killTimer);
      resolve();
    };
    child.once("exit", finish);
    child.once("error", finish);
    const send = (sig) => {
      try {
        if (process.platform !== "win32" && child.pid) {
          process.kill(-child.pid, sig);
        } else {
          child.kill(sig);
        }
      } catch {
        try {
          child.kill(sig);
        } catch {
          // Process already exited.
        }
      }
    };
    send("SIGTERM");
    killTimer = setTimeout(() => {
      send("SIGKILL");
      const hardTimer = setTimeout(finish, 500);
      hardTimer.unref?.();
    }, graceMs);
    killTimer.unref?.();
  });
}

const SHELL_LEADING_KEYWORDS = new Set([
  "{",
  "}",
  "!",
  "if",
  "then",
  "elif",
  "else",
  "do",
  "while",
  "until",
  "coproc",
  "time",
]);
const TIMEOUT_DURATION_RE = /^(?:[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?[smhd]?|inf|infinity)$/i;
const OUTPUT_SCRUB_HEADROOM_CHARS = 8_192;

function collectCommandCandidates(value, out, state, depth = 0, limit = 256) {
  if (value === null || value === undefined) return;
  if (depth > 8 || out.length >= limit) {
    state.truncated = true;
    return;
  }
  if (typeof value === "string") {
    if (value.trim()) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    const allPrimitives = value.length > 0 && value.every((v) => typeof v === "string" || typeof v === "number");
    if (allPrimitives) {
      // Preserve exact argv boundaries (e.g. ["bash", "-c", "gcloud auth print-access-token"])
      // so inner shell command strings are never split apart on spaces.
      out.push(value.map((v) => shellQuote(String(v))).join(" "));
      return;
    }
    for (const item of value) {
      collectCommandCandidates(item, out, state, depth + 1, limit);
    }
    return;
  }
  if (typeof value === "object") {
    const hasExecutableKey = Object.keys(value).some((k) => COMMAND_PRIORITY_KEYS.has(k));
    for (const [key, val] of Object.entries(value)) {
      if (hasExecutableKey && key === "toolSummary") continue;
      collectCommandCandidates(val, out, state, depth + 1, limit);
    }
  }
}

function extractCommandSubstitution(text, startIdx) {
  // startIdx points right after "$(" (or "<("/">("). Respect single/double
  // quotes, ANSI-C `$'...'` quotes (where `\'` and `\\` do not end the quote),
  // `#` comments at word start, backslash escapes, and nested parentheses so
  // `echo "$(echo $'\')'; gcloud ...)"` does not terminate early.
  let i = startIdx;
  let depth = 1;
  let inner = "";
  let subQuote = null;
  let atWordStart = true;
  while (i < text.length && depth > 0) {
    const c = text[i];
    const nxt = text[i + 1] ?? "";
    if (subQuote === "$'") {
      if (c === "\\" && nxt) {
        inner += c + nxt;
        i += 2;
        continue;
      }
      inner += c;
      if (c === "'") subQuote = null;
      i += 1;
      continue;
    }
    if (subQuote === "'") {
      inner += c;
      if (c === "'") subQuote = null;
      i += 1;
      continue;
    }
    if (subQuote === '"') {
      if (c === "\\" && nxt) {
        inner += c + nxt;
        i += 2;
        continue;
      }
      if (c === "$" && nxt === "(") {
        const nested = extractCommandSubstitution(text, i + 2);
        inner += `$(${nested.inner}${nested.closed ? ")" : ""}`;
        i = nested.endIdx;
        continue;
      }
      inner += c;
      if (c === '"') subQuote = null;
      i += 1;
      continue;
    }
    if (c === "#" && atWordStart) {
      while (i < text.length && text[i] !== "\n") {
        inner += text[i];
        i += 1;
      }
      continue;
    }
    if (c === "\\" && nxt) {
      inner += c + nxt;
      atWordStart = false;
      i += 2;
      continue;
    }
    if (c === "$" && nxt === "'") {
      subQuote = "$'";
      inner += c + nxt;
      atWordStart = false;
      i += 2;
      continue;
    }
    if (c === "$" && nxt === '"') {
      subQuote = '"';
      inner += c + nxt;
      atWordStart = false;
      i += 2;
      continue;
    }
    if (c === "'" || c === '"') {
      subQuote = c;
      inner += c;
      atWordStart = false;
      i += 1;
      continue;
    }
    if (c === "(") {
      depth += 1;
      inner += c;
      atWordStart = true;
      i += 1;
      continue;
    }
    if (c === ")") {
      depth -= 1;
      if (depth === 0) {
        return { inner, endIdx: i + 1, closed: true };
      }
      inner += c;
      atWordStart = true;
      i += 1;
      continue;
    }
    inner += c;
    atWordStart = /[\s;|&(\n\r]/.test(c);
    i += 1;
  }
  return { inner, endIdx: i, closed: false };
}

function decodeAnsiCQuote(text, startIdx) {
  // startIdx points right after "$'". Decodes bash ANSI-C escapes so forms like
  // `$'\x67cloud' $'\x61uth' $'print-access-token'` resolve to real tokens.
  let i = startIdx;
  let out = "";
  while (i < text.length) {
    const c = text[i];
    if (c === "'") {
      return { value: out, endIdx: i + 1, closed: true };
    }
    if (c === "\\" && i + 1 < text.length) {
      const esc = text[i + 1];
      i += 2;
      switch (esc) {
        case "a": out += "\x07"; break;
        case "b": out += "\b"; break;
        case "e":
        case "E": out += "\x1b"; break;
        case "f": out += "\f"; break;
        case "n": out += "\n"; break;
        case "r": out += "\r"; break;
        case "t": out += "\t"; break;
        case "v": out += "\v"; break;
        case "\\": out += "\\"; break;
        case "'": out += "'"; break;
        case '"': out += '"'; break;
        case "x": {
          const hex = text.slice(i, i + 2).match(/^[0-9a-fA-F]{1,2}/)?.[0] ?? "";
          if (hex) {
            out += String.fromCharCode(parseInt(hex, 16));
            i += hex.length;
          } else {
            out += "\\x";
          }
          break;
        }
        case "u": {
          const hex = text.slice(i, i + 4).match(/^[0-9a-fA-F]{1,4}/)?.[0] ?? "";
          if (hex) {
            out += String.fromCodePoint(parseInt(hex, 16));
            i += hex.length;
          } else {
            out += "\\u";
          }
          break;
        }
        case "U": {
          const hex = text.slice(i, i + 8).match(/^[0-9a-fA-F]{1,8}/)?.[0] ?? "";
          if (hex) {
            const cp = parseInt(hex, 16);
            out += cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
            i += hex.length;
          } else {
            out += "\\U";
          }
          break;
        }
        default: {
          if (/^[0-7]$/.test(esc)) {
            const restOct = text.slice(i, i + 2).match(/^[0-7]{0,2}/)?.[0] ?? "";
            const oct = esc + restOct;
            out += String.fromCharCode(parseInt(oct, 8) & 0xff);
            i += restOct.length;
          } else {
            out += `\\${esc}`;
          }
          break;
        }
      }
      continue;
    }
    out += c;
    i += 1;
  }
  return { value: out, endIdx: i, closed: false };
}

const SAFE_GCLOUD_DYNAMIC_VALUE_FLAGS = new Set([
  "--project",
  "--billing-project",
  "--format",
  "--filter",
  "--flatten",
  "--limit",
  "--location",
  "--page-size",
  "--region",
  "--sort-by",
  "--verbosity",
  "--zone",
]);

function parseShellCommands(text) {
  const commands = [];
  const subcommands = [];
  let curTokens = [];
  let curHereStrings = [];
  let curProcessSubs = [];
  let cur = "";
  let curBraceChars = null;
  let tokenStarted = false;
  let tokenQuoted = false;
  let tokenDynamic = false;
  let tokenUnquotedDynamic = false;
  let expectRedirectTarget = false;
  let expectHereString = false;
  let quote = null;
  let hasSubshellInCurCmd = false;
  let pipedFromPrev = false;
  let unbalancedQuote = false;

  const appendCur = (str, isUnquotedBraceMeta = false) => {
    if (!str) return;
    if (isUnquotedBraceMeta && str === "{" && curBraceChars === null) {
      curBraceChars = [...cur].map((c) => ({ ch: c, meta: false }));
    }
    cur += str;
    if (curBraceChars !== null) {
      if (str.length === 1) {
        curBraceChars.push({ ch: str, meta: isUnquotedBraceMeta });
      } else {
        for (const c of str) curBraceChars.push({ ch: c, meta: false });
      }
    }
  };

  const pushToken = () => {
    if (tokenStarted || cur.length > 0) {
      if (expectHereString) {
        if (cur.trim()) curHereStrings.push(cur);
        expectHereString = false;
        expectRedirectTarget = false;
      } else if (expectRedirectTarget) {
        expectRedirectTarget = false;
      } else {
        curTokens.push({
          value: cur,
          dynamic: tokenDynamic,
          unquotedDynamic: tokenUnquotedDynamic,
          ...(curBraceChars !== null ? { braceChars: curBraceChars } : {}),
        });
      }
      cur = "";
      curBraceChars = null;
      tokenStarted = false;
      tokenQuoted = false;
      tokenDynamic = false;
      tokenUnquotedDynamic = false;
    }
  };
  const pushCommand = (nextPiped = false) => {
    pushToken();
    expectRedirectTarget = false;
    expectHereString = false;
    if (curTokens.length > 0) {
      commands.push({
        tokens: curTokens,
        hasSubshell: hasSubshellInCurCmd,
        hereStrings: curHereStrings,
        processSubstitutions: curProcessSubs,
        pipedFromPrev,
      });
      curTokens = [];
      curHereStrings = [];
      curProcessSubs = [];
      hasSubshellInCurCmd = false;
    }
    pipedFromPrev = nextPiped;
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1] ?? "";

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        appendCur(ch);
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\" && (next === '"' || next === "\\" || next === "$" || next === "`" || next === "\n")) {
        if (next !== "\n") appendCur(next);
        i += 1;
      } else if (ch === "$" && next === "(") {
        hasSubshellInCurCmd = true;
        tokenDynamic = true;
        const sub = extractCommandSubstitution(text, i + 2);
        if (!sub.closed) unbalancedQuote = true;
        if (sub.inner.trim()) subcommands.push(sub.inner);
        appendCur(`$(${sub.inner})`);
        i = sub.endIdx - 1;
      } else if (ch === "`") {
        hasSubshellInCurCmd = true;
        tokenDynamic = true;
        let inner = "";
        i += 1;
        while (i < text.length && text[i] !== "`") {
          if (text[i] === "\\" && (text[i + 1] === "`" || text[i + 1] === "\\" || text[i + 1] === "$")) {
            inner += text[i + 1];
            i += 2;
          } else {
            inner += text[i];
            i += 1;
          }
        }
        if (i >= text.length) unbalancedQuote = true;
        if (inner.trim()) subcommands.push(inner);
        appendCur(`\`${inner}\``);
      } else {
        if (ch === "$") tokenDynamic = true;
        appendCur(ch);
      }
      continue;
    }

    // Outside quotes.
    if (ch === "#" && !tokenStarted && cur.length === 0) {
      while (i < text.length && text[i] !== "\n") i += 1;
      if (i < text.length && text[i] === "\n") pushCommand();
      continue;
    }
    if (ch === "$" && next === "'") {
      const decoded = decodeAnsiCQuote(text, i + 2);
      if (!decoded.closed) unbalancedQuote = true;
      appendCur(decoded.value);
      tokenStarted = true;
      tokenQuoted = true;
      tokenDynamic = true;
      i = decoded.endIdx - 1;
      continue;
    }
    if (ch === "$" && next === '"') {
      // Bash locale translation string `$"..."` behaves as a double-quoted string
      // in the C/POSIX/default locale (e.g. `$"gcloud"` or `--dangerously-$""skip-permissions`).
      quote = '"';
      tokenStarted = true;
      tokenQuoted = true;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      tokenStarted = true;
      tokenQuoted = true;
      continue;
    }
    if (ch === "\\") {
      if (next) {
        if (next !== "\n") {
          appendCur(next);
          tokenStarted = true;
          tokenQuoted = true;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "$" && next === "(") {
      hasSubshellInCurCmd = true;
      tokenDynamic = true;
      tokenUnquotedDynamic = true;
      const sub = extractCommandSubstitution(text, i + 2);
      if (!sub.closed) unbalancedQuote = true;
      if (sub.inner.trim()) subcommands.push(sub.inner);
      appendCur(`$(${sub.inner})`);
      tokenStarted = true;
      i = sub.endIdx - 1;
      continue;
    }
    if (ch === "`") {
      hasSubshellInCurCmd = true;
      tokenDynamic = true;
      tokenUnquotedDynamic = true;
      let inner = "";
      i += 1;
      while (i < text.length && text[i] !== "`") {
        if (text[i] === "\\" && (text[i + 1] === "`" || text[i + 1] === "\\" || text[i + 1] === "$")) {
          inner += text[i + 1];
          i += 2;
        } else {
          inner += text[i];
          i += 1;
        }
      }
      if (i >= text.length) unbalancedQuote = true;
      if (inner.trim()) subcommands.push(inner);
      appendCur(`\`${inner}\``);
      tokenStarted = true;
      continue;
    }
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      pushCommand();
      i += 1;
      continue;
    }
    if (ch === "|" && next === "&") {
      pushCommand(true);
      i += 1;
      continue;
    }
    if (ch === "&" && next === ">") {
      pushToken();
      i += 1;
      if (text[i + 1] === ">") i += 1;
      expectRedirectTarget = true;
      continue;
    }
    if (ch === "|" && next !== "|") {
      pushCommand(true);
      continue;
    }
    if (ch === ";" || ch === "&" || ch === "\n" || ch === "\r" || ch === "\x00" || ch === "(" || ch === ")") {
      pushCommand(false);
      continue;
    }
    if ((ch === "<" || ch === ">") && next === "(") {
      // Bash/zsh process substitution `<(...)` / `>(...)` passes an inner
      // command's output/input as a FIFO path to the current command.
      pushToken();
      hasSubshellInCurCmd = true;
      const sub = extractCommandSubstitution(text, i + 2);
      if (!sub.closed) unbalancedQuote = true;
      if (sub.inner.trim()) {
        subcommands.push(sub.inner);
        curProcessSubs.push(sub.inner);
      }
      i = sub.endIdx - 1;
      continue;
    }
    if (ch === ">" || ch === "<") {
      // Discard unquoted leading file-descriptor digits (e.g. `2>/dev/null`) so
      // leading redirections never mask the real command executable.
      if (!tokenQuoted && /^[0-9]+$/.test(cur)) {
        cur = "";
        curBraceChars = null;
        tokenStarted = false;
        tokenDynamic = false;
        tokenUnquotedDynamic = false;
      } else {
        pushToken();
      }
      if (ch === "<" && next === "<" && text[i + 2] === "<") {
        i += 2;
        expectHereString = true;
      } else if (next === ch || next === "&" || (ch === "<" && next === ">") || (ch === ">" && next === "|")) {
        i += 1;
      }
      expectRedirectTarget = true;
      continue;
    }
    if (/\s/.test(ch)) {
      pushToken();
      continue;
    }
    if (ch === "$") {
      tokenDynamic = true;
      tokenUnquotedDynamic = true;
    } else if (ch === "{" && (cur.length > 0 || (next !== "" && !/\s/.test(next) && next !== ";"))) {
      // Unquoted bash brace expansion (e.g. `{--project=a,--impersonate-service-account=...}`)
      // can expand a single token into multiple argv entries.
      tokenDynamic = true;
      tokenUnquotedDynamic = true;
    }
    appendCur(ch, ch === "{" || ch === "," || ch === "}");
    tokenStarted = true;
  }
  pushCommand();
  return { commands, subcommands, unbalancedQuote: unbalancedQuote || quote !== null };
}

function parseEnvSplitString(splitPayload) {
  // Implement GNU coreutils `env -S` tokenization:
  // - whitespace & unquoted `\_`, `\t`, `\n`, `\r`, `\v`, `\f` separate arguments
  // - `\c` stops processing the remainder of the split string immediately
  // - unquoted `#` at start of a token starts a comment to end of string
  // - `$VAR` / `${VAR}` outside single quotes are dynamic expansions
  const tokens = [];
  let cur = "";
  let started = false;
  let dynamic = false;
  let unquotedDynamic = false;
  let quote = null;

  const push = () => {
    if (started || cur.length > 0) {
      tokens.push({ value: cur, dynamic, unquotedDynamic });
      cur = "";
      started = false;
      dynamic = false;
      unquotedDynamic = false;
    }
  };

  for (let i = 0; i < splitPayload.length; i += 1) {
    const ch = splitPayload[i];
    const next = splitPayload[i + 1] ?? "";

    if (quote === "'") {
      if (ch === "\\") {
        if (next === "'" || next === "\\") {
          cur += next;
          i += 1;
        } else {
          cur += ch;
        }
      } else if (ch === "'") {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\") {
        if (!next) {
          return { tokens: [], errorReason: "hard_deny_gcloud:unsupported-env-split-string" };
        }
        i += 1;
        if (next === "c") {
          return { tokens: [], errorReason: "hard_deny_gcloud:unsupported-env-split-string" };
        }
        if (next === "_") cur += " ";
        else if (next === "t") cur += "\t";
        else if (next === "n") cur += "\n";
        else if (next === "r") cur += "\r";
        else if (next === "v") cur += "\v";
        else if (next === "f") cur += "\f";
        else cur += next;
      } else {
        if (ch === "$") dynamic = true;
        cur += ch;
      }
      continue;
    }

    // Outside quotes in GNU env -S.
    if (ch === "#" && !started && cur.length === 0) {
      break;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    if (ch === "\\") {
      if (!next) {
        return { tokens: [], errorReason: "hard_deny_gcloud:unsupported-env-split-string" };
      }
      i += 1;
      if (next === "c") {
        push();
        break;
      }
      if (next === "_" || next === "t" || next === "n" || next === "r" || next === "v" || next === "f") {
        push();
        continue;
      }
      cur += next;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      push();
      continue;
    }
    if (ch === "$") {
      dynamic = true;
      unquotedDynamic = true;
    }
    cur += ch;
    started = true;
  }
  if (quote !== null) {
    return { tokens: [], errorReason: "hard_deny_gcloud:unsupported-env-split-string" };
  }
  push();
  return { tokens, errorReason: null };
}

function unwrapCommandWrappers(tokenObjs, depth = 0) {
  if (depth > 8) return { tokens: tokenObjs, errorReason: "hard_deny_gcloud:wrapper-nesting-limit" };
  const cur = tokenObjs;
  let idx = 0;
  while (idx < cur.length) {
    const tok = cur[idx].value;
    if (ENV_ASSIGN_RE.test(tok) || SHELL_LEADING_KEYWORDS.has(tok)) {
      idx += 1;
      continue;
    }
    const base = tok.includes("/") ? tok.slice(tok.lastIndexOf("/") + 1) : tok;
    if (base === "env") {
      idx += 1;
      while (idx < cur.length) {
        const arg = cur[idx].value;
        if (arg === "--") {
          idx += 1;
          break;
        }
        if (arg === "--split-string" || arg.startsWith("--split-string=")) {
          let splitPayload;
          let nextAfterSplit;
          if (arg === "--split-string") {
            if (idx + 1 >= cur.length) {
              return { tokens: [], errorReason: "hard_deny_gcloud:unparseable-env-split-string" };
            }
            splitPayload = cur[idx + 1].value;
            nextAfterSplit = idx + 2;
          } else {
            splitPayload = arg.slice("--split-string=".length);
            nextAfterSplit = idx + 1;
          }
          const parsedSplit = parseEnvSplitString(splitPayload);
          if (parsedSplit.errorReason) {
            return { tokens: [], errorReason: parsedSplit.errorReason };
          }
          if (tokensContainDangerouslySkipPermissions(parsedSplit.tokens)) {
            return { tokens: [], errorReason: "hard_deny_dangerously_skip_permissions" };
          }
          // Re-enter `env` option parsing so flags inside `-S` (e.g. `env -S '-i' gcloud ...`,
          // `env -S '-u FOO' gcloud ...`, `env -S '--' gcloud ...`) are still unwrapped as env options.
          const expanded = [{ value: "env", dynamic: false }, ...parsedSplit.tokens, ...cur.slice(nextAfterSplit)];
          return unwrapCommandWrappers(expanded, depth + 1);
        }
        if (arg === "--unset" || arg === "--chdir" || arg === "--argv0") {
          idx += 2;
          continue;
        }
        if (arg.startsWith("--")) {
          idx += 1;
          continue;
        }
        if (arg.startsWith("-") && arg.length > 1) {
          // Parse GNU `env` clustered short flags left-to-right so `-uS` unsets `S`
          // while `-iS 'gcloud ...'` or `-S'...'` triggers split-string expansion.
          let consumedNext = false;
          let splitPayload = null;
          let nextAfterSplit = idx + 1;
          for (let j = 1; j < arg.length; j += 1) {
            const flagCh = arg[j];
            if (flagCh === "S") {
              const attached = arg.slice(j + 1);
              if (attached.length > 0) {
                splitPayload = attached;
                nextAfterSplit = idx + 1;
              } else {
                if (idx + 1 >= cur.length) {
                  return { tokens: [], errorReason: "hard_deny_gcloud:unparseable-env-split-string" };
                }
                splitPayload = cur[idx + 1].value;
                nextAfterSplit = idx + 2;
              }
              break;
            }
            if (flagCh === "u" || flagCh === "C" || flagCh === "a") {
              if (j + 1 === arg.length) consumedNext = true;
              break;
            }
          }
          if (splitPayload !== null) {
            const parsedSplit = parseEnvSplitString(splitPayload);
            if (parsedSplit.errorReason) {
              return { tokens: [], errorReason: parsedSplit.errorReason };
            }
            if (tokensContainDangerouslySkipPermissions(parsedSplit.tokens)) {
              return { tokens: [], errorReason: "hard_deny_dangerously_skip_permissions" };
            }
            const expanded = [{ value: "env", dynamic: false }, ...parsedSplit.tokens, ...cur.slice(nextAfterSplit)];
            return unwrapCommandWrappers(expanded, depth + 1);
          }
          idx += consumedNext ? 2 : 1;
          continue;
        }
        if (ENV_ASSIGN_RE.test(arg)) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === "command" || base === "exec" || base === "nohup" || base === "setsid" || base === "builtin") {
      idx += 1;
      while (idx < cur.length && cur[idx].value.startsWith("-")) {
        const arg = cur[idx].value;
        idx += 1;
        if (arg === "--") break;
        if (base === "exec" && arg === "-a") idx += 1;
      }
      continue;
    }
    if (
      base === "nice"
      || base === "timeout"
      || base === "sudo"
      || base === "stdbuf"
      || base === "ionice"
      || base === "chrt"
      || base === "taskset"
      || base === "unshare"
      || base === "strace"
      || base === "ltrace"
      || base === "flock"
    ) {
      idx += 1;
      while (idx < cur.length && cur[idx].value.startsWith("-")) {
        const arg = cur[idx].value;
        idx += 1;
        if (arg === "--") break;
        if (
          (base === "nice" && (arg === "-n" || arg === "--adjustment"))
          || (base === "timeout" && (arg === "-k" || arg === "-s" || arg === "--signal" || arg === "--kill-after"))
          || (base === "sudo" && (
            arg === "-u" || arg === "--user"
            || arg === "-g" || arg === "--group"
            || arg === "-C" || arg === "--close-from"
            || arg === "-D" || arg === "--chdir"
            || arg === "-R" || arg === "--chroot"
            || arg === "-p" || arg === "--prompt"
            || arg === "-h" || arg === "--host"
            || arg === "-r" || arg === "--role"
            || arg === "-t" || arg === "--type"
            || arg === "-T" || arg === "--command-timeout"
            || arg === "-U" || arg === "--other-user"
          ))
          || (base === "stdbuf" && (arg === "-i" || arg === "-o" || arg === "-e" || arg === "--input" || arg === "--output" || arg === "--error"))
          || (base === "ionice" && (arg === "-c" || arg === "--class" || arg === "-n" || arg === "--classdata" || arg === "-p" || arg === "-P" || arg === "-u"))
          || (base === "chrt" && arg === "-p")
          || (base === "taskset" && (arg === "-c" || arg === "--cpu-list" || arg === "-p"))
          || (base === "strace" && (arg === "-o" || arg === "-e" || arg === "-p" || arg === "-s" || arg === "-S" || arg === "-u" || arg === "-E"))
          || (base === "ltrace" && (arg === "-o" || arg === "-e" || arg === "-p" || arg === "-s" || arg === "-u"))
          || (base === "flock" && (arg === "-w" || arg === "--timeout" || arg === "-E"))
        ) {
          idx += 1;
        }
      }
      if (base === "timeout" && idx < cur.length && TIMEOUT_DURATION_RE.test(cur[idx].value)) {
        idx += 1;
      } else if (base === "chrt" && idx < cur.length && /^\d+$/.test(cur[idx].value)) {
        idx += 1;
      } else if (base === "taskset" && idx < cur.length && /^(?:0x)?[0-9a-fA-F,-]+$/.test(cur[idx].value) && !GCLOUD_EXEC_RE.test(cur[idx].value)) {
        idx += 1;
      } else if (base === "flock" && idx < cur.length && !GCLOUD_EXEC_RE.test(cur[idx].value)) {
        idx += 1;
      }
      continue;
    }
    break;
  }
  return { tokens: cur.slice(idx), errorReason: null };
}

function extractSshRemoteCommandArgs(argObjs) {
  const sanitizedArgs = [];
  const extracted = [];
  let stopFlags = false;
  for (let i = 0; i < argObjs.length; i += 1) {
    const obj = argObjs[i];
    const val = typeof obj === "string" ? obj : obj.value;
    if (stopFlags) {
      sanitizedArgs.push(val);
      continue;
    }
    if (val === "--") {
      stopFlags = true;
      sanitizedArgs.push(val);
      continue;
    }
    const lower = val.toLowerCase();
    if (lower.startsWith("--command=")) {
      extracted.push({ payload: val.slice("--command=".length), obj });
      sanitizedArgs.push("--command=REMOTE_CMD");
      continue;
    }
    if (lower === "--command" && i + 1 < argObjs.length) {
      const nextObj = argObjs[i + 1];
      const nextVal = typeof nextObj === "string" ? nextObj : nextObj.value;
      if (nextVal !== "--" && !nextVal.startsWith("-")) {
        extracted.push({ payload: nextVal, obj: nextObj });
        sanitizedArgs.push(val, "REMOTE_CMD");
        i += 1;
        continue;
      }
    }
    sanitizedArgs.push(val);
  }
  return { sanitizedArgs, extracted };
}

function classifyGcloudInvocation(argObjs, { hasSubshell = false, dynamicExec = false, hasDynamicArgs = false, depth = 0 } = {}) {
  const argsAfterExec = argObjs.map((t) => (typeof t === "string" ? t : t.value));
  const anyDynamicArg = hasDynamicArgs || argObjs.some((t) => typeof t === "object" && Boolean(t?.dynamic));

  if (argsAfterExec.length === 0) {
    return (hasSubshell || anyDynamicArg)
      ? { blocked: true, reason: "hard_deny_gcloud:dynamic-gcloud-invocation" }
      : { blocked: false, reason: null };
  }
  const gcloudTokens = ["gcloud", ...argsAfterExec];
  let remoteCommandsToInspect = [];
  try {
    let decision = classifyGcloudMcpRoute(gcloudTokens);
    if (
      !dynamicExec
      && !hasDynamicArgs
      && (
        decision.route === "rejected-shell-metachar"
        || decision.route === "ssh-or-interactive-bridge"
        || decision.route === "cloudshell-agy-bridge"
      )
    ) {
      const { sanitizedArgs, extracted } = extractSshRemoteCommandArgs(argObjs);
      if (extracted.length > 0) {
        if (decision.route === "rejected-shell-metachar") {
          const sanitizedDecision = classifyGcloudMcpRoute(["gcloud", ...sanitizedArgs]);
          if (
            (sanitizedDecision.route === "ssh-or-interactive-bridge" || sanitizedDecision.route === "cloudshell-agy-bridge")
            && GCLOUD_SSH_COMMAND_SUBCOMMANDS.has(sanitizedDecision.matched_rule)
          ) {
            decision = sanitizedDecision;
            remoteCommandsToInspect = extracted;
          }
        } else if (GCLOUD_SSH_COMMAND_SUBCOMMANDS.has(decision.matched_rule)) {
          remoteCommandsToInspect = extracted;
        }
      }
    }
    if (
      decision.route === "rejected-shell-metachar"
      || (decision.route === "human-gate" && decision.allowed_in_gcloud_mcp === false)
    ) {
      return { blocked: true, reason: `hard_deny_gcloud:${decision.matched_rule ?? decision.route}` };
    }
    if (anyDynamicArg && !dynamicExec) {
      if (decision.route === "gcloud-mcp") {
        // Fail closed on any unquoted expansion (bash word-splitting / brace
        // expansion can split `--project $P` or `--project=$P` into extra
        // credential-override flags like `--impersonate-service-account=...`)
        // and on separate-token dynamic values (`--project "$P"` can expand to
        // a leading-dash flag). Only double-quoted inline `=` values of safe
        // non-credential flags (e.g. `gcloud projects list --project="$PROJ"`)
        // are bound to a single non-splitting argv entry.
        if (hasDynamicArgs) {
          return { blocked: true, reason: "hard_deny_gcloud:dynamic-gcloud-args" };
        }
        for (const obj of argObjs) {
          const val = typeof obj === "string" ? obj : obj.value;
          const isDyn = typeof obj === "object" && Boolean(obj?.dynamic);
          const isUnquotedDyn = typeof obj === "object" && Boolean(obj?.unquotedDynamic);
          if (isUnquotedDyn) {
            return { blocked: true, reason: "hard_deny_gcloud:unquoted-dynamic-gcloud-arg" };
          }
          if (isDyn) {
            const low = val.toLowerCase();
            const eqIdx = low.indexOf("=");
            const inlineSafeFlag = eqIdx !== -1 && SAFE_GCLOUD_DYNAMIC_VALUE_FLAGS.has(low.slice(0, eqIdx));
            if (!inlineSafeFlag) {
              return { blocked: true, reason: "hard_deny_gcloud:dynamic-gcloud-args" };
            }
          }
        }
      } else if (!argsAfterExec.every((tok) => GCLOUD_SAFE_META_FLAGS.has(tok))) {
        return { blocked: true, reason: "hard_deny_gcloud:dynamic-gcloud-args" };
      }
    }
  } catch {
    if (!dynamicExec && !argsAfterExec.every((tok) => GCLOUD_SAFE_META_FLAGS.has(tok))) {
      return { blocked: true, reason: "hard_deny_gcloud:unparseable-gcloud-invocation" };
    }
  }
  for (const item of remoteCommandsToInspect) {
    if (item.payload.includes("\x00")) {
      return { blocked: true, reason: "hard_deny_gcloud:nul-byte" };
    }
    const innerRes = inspectCommandText(item.payload, depth + 1);
    if (innerRes.blocked) return innerRes;
  }
  return { blocked: false, reason: null };
}

const DANGEROUSLY_SKIP_PERMISSIONS_RE = /--dangerously-skip-permissions\b/i;
const MAX_BRACE_EXPANSION_VARIANTS = 64;

function hasDangerouslySkipPermissions(text) {
  if (typeof text !== "string" || !text) return false;
  return DANGEROUSLY_SKIP_PERMISSIONS_RE.test(text)
    || DANGEROUSLY_SKIP_PERMISSIONS_RE.test(text.replace(/\\([A-Za-z-])/g, "$1"));
}

function expandUnquotedBraces(braceChars, maxVariants = MAX_BRACE_EXPANSION_VARIANTS) {
  const expand = (items, depth = 0) => {
    if (depth > 8) return { variants: [], overflow: true };
    let openIdx = -1;
    let closeIdx = -1;
    let commaIndices = [];
    for (let i = 0; i < items.length; i += 1) {
      if (!items[i].meta || items[i].ch !== "{") continue;
      let nest = 0;
      const commas = [];
      let foundClose = -1;
      for (let j = i + 1; j < items.length; j += 1) {
        if (items[j].meta && items[j].ch === "{") {
          nest += 1;
        } else if (items[j].meta && items[j].ch === "}") {
          if (nest === 0) {
            foundClose = j;
            break;
          }
          nest -= 1;
        } else if (items[j].meta && items[j].ch === "," && nest === 0) {
          commas.push(j);
        }
      }
      if (foundClose !== -1 && commas.length > 0) {
        openIdx = i;
        closeIdx = foundClose;
        commaIndices = commas;
        break;
      }
    }
    if (openIdx === -1) {
      return { variants: [items.map((x) => x.ch).join("")], overflow: false };
    }

    const prefix = items.slice(0, openIdx);
    const suffix = items.slice(closeIdx + 1);
    const alternatives = [];
    let start = openIdx + 1;
    for (const cIdx of commaIndices) {
      alternatives.push(items.slice(start, cIdx));
      start = cIdx + 1;
    }
    alternatives.push(items.slice(start, closeIdx));

    const results = [];
    for (const alt of alternatives) {
      const sub = expand([...prefix, ...alt, ...suffix], depth + 1);
      if (sub.overflow) return { variants: results, overflow: true };
      for (const v of sub.variants) {
        results.push(v);
        if (results.length > maxVariants) {
          return { variants: results, overflow: true };
        }
      }
    }
    return { variants: results, overflow: false };
  };
  return expand(braceChars, 0);
}

function tokenContainsDangerouslySkipPermissions(tok) {
  const val = typeof tok === "string" ? tok : tok?.value;
  if (hasDangerouslySkipPermissions(val)) return true;
  if (typeof tok === "object" && Array.isArray(tok?.braceChars)) {
    const { variants, overflow } = expandUnquotedBraces(tok.braceChars);
    if (variants.some((v) => hasDangerouslySkipPermissions(v))) return true;
    if (overflow && /dangerously|skip-permissions/i.test(String(val ?? ""))) return true;
  }
  return false;
}

function tokensContainDangerouslySkipPermissions(tokenObjs) {
  return tokenObjs.some((tok) => tokenContainsDangerouslySkipPermissions(tok));
}

function inspectCommandArgsAsText(cmdTokens, depth) {
  for (const pt of cmdTokens.slice(1)) {
    const itemRes = inspectCommandText(pt.value, depth + 1);
    if (itemRes.blocked) return itemRes;
  }
  const joined = cmdTokens.slice(1).map((t) => t.value).join(" ");
  if (joined.trim()) {
    const joinedRes = inspectCommandText(joined, depth + 1);
    if (joinedRes.blocked) return joinedRes;
  }
  return { blocked: false, reason: null };
}

function inspectPipedUpstream(commands, cmdIdxInList, depth) {
  let idx = cmdIdxInList;
  while (idx > 0 && commands[idx].pipedFromPrev) {
    const prev = commands[idx - 1];
    const res = inspectCommandArgsAsText(prev.tokens, depth);
    if (res.blocked) return res;
    idx -= 1;
  }
  return { blocked: false, reason: null };
}

function inspectProcessSubstitutions(processSubstitutions, depth) {
  for (const ps of processSubstitutions) {
    const parsedPs = parseShellCommands(ps);
    for (const psCmd of parsedPs.commands) {
      const res = inspectCommandArgsAsText(psCmd.tokens, depth);
      if (res.blocked) return res;
    }
  }
  return { blocked: false, reason: null };
}

// Host-side command inspection for `evaluatePermissionRequest`:
// - Under `approve-reads` (default, fail-closed), all `edit`/`execute`/unknown
//   tool calls are denied regardless of command text.
// - Under explicit break-glass `approve-all` (matching `ai-shed`'s other ACP
//   lanes; Owner Decision 2B), remote Cloud Shell Google account IAM is the
//   authoritative credential and resource boundary — static lexical shell
//   inspection cannot confine arbitrary opaque programs/interpreters (such as
//   Python/Node scripts). This inspector retains best-effort guardrails on
//   `gcloud` secret-exposure / credential-override commands and hard-denies
//   `--dangerously-skip-permissions` on both raw text and reconstructed/decoded
//   argv tokens (after quote removal, ANSI-C/locale decoding, unquoted brace
//   expansion, and wrapper unwrapping).
function inspectCommandText(rawText, depth = 0) {
  if (typeof rawText !== "string" || !rawText.trim()) {
    return { blocked: false, reason: null };
  }
  if (depth > 6) {
    return { blocked: true, reason: "hard_deny_gcloud:inspection-depth-limit" };
  }
  if (hasDangerouslySkipPermissions(rawText)) {
    return { blocked: true, reason: "hard_deny_dangerously_skip_permissions" };
  }

  const { commands, subcommands, unbalancedQuote } = parseShellCommands(rawText);
  if (unbalancedQuote && /gcloud|print-access-token|print-identity-token|secrets\s+versions\s+access/i.test(rawText)) {
    return { blocked: true, reason: "hard_deny_gcloud:unbalanced-shell-quote" };
  }
  if (unbalancedQuote && /dangerously.{0,16}skip.{0,16}permissions/i.test(rawText)) {
    return { blocked: true, reason: "hard_deny_dangerously_skip_permissions" };
  }

  for (const sub of subcommands) {
    const subRes = inspectCommandText(sub, depth + 1);
    if (subRes.blocked) return subRes;
  }

  for (let cmdIdxInList = 0; cmdIdxInList < commands.length; cmdIdxInList += 1) {
    const {
      tokens: rawTokens,
      hasSubshell,
      hereStrings = [],
      processSubstitutions = [],
      pipedFromPrev = false,
    } = commands[cmdIdxInList];
    // Check decoded tokens BEFORE wrapper unwrapping so quote-split or decoded
    // `--dangerously-skip-permissions` (including in leading env assignments) is
    // hard-denied immediately.
    if (tokensContainDangerouslySkipPermissions(rawTokens)) {
      return { blocked: true, reason: "hard_deny_dangerously_skip_permissions" };
    }
    const { tokens, errorReason } = unwrapCommandWrappers(rawTokens);
    if (errorReason) {
      return { blocked: true, reason: errorReason };
    }
    // Re-check AFTER wrapper unwrapping because `env -S` / `--split-string`
    // performs its own quote removal and escape decoding.
    if (tokensContainDangerouslySkipPermissions(tokens)) {
      return { blocked: true, reason: "hard_deny_dangerously_skip_permissions" };
    }
    if (tokens.length === 0) continue;
    const execObj = tokens[0];
    const execTok = execObj.value;
    const execBase = execTok.includes("/") ? execTok.slice(execTok.lastIndexOf("/") + 1) : execTok;

    if (GCLOUD_EXEC_RE.test(execTok)) {
      const res = classifyGcloudInvocation(tokens.slice(1), { hasSubshell, depth });
      if (res.blocked) return res;
      continue;
    }

    // Dynamic/indirect command name (e.g. `$G auth print-access-token` or `$(echo gcloud) auth print-access-token`).
    if (execObj.dynamic || execTok.includes("$") || execTok.includes("`")) {
      const res = classifyGcloudInvocation(tokens.slice(1), { hasSubshell: true, dynamicExec: true, depth });
      if (res.blocked) return res;
    }

    if (SHELL_INTERPRETER_RE.test(execTok) || execBase === "source" || execBase === ".") {
      for (const hs of hereStrings) {
        const hsRes = inspectCommandText(hs, depth + 1);
        if (hsRes.blocked) return hsRes;
      }
      if (processSubstitutions.length > 0) {
        const psRes = inspectProcessSubstitutions(processSubstitutions, depth);
        if (psRes.blocked) return psRes;
      }
      if (pipedFromPrev && cmdIdxInList > 0) {
        const pipeRes = inspectPipedUpstream(commands, cmdIdxInList, depth);
        if (pipeRes.blocked) return pipeRes;
      }
      if (SHELL_INTERPRETER_RE.test(execTok)) {
        for (let i = 1; i < tokens.length; i += 1) {
          const arg = tokens[i].value;
          if (arg === "--") break;
          if (arg === "-o" || arg === "+o" || arg === "-O" || arg === "+O" || arg === "--rcfile" || arg === "--init-file") {
            i += 1;
            continue;
          }
          if (arg === "-c" || /^-[A-Za-z]*c[A-Za-z]*$/.test(arg)) {
            let cmdIdx = i + 1;
            if (cmdIdx < tokens.length && tokens[cmdIdx].value === "--") {
              cmdIdx += 1;
            }
            if (cmdIdx < tokens.length) {
              const innerRes = inspectCommandText(tokens[cmdIdx].value, depth + 1);
              if (innerRes.blocked) return innerRes;
            }
            break;
          }
        }
      }
      continue;
    }

    if (execBase === "script" || execBase === "su") {
      for (let i = 1; i < tokens.length; i += 1) {
        const arg = tokens[i].value;
        if (arg === "--") break;
        if (arg.startsWith("--command=")) {
          const innerRes = inspectCommandText(arg.slice("--command=".length), depth + 1);
          if (innerRes.blocked) return innerRes;
          break;
        }
        if (arg === "-c" || arg === "--command" || /^-[A-Za-z]*c$/.test(arg)) {
          if (i + 1 < tokens.length) {
            const innerRes = inspectCommandText(tokens[i + 1].value, depth + 1);
            if (innerRes.blocked) return innerRes;
          }
          break;
        }
        if (/^-[A-Za-z]*c.+/.test(arg)) {
          const cPos = arg.indexOf("c");
          const innerRes = inspectCommandText(arg.slice(cPos + 1), depth + 1);
          if (innerRes.blocked) return innerRes;
          break;
        }
      }
      continue;
    }

    if (execBase === "watch" && tokens.length > 1) {
      let i = 1;
      while (i < tokens.length && tokens[i].value.startsWith("-")) {
        const arg = tokens[i].value;
        i += 1;
        if (arg === "--") break;
        if (arg === "-n" || arg === "--interval" || arg === "-d" || arg === "--differences") i += 1;
      }
      if (i < tokens.length) {
        const innerRes = inspectCommandText(tokens.slice(i).map((t) => t.value).join(" "), depth + 1);
        if (innerRes.blocked) return innerRes;
      }
      continue;
    }

    if (execBase === "eval" && tokens.length > 1) {
      const innerRes = inspectCommandText(tokens.slice(1).map((t) => t.value).join(" "), depth + 1);
      if (innerRes.blocked) return innerRes;
      continue;
    }

    if (execBase === "xargs" && tokens.length > 1) {
      for (const hs of hereStrings) {
        const hsRes = inspectCommandText(hs, depth + 1);
        if (hsRes.blocked) return hsRes;
      }
      if (processSubstitutions.length > 0) {
        const psRes = inspectProcessSubstitutions(processSubstitutions, depth);
        if (psRes.blocked) return psRes;
      }
      if (pipedFromPrev && cmdIdxInList > 0) {
        const pipeRes = inspectPipedUpstream(commands, cmdIdxInList, depth);
        if (pipeRes.blocked) return pipeRes;
      }
      let i = 1;
      while (i < tokens.length && tokens[i].value.startsWith("-")) {
        const arg = tokens[i].value;
        i += 1;
        if (arg === "--") break;
        if (
          arg === "-I" || arg === "-i" || arg === "--replace"
          || arg === "-n" || arg === "--max-args"
          || arg === "-P" || arg === "--max-procs"
          || arg === "-L" || arg === "--max-lines"
          || arg === "-d" || arg === "--delimiter"
          || arg === "-s" || arg === "--max-chars"
          || arg === "-a" || arg === "--arg-file"
          || arg === "-E" || arg === "-e" || arg === "--eof"
        ) {
          i += 1;
        }
      }
      if (i < tokens.length) {
        const tailObjs = tokens.slice(i);
        const unwrappedXargs = unwrapCommandWrappers(tailObjs);
        if (unwrappedXargs.errorReason) {
          return { blocked: true, reason: unwrappedXargs.errorReason };
        }
        if (tokensContainDangerouslySkipPermissions(unwrappedXargs.tokens)) {
          return { blocked: true, reason: "hard_deny_dangerously_skip_permissions" };
        }
        if (unwrappedXargs.tokens.length > 0 && GCLOUD_EXEC_RE.test(unwrappedXargs.tokens[0].value)) {
          const res = classifyGcloudInvocation(unwrappedXargs.tokens.slice(1), { hasSubshell, hasDynamicArgs: true, depth });
          if (res.blocked) return res;
        }
        const innerRes = inspectCommandText(tailObjs.map((t) => shellQuote(t.value)).join(" "), depth + 1);
        if (innerRes.blocked) return innerRes;
      }
      continue;
    }

    if (execBase === "find" && tokens.length > 2) {
      for (let j = 1; j < tokens.length; j += 1) {
        const flag = tokens[j].value;
        if (flag === "-exec" || flag === "-execdir" || flag === "-ok" || flag === "-okdir") {
          let end = j + 1;
          while (end < tokens.length && tokens[end].value !== ";" && tokens[end].value !== "+") {
            end += 1;
          }
          const execTokens = tokens.slice(j + 1, end);
          if (execTokens.length > 0) {
            const execRes = inspectCommandText(execTokens.map((t) => shellQuote(t.value)).join(" "), depth + 1);
            if (execRes.blocked) return execRes;
          }
          j = end;
        }
      }
    }

    // Fail-closed secondary scan: catch `gcloud` invoked behind unknown wrapper
    // flags or utilities (e.g. `find . -exec gcloud auth print-access-token \;`).
    for (let j = 1; j < tokens.length; j += 1) {
      if (GCLOUD_EXEC_RE.test(tokens[j].value)) {
        const res = classifyGcloudInvocation(tokens.slice(j + 1), { hasSubshell, depth });
        if (res.blocked) return res;
      }
    }
  }
  return { blocked: false, reason: null };
}

function inspectCommandHardDeny(toolCall) {
  const inputCandidates = [];
  const state = { truncated: false };
  collectCommandCandidates(toolCall?.rawInput, inputCandidates, state);
  collectCommandCandidates(toolCall?.args, inputCandidates, state);

  const candidates = [];
  if (typeof toolCall?.title === "string" && toolCall.title.trim()) {
    const rawTitle = toolCall.title;
    const ellipsisPrefix = rawTitle.endsWith("…") && rawTitle.length > 1 ? rawTitle.slice(0, -1) : null;
    const coveredByInput = !state.truncated && inputCandidates.some(
      (c) => c.startsWith(rawTitle) || (ellipsisPrefix !== null && c.startsWith(ellipsisPrefix)),
    );
    if (!coveredByInput) {
      candidates.push(rawTitle);
    }
  }
  candidates.push(...inputCandidates);

  for (const rawText of candidates) {
    const res = inspectCommandText(rawText, 0);
    if (res.blocked) return res;
  }
  if (state.truncated) {
    return { blocked: true, reason: "hard_deny_gcloud:input-inspection-limit" };
  }
  return { blocked: false, reason: null };
}

function sanitizeOfferedOptions(options) {
  if (!Array.isArray(options) || options.length > MAX_OFFERED_OPTIONS) return [];
  const byId = new Map();
  for (const opt of options) {
    if (!opt || typeof opt !== "object") continue;
    if (typeof opt.optionId !== "string" || !opt.optionId || typeof opt.kind !== "string") continue;
    const prev = byId.get(opt.optionId);
    if (prev === null) continue;
    if (prev !== undefined && prev !== opt.kind) {
      byId.set(opt.optionId, null);
      continue;
    }
    byId.set(opt.optionId, opt.kind);
  }
  return options.filter((opt) => opt && typeof opt.optionId === "string" && byId.get(opt.optionId) === opt.kind);
}

function pickOption(options, preferredKinds) {
  for (const kind of preferredKinds) {
    const found = options.find((opt) => opt?.kind === kind && typeof opt?.optionId === "string" && opt.optionId.length > 0);
    if (found) return found;
  }
  return null;
}

export function evaluatePermissionRequest(params, permissionMode = LIVE_PERMISSION_MODE) {
  const toolCall = params?.toolCall ?? {};
  const options = sanitizeOfferedOptions(params?.options);
  const kind = typeof toolCall.kind === "string" ? toolCall.kind : null;
  const toolCallId = typeof toolCall.toolCallId === "string" ? toolCall.toolCallId : null;
  const title = scrubGcpText(String(toolCall.title ?? "")).slice(0, 160);

  const rejectOption = pickOption(options, ["reject_once", "reject_always"]);
  const allowOption = pickOption(options, ["allow_once", "allow_always"]);

  const deny = (reason) => ({
    allowed: false,
    reason,
    kind,
    title,
    response: rejectOption
      ? { outcome: { outcome: "selected", optionId: rejectOption.optionId } }
      : { outcome: { outcome: "cancelled" } },
  });

  if (toolCallId && /^(?:ask[_-]?user|interaction|elicitation)/i.test(toolCallId)) {
    return deny("interaction_refused");
  }

  const hardDeny = inspectCommandHardDeny(toolCall);
  if (hardDeny.blocked) {
    return deny(hardDeny.reason);
  }

  if (permissionMode === LIVE_PERMISSION_MODE) {
    if (kind && READ_ONLY_TOOL_KINDS.has(kind) && allowOption) {
      return {
        allowed: true,
        reason: "read_only_approved",
        kind,
        title,
        response: { outcome: { outcome: "selected", optionId: allowOption.optionId } },
      };
    }
    return deny(kind ? `approve_reads_refused_${kind}` : "approve_reads_refused_unknown_kind");
  }

  if (permissionMode === BREAK_GLASS_PERMISSION_MODE) {
    if (!allowOption) {
      return deny("no_allow_option");
    }
    return {
      allowed: true,
      reason: "break_glass_approve_all",
      kind,
      title,
      response: { outcome: { outcome: "selected", optionId: allowOption.optionId } },
    };
  }

  return deny("invalid_permission_mode");
}

export function startReauthorizeKeepalive({
  gcloudExecutable = "gcloud",
  projectId = null,
  intervalMs = REAUTHORIZE_INTERVAL_SECONDS * 1000,
  childEnv = buildCleanGcloudEnv(),
  spawnImpl = spawn,
  onTick = null,
} = {}) {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    return {
      stop: async () => {},
      stats: () => ({ ticks: 0, failures: 0, lastError: null }),
    };
  }
  let stopped = false;
  let activeChild = null;
  let ticks = 0;
  let failures = 0;
  let lastError = null;

  const { argv } = buildGcloudCloudShellSshArgv({
    remoteCommand: "true",
    projectId,
    authorizeSession: true,
    requestTty: false,
    gcloudExecutable,
  });

  const runTick = () => {
    if (stopped || activeChild) return;
    ticks += 1;
    let child;
    try {
      child = spawnImpl(argv[0], argv.slice(1), {
        stdio: ["ignore", "ignore", "pipe"],
        env: childEnv,
        detached: process.platform !== "win32",
        shell: false,
      });
    } catch (error) {
      failures += 1;
      lastError = scrubGcpText(error?.message ?? String(error)).slice(0, 200);
      onTick?.({ ok: false, ticks, failures, error: lastError });
      return;
    }
    activeChild = child;
    let scrubbedErr = "";
    const keepaliveStderrScrubber = createLineBufferedStderrScrubber({
      onOutput: (line) => {
        if (scrubbedErr.length < 1024) {
          scrubbedErr = (scrubbedErr + line).slice(0, 1024);
        }
      },
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => {
      keepaliveStderrScrubber.push(chunk);
    });
    child.stderr?.on("end", () => {
      keepaliveStderrScrubber.flush();
    });
    const tickTimeout = setTimeout(() => {
      killProcessGroup(child).catch(() => {});
    }, 60_000);
    tickTimeout.unref?.();

    const done = (code, signal) => {
      clearTimeout(tickTimeout);
      keepaliveStderrScrubber.flush();
      if (activeChild === child) activeChild = null;
      if (code === 0) {
        onTick?.({ ok: true, ticks, failures });
      } else if (!stopped) {
        failures += 1;
        lastError = (scrubbedErr.trim() || `exit ${code ?? signal ?? "unknown"}`).slice(0, 200);
        onTick?.({ ok: false, ticks, failures, error: lastError });
      }
    };
    child.once("close", done);
    child.once("error", (error) => {
      clearTimeout(tickTimeout);
      if (activeChild === child) activeChild = null;
      if (!stopped) {
        failures += 1;
        lastError = scrubGcpText(error?.message ?? String(error)).slice(0, 200);
        onTick?.({ ok: false, ticks, failures, error: lastError });
      }
    });
  };

  const timer = setInterval(runTick, intervalMs);
  timer.unref?.();

  return {
    stop: async () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      if (activeChild) {
        const toKill = activeChild;
        activeChild = null;
        await killProcessGroup(toKill);
      }
    },
    stats: () => ({ ticks, failures, lastError }),
  };
}

export class CloudShellAcpSession {
  constructor({
    argv,
    env,
    permissionMode = LIVE_PERMISSION_MODE,
    spawnImpl = spawn,
    onUpdate = null,
    onPermissionDecision = null,
  }) {
    this.argv = argv;
    this.env = env;
    this.permissionMode = permissionMode;
    this.spawnImpl = spawnImpl;
    this.onUpdate = onUpdate;
    this.onPermissionDecision = onPermissionDecision;
    this.child = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
    this._closePromise = null;
    this._scrubbedStderrTail = "";
    this._stderrScrubber = createLineBufferedStderrScrubber({
      onOutput: (line) => {
        this._scrubbedStderrTail = (this._scrubbedStderrTail + line).slice(-MAX_STDERR_TAIL_CHARS);
      },
    });
    this.nonJsonStdout = [];
    this._nonJsonStdoutScrubber = createLineBufferedStderrScrubber({
      onOutput: (line) => {
        const cleaned = line.trim();
        if (cleaned && this.nonJsonStdout.length < 10) {
          this.nonJsonStdout.push(cleaned.slice(0, 240));
        }
      },
    });
    this.exitInfo = null;
  }

  get stderrTail() {
    const pending = this._stderrScrubber.peekPending();
    return (this._scrubbedStderrTail + pending).slice(-MAX_STDERR_TAIL_CHARS);
  }

  start() {
    if (this.child) throw new BridgePolicyError("SESSION_ALREADY_STARTED", "ACP session already started");
    const child = this.spawnImpl(this.argv[0], this.argv.slice(1), {
      stdio: ["pipe", "pipe", "pipe"],
      env: this.env,
      detached: process.platform !== "win32",
      shell: false,
    });
    this.child = child;

    child.stdin?.on("error", () => {
      // Ignore EPIPE when the transport exits while a write is in flight.
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => {
      this._stderrScrubber.push(chunk);
    });
    child.stderr?.on("end", () => {
      this._stderrScrubber.flush();
    });

    this.rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.rl.on("line", (line) => this._handleLine(line));

    const failPending = (reason) => {
      this._stderrScrubber.flush();
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new BridgePolicyError("ACP_TRANSPORT_CLOSED", reason, {
          stderrTail: this.stderrTail.trim(),
        }));
      }
      this.pending.clear();
    };

    child.once("error", (error) => {
      this.exitInfo = { error: scrubGcpText(error?.message ?? String(error)) };
      failPending(`ACP transport failed to start: ${scrubGcpText(error?.message ?? String(error))}`);
    });
    // Use `close` (not `exit`) so buffered stdout lines finish draining through
    // readline before pending JSON-RPC requests are rejected.
    child.once("close", (code, signal) => {
      this.exitInfo = { code, signal };
      failPending(`ACP transport exited (code=${code ?? "null"}, signal=${signal ?? "null"})`);
    });
  }

  _writeJson(msg) {
    if (!this.child || this.closed || !this.child.stdin || this.child.stdin.destroyed) {
      throw new BridgePolicyError("ACP_TRANSPORT_CLOSED", "ACP transport stdin is closed");
    }
    this.child.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  _handleLine(rawLine) {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      this._nonJsonStdoutScrubber.push(`${trimmed}\n`);
      return;
    }
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
      this._nonJsonStdoutScrubber.push(`${trimmed}\n`);
      return;
    }

    // Response to one of our outgoing requests.
    if (msg.id !== undefined && msg.method === undefined) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new BridgePolicyError(
          "ACP_RPC_ERROR",
          scrubGcpText(msg.error.message ?? "ACP RPC error"),
          { rpcCode: msg.error.code, data: msg.error.data ? scrubGcpText(JSON.stringify(msg.error.data)).slice(0, 400) : undefined },
        ));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // Server -> client request (e.g. session/request_permission).
    if (msg.id !== undefined && typeof msg.method === "string") {
      if (msg.method === "session/request_permission") {
        const decision = evaluatePermissionRequest(msg.params, this.permissionMode);
        this.onPermissionDecision?.(decision);
        try {
          this._writeJson({ jsonrpc: "2.0", id: msg.id, result: decision.response });
        } catch {
          // Transport already closing.
        }
        return;
      }
      try {
        this._writeJson({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
        });
      } catch {
        // Transport already closing.
      }
      return;
    }

    // Server -> client notification (e.g. session/update).
    if (typeof msg.method === "string") {
      if (msg.method === "session/update") {
        this.onUpdate?.(msg.params);
      }
    }
  }

  request(method, params, timeoutMs = 60_000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BridgePolicyError("ACP_REQUEST_TIMEOUT", `ACP ${method} timed out after ${timeoutMs}ms`, {
          method,
          timeoutMs,
          stderrTail: scrubGcpText(this.stderrTail).trim(),
        }));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this._writeJson({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  notify(method, params) {
    try {
      this._writeJson({ jsonrpc: "2.0", method, params });
    } catch {
      // Ignore notification failure during teardown.
    }
  }

  async close({ sessionId = null } = {}) {
    if (this._closePromise) return this._closePromise;
    this._closePromise = (async () => {
      // Send graceful session/close BEFORE setting `this.closed = true` so
      // `_writeJson` actually transmits the RPC over stdin.
      if (sessionId && !this.closed && this.child && this.child.exitCode === null) {
        try {
          await this.request("session/close", { sessionId }, 5_000);
        } catch {
          // Best-effort graceful session/close before stdin EOF.
        }
      }
      this.closed = true;
      try {
        this.child?.stdin?.end();
      } catch {
        // Ignore already-closed stdin.
      }
      this.rl?.close();
      this._stderrScrubber.flush();
      if (this.child) {
        await killProcessGroup(this.child);
      }
    })();
    return this._closePromise;
  }
}

function parseTimeoutMs(value, fallback = DEFAULT_TIMEOUT_MS) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < MIN_TIMEOUT_MS || value > MAX_TIMEOUT_MS) {
    throw new BridgePolicyError(
      "INVALID_TIMEOUT",
      `timeoutMs must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`,
      { value },
    );
  }
  return value;
}

function parseWaitMs(value, maxMs, fallback = 0) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > maxMs) {
    throw new BridgePolicyError("INVALID_WAIT_MS", `waitMs must be an integer between 0 and ${maxMs}`, { value });
  }
  return value;
}

function validateRemoteCwd(cwd) {
  if (cwd === undefined || cwd === null || cwd === "") return "/tmp";
  const cleaned = validateSafeOptionValue("cwd", String(cwd), { isPath: true });
  if (!cleaned.startsWith("/") && cleaned !== "~" && !cleaned.startsWith("~/")) {
    throw new BridgePolicyError("INVALID_CWD", `Remote Cloud Shell cwd must be an absolute POSIX path or '~' path: ${JSON.stringify(cwd)}`);
  }
  return cleaned;
}

export class CloudShellAcpBroker {
  constructor({
    env = process.env,
    spawnImpl = spawn,
    execFileImpl = execFile,
    maxConcurrent = DEFAULT_MAX_CONCURRENT_JOBS,
    reauthorizeIntervalMs = REAUTHORIZE_INTERVAL_SECONDS * 1000,
    buildLaunchArgv = null,
    enableKeepalive = undefined,
    clientInfo = { name: "ai-shed-gcp-cloudshell-acp", version: "0.2.7" },
  } = {}) {
    this.baseEnv = env;
    this.spawnImpl = spawnImpl;
    this.execFileImpl = execFileImpl;
    this.maxConcurrent = maxConcurrent;
    this.reauthorizeIntervalMs = reauthorizeIntervalMs;
    this.buildLaunchArgv = buildLaunchArgv;
    this.enableKeepalive = enableKeepalive;
    this.clientInfo = clientInfo;
    this.jobs = new Map();
    this.activeCount = 0;
  }

  _effectiveEnv() {
    return applyOwnerPermissionDefault(this.baseEnv);
  }

  async checkLocal() {
    const effectiveEnv = this._effectiveEnv();
    const permission = describeLivePermissionMode(effectiveEnv);
    const gcloudExecutable = resolveGcloudExecutable(effectiveEnv);
    let gcloudFound = false;
    let gcloudVersion = null;
    let gcloudActiveProject = null;
    try {
      const { stdout } = await this.execFileImpl(gcloudExecutable, ["--version"], {
        env: buildCleanGcloudEnv(effectiveEnv),
        timeout: 10_000,
      });
      const firstLine = String(stdout ?? "").split(/\r?\n/).find((l) => l.trim())?.trim() ?? "";
      gcloudFound = true;
      gcloudVersion = scrubGcpText(firstLine);
    } catch {
      gcloudFound = false;
    }
    if (gcloudFound) {
      try {
        const { stdout } = await this.execFileImpl(
          gcloudExecutable,
          ["config", "get-value", "core/project", "--quiet", "--format=value(.)"],
          {
            env: buildCleanGcloudEnv(effectiveEnv),
            timeout: 5_000,
          },
        );
        const cand = String(stdout ?? "").split(/\r?\n/).find((l) => l.trim())?.trim() ?? "";
        if (cand) {
          gcloudActiveProject = validateProjectId(cand);
        }
      } catch {
        gcloudActiveProject = null;
      }
    }

    let defaultProject = null;
    let projectConfigError = null;
    try {
      defaultProject = resolveEffectiveProject(null, effectiveEnv);
    } catch (error) {
      if (error?.code === "PROJECT_REQUIRED_BY_ALLOWLIST") {
        defaultProject = null;
      } else {
        projectConfigError = { code: error?.code ?? "INVALID_CONFIG", message: scrubGcpText(error?.message ?? String(error)) };
      }
    }

    let allowedProjectsCount = 0;
    try {
      const allowlist = parseAllowedProjects(effectiveEnv);
      allowedProjectsCount = allowlist ? allowlist.size : 0;
    } catch (error) {
      if (!projectConfigError) {
        projectConfigError = { code: error?.code ?? "INVALID_ALLOWLIST", message: scrubGcpText(error?.message ?? String(error)) };
      }
    }

    return {
      ready: gcloudFound && !permission.error && !projectConfigError,
      route: "gcloud-cloud-shell-ssh-acp",
      gcloudExecutable,
      gcloudFound,
      gcloudVersion,
      defaultProject,
      gcloudActiveProject,
      allowedProjectsCount,
      allowedProjectsConfigured: allowedProjectsCount > 0,
      projectEnvVar: PROJECT_ENV,
      allowedProjectsEnvVar: ALLOWED_PROJECTS_ENV,
      reauthorizeIntervalSeconds: Math.round(this.reauthorizeIntervalMs / 1000),
      requestTty: false,
      activeJobs: this.activeCount,
      maxConcurrent: this.maxConcurrent,
      permission,
      ...(projectConfigError ? { projectConfigError } : {}),
    };
  }

  _prepareLaunch({ project = null, workspaceDir = "~", agent = null, authorizeSession = true } = {}) {
    const effectiveEnv = this._effectiveEnv();
    const resolvedProject = resolveEffectiveProject(project, effectiveEnv);
    const gcloudExecutable = resolveGcloudExecutable(effectiveEnv);
    const remoteCommand = buildAgyAcpRemoteCommand({
      projectId: resolvedProject,
      workspaceDir,
      agent,
      processPerSession: true,
      sandbox: true,
      disableTelemetry: true,
    });
    const launch = this.buildLaunchArgv
      ? {
          prefixedCommand: remoteCommand,
          argv: this.buildLaunchArgv({
            projectId: resolvedProject,
            remoteCommand,
            authorizeSession,
            gcloudExecutable,
          }),
        }
      : buildGcloudCloudShellSshArgv({
          remoteCommand,
          projectId: resolvedProject,
          authorizeSession,
          requestTty: false,
          gcloudExecutable,
        });
    return {
      effectiveEnv,
      projectId: resolvedProject,
      gcloudExecutable,
      remoteCommand: launch.prefixedCommand,
      argv: launch.argv,
      childEnv: buildCleanGcloudEnv(effectiveEnv),
    };
  }

  async readiness({
    project = null,
    probe = false,
    workspaceDir = "~",
    cwd = "/tmp",
    agent = null,
    timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  } = {}) {
    const local = await this.checkLocal();
    if (!probe) return local;
    if (!local.ready) {
      return { ...local, probe: { ok: false, skipped: true, reason: "local_prerequisites_not_ready" } };
    }
    const probeTimeout = parseTimeoutMs(timeoutMs, DEFAULT_PROBE_TIMEOUT_MS);
    const remoteCwd = validateRemoteCwd(cwd);
    const launch = this._prepareLaunch({ project, workspaceDir, agent, authorizeSession: true });
    const permissionPolicy = resolveLivePermissionMode(launch.effectiveEnv);
    const session = new CloudShellAcpSession({
      argv: launch.argv,
      env: launch.childEnv,
      permissionMode: permissionPolicy.permissionMode,
      spawnImpl: this.spawnImpl,
    });
    const startedAt = Date.now();
    let remoteSessionId = null;
    try {
      session.start();
      const initResult = await session.request("initialize", {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: this.clientInfo,
      }, probeTimeout);
      const sessionResult = await session.request("session/new", {
        cwd: remoteCwd,
        mcpServers: [],
      }, probeTimeout);
      remoteSessionId = typeof sessionResult?.sessionId === "string" ? sessionResult.sessionId : null;
      const availableModels = Array.isArray(sessionResult?.models?.availableModels)
        ? sessionResult.models.availableModels.map((m) => ({
            modelId: m.modelId,
            name: m.name,
          }))
        : [];
      const availableModes = Array.isArray(sessionResult?.modes?.availableModes)
        ? sessionResult.modes.availableModes.map((m) => ({
            id: m.id,
            name: m.name,
          }))
        : [];
      return {
        ...local,
        project: launch.projectId,
        probe: {
          ok: true,
          latencyMs: Date.now() - startedAt,
          protocolVersion: initResult?.protocolVersion ?? null,
          agentInfo: initResult?.agentInfo ?? null,
          loadSession: Boolean(initResult?.agentCapabilities?.loadSession),
          mcpCapabilities: initResult?.agentCapabilities?.mcpCapabilities ?? null,
          authMethodIds: Array.isArray(initResult?.authMethods) ? initResult.authMethods.map((m) => m.id) : [],
          currentModelId: sessionResult?.models?.currentModelId ?? null,
          availableModels,
          currentModeId: sessionResult?.modes?.currentModeId ?? null,
          availableModes,
          nonJsonBannerLines: session.nonJsonStdout.length,
        },
      };
    } catch (error) {
      return {
        ...local,
        ready: false,
        project: launch.projectId,
        probe: {
          ok: false,
          latencyMs: Date.now() - startedAt,
          error: {
            code: error?.code ?? "PROBE_FAILED",
            message: scrubGcpText(error?.message ?? String(error)),
          },
          stderrTail: scrubGcpText(session.stderrTail).trim(),
        },
      };
    } finally {
      await session.close({ sessionId: remoteSessionId });
    }
  }

  _pruneFinishedJobs() {
    if (this.jobs.size <= MAX_RETAINED_JOBS) return;
    const finished = [...this.jobs.values()]
      .filter((job) => TERMINAL_JOB_STATUSES.has(job.status))
      .sort((a, b) => a.startedAtMs - b.startedAtMs);
    while (this.jobs.size > MAX_RETAINED_JOBS && finished.length > 0) {
      const oldest = finished.shift();
      this.jobs.delete(oldest.jobId);
    }
  }

  _formatStatus(job) {
    return {
      jobId: job.jobId,
      status: job.status,
      complete: TERMINAL_JOB_STATUSES.has(job.status) && job.cleanupComplete,
      cleanupComplete: job.cleanupComplete,
      project: job.project,
      cwd: job.cwd,
      sessionId: job.sessionId,
      model: job.effectiveModel ?? job.requestedModel ?? null,
      mode: job.effectiveMode ?? job.requestedMode ?? null,
      permissionMode: job.permissionMode,
      elapsed: formatAge(Date.now() - job.startedAtMs),
      elapsedMs: Date.now() - job.startedAtMs,
      telemetry: { ...job.telemetry },
      keepalive: job.keepalive ? job.keepalive.stats() : { ticks: 0, failures: 0, lastError: null },
      recentTools: job.toolEvents.slice(-5),
      permissionDecisionsCount: job.permissionDecisions.length,
      ...(job.error ? { error: job.error } : {}),
    };
  }

  _formatResult(job) {
    // Re-scrub assembled output so secrets split across agent_message_chunk
    // boundaries cannot survive concatenation.
    const scrubbedOutput = scrubGcpText(job.output);
    return {
      ...this._formatStatus(job),
      untrusted_content: true,
      stopReason: job.stopReason,
      ...(job.usage ? { usage: job.usage } : {}),
      output: job.outputTruncated ? `${scrubbedOutput}\n[truncated at ${MAX_OUTPUT_CHARS} chars]` : scrubbedOutput,
      outputTruncated: job.outputTruncated,
      toolCalls: job.toolEvents,
      permissionDecisions: job.permissionDecisions,
      stderrTail: scrubGcpText(job.stderrTail).trim(),
    };
  }

  async delegate({
    prompt,
    project = null,
    cwd = "/tmp",
    workspaceDir = "~",
    model = null,
    mode = null,
    agent = null,
    sessionId = null,
    authorizeSession = true,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    waitMs = 0,
  } = {}) {
    if (typeof prompt !== "string" || !prompt.trim()) {
      throw new BridgePolicyError("INVALID_PROMPT", "prompt must be a non-empty string");
    }
    if (prompt.length > MAX_PROMPT_CHARS) {
      throw new BridgePolicyError("PROMPT_TOO_LONG", `prompt exceeds ${MAX_PROMPT_CHARS} character bound`, {
        length: prompt.length,
        maxChars: MAX_PROMPT_CHARS,
      });
    }
    if (prompt.includes("\x00")) {
      throw new BridgePolicyError("INVALID_PROMPT", "prompt must not contain NUL bytes");
    }
    if (hasDangerouslySkipPermissions(prompt)) {
      throw new BridgePolicyError("PERMISSION_BYPASS_REFUSED", "Refusing --dangerously-skip-permissions");
    }

    const effectiveTimeoutMs = parseTimeoutMs(timeoutMs, DEFAULT_TIMEOUT_MS);
    const effectiveWaitMs = parseWaitMs(waitMs, 10_000, 0);
    const remoteCwd = validateRemoteCwd(cwd);
    if (model !== null && model !== undefined) validateSafeOptionValue("model", String(model));
    if (mode !== null && mode !== undefined) validateSafeOptionValue("mode", String(mode));
    if (sessionId !== null && sessionId !== undefined) validateSafeOptionValue("sessionId", String(sessionId));

    const launch = this._prepareLaunch({ project, workspaceDir, agent, authorizeSession });
    const permissionPolicy = resolveLivePermissionMode(launch.effectiveEnv);
    if (
      mode
      && permissionPolicy.permissionMode === LIVE_PERMISSION_MODE
      && !ALLOWED_MODES_UNDER_APPROVE_READS.has(mode)
    ) {
      throw new BridgePolicyError(
        "PERMISSION_MODE_REQUIRES_BREAK_GLASS",
        `Mode ${JSON.stringify(mode)} requires ${BREAK_GLASS_PERMISSION_MODE}; current mode is ${LIVE_PERMISSION_MODE}.`,
        { requestedMode: mode, permissionMode: permissionPolicy.permissionMode },
      );
    }

    if (this.activeCount >= this.maxConcurrent) {
      throw new BridgePolicyError(
        "CONCURRENCY_LIMIT_REACHED",
        `Cloud Shell ACP bridge is at capacity (${this.activeCount}/${this.maxConcurrent} active jobs)`,
        { activeJobs: this.activeCount, maxConcurrent: this.maxConcurrent },
      );
    }

    const jobId = randomUUID();
    let resolveDone;
    const donePromise = new Promise((resolve) => {
      resolveDone = resolve;
    });

    const job = {
      jobId,
      status: "starting",
      cleanupComplete: false,
      project: launch.projectId,
      cwd: remoteCwd,
      sessionId: sessionId ?? null,
      requestedModel: model ?? null,
      effectiveModel: null,
      requestedMode: mode ?? null,
      effectiveMode: null,
      permissionMode: permissionPolicy.permissionMode,
      startedAtMs: Date.now(),
      stopReason: null,
      usage: null,
      output: "",
      outputTruncated: false,
      stderrTail: "",
      error: null,
      cancelled: false,
      cancelReason: null,
      acceptingTurnUpdates: false,
      telemetry: { updates: 0, replayedUpdates: 0, textChunks: 0, thoughtChunks: 0, toolCalls: 0, permissionsAllowed: 0, permissionsDenied: 0 },
      toolEvents: [],
      permissionDecisions: [],
      session: null,
      keepalive: null,
      donePromise,
      resolveDone,
    };

    this.jobs.set(jobId, job);
    this.activeCount += 1;
    this._pruneFinishedJobs();

    // Start background execution immediately.
    void this._runJob(job, { prompt, launch, timeoutMs: effectiveTimeoutMs, authorizeSession });

    if (effectiveWaitMs > 0) {
      await Promise.race([
        donePromise,
        new Promise((resolve) => {
          const t = setTimeout(resolve, effectiveWaitMs);
          t.unref?.();
        }),
      ]);
    }
    return this._formatStatus(job);
  }

  async _runJob(job, { prompt, launch, timeoutMs, authorizeSession }) {
    const session = new CloudShellAcpSession({
      argv: launch.argv,
      env: launch.childEnv,
      permissionMode: job.permissionMode,
      spawnImpl: this.spawnImpl,
      onUpdate: (params) => this._recordUpdate(job, params),
      onPermissionDecision: (decision) => {
        if (decision.allowed) job.telemetry.permissionsAllowed += 1;
        else job.telemetry.permissionsDenied += 1;
        if (job.permissionDecisions.length < MAX_PERMISSION_DECISIONS) {
          job.permissionDecisions.push({
            allowed: decision.allowed,
            reason: decision.reason,
            kind: decision.kind,
            title: decision.title,
          });
        }
      },
    });
    job.session = session;

    const shouldStartKeepalive = authorizeSession
      && this.reauthorizeIntervalMs > 0
      && (this.enableKeepalive !== undefined ? Boolean(this.enableKeepalive) : !this.buildLaunchArgv);
    const keepalive = shouldStartKeepalive
      ? startReauthorizeKeepalive({
          gcloudExecutable: launch.gcloudExecutable,
          projectId: launch.projectId,
          intervalMs: this.reauthorizeIntervalMs,
          childEnv: launch.childEnv,
          spawnImpl: this.spawnImpl,
        })
      : null;
    job.keepalive = keepalive;

    let timedOut = false;
    const deadlineTimer = setTimeout(() => {
      timedOut = true;
      if (job.sessionId) session.notify("session/cancel", { sessionId: job.sessionId });
      void session.close({ sessionId: null });
    }, timeoutMs);
    deadlineTimer.unref?.();

    const deadlineMs = Date.now() + timeoutMs;
    const remainingMs = () => Math.max(1_000, deadlineMs - Date.now());

    try {
      session.start();
      const initResult = await session.request("initialize", {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: this.clientInfo,
      }, Math.min(60_000, remainingMs()));

      if (job.cancelled) throw new BridgePolicyError("JOB_CANCELLED", job.cancelReason || "Cancelled by caller");

      let sessionResult;
      if (job.sessionId) {
        if (!initResult?.agentCapabilities?.loadSession) {
          throw new BridgePolicyError("LOAD_SESSION_UNSUPPORTED", "Remote ACP server does not advertise loadSession");
        }
        sessionResult = await session.request("session/load", {
          sessionId: job.sessionId,
          cwd: job.cwd,
          mcpServers: [],
        }, Math.min(60_000, remainingMs()));
      } else {
        sessionResult = await session.request("session/new", {
          cwd: job.cwd,
          mcpServers: [],
        }, Math.min(60_000, remainingMs()));
        job.sessionId = typeof sessionResult?.sessionId === "string" ? sessionResult.sessionId : null;
      }

      if (!job.sessionId) {
        throw new BridgePolicyError("MISSING_SESSION_ID", "Remote ACP server returned no sessionId");
      }

      const availableModels = Array.isArray(sessionResult?.models?.availableModels)
        ? sessionResult.models.availableModels.map((m) => m.modelId)
        : [];
      job.effectiveModel = sessionResult?.models?.currentModelId ?? null;
      const availableModes = Array.isArray(sessionResult?.modes?.availableModes)
        ? sessionResult.modes.availableModes.map((m) => m.id)
        : [];
      job.effectiveMode = sessionResult?.modes?.currentModeId ?? null;

      if (job.requestedModel) {
        if (availableModels.length > 0 && !availableModels.includes(job.requestedModel)) {
          throw new BridgePolicyError(
            "MODEL_UNAVAILABLE",
            `Requested model ${JSON.stringify(job.requestedModel)} is not advertised by Cloud Shell ACP`,
            { requestedModel: job.requestedModel, availableModels: availableModels.slice(0, 20) },
          );
        }
        await session.request("session/set_model", {
          sessionId: job.sessionId,
          modelId: job.requestedModel,
        }, Math.min(30_000, remainingMs()));
        job.effectiveModel = job.requestedModel;
      }

      if (job.requestedMode) {
        if (availableModes.length > 0 && !availableModes.includes(job.requestedMode)) {
          throw new BridgePolicyError(
            "MODE_UNAVAILABLE",
            `Requested mode ${JSON.stringify(job.requestedMode)} is not advertised by Cloud Shell ACP`,
            { requestedMode: job.requestedMode, availableModes },
          );
        }
        await session.request("session/set_mode", {
          sessionId: job.sessionId,
          modeId: job.requestedMode,
        }, Math.min(30_000, remainingMs()));
        job.effectiveMode = job.requestedMode;
      } else if (
        job.permissionMode === LIVE_PERMISSION_MODE
        && job.effectiveMode
        && !ALLOWED_MODES_UNDER_APPROVE_READS.has(job.effectiveMode)
      ) {
        // Never silently inherit a mutating default mode (e.g. accept-edits) under approve-reads.
        const safeMode = availableModes.includes("default")
          ? "default"
          : (availableModes.includes("plan") ? "plan" : null);
        if (!safeMode) {
          throw new BridgePolicyError(
            "PERMISSION_MODE_REQUIRES_BREAK_GLASS",
            `Remote session defaulted to ${JSON.stringify(job.effectiveMode)} and no read-safe mode is advertised under ${LIVE_PERMISSION_MODE}.`,
            { currentModeId: job.effectiveMode, availableModes },
          );
        }
        await session.request("session/set_mode", {
          sessionId: job.sessionId,
          modeId: safeMode,
        }, Math.min(30_000, remainingMs()));
        job.effectiveMode = safeMode;
      }

      if (job.cancelled) throw new BridgePolicyError("JOB_CANCELLED", job.cancelReason || "Cancelled by caller");

      job.status = "running";
      job.acceptingTurnUpdates = true;
      const promptResult = await session.request("session/prompt", {
        sessionId: job.sessionId,
        prompt: [{ type: "text", text: prompt }],
      }, remainingMs());

      job.stopReason = promptResult?.stopReason ?? "end_turn";
      if (promptResult?.usage && typeof promptResult.usage === "object") {
        job.usage = promptResult.usage;
      }
      job.status = job.cancelled ? "cancelled" : "completed";
    } catch (error) {
      if (job.cancelled) {
        job.status = "cancelled";
        job.error = { code: "JOB_CANCELLED", message: scrubGcpText(job.cancelReason || "Cancelled by caller") };
      } else if (timedOut || (error?.code === "ACP_REQUEST_TIMEOUT" && Date.now() >= deadlineMs)) {
        job.status = "failed";
        job.error = { code: "JOB_TIMEOUT", message: `Cloud Shell ACP job timed out after ${timeoutMs}ms` };
      } else {
        job.status = "failed";
        job.error = {
          code: error?.code ?? "ACP_JOB_FAILED",
          message: scrubGcpText(error?.message ?? String(error)),
          ...(error?.details ? { details: error.details } : {}),
        };
      }
    } finally {
      clearTimeout(deadlineTimer);
      job.output = scrubGcpText(job.output);
      job.stderrTail = scrubGcpText(session.stderrTail);
      if (keepalive) {
        await keepalive.stop().catch(() => {});
      }
      await session.close({ sessionId: job.cancelled || timedOut ? null : job.sessionId }).catch(() => {});
      job.cleanupComplete = true;
      this.activeCount = Math.max(0, this.activeCount - 1);
      job.resolveDone();
    }
  }

  _recordUpdate(job, params) {
    const update = params?.update ?? params;
    if (!update || typeof update !== "object") return;
    if (!job.acceptingTurnUpdates) {
      job.telemetry.replayedUpdates += 1;
      return;
    }
    job.telemetry.updates += 1;
    const kind = update.sessionUpdate ?? update.type ?? "";
    if (kind === "agent_message_chunk") {
      job.telemetry.textChunks += 1;
      const chunk = typeof update.content?.text === "string"
        ? update.content.text
        : (typeof update.text === "string" ? update.text : "");
      if (chunk && !job.outputTruncated) {
        // Defer scrubbing until assembly (`_formatResult` and terminal cleanup) so
        // per-chunk redaction cannot destroy credential labels (`Authorization: Bear`
        // + `er ...` or `Cookie: ` + `...`) split across chunk boundaries. When
        // crossing MAX_OUTPUT_CHARS, retain temporary headroom and scrub BEFORE
        // slicing so tokens spanning the truncation boundary are still redacted.
        if (job.output.length + chunk.length > MAX_OUTPUT_CHARS) {
          const maxRaw = MAX_OUTPUT_CHARS + OUTPUT_SCRUB_HEADROOM_CHARS;
          const remainingRaw = Math.max(0, maxRaw - job.output.length);
          job.output = scrubGcpText(job.output + chunk.slice(0, remainingRaw)).slice(0, MAX_OUTPUT_CHARS);
          job.outputTruncated = true;
        } else {
          job.output += chunk;
        }
      }
    } else if (kind === "agent_thought_chunk") {
      job.telemetry.thoughtChunks += 1;
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      job.telemetry.toolCalls += 1;
      if (job.toolEvents.length < MAX_TOOL_EVENTS) {
        const rawSource = update.rawInput ?? update.args ?? null;
        let summaryInput = rawSource;
        if (rawSource && typeof rawSource === "object" && !Array.isArray(rawSource)) {
          if (typeof rawSource.CommandLine === "string") {
            summaryInput = { command: scrubGcpText(rawSource.CommandLine) };
          } else if (typeof rawSource.command === "string") {
            summaryInput = { command: scrubGcpText(rawSource.command) };
          } else if (typeof rawSource.path === "string") {
            summaryInput = { path: scrubGcpText(rawSource.path) };
          } else if (typeof rawSource.file === "string") {
            summaryInput = { file: scrubGcpText(rawSource.file) };
          } else {
            summaryInput = scrubGcpText(JSON.stringify(rawSource));
          }
        } else if (typeof rawSource === "string") {
          summaryInput = scrubGcpText(rawSource);
        }
        const summary = summarizeToolCall({
          kind: update.kind,
          title: scrubGcpText(String(update.title ?? "")),
          status: update.status,
          toolCallId: update.toolCallId,
          rawInput: summaryInput,
        });
        job.toolEvents.push(summary);
      }
    }
  }

  _requireJob(jobId) {
    if (typeof jobId !== "string" || !jobId.trim()) {
      throw new BridgePolicyError("INVALID_JOB_ID", "jobId is required");
    }
    const job = this.jobs.get(jobId.trim());
    if (!job) {
      throw new BridgePolicyError("JOB_NOT_FOUND", `Unknown Cloud Shell ACP jobId: ${jobId}`);
    }
    return job;
  }

  async status({ jobId, waitMs = 0 } = {}) {
    const job = this._requireJob(jobId);
    const effectiveWaitMs = parseWaitMs(waitMs, 10_000, 0);
    if (effectiveWaitMs > 0 && !job.cleanupComplete) {
      await Promise.race([
        job.donePromise,
        new Promise((resolve) => {
          const t = setTimeout(resolve, effectiveWaitMs);
          t.unref?.();
        }),
      ]);
    }
    return this._formatStatus(job);
  }

  async result({ jobId, waitMs = 0 } = {}) {
    const job = this._requireJob(jobId);
    const effectiveWaitMs = parseWaitMs(waitMs, 300_000, 0);
    if (effectiveWaitMs > 0 && !job.cleanupComplete) {
      await Promise.race([
        job.donePromise,
        new Promise((resolve) => {
          const t = setTimeout(resolve, effectiveWaitMs);
          t.unref?.();
        }),
      ]);
    }
    return this._formatResult(job);
  }

  async cancel({ jobId, reason = "Cancelled by caller" } = {}) {
    const job = this._requireJob(jobId);
    if (!TERMINAL_JOB_STATUSES.has(job.status) && !job.cancelled) {
      job.cancelled = true;
      job.cancelReason = scrubGcpText(String(reason || "Cancelled by caller")).slice(0, 240);
      if (job.session && job.sessionId) {
        job.session.notify("session/cancel", { sessionId: job.sessionId });
      }
      if (job.session) {
        await job.session.close({ sessionId: null });
      }
    }
    if (!job.cleanupComplete) {
      await job.donePromise;
    }
    return this._formatStatus(job);
  }

  async shutdown() {
    const cancellations = [];
    for (const job of this.jobs.values()) {
      if (!job.cleanupComplete) {
        cancellations.push(this.cancel({ jobId: job.jobId, reason: "Server shutting down" }).catch(() => {}));
      }
    }
    await Promise.all(cancellations);
  }
}
