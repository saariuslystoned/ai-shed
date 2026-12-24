// Reading GitHub instructions, labels, context comments and ClawSweeper
// reviews (golive-002, golive-003, golive-004, builder-004). Shared between
// the relay (builder/queue/src/github.mjs) and the host claimer (builder.mjs).
export const WRITE_ASSOCIATIONS = Object.freeze(["OWNER", "MEMBER", "COLLABORATOR"]);
// A user's repository permission, read from the API (builder-004).
export const WRITE_PERMISSIONS = Object.freeze(["admin", "maintain", "write"]);
export const DEFAULT_CLAWSWEEPER_LOGINS = Object.freeze([]);
export const MAX_INSTRUCTION_CHARS = 4_000;
export const MAX_INSTRUCTIONS_CHARS = MAX_INSTRUCTION_CHARS;
export const MAX_FINDINGS_CHARS = 8_000;
export const MAX_CONTEXT_COMMENT_CHARS = 2_000;
export const MAX_CONTEXT_COMMENTS = 10;
export const LOGIN_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const STATUS_MARKER_PREFIX = /^<!-- ai-shed-builder job=[a-z0-9-]+ -->/;

export const labelNames = (labels) =>
  Array.isArray(labels) ? labels.map((l) => (typeof l === "string" ? l : l?.name)).filter((n) => typeof n === "string") : [];

export const hasLabel = (labels, name) => {
  const target = String(name ?? "").toLowerCase();
  return Boolean(target) && labelNames(labels).some((l) => l.toLowerCase() === target);
};

const escapeRegExp = (text) => String(text ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// `@<slug>` first, then the instructions; null when the comment does not
// start with the handle (golive-003).
export function handleFirst(body, slug) {
  const match = new RegExp(`^@${escapeRegExp(slug)}(?![A-Za-z0-9-])([\\s\\S]*)$`, "i").exec(String(body ?? "").trimStart());
  if (!match) return null;
  const text = match[1].trim();
  return text.length > MAX_INSTRUCTION_CHARS ? text.slice(0, MAX_INSTRUCTION_CHARS) : text;
}

const stamp = (comment) => Date.parse(comment.updated_at ?? comment.created_at ?? "") || 0;
const markerLines = (body, pattern) => [...String(body).matchAll(pattern)];
const IDENTITY_MARKER = /^<!--\s*clawsweeper-review\s+item=(\d+)\s*-->\s*$/gm;
const VERDICT_MARKER = /^<!--\s*clawsweeper-verdict:([a-z-]+)\s+item=(\d+)\s+sha=([0-9a-f]{40})(?:\s[^>\n]*)?-->\s*$/gm;
const ACTION_MARKER = /^<!--\s*clawsweeper-action:fix-required\s+item=(\d+)\s+sha=([0-9a-f]{40})(?:\s[^>\n]*)?-->\s*$/gm;

// The repair to-do list: ClawSweeper's durable review comment on this PR,
// only from a trusted ClawSweeper login, and only when its markers are for
// the PR's live head: a needs-changes verdict plus a fix-required action, and
// no needs-human verdict. Returns the comment's visible text, or
// { findings: null, reason }.
export function clawSweeperFindings(comments, { trustedLogins = DEFAULT_CLAWSWEEPER_LOGINS, number, headSha }) {
  if (!SHA_PATTERN.test(String(headSha ?? ""))) return { findings: null, reason: "the PR head is unknown" };
  const trusted = new Set(trustedLogins.map((login) => login.toLowerCase()));
  const durable = (Array.isArray(comments) ? comments : [])
    .filter((c) => typeof c?.body === "string" && trusted.has(String(c.user?.login ?? "").toLowerCase()))
    .filter((c) => markerLines(c.body, IDENTITY_MARKER).some((m) => Number(m[1]) === number))
    .sort((a, b) => stamp(b) - stamp(a));
  const latest = durable[0];
  if (!latest) return { findings: null, reason: "no ClawSweeper review on this PR" };
  const forHead = (m, item, sha) => Number(m[item]) === number && m[sha] === headSha;
  const verdicts = markerLines(latest.body, VERDICT_MARKER).filter((m) => forHead(m, 2, 3)).map((m) => m[1]);
  const actions = markerLines(latest.body, ACTION_MARKER).filter((m) => forHead(m, 1, 2));
  if (verdicts.includes("needs-human")) return { findings: null, reason: "ClawSweeper left this head to a human" };
  if (!verdicts.includes("needs-changes") || actions.length === 0) {
    return { findings: null, reason: `ClawSweeper's latest review asks for no fixes on the current head (${headSha.slice(0, 7)})` };
  }
  const text = latest.body.replace(/<!--[\s\S]*?-->/g, "").trim();
  if (!text) return { findings: null, reason: "ClawSweeper's review has no text" };
  return {
    findings: text.length > MAX_FINDINGS_CHARS ? `${text.slice(0, MAX_FINDINGS_CHARS - 1)}…` : text,
    login: latest.user.login,
    url: typeof latest.html_url === "string" ? latest.html_url : null,
    commentId: latest.id ?? null,
  };
}

// Other comments since the last round, from write-access users, the trusted
// ClawSweeper bot, or the issue/PR reporter (golive-003). They go into the
// next round's prompt as context and never start a round on their own.
export function contextComments(
  comments,
  { slug, trustedLogins = DEFAULT_CLAWSWEEPER_LOGINS, reporter, instructionCommentIds = [], excludeCommentIds = [] } = {},
) {
  const list = Array.isArray(comments) ? comments : [];
  const botLogin = `${slug}[bot]`.toLowerCase();
  const trusted = new Set(trustedLogins.map((login) => login.toLowerCase()));
  const reporterLogin = typeof reporter === "string" ? reporter.toLowerCase() : "";
  const excluded = new Set([...instructionCommentIds, ...excludeCommentIds].filter((id) => id !== null && id !== undefined));

  // Comments after the bot's most recent status comment (outside excluded ids)
  // are since the last round.
  let start = 0;
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (excluded.has(c?.id)) continue;
    if (String(c?.user?.login ?? "").toLowerCase() === botLogin && STATUS_MARKER_PREFIX.test(String(c?.body ?? ""))) {
      start = i + 1;
    }
  }

  const out = [];
  for (const c of list.slice(start)) {
    if (!c || typeof c.body !== "string" || excluded.has(c.id)) continue;
    const login = String(c.user?.login ?? "");
    if (!LOGIN_PATTERN.test(login)) continue;
    const lower = login.toLowerCase();
    if (lower === botLogin) continue;
    const association = String(c.author_association ?? "");
    // Handle-first write-access comments are instructions, not background context.
    if ( slug && handleFirst(c.body, slug) !== null && WRITE_ASSOCIATIONS.includes(association)) continue;
    const isTrustedClaw = trusted.has(lower);
    // Durable ClawSweeper review comments carry IDENTITY_MARKER and are gated by clawSweeperFindings.
    if (isTrustedClaw && markerLines(c.body, IDENTITY_MARKER).length > 0) continue;
    const isBot = c.user?.type === "Bot" || /\[bot\]$/i.test(login);
    const isWriteUser = !isBot && WRITE_ASSOCIATIONS.includes(association);
    const isReporter = !isBot && Boolean(reporterLogin) && lower === reporterLogin;
    if (!isTrustedClaw && !isWriteUser && !isReporter) continue;
    const text = c.body.replace(/<!--[\s\S]*?-->/g, "").trim();
    if (!text) continue;
    out.push({
      id: c.id ?? null,
      author: login,
      body: text.length > MAX_CONTEXT_COMMENT_CHARS ? `${text.slice(0, MAX_CONTEXT_COMMENT_CHARS - 1)}…` : text,
    });
  }
  return out.slice(-MAX_CONTEXT_COMMENTS);
}
