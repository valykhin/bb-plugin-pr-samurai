import { hasPluginMarker, isBotAccount } from "./trigger.ts";
import type { AuthMode, PullRequestContext } from "./types.ts";

export interface DialogueEntry {
  timestamp: string;
  role: "reviewer-bot" | "pr-author" | "participant";
  author: string;
  kind: "review-summary" | "inline-comment" | "issue-comment";
  location?: string;
  state?: string;
  commitId?: string;
  body: string;
}

const MAX_DIALOGUE_ENTRIES = 30;
const MAX_ENTRY_CHARS = 1500;
const MAX_TOTAL_CHARS = 18_000;

/**
 * Collect chronological PR conversation history (previous bot reviews, inline comments,
 * and author/participant replies) so the reviewer can engage in a real multi-turn dialogue.
 */
export function buildPrDialogue(
  pr: PullRequestContext,
  botSlug: string,
  options?: { maxEntries?: number; maxTotalChars?: number; authMode?: AuthMode },
): DialogueEntry[] {
  const authMode = options?.authMode ?? "github-app";
  const entries: DialogueEntry[] = [];

  for (const review of pr.reviews) {
    const body = review.body.trim();
    if (!body) continue;
    entries.push({
      timestamp: review.submittedAt || "1970-01-01T00:00:00Z",
      role: classifyRole(review.author, review.authorType, body, pr.author, botSlug, authMode),
      author: review.author,
      kind: "review-summary",
      state: review.state,
      commitId: review.commitId ? review.commitId.slice(0, 12) : undefined,
      body: truncateText(body, MAX_ENTRY_CHARS),
    });
  }

  for (const comment of pr.reviewComments) {
    const body = comment.body.trim();
    if (!body) continue;
    entries.push({
      timestamp: comment.createdAt,
      role: classifyRole(comment.author, comment.authorType, body, pr.author, botSlug, authMode),
      author: comment.author,
      kind: "inline-comment",
      location: comment.path ? `${comment.path}:${comment.line ?? "?"}` : undefined,
      body: truncateText(body, MAX_ENTRY_CHARS),
    });
  }

  for (const comment of pr.issueComments) {
    const body = comment.body.trim();
    if (!body) continue;
    entries.push({
      timestamp: comment.createdAt,
      role: classifyRole(comment.author, comment.authorType, body, pr.author, botSlug, authMode),
      author: comment.author,
      kind: "issue-comment",
      body: truncateText(body, MAX_ENTRY_CHARS),
    });
  }

  entries.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));

  const maxEntries = options?.maxEntries ?? MAX_DIALOGUE_ENTRIES;
  const maxTotalChars = options?.maxTotalChars ?? MAX_TOTAL_CHARS;

  const recent = entries.slice(-maxEntries);
  const kept: DialogueEntry[] = [];
  let usedChars = 0;

  // Keep newest entries first so recent conversation context is never lost.
  for (let i = recent.length - 1; i >= 0; i--) {
    const entry = recent[i]!;
    const estimated = entry.body.length + 120;
    if (usedChars + estimated > maxTotalChars && kept.length > 0) break;
    usedChars += estimated;
    kept.push(entry);
  }

  return kept.reverse();
}

export function formatDialogueForPrompt(entries: readonly DialogueEntry[]): string {
  if (entries.length === 0) {
    return "(No prior conversation on this pull request.)";
  }

  const lines: string[] = [];
  for (const entry of entries) {
    const metaParts: string[] = [entry.timestamp, entry.role, `@${entry.author}`, entry.kind];
    if (entry.state) metaParts.push(entry.state);
    if (entry.location) metaParts.push(entry.location);
    if (entry.commitId) metaParts.push(`sha:${entry.commitId}`);
    lines.push(`[${metaParts.join(" | ")}]`);
    lines.push(entry.body);
    lines.push("");
  }
  return lines.join("\n").trim();
}

function classifyRole(
  author: string,
  authorType: string,
  body: string,
  prAuthor: string,
  botSlug: string,
  authMode: AuthMode,
): DialogueEntry["role"] {
  if (hasPluginMarker(body)) return "reviewer-bot";
  if (isBotAccount(author, authorType, botSlug, authMode)) return "reviewer-bot";
  if (author.trim().toLowerCase() === prAuthor.trim().toLowerCase()) return "pr-author";
  return "participant";
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
}
