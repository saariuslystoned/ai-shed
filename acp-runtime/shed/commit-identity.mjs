// The shed's configured commit identity. Shed commits keep the repo git
// identity unless a commitAuthor run option names another one. The Codex
// harness pins this identity when no commitAuthor is set, so a Codex child
// cannot replace it. Other harnesses do not read this module.
export const SHED_COMMIT_AUTHOR = "example-worker <worker@example.invalid>";

export function parseShedCommitAuthor(raw = SHED_COMMIT_AUTHOR) {
  const match = String(raw ?? "").trim().match(/^([^<>\r\n]+?)\s*<([^<>\s@]+@[^<>\s]+)>$/);
  if (!match) return null;
  const name = match[1].trim();
  const email = match[2].trim();
  if (!name || !email || /[\r\n\0]/.test(name + email)) return null;
  return { name, email };
}

// Prompt note for a Codex task. Empty for every other harness, and empty
// when the identity cannot be parsed. No Co-authored-by trailer.
export function codexIdentityPromptNote(harness, identity = parseShedCommitAuthor()) {
  const h = typeof harness === "string" ? harness.trim().toLowerCase() : "";
  if (h !== "codex" && h !== "codex-acp") return "";
  const name = typeof identity?.name === "string" ? identity.name.replace(/[\r\n]+/g, " ").trim() : "";
  const email = typeof identity?.email === "string" ? identity.email.replace(/[\r\n\s<>]+/g, "").trim() : "";
  if (!name || !email) return "";
  return `\nGit commits in this worktree must keep this author and committer: ${name} <${email}>. Do not change git user.name, user.email, or any other commit identity.`;
}
