import type { ResolvedConfig } from "./config.ts";
import type {
  PrReviewState,
  PullRequestComment,
  PullRequestContext,
  ResolvedReviewLanguage,
  ReviewLanguageSetting,
} from "./types.ts";

const REGEX_LITERAL_RE = /^\/(.+)\/([dgimsuvy]*)$/;
const CYRILLIC_RE = /[\u0400-\u04FF]/g;
const LATIN_RE = /[A-Za-z]/g;

export interface AuthorPolicyDecision {
  allowed: boolean;
  reason: string;
}

export interface PendingTriggerBatch {
  kind: "comments" | "pr-open";
  primaryComment: PullRequestComment | null;
  commentIds: string[];
  triggerAuthor: string;
  triggerText: string;
  dedupKey: string;
}

/** Check whether a GitHub login belongs to the reviewer bot or another bot account. */
export function isBotAccount(login: string, authorType: string, botSlug: string): boolean {
  const normalizedLogin = login.trim().toLowerCase();
  if (!normalizedLogin) return true;
  if (authorType.toLowerCase() === "bot") return true;
  if (normalizedLogin.endsWith("[bot]")) return true;
  const normalizedBot = botSlug.trim().toLowerCase().replace(/\[bot\]$/, "");
  if (normalizedBot && (normalizedLogin === normalizedBot || normalizedLogin === `${normalizedBot}[bot]`)) {
    return true;
  }
  return false;
}

/**
 * Fail-closed author allowlist check.
 *
 * For scheduled polling (`isManualCli = false`):
 * - If `allowedAuthors` is empty -> ALWAYS rejected (fail-closed so external users on public repos cannot burn quota).
 * - If `author` is not in `allowedAuthors` -> rejected.
 */
export function checkAuthorPolicy(options: {
  author: string;
  authorType?: string;
  botSlug: string;
  allowedAuthors: readonly string[];
  isManualCli?: boolean;
}): AuthorPolicyDecision {
  if (options.isManualCli) {
    return { allowed: true, reason: "manual_cli_override" };
  }

  if (isBotAccount(options.author, options.authorType ?? "User", options.botSlug)) {
    return { allowed: false, reason: "bot_account_ignored" };
  }

  if (options.allowedAuthors.length === 0) {
    return { allowed: false, reason: "allowed_authors_empty_fail_closed" };
  }

  const normalizedAuthor = options.author.trim().toLowerCase().replace(/^@/, "");
  const allowedSet = new Set(options.allowedAuthors.map((a) => a.trim().toLowerCase().replace(/^@/, "")));
  if (!allowedSet.has(normalizedAuthor)) {
    return { allowed: false, reason: "author_not_in_allowlist" };
  }

  return { allowed: true, reason: "author_allowed" };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Check whether a comment body matches any configured trigger pattern.
 *
 * Pattern forms:
 * - `@bot` -> matches `@<botSlug>` or `@<botSlug>[bot]` with mention boundaries (case-insensitive)
 * - `/regex/flags` -> evaluated as a RegExp (invalid regexes are safely ignored)
 * - plain string -> case-insensitive substring match
 */
export function matchesTrigger(
  body: string,
  triggerPatterns: readonly string[],
  botSlug: string,
): { matched: boolean; pattern?: string } {
  const text = body.trim();
  if (!text) return { matched: false };

  const cleanSlug = botSlug.trim().replace(/^@/, "").replace(/\[bot\]$/i, "");

  for (const rawPattern of triggerPatterns) {
    const pattern = rawPattern.trim();
    if (!pattern) continue;

    if (pattern.toLowerCase() === "@bot") {
      if (!cleanSlug) continue;
      const escaped = escapeRegExp(cleanSlug);
      const mentionRe = new RegExp(`(?:^|[^A-Za-z0-9_-])@${escaped}(?:\\[bot\\])?(?![A-Za-z0-9_-])`, "i");
      if (mentionRe.test(text)) {
        return { matched: true, pattern: `@${cleanSlug}` };
      }
      continue;
    }

    const regexMatch = REGEX_LITERAL_RE.exec(pattern);
    if (regexMatch) {
      try {
        const re = new RegExp(regexMatch[1]!, regexMatch[2] ?? "");
        if (re.test(text)) {
          return { matched: true, pattern };
        }
      } catch {
        // Ignore invalid user regex rather than crashing the polling loop.
      }
      continue;
    }

    if (text.toLowerCase().includes(pattern.toLowerCase())) {
      return { matched: true, pattern };
    }
  }

  return { matched: false };
}

/** Detect response language ("ru" | "en") when reviewLanguage is set to "auto". */
export function resolveReviewLanguage(
  setting: ReviewLanguageSetting,
  primaryText: string,
  fallbackText = "",
): ResolvedReviewLanguage {
  if (setting === "ru" || setting === "en") return setting;
  const sample = (primaryText.trim() || fallbackText.trim()).slice(0, 2000);
  const cyrillicCount = (sample.match(CYRILLIC_RE) ?? []).length;
  const latinCount = (sample.match(LATIN_RE) ?? []).length;
  if (cyrillicCount >= 3 && cyrillicCount * 3 >= latinCount) {
    return "ru";
  }
  return "en";
}

/**
 * Inspect a PR's comments (issue + inline review comments) and optional PR-open state
 * to determine whether a new review should run.
 *
 * Multiple unprocessed matching comments are coalesced into one batch so rapid follow-ups
 * produce a single cohesive response instead of duplicate reviews.
 */
export function collectPendingTrigger(
  pr: PullRequestContext,
  state: PrReviewState,
  config: Pick<ResolvedConfig, "allowedAuthors" | "triggerPatterns" | "reviewOnOpen">,
  botSlug: string,
): PendingTriggerBatch | null {
  const processedSet = new Set(state.processedCommentIds);
  const allComments = [...pr.issueComments, ...pr.reviewComments].sort(
    (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.numericId - b.numericId,
  );

  const matchingComments: PullRequestComment[] = [];
  for (const comment of allComments) {
    if (processedSet.has(comment.id)) continue;
    const policy = checkAuthorPolicy({
      author: comment.author,
      authorType: comment.authorType,
      botSlug,
      allowedAuthors: config.allowedAuthors,
      isManualCli: false,
    });
    if (!policy.allowed) continue;

    const trigger = matchesTrigger(comment.body, config.triggerPatterns, botSlug);
    if (!trigger.matched) continue;
    matchingComments.push(comment);
  }

  if (matchingComments.length > 0) {
    const primary = matchingComments[matchingComments.length - 1]!;
    const commentIds = matchingComments.map((c) => c.id);
    const triggerText = matchingComments
      .map((c) => (c.path ? `[on ${c.path}:${c.line ?? "?"}] ${c.body}` : c.body))
      .join("\n\n---\n\n");
    return {
      kind: "comments",
      primaryComment: primary,
      commentIds,
      triggerAuthor: primary.author,
      triggerText,
      dedupKey: `comments:${commentIds.join(",")}:${pr.headSha}`,
    };
  }

  if (config.reviewOnOpen && !pr.draft && state.lastReviewedSha !== pr.headSha) {
    const policy = checkAuthorPolicy({
      author: pr.author,
      botSlug,
      allowedAuthors: config.allowedAuthors,
      isManualCli: false,
    });
    if (policy.allowed) {
      return {
        kind: "pr-open",
        primaryComment: null,
        commentIds: [],
        triggerAuthor: pr.author,
        triggerText: `Initial / updated PR review for head ${pr.headSha}`,
        dedupKey: `open:${pr.headSha}`,
      };
    }
  }

  return null;
}
