// What the relay takes from a GitHub delivery (golive-002, golive-003,
// golive-005). Only three things become instructions for an item:
// - the slug label added to an issue or PR (the host checks the labeler's
//   write access, and whether an issue already has a bot PR)
// - the slug label removed (stop: a waiting round is dropped, a running one
//   cancelled)
// - a comment that starts with @<slug> from a write-access association; the
//   rest of it is the instructions
// Everything else is recorded and ignored, as is anything a bot sent,
// the App's own events included. The host re-reads the issue or PR and
// re-checks access before it acts; the relay only sorts.
import { handleFirst, LOGIN_PATTERN, MAX_INSTRUCTION_CHARS, WRITE_ASSOCIATIONS } from "../../events.mjs";
import { OWNER_PATTERN } from "./config.mjs";
import { verifyHmacHex } from "./signing.mjs";

export { handleFirst, MAX_INSTRUCTION_CHARS, WRITE_ASSOCIATIONS };
export const DELIVERY_ID_PATTERN = /^[A-Za-z0-9-]{1,128}$/;
export const EVENT_NAME_PATTERN = /^[a-z_]{1,64}$/;
const REPO_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
const SIGNATURE_PATTERN = /^sha256=([0-9a-f]{64})$/;

// X-Hub-Signature-256 over the raw body.
export async function verifyGitHubSignature(secret, body, header) {
  const match = SIGNATURE_PATTERN.exec(String(header ?? "").trim());
  if (!secret || !match) return false;
  return verifyHmacHex(secret, match[1], body);
}

// { action, target, instruction } for an instruction, or { action, reason }
// for anything ignored. target is { repository, number, isPull }, with the
// repository lowercased so one issue or PR is always one item.
export function readDelivery(event, payload, { slug, owners } = {}) {
  const action = typeof payload?.action === "string" ? payload.action.slice(0, 64) : "";
  const ignore = (reason) => ({ action, target: null, instruction: null, reason });
  if (event === "ping") return ignore("ping");
  if (!["issues", "pull_request", "issue_comment"].includes(event)) return ignore(`${event} events are not read`);
  const [owner, repo, extra] = String(payload?.repository?.full_name ?? "").split("/");
  if (extra !== undefined || !OWNER_PATTERN.test(owner ?? "") || !REPO_PATTERN.test(repo ?? "") || repo.startsWith(".")) {
    return ignore("no repository");
  }
  if (!slug || !owners?.has(owner.toLowerCase())) return ignore("repository owner is not on the relay's list");
  const sender = payload.sender?.login;
  if (typeof sender !== "string" || !LOGIN_PATTERN.test(sender)) return ignore("no sender");
  if (sender.toLowerCase() === `${slug}[bot]`) return ignore("sent by the App itself");
  if (payload.sender.type === "Bot" || /\[bot\]$/i.test(sender)) return ignore("sent by a bot");
  const item = event === "pull_request" ? payload.pull_request : payload.issue;
  if (!Number.isSafeInteger(item?.number) || item.number < 1) return ignore("no issue or pull request");
  const target = {
    repository: `${owner}/${repo}`.toLowerCase(),
    number: item.number,
    isPull: event === "pull_request" || Boolean(item.pull_request),
  };
  const at = (value) => (typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : null);
  if (event === "issues" || event === "pull_request") {
    if (action !== "labeled" && action !== "unlabeled") return ignore(`${event}.${action} is not read`);
    if (String(payload.label?.name ?? "").toLowerCase() !== slug) return ignore(`not the ${slug} label`);
    const instruction = action === "labeled"
      ? { type: "label", sender, at: at(item.updated_at) }
      : { type: "stop", sender, at: at(item.updated_at) };
    return { action, target, instruction };
  }
  if (action !== "created") return ignore(`issue_comment.${action} is not read`);
  const comment = payload.comment;
  const text = handleFirst(comment?.body, slug);
  if (text === null) return ignore(`the comment does not start with @${slug}`);
  const association = String(comment.author_association ?? "");
  if (!WRITE_ASSOCIATIONS.includes(association)) return ignore("the commenter has no write access");
  if (!Number.isSafeInteger(comment.id)) return ignore("no comment id");
  return {
    action,
    target,
    instruction: {
      type: "comment",
      sender,
      association,
      commentId: comment.id,
      url: typeof comment.html_url === "string" ? comment.html_url : null,
      text,
      at: at(comment.created_at),
    },
  };
}
