import { describe, expect, it } from "vitest";
import { buildPrDialogue, formatDialogueForPrompt } from "../src/dialogue.ts";
import { emptyPrState } from "../src/state-store.ts";
import {
  checkAuthorPolicy,
  collectPendingTrigger,
  matchesTrigger,
  resolveReviewLanguage,
} from "../src/trigger.ts";
import type { PullRequestContext } from "../src/types.ts";

function makePr(overrides?: Partial<PullRequestContext>): PullRequestContext {
  return {
    owner: "acme",
    repo: "demo",
    number: 7,
    title: "Add caching layer",
    body: "Implements basic cache.",
    author: "alice",
    state: "open",
    draft: false,
    isPrivate: false,
    headSha: "1111111111111111111111111111111111111111",
    baseSha: "0000000000000000000000000000000000000000",
    baseRef: "main",
    headRef: "feat/cache",
    htmlUrl: "https://github.com/acme/demo/pull/7",
    files: [],
    issueComments: [],
    reviewComments: [],
    reviews: [],
    repoGuidance: [],
    ...overrides,
  };
}

describe("fail-closed author policy & trigger matching", () => {
  it("fails closed when allowedAuthors is empty during polling", () => {
    const decision = checkAuthorPolicy({
      author: "alice",
      botSlug: "review-bot",
      allowedAuthors: [],
      isManualCli: false,
    });
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe("allowed_authors_empty_fail_closed");
  });

  it("blocks external commenters and bot accounts, permits allowlisted authors", () => {
    expect(
      checkAuthorPolicy({
        author: "stranger",
        botSlug: "review-bot",
        allowedAuthors: ["alice"],
      }).allowed,
    ).toBe(false);

    expect(
      checkAuthorPolicy({
        author: "review-bot[bot]",
        authorType: "Bot",
        botSlug: "review-bot",
        allowedAuthors: ["alice", "review-bot[bot]"],
      }).allowed,
    ).toBe(false);

    expect(
      checkAuthorPolicy({
        author: "Alice",
        botSlug: "review-bot",
        allowedAuthors: ["alice"],
      }).allowed,
    ).toBe(true);
  });

  it("matches @bot mentions, custom phrases, and regexes safely without crashing on bad regex", () => {
    expect(matchesTrigger("Hey @my-bot please check auth", ["@bot"], "my-bot").matched).toBe(true);
    expect(matchesTrigger("@my-bot[bot] look at line 10", ["@bot"], "my-bot").matched).toBe(true);
    // Mention boundary prevents matching @my-bot-other
    expect(matchesTrigger("cc @my-bot-other", ["@bot"], "my-bot").matched).toBe(false);

    expect(matchesTrigger("Please check this PR", ["/[unclosed", "/check this/i"], "my-bot").matched).toBe(
      true,
    );
    expect(matchesTrigger("нужно ревью безопасности", ["ревью"], "my-bot").matched).toBe(true);
  });

  it("detects Russian vs English automatically when reviewLanguage=auto", () => {
    expect(resolveReviewLanguage("auto", "@bot посмотри, пожалуйста, обработку ошибок")).toBe("ru");
    expect(resolveReviewLanguage("auto", "@bot please check race conditions in cache")).toBe("en");
    expect(resolveReviewLanguage("en", "Привет, посмотри")).toBe("en");
    expect(resolveReviewLanguage("ru", "Please review")).toBe("ru");
  });

  it("coalesces multiple unprocessed allowed comments and skips processed comment IDs", () => {
    const pr = makePr({
      issueComments: [
        {
          id: "issue:10",
          numericId: 10,
          kind: "issue",
          author: "alice",
          authorType: "User",
          body: "@my-bot initial review",
          createdAt: "2026-01-01T10:00:00Z",
          updatedAt: "2026-01-01T10:00:00Z",
        },
        {
          id: "issue:11",
          numericId: 11,
          kind: "issue",
          author: "stranger",
          authorType: "User",
          body: "@my-bot burn quota",
          createdAt: "2026-01-01T10:01:00Z",
          updatedAt: "2026-01-01T10:01:00Z",
        },
        {
          id: "issue:12",
          numericId: 12,
          kind: "issue",
          author: "alice",
          authorType: "User",
          body: "@my-bot also focus on concurrency",
          createdAt: "2026-01-01T10:02:00Z",
          updatedAt: "2026-01-01T10:02:00Z",
        },
      ],
      reviewComments: [
        {
          id: "review:20",
          numericId: 20,
          kind: "review",
          author: "alice",
          authorType: "User",
          body: "@my-bot I kept this lock intentionally, thoughts?",
          createdAt: "2026-01-01T10:03:00Z",
          updatedAt: "2026-01-01T10:03:00Z",
          path: "src/cache.ts",
          line: 14,
        },
      ],
    });

    const state = { ...emptyPrState(), processedCommentIds: ["issue:10"] };
    const batch = collectPendingTrigger(
      pr,
      state,
      { allowedAuthors: ["alice"], triggerPatterns: ["@bot"], reviewOnOpen: false },
      "my-bot",
    );

    expect(batch).not.toBeNull();
    expect(batch!.commentIds).toEqual(["issue:12", "review:20"]);
    expect(batch!.triggerAuthor).toBe("alice");
    expect(batch!.triggerText).toContain("src/cache.ts:14");
  });

  it("builds chronological PR dialogue combining reviews, inline threads, and issue comments", () => {
    const pr = makePr({
      reviews: [
        {
          id: 1,
          author: "my-bot[bot]",
          authorType: "Bot",
          state: "CHANGES_REQUESTED",
          body: "Found a race in cache invalidation.",
          commitId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          submittedAt: "2026-01-01T09:00:00Z",
        },
      ],
      reviewComments: [
        {
          id: "review:2",
          numericId: 2,
          kind: "review",
          author: "alice",
          authorType: "User",
          body: "Fixed with a mutex in the latest push!",
          createdAt: "2026-01-01T09:05:00Z",
          updatedAt: "2026-01-01T09:05:00Z",
          path: "src/cache.ts",
          line: 30,
        },
      ],
      issueComments: [
        {
          id: "issue:3",
          numericId: 3,
          kind: "issue",
          author: "alice",
          authorType: "User",
          body: "@my-bot please re-check",
          createdAt: "2026-01-01T09:06:00Z",
          updatedAt: "2026-01-01T09:06:00Z",
        },
      ],
    });

    const entries = buildPrDialogue(pr, "my-bot");
    expect(entries.map((e) => e.role)).toEqual(["reviewer-bot", "pr-author", "pr-author"]);
    const rendered = formatDialogueForPrompt(entries);
    expect(rendered).toContain("reviewer-bot");
    expect(rendered).toContain("src/cache.ts:30");
    expect(rendered).toContain("please re-check");
  });
});
