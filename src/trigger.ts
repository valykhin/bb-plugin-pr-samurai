import type { ResolvedConfig } from "./config.ts";
import { PLUGIN_IDENTITY } from "./identity.ts";
import type {
  AuthMode,
  PrReviewState,
  PullRequestComment,
  PullRequestSummary,
  ResolvedReviewLanguage,
  ReviewLanguageSetting,
} from "./types.ts";

const REGEX_LITERAL_RE = /^\/(.+)\/([dgimsuvy]*)$/;
const HANDLE_PATTERN_RE = /^@([A-Za-z0-9_-]+)(?:\[bot\])?$/i;
const CYRILLIC_RE = /[\u0400-\u04FF]/g;
const LATIN_RE = /[A-Za-z]/g;
const MENTION_STRIP_RE = /(?:^|(?<=\s))@[A-Za-z0-9_-]+(?:\[bot\])?/gi;
const LOCATION_PREFIX_RE = /\[on [^\]]+\]/g;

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
  /** Raw human-written text suitable for `reviewLanguage: "auto"` detection (empty for synthetic labels). */
  languageSampleText: string;
  dedupKey: string;
}

/** Check whether a review/comment body was authored by this plugin (invisible HTML comment marker). */
export function hasPluginMarker(body: string | undefined): boolean {
  if (!body) return false;
  return body.includes(`<!-- ${PLUGIN_IDENTITY.markerPrefix}:`);
}

/**
 * Check whether a GitHub login belongs to a bot account.
 *
 * In `gh-cli` mode the bot shares the operator's personal GitHub account, so the personal
 * login is NOT treated as a bot; self-reply loop prevention relies on `hasPluginMarker(body)`.
 */
export function isBotAccount(
  login: string,
  authorType: string,
  botSlug: string,
  authMode: AuthMode = "github-app",
): boolean {
  const normalizedLogin = login.trim().toLowerCase();
  if (!normalizedLogin) return true;
  if (authorType.toLowerCase() === "bot") return true;
  if (normalizedLogin.endsWith("[bot]")) return true;
  if (authMode === "github-app") {
    const normalizedBot = botSlug.trim().toLowerCase().replace(/\[bot\]$/, "");
    if (
      normalizedBot &&
      (normalizedLogin === normalizedBot || normalizedLogin === `${normalizedBot}[bot]`)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Fail-closed author allowlist check.
 *
 * For scheduled polling (`isManualCli = false`):
 * - Comments carrying our own plugin marker are ALWAYS ignored (prevents self-reply loops in both auth modes).
 * - Bot accounts are ignored.
 * - If `allowedAuthors` is empty -> ALWAYS rejected (fail-closed so external users on public repos cannot burn quota).
 * - If `author` is not in `allowedAuthors` -> rejected.
 */
export function checkAuthorPolicy(options: {
  author: string;
  authorType?: string;
  commentBody?: string;
  botSlug: string;
  authMode?: AuthMode;
  allowedAuthors: readonly string[];
  isManualCli?: boolean;
}): AuthorPolicyDecision {
  if (options.isManualCli) {
    return { allowed: true, reason: "manual_cli_override" };
  }

  if (hasPluginMarker(options.commentBody)) {
    return { allowed: false, reason: "plugin_own_comment_ignored" };
  }

  if (
    isBotAccount(
      options.author,
      options.authorType ?? "User",
      options.botSlug,
      options.authMode ?? "github-app",
    )
  ) {
    return { allowed: false, reason: "bot_account_ignored" };
  }

  if (options.allowedAuthors.length === 0) {
    return { allowed: false, reason: "allowed_authors_empty_fail_closed" };
  }

  const normalizedAuthor = options.author.trim().toLowerCase().replace(/^@/, "");
  const allowedSet = new Set(
    options.allowedAuthors.map((a) => a.trim().toLowerCase().replace(/^@/, "")),
  );
  if (!allowedSet.has(normalizedAuthor)) {
    return { allowed: false, reason: "author_not_in_allowlist" };
  }

  return { allowed: true, reason: "author_allowed" };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function matchesMentionHandle(text: string, handle: string): boolean {
  const escaped = escapeRegExp(handle);
  const mentionRe = new RegExp(
    `(?:^|[^A-Za-z0-9_-])@${escaped}(?:\\[bot\\])?(?![A-Za-z0-9_-])`,
    "i",
  );
  return mentionRe.test(text);
}

/**
 * Check whether a comment body matches any configured trigger pattern.
 *
 * Pattern forms:
 * - `@bot` -> matches `@<botSlug>` or `@<botSlug>[bot]` with mention boundaries (case-insensitive)
 * - `@handle` / `@handle[bot]` -> matches that mention handle (with optional `[bot]`) using mention boundaries (case-insensitive)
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
      if (cleanSlug && matchesMentionHandle(text, cleanSlug)) {
        return { matched: true, pattern: `@${cleanSlug}` };
      }
      continue;
    }

    const handleMatch = HANDLE_PATTERN_RE.exec(pattern);
    if (handleMatch) {
      const handle = handleMatch[1]!;
      if (matchesMentionHandle(text, handle)) {
        return { matched: true, pattern: `@${handle}` };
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

  // Strip @mentions and synthetic [on file:line] prefixes so bare "@bot" comments fall back to PR title/body.
  const strippedPrimary = primaryText
    .replace(LOCATION_PREFIX_RE, " ")
    .replace(MENTION_STRIP_RE, " ")
    .trim();
  const primaryLetters =
    (strippedPrimary.match(CYRILLIC_RE) ?? []).length +
    (strippedPrimary.match(LATIN_RE) ?? []).length;

  const sample = (primaryLetters > 0 ? strippedPrimary : fallbackText.trim()).slice(0, 2000);
  const cyrillicCount = (sample.match(CYRILLIC_RE) ?? []).length;
  const latinCount = (sample.match(LATIN_RE) ?? []).length;
  if (cyrillicCount >= 3 && cyrillicCount * 3 >= latinCount) {
    return "ru";
  }
  return "en";
}

export interface TriggerablePullRequest {
  author: string;
  draft: boolean;
  headSha: string;
  issueComments: readonly PullRequestComment[];
  reviewComments: readonly PullRequestComment[];
}

/**
 * Inspect a PR's comments (issue + inline review comments) and optional PR-open state
 * to determine whether a new review should run.
 *
 * Multiple unprocessed matching comments are coalesced into one batch so rapid follow-ups
 * produce a single cohesive response instead of duplicate reviews.
 */
export function collectPendingTrigger(
  pr: TriggerablePullRequest,
  state: PrReviewState,
  config: Pick<ResolvedConfig, "allowedAuthors" | "triggerPatterns" | "reviewOnOpen">,
  botSlug: string,
  authMode: AuthMode = "github-app",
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
      commentBody: comment.body,
      botSlug,
      authMode,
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
      languageSampleText: matchingComments.map((c) => c.body).join("\n"),
      dedupKey: `comments:${commentIds.join(",")}:${pr.headSha}`,
    };
  }

  if (config.reviewOnOpen && !pr.draft && state.lastReviewedSha !== pr.headSha) {
    const policy = checkAuthorPolicy({
      author: pr.author,
      botSlug,
      authMode,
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
        languageSampleText: "",
        dedupKey: `open:${pr.headSha}`,
      };
    }
  }

  return null;
}

/** Decide whether a PR can be skipped during polling without fetching comments or diffs. */
export function canSkipUnchangedPr(
  prSummary: Pick<PullRequestSummary, "author" | "updatedAt" | "headSha" | "draft">,
  state: PrReviewState,
  options: {
    reviewOnOpen: boolean;
    allowedAuthors: readonly string[];
    botSlug: string;
    authMode?: AuthMode;
  },
): boolean {
  if (!state.lastSeenUpdatedAt || state.lastSeenUpdatedAt !== prSummary.updatedAt) {
    return false;
  }
  if (
    options.reviewOnOpen &&
    !prSummary.draft &&
    state.lastReviewedSha !== prSummary.headSha &&
    checkAuthorPolicy({
      author: prSummary.author,
      botSlug: options.botSlug,
      authMode: options.authMode ?? "github-app",
      allowedAuthors: options.allowedAuthors,
      isManualCli: false,
    }).allowed
  ) {
    return false;
  }
  return true;
}
