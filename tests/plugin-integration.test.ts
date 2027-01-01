import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { ReviewStateStore } from "../src/state-store.ts";

vi.mock("better-sqlite3", () => ({
  default: class UnusedSqliteStub {},
}));

import {
  createFakePluginHost,
  experimental_scanPublicSdkOnly,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { createPlugin } from "../server.ts";
import type { GitHubClient } from "../src/github-client.ts";
import type { PullRequestContext, SubmitReviewPayload, SubmitReviewResult } from "../src/types.ts";

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function makeMockGitHubClient(
  pr: PullRequestContext,
  submitted: SubmitReviewPayload[],
): GitHubClient {
  return {
    mode: "github-app",
    async testAuth() {
      return {
        mode: "github-app",
        ok: true,
        login: "review-bot[bot]",
        botSlug: "review-bot",
        installations: [{ id: 1, account: pr.owner, targetType: "User" }],
        detail: "ok",
      };
    },
    async resolveBotSlug() {
      return "review-bot";
    },
    async listReposForOwners() {
      return [
        {
          owner: pr.owner,
          repo: pr.repo,
          fullName: `${pr.owner}/${pr.repo}`,
          isPrivate: pr.isPrivate,
          defaultBranch: "main",
        },
      ];
    },
    async listOpenPullRequests() {
      return [
        {
          owner: pr.owner,
          repo: pr.repo,
          number: pr.number,
          title: pr.title,
          author: pr.author,
          headSha: pr.headSha,
          baseRef: pr.baseRef,
          headRef: pr.headRef,
          htmlUrl: pr.htmlUrl,
          draft: pr.draft,
          isPrivate: pr.isPrivate,
          updatedAt: "2026-01-01T12:00:00Z",
        },
      ];
    },
    async getPullRequestContext() {
      return pr;
    },
    async submitPullRequestReview(_owner, _repo, _num, payload): Promise<SubmitReviewResult> {
      submitted.push(payload);
      return {
        id: 100 + submitted.length,
        htmlUrl: `${pr.htmlUrl}#pullrequestreview-${100 + submitted.length}`,
        event: payload.event,
        inlinePosted: payload.comments.length,
        inlineMovedToBody: 0,
      };
    },
  };
}

describe("bb plugin integration", () => {
  it("passes public SDK boundary scan with zero violations", async () => {
    const scan = await experimental_scanPublicSdkOnly(PACKAGE_ROOT, {
      allow: [/^vitest(?:\/config)?$/, /^better-sqlite3$/],
    });
    expect(scan.violations).toEqual([]);
    expect(scan.privateDependencies).toEqual([]);
  });

  it("enforces fail-closed polling, runs isolated review, posts inline + summary, archives thread, and is idempotent", async () => {
    const headSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const pr: PullRequestContext = {
      owner: "acme",
      repo: "app",
      number: 12,
      title: "Fix token expiry",
      body: "Handles expiry margin.",
      author: "alice",
      state: "open",
      draft: false,
      isPrivate: false,
      headSha,
      baseSha: "0000000000000000000000000000000000000000",
      baseRef: "main",
      headRef: "fix/expiry",
      htmlUrl: "https://github.com/acme/app/pull/12",
      files: [
        {
          filename: "src/token.ts",
          status: "modified",
          additions: 2,
          deletions: 1,
          changes: 3,
          patch: "@@ -1,2 +1,3 @@\n export const margin = 60;\n-export const ttl = 0;\n+export const ttl = 540;\n+export const skew = 60;",
        },
      ],
      issueComments: [
        {
          id: "issue:501",
          numericId: 501,
          kind: "issue",
          author: "alice",
          authorType: "User",
          body: "@review-bot please review this fix",
          createdAt: "2026-01-01T11:00:00Z",
          updatedAt: "2026-01-01T11:00:00Z",
        },
      ],
      reviewComments: [],
      reviews: [],
      repoGuidance: [{ path: "AGENTS.md", content: "Always check clock skew." }],
    };

    const submitted: SubmitReviewPayload[] = [];
    const mockClient = makeMockGitHubClient(pr, submitted);

    const reviewerJson = JSON.stringify({
      verdict: "can_merge",
      reply: "Looks solid, clock skew is handled cleanly!",
      summary: "No blocking issues found.",
      inlineComments: [
        {
          path: "src/token.ts",
          line: 3,
          side: "RIGHT",
          severity: "cosmetic",
          body: "Consider documenting seconds unit in constant name.",
        },
      ],
      coverage: ["Checked src/token.ts diff against AGENTS.md."],
      followUpQuestions: [],
    });

    const { bb, harness } = createFakePluginHost({
      pluginId: "pr-reviewer",
      settings: {
        authMode: "github-app",
        appId: "12345",
        privateKeyPath: "/tmp/dummy.pem",
        pollingEnabled: true,
        owners: "acme",
        allowedAuthors: "", // Start empty to verify fail-closed!
        providerId: "claude-code",
        model: "claude-sonnet-4-6",
        reasoningLevel: "high",
      },
      sdk: {
        projects: {
          list: async () => [{ id: "proj_1", name: "Default" } as never],
        },
        threads: {
          spawn: async () => makeThreadResponse({ id: "thr_review_1" }),
          wait: async () => ({
            matched: true,
            target: { kind: "status", status: "idle" },
            threadId: "thr_review_1",
            thread: makeThreadResponse({ id: "thr_review_1", status: "idle" }),
          }),
          output: async () => ({ output: "```json\n" + reviewerJson + "\n```" }),
          archive: async () => ({ archivedThreadIds: ["thr_review_1"] } as never),
          stop: async () => ({ ok: true }),
        },
      },
    });

    const plugin = createPlugin({ createClient: () => mockClient });
    await plugin(bb);

    // 1. Fail-closed check: empty allowedAuthors -> schedule skips, 0 spawns, 0 reviews posted.
    await harness.behavior.runSchedule("poll-prs");
    expect(harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
    expect(submitted).toHaveLength(0);

    // 2. Enable allowlist and run poll via CLI.
    await harness.behavior.setSettings({ allowedAuthors: "alice" });
    const pollRes = await harness.behavior.runCli(["poll", "--json"]);
    expect(pollRes.exitCode).toBe(0);
    const pollJson = JSON.parse(pollRes.stdout);
    expect(pollJson.reviewsTriggered).toBe(1);

    // Verify spawn parameters (hidden, parentNotifications: off, provider/model/reasoningLevel)
    const spawnCalls = harness.inspection.sdk.callsTo("threads.spawn");
    expect(spawnCalls).toHaveLength(1);
    const spawnArg = spawnCalls[0]![0] as Record<string, unknown>;
    expect(spawnArg.visibility).toBe("hidden");
    expect(spawnArg.parentNotifications).toBe("off");
    expect(spawnArg.providerId).toBe("claude-code");
    expect(spawnArg.model).toBe("claude-sonnet-4-6");
    expect(spawnArg.reasoningLevel).toBe("high");

    // Verify review posted with APPROVE, 1 inline comment, and exact 40-char headSha
    expect(submitted).toHaveLength(1);
    expect(submitted[0]!.event).toBe("APPROVE");
    expect(submitted[0]!.commitId).toBe(headSha);
    expect(submitted[0]!.comments).toHaveLength(1);
    expect(submitted[0]!.comments[0]!.path).toBe("src/token.ts");
    expect(submitted[0]!.comments[0]!.line).toBe(3);
    expect(submitted[0]!.body).toContain(headSha);

    // Verify cleanup (archive + stop)
    expect(harness.inspection.sdk.callsTo("threads.archive")).toHaveLength(1);
    expect(harness.inspection.sdk.callsTo("threads.stop")).toHaveLength(1);

    // 3. Idempotency: second poll on the same PR/comment triggers 0 new reviews.
    const pollRes2 = await harness.behavior.runCli(["poll", "--json"]);
    expect(pollRes2.exitCode).toBe(0);
    expect(JSON.parse(pollRes2.stdout).reviewsTriggered).toBe(0);
    expect(harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);

    // 4. Status and test-auth CLI commands work cleanly.
    const authRes = await harness.behavior.runCli(["test-auth", "--json"]);
    expect(authRes.exitCode).toBe(0);
    expect(JSON.parse(authRes.stdout).ok).toBe(true);

    const statusRes = await harness.behavior.runCli(["status", "--json"]);
    expect(statusRes.exitCode).toBe(0);
    const statusJson = JSON.parse(statusRes.stdout);
    expect(statusJson.failClosedSafe).toBe(true);
    expect(statusJson.recentRuns).toHaveLength(1);

    // 5. Dry-run CLI review runs reviewer thread and archives/stops it without posting to GitHub.
    const dryRes = await harness.behavior.runCli([
      "review",
      "https://github.com/acme/app/pull/12",
      "--dry-run",
      "--json",
    ]);
    expect(dryRes.exitCode).toBe(0);
    const dryJson = JSON.parse(dryRes.stdout);
    expect(dryJson.dryRun).toBe(true);
    expect(dryJson.bodyPreview).toContain(headSha);
    expect(submitted).toHaveLength(1); // Still only 1 review posted to GitHub.
    expect(harness.inspection.sdk.callsTo("threads.archive")).toHaveLength(2);
    expect(harness.inspection.sdk.callsTo("threads.stop")).toHaveLength(2);

    await harness.lifecycle.dispose();
  });

  it("prevents concurrent double-claims on the same PR and cleans up failed threads", async () => {
    const headSha = "cccccccccccccccccccccccccccccccccccccccc";
    const pr: PullRequestContext = {
      owner: "acme",
      repo: "app",
      number: 99,
      title: "Refactor worker",
      body: "",
      author: "alice",
      state: "open",
      draft: false,
      isPrivate: true,
      headSha,
      baseSha: "0000000000000000000000000000000000000000",
      baseRef: "main",
      headRef: "refactor/worker",
      htmlUrl: "https://github.com/acme/app/pull/99",
      files: [],
      issueComments: [],
      reviewComments: [],
      reviews: [],
      repoGuidance: [],
    };

    const { bb, harness } = createFakePluginHost({
      pluginId: "pr-reviewer",
      settings: {
        authMode: "gh-cli",
        owners: "acme",
        allowedAuthors: "alice",
      },
      sdk: {
        projects: {
          list: async () => [{ id: "proj_1", name: "Default" } as never],
        },
        threads: {
          spawn: async () => makeThreadResponse({ id: "thr_fail_1" }),
          wait: async ({ signal }) => {
            await new Promise<void>((_res, rej) => {
              signal?.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
            });
            throw new Error("unreachable");
          },
          output: async () => ({ output: null }),
          archive: async () => ({ archivedThreadIds: ["thr_fail_1"] } as never),
          stop: async () => ({ ok: true }),
        },
      },
    });

    // Test ReviewStateStore atomic concurrency claim directly on real KV
    const store = new ReviewStateStore(bb.storage.kv);
    const [c1, c2] = await Promise.all([
      store.tryClaimReview({
        owner: "acme",
        repo: "app",
        pullNumber: 99,
        dedupKey: "k1",
        commentIds: ["issue:1"],
        staleLockMs: 60_000,
      }),
      store.tryClaimReview({
        owner: "acme",
        repo: "app",
        pullNumber: 99,
        dedupKey: "k1",
        commentIds: ["issue:1"],
        staleLockMs: 60_000,
      }),
    ]);
    expect([c1.claimed, c2.claimed].sort()).toEqual([false, true]);

    // Release claim and verify failed thread settles fast + still cleans up archive/stop.
    await store.completeClaim({
      owner: "acme",
      repo: "app",
      pullNumber: 99,
      dedupKey: "k1",
      succeeded: false,
      headSha,
      commentIds: ["issue:1"],
      verdict: null,
    });

    const plugin = createPlugin({ createClient: () => makeMockGitHubClient(pr, []) });
    await plugin(bb);

    const cliPromise = harness.behavior.runCli(["review", "acme/app#99"]);
    // Wait a tick for threads.spawn and threads.wait to register
    await new Promise((r) => setTimeout(r, 25));
    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: "thr_fail_1", status: "error" }),
      error: "Provider rate limit",
    });

    const cliRes = await cliPromise;
    expect(cliRes.exitCode).toBe(1);
    expect(cliRes.stderr).toContain("Provider rate limit");
    expect(harness.inspection.sdk.callsTo("threads.archive")).toHaveLength(1);
    expect(harness.inspection.sdk.callsTo("threads.stop")).toHaveLength(1);

    await harness.lifecycle.dispose();
  });
});
