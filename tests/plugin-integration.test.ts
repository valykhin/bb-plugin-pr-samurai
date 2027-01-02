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
import type {
  AuthMode,
  PullRequestCommentsSnapshot,
  PullRequestContext,
  SubmitReviewPayload,
  SubmitReviewResult,
} from "../src/types.ts";

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

interface MockClientCounters {
  getCommentsCalls: number;
  getContextCalls: number;
  reactions: Array<{ kind: string; id: number; content: string }>;
}

function makeMockGitHubClient(
  pr: PullRequestContext,
  submitted: SubmitReviewPayload[],
  options?: { mode?: AuthMode; botSlug?: string; updatedAt?: string; counters?: MockClientCounters },
): GitHubClient {
  const mode = options?.mode ?? "github-app";
  const botSlug = options?.botSlug ?? "pr-samurai";
  const updatedAt = options?.updatedAt ?? "2026-01-01T12:00:00Z";
  const counters = options?.counters ?? { getCommentsCalls: 0, getContextCalls: 0, reactions: [] };

  return {
    mode,
    async testAuth() {
      return {
        mode,
        ok: true,
        login: mode === "github-app" ? `${botSlug}[bot]` : botSlug,
        botSlug,
        installations:
          mode === "github-app" ? [{ id: 1, account: pr.owner, targetType: "User" }] : undefined,
        detail: "ok",
      };
    },
    async resolveBotSlug() {
      return botSlug;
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
          updatedAt,
        },
      ];
    },
    async getPullRequestComments(): Promise<PullRequestCommentsSnapshot> {
      counters.getCommentsCalls += 1;
      return {
        issueComments: pr.issueComments,
        reviewComments: pr.reviewComments,
      };
    },
    async getPullRequestContext() {
      counters.getContextCalls += 1;
      return pr;
    },
    async submitPullRequestReview(_owner, _repo, _num, payload): Promise<SubmitReviewResult> {
      const effectiveEvent = mode === "gh-cli" ? "COMMENT" : payload.event;
      submitted.push({ ...payload, event: effectiveEvent });
      return {
        id: 100 + submitted.length,
        htmlUrl: `${pr.htmlUrl}#pullrequestreview-${100 + submitted.length}`,
        event: effectiveEvent,
        inlinePosted: payload.comments.length,
        inlineMovedToBody: 0,
      };
    },
    async addReaction(_owner, _repo, target, content): Promise<void> {
      counters.reactions.push({ kind: target.kind, id: target.id, content });
    },
  };
}

describe("bb plugin integration", () => {
  it("passes public SDK boundary scan with zero violations", async () => {
    const scan = await experimental_scanPublicSdkOnly(PACKAGE_ROOT, {
      allow: [/^vitest(?:\/config)?$/, /^better-sqlite3$/, /^react(?:\/.*)?$/],
    });
    expect(scan.violations).toEqual([]);
    expect(scan.privateDependencies).toEqual([]);
  });

  it("enforces fail-closed polling, skips unchanged PRs, runs isolated review, posts inline + summary, archives thread, and is idempotent", async () => {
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
          patch:
            "@@ -1,2 +1,3 @@\n export const margin = 60;\n-export const ttl = 0;\n+export const ttl = 540;\n+export const skew = 60;",
        },
      ],
      issueComments: [
        {
          id: "issue:501",
          numericId: 501,
          kind: "issue",
          author: "alice",
          authorType: "User",
          body: "@pr-samurai please review this fix",
          createdAt: "2026-01-01T11:00:00Z",
          updatedAt: "2026-01-01T11:00:00Z",
        },
      ],
      reviewComments: [],
      reviews: [],
      repoGuidance: [{ path: "AGENTS.md", content: "Always check clock skew." }],
    };

    const submitted: SubmitReviewPayload[] = [];
    const counters: MockClientCounters = { getCommentsCalls: 0, getContextCalls: 0, reactions: [] };
    const mockClient = makeMockGitHubClient(pr, submitted, { counters });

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
      pluginId: "pr-samurai",
      sdk: {
        hosts: {
          list: async () => [{ id: "host_local", name: "local", status: "connected" } as never],
        },
        projects: {
          list: async () => [
            { id: "proj_repo", name: "Repo", kind: "standard" } as never,
            { id: "proj_personal", name: "Personal", kind: "personal" } as never,
          ],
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

    const checkoutCleanupCalls: string[] = [];
    const checkoutPaths: string[] = [];
    const plugin = createPlugin({
      createClient: () => mockClient,
      prepareCheckout: async (opts) => {
        const worktreeDir = `/tmp/pr-samurai-test/${opts.runId}`;
        checkoutPaths.push(worktreeDir);
        return {
          worktreeDir,
          bareDir: "/tmp/pr-samurai-test/bare.git",
          headSha: opts.headSha,
          baseSha: opts.baseSha,
          cleanup: async () => {
            checkoutCleanupCalls.push(worktreeDir);
          },
        };
      },
    });
    await plugin(bb);

    // Configure repositories (leaving allowedAuthors empty to verify fail-closed!)
    const initialPanel = (await harness.behavior.callRpc("saveSettings", {
      authMode: "github-app",
      pollingEnabled: true,
      repositories: "acme",
      allowedAuthors: "",
    })) as { settings: { repositories: string }; pollingIssues: string[] };
    expect(initialPanel.settings.repositories).toBe("acme");
    expect(initialPanel.pollingIssues.join(" ")).toContain("allowedAuthors");

    // Connect GitHub App & configure model via the Settings UI RPC endpoints
    const savedApp = (await harness.behavior.callRpc("saveManualApp", {
      appId: "12345",
      privateKeyPath: "/tmp/dummy.pem",
    })) as { githubApp: { connected: boolean; appId: string } };
    expect(savedApp.githubApp.connected).toBe(true);
    expect(savedApp.githubApp.appId).toBe("12345");

    const savedModel = (await harness.behavior.callRpc("saveModelConfig", {
      providerId: "claude-code",
      model: "claude-sonnet-4-6",
      reasoningLevel: "high",
    })) as { modelConfig: { providerId: string | null; model: string | null } };
    expect(savedModel.modelConfig.providerId).toBe("claude-code");
    expect(savedModel.modelConfig.model).toBe("claude-sonnet-4-6");

    // Verify 1-click browser setup RPC prepares manifest with exact plugin HTTP callback URL
    // (omitting optional org/appName keys so strict JSON RPC validation always passes)
    const prepared = (await harness.behavior.callRpc("prepareAppSetup", {
      appName: "pr-samurai-demo",
      origin: "https://brainlab.getbb.app",
    })) as { actionUrl: string; manifestJson: string; redirectUrl: string };
    expect(prepared.actionUrl).toContain("https://github.com/settings/apps/new?state=");
    expect(prepared.redirectUrl).toBe(
      "https://brainlab.getbb.app/api/v1/plugins/pr-samurai/http/github-app/callback",
    );
    expect(JSON.parse(prepared.manifestJson).hook_attributes.active).toBe(false);

    // Also verify origin-only payload (no appName, no org) passes strict JSON RPC validation
    const minimalPrepared = (await harness.behavior.callRpc("prepareAppSetup", {
      origin: "https://brainlab.getbb.app",
    })) as { actionUrl: string; manifestJson: string };
    expect(minimalPrepared.actionUrl).toContain("https://github.com/settings/apps/new?state=");
    expect(JSON.parse(minimalPrepared.manifestJson).name).toBe("pr-samurai");

    // Reject forged/unknown CSRF state on /github-app/callback
    const badCb = await harness.behavior.fetchHttp("GET", "/github-app/callback?code=abc&state=forged");
    expect(badCb.status).toBe(400);

    // 1. Fail-closed check: empty allowedAuthors -> schedule skips, 0 spawns, 0 reviews posted.
    await harness.behavior.runSchedule("poll-prs");
    expect(harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
    expect(submitted).toHaveLength(0);

    // 2. Enable allowlist via CLI `config --set`; verify `poll --dry-run` does NOT mutate lastPollAt (F-06).
    const cfgSet = await harness.behavior.runCli(["config", "--set", "allowedAuthors=alice", "--json"]);
    expect(cfgSet.exitCode).toBe(0);
    expect(JSON.parse(cfgSet.stdout).settings.allowedAuthors).toBe("alice");
    const statusBeforeDry = JSON.parse((await harness.behavior.runCli(["status", "--json"])).stdout);
    const pollDry = await harness.behavior.runCli(["poll", "--dry-run", "--json"]);
    expect(pollDry.exitCode).toBe(0);
    expect(JSON.parse(pollDry.stdout).reviewsTriggered).toBe(1);
    expect(counters.getContextCalls).toBe(0); // F-07: dry-run never fetches heavy diffs
    const statusAfterDry = JSON.parse((await harness.behavior.runCli(["status", "--json"])).stdout);
    expect(statusAfterDry.lastPollAt).toBe(statusBeforeDry.lastPollAt);

    // 3. Run real poll via CLI.
    const pollRes = await harness.behavior.runCli(["poll", "--json"]);
    expect(pollRes.exitCode).toBe(0);
    expect(JSON.parse(pollRes.stdout).reviewsTriggered).toBe(1);
    expect(counters.getContextCalls).toBe(1);
    // Verify immediate 👀 acknowledgement reaction was placed on the triggering comment
    expect(counters.reactions).toEqual([{ kind: "issue-comment", id: 501, content: "eyes" }]);

    // Verify spawn parameters (hidden, parentNotifications: off, uses standard project for unmanaged local-checkout, provider/model/reasoningLevel)
    const spawnCalls = harness.inspection.sdk.callsTo("threads.spawn");
    expect(spawnCalls).toHaveLength(1);
    const spawnArg = spawnCalls[0]![0] as Record<string, unknown>;
    expect(spawnArg.projectId).toBe("proj_repo");
    expect(spawnArg.visibility).toBe("hidden");
    expect(spawnArg.parentNotifications).toBe("off");
    expect(spawnArg.providerId).toBe("claude-code");
    expect(spawnArg.model).toBe("claude-sonnet-4-6");
    expect(spawnArg.reasoningLevel).toBe("high");
    expect(spawnArg.environment).toEqual({
      type: "host",
      hostId: "host_local",
      workspace: { type: "unmanaged", path: checkoutPaths[0] },
    });
    expect(checkoutCleanupCalls).toEqual([checkoutPaths[0]]);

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

    // 4. Idempotency + unchanged-PR skip (F-07): second poll makes 0 comment/context fetches!
    const commentsBefore = counters.getCommentsCalls;
    const contextBefore = counters.getContextCalls;
    const pollRes2 = await harness.behavior.runCli(["poll", "--json"]);
    expect(pollRes2.exitCode).toBe(0);
    expect(JSON.parse(pollRes2.stdout).reviewsTriggered).toBe(0);
    expect(counters.getCommentsCalls).toBe(commentsBefore);
    expect(counters.getContextCalls).toBe(contextBefore);
    expect(harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);

    // 5. Status, test-auth, and dry-run review CLI commands work cleanly.
    const authRes = await harness.behavior.runCli(["test-auth", "--json"]);
    expect(authRes.exitCode).toBe(0);
    expect(JSON.parse(authRes.stdout).ok).toBe(true);

    const statusRes = await harness.behavior.runCli(["status", "--json"]);
    expect(statusRes.exitCode).toBe(0);
    const statusJson = JSON.parse(statusRes.stdout);
    expect(statusJson.failClosedSafe).toBe(true);
    expect(statusJson.personaPreset).toBe("shogun-samurai");
    expect(statusJson.recentRuns).toHaveLength(1);

    const dryRes = await harness.behavior.runCli([
      "review",
      "https://github.com/acme/app/pull/12",
      "--dry-run",
      "--context",
      "diff-only",
      "--json",
    ]);
    expect(dryRes.exitCode).toBe(0);
    const dryJson = JSON.parse(dryRes.stdout);
    expect(dryJson.dryRun).toBe(true);
    expect(dryJson.bodyPreview).toContain(headSha);
    expect(submitted).toHaveLength(1);
    expect(checkoutPaths).toHaveLength(1); // diff-only override skipped checkout
    expect(harness.inspection.sdk.callsTo("threads.archive")).toHaveLength(2);
    expect(harness.inspection.sdk.callsTo("threads.stop")).toHaveLength(2);

    await harness.lifecycle.dispose();
  });

  it("works in gh-cli polling mode when operator is both gh api user and allowedAuthors (F-01)", async () => {
    const headSha = "dddddddddddddddddddddddddddddddddddddddd";
    const pr: PullRequestContext = {
      owner: "alice",
      repo: "tool",
      number: 3,
      title: "Обновить обработчик",
      body: "Исправляет ретраи.",
      author: "alice",
      state: "open",
      draft: false,
      isPrivate: true,
      headSha,
      baseSha: "0000000000000000000000000000000000000000",
      baseRef: "main",
      headRef: "fix/retry",
      htmlUrl: "https://github.com/alice/tool/pull/3",
      files: [],
      issueComments: [
        {
          id: "issue:900",
          numericId: 900,
          kind: "issue",
          author: "alice",
          authorType: "User",
          body: "@alice",
          createdAt: "2026-01-01T11:00:00Z",
          updatedAt: "2026-01-01T11:00:00Z",
        },
      ],
      reviewComments: [],
      reviews: [],
      repoGuidance: [],
    };

    const submitted: SubmitReviewPayload[] = [];
    const mockClient = makeMockGitHubClient(pr, submitted, { mode: "gh-cli", botSlug: "alice" });

    let capturedPrompt = "";
    const { bb, harness } = createFakePluginHost({
      pluginId: "pr-samurai",
      sdk: {
        projects: { list: async () => [{ id: "proj_1", name: "Personal", kind: "personal" } as never] },
        threads: {
          spawn: async (args) => {
            capturedPrompt = String((args as { prompt?: string }).prompt ?? "");
            return makeThreadResponse({ id: "thr_gh_1" });
          },
          wait: async () => ({
            matched: true,
            target: { kind: "status", status: "idle" },
            threadId: "thr_gh_1",
            thread: makeThreadResponse({ id: "thr_gh_1", status: "idle" }),
          }),
          output: async () => ({
            output:
              "```json\n" +
              JSON.stringify({
                verdict: "can_merge",
                reply: "Готово!",
                summary: "Замечаний нет.",
                inlineComments: [],
                coverage: ["Проверен diff."],
                followUpQuestions: [],
              }) +
              "\n```",
          }),
          archive: async () => ({ archivedThreadIds: ["thr_gh_1"] } as never),
          stop: async () => ({ ok: true }),
        },
      },
    });

    const plugin = createPlugin({ createClient: () => mockClient });
    await plugin(bb);
    await harness.behavior.callRpc("saveSettings", {
      authMode: "gh-cli",
      repositories: "alice",
      allowedAuthors: "alice",
      reviewLanguage: "auto",
      reviewContextMode: "diff-only",
    });

    const pollRes = await harness.behavior.runCli(["poll", "--json"]);
    expect(pollRes.exitCode).toBe(0);
    expect(JSON.parse(pollRes.stdout).reviewsTriggered).toBe(1);
    expect(submitted).toHaveLength(1);
    expect(submitted[0]!.event).toBe("COMMENT");
    // F-02: bare "@alice" mention on a Russian PR falls back to Russian and addresses @alice!
    expect(capturedPrompt).toContain("natural Russian");
    expect(capturedPrompt).toContain("@alice");

    // F-02 hardening: --focus in Russian on an English PR switches review language to Russian
    const enPr: PullRequestContext = {
      ...pr,
      number: 4,
      title: "Update retry loop",
      body: "Fixes retry backoff.",
    };
    const enClient = makeMockGitHubClient(enPr, [], { mode: "gh-cli", botSlug: "alice" });
    const { bb: bb2, harness: harness2 } = createFakePluginHost({
      pluginId: "pr-samurai",
      sdk: {
        projects: { list: async () => [{ id: "proj_1", name: "Personal", kind: "personal" } as never] },
        threads: {
          spawn: async (args) => {
            capturedPrompt = String((args as { prompt?: string }).prompt ?? "");
            return makeThreadResponse({ id: "thr_gh_2" });
          },
          wait: async () => ({
            matched: true,
            target: { kind: "status", status: "idle" },
            threadId: "thr_gh_2",
            thread: makeThreadResponse({ id: "thr_gh_2", status: "idle" }),
          }),
          output: async () => ({
            output: "```json\n" + JSON.stringify({ verdict: "can_merge", reply: "Ок", summary: "", inlineComments: [], coverage: [], followUpQuestions: [] }) + "\n```",
          }),
          archive: async () => ({ archivedThreadIds: ["thr_gh_2"] } as never),
          stop: async () => ({ ok: true }),
        },
      },
    });
    await createPlugin({ createClient: () => enClient })(bb2);
    await harness2.behavior.callRpc("saveSettings", {
      authMode: "gh-cli",
      repositories: "alice",
      allowedAuthors: "alice",
      reviewLanguage: "auto",
      reviewContextMode: "diff-only",
    });
    const focusRes = await harness2.behavior.runCli([
      "review",
      "alice/tool#4",
      "--dry-run",
      "--focus",
      "проверь гонки и ретраи",
    ]);
    expect(focusRes.exitCode).toBe(0);
    expect(capturedPrompt).toContain("natural Russian");
    await harness2.lifecycle.dispose();

    await harness.lifecycle.dispose();
  });

  it("prevents concurrent double-claims, deduplicates reviewOnOpen per headSha (F-06), and handles immediate post-spawn failure (F-03)", async () => {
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
      pluginId: "pr-samurai",
      sdk: {
        hosts: {
          list: async () => [{ id: "host_local", name: "local", status: "connected" } as never],
        },
        projects: {
          list: async () => [{ id: "proj_1", name: "Default" } as never],
        },
        threads: {
          spawn: async () => {
            // F-03: emit thread.failed right as spawn returns (held by core until spawn resolves)
            const now = Date.now();
            void harness.behavior.emitThreadEvent("thread.failed", {
              thread: makeThreadResponse({ id: "thr_fail_fast", status: "error", createdAt: now }),
              error: "Immediate provider failure",
            });
            return makeThreadResponse({ id: "thr_fail_fast", createdAt: now });
          },
          wait: async ({ signal }) => {
            await new Promise<void>((_res, rej) => {
              signal?.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
            });
            throw new Error("unreachable");
          },
          output: async () => ({ output: null }),
          archive: async () => ({ archivedThreadIds: ["thr_fail_fast"] } as never),
          stop: async () => ({ ok: true }),
        },
      },
    });

    // Test ReviewStateStore atomic concurrency claim AND reviewOnOpen headSha dedup (F-06)
    const store = new ReviewStateStore(bb.storage.kv);
    const [c1, c2] = await Promise.all([
      store.tryClaimReview({
        owner: "acme",
        repo: "app",
        pullNumber: 99,
        dedupKey: `open:${headSha}`,
        headSha,
        commentIds: [],
        staleLockMs: 60_000,
      }),
      store.tryClaimReview({
        owner: "acme",
        repo: "app",
        pullNumber: 99,
        dedupKey: `open:${headSha}`,
        headSha,
        commentIds: [],
        staleLockMs: 60_000,
      }),
    ]);
    expect([c1.claimed, c2.claimed].sort()).toEqual([false, true]);

    await store.completeClaim({
      owner: "acme",
      repo: "app",
      pullNumber: 99,
      dedupKey: `open:${headSha}`,
      succeeded: true,
      headSha,
      commentIds: [],
      verdict: "can_merge",
    });

    // Second open-PR claim for the same headSha must be rejected after completion!
    const dupOpen = await store.tryClaimReview({
      owner: "acme",
      repo: "app",
      pullNumber: 99,
      dedupKey: `open:${headSha}`,
      headSha,
      commentIds: [],
      staleLockMs: 60_000,
    });
    expect(dupOpen).toEqual({ claimed: false, reason: "sha_already_reviewed" });

    // F-03: verify immediate failure right after spawn fails fast (no 300s wait) and still cleans up
    const plugin = createPlugin({ createClient: () => makeMockGitHubClient(pr, []) });
    await plugin(bb);
    await harness.behavior.callRpc("saveSettings", {
      authMode: "gh-cli",
      repositories: "acme",
      allowedAuthors: "alice",
      reviewContextMode: "diff-only",
    });

    const cliRes = await harness.behavior.runCli(["review", "acme/app#99"]);
    expect(cliRes.exitCode).toBe(1);
    expect(cliRes.stderr).toContain("Immediate provider failure");
    expect(harness.inspection.sdk.callsTo("threads.archive")).toHaveLength(1);
    expect(harness.inspection.sdk.callsTo("threads.stop")).toHaveLength(1);

    await harness.lifecycle.dispose();
  });

  it("refuses remote or disconnected BB hosts for local-checkout and spawns diff-only fallback inside Personal project", async () => {
    const headSha = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    const pr: PullRequestContext = {
      owner: "acme",
      repo: "app",
      number: 77,
      title: "Check host fallback",
      body: "",
      author: "alice",
      state: "open",
      draft: false,
      isPrivate: true,
      headSha,
      baseSha: "0000000000000000000000000000000000000000",
      baseRef: "main",
      headRef: "feat/host",
      htmlUrl: "https://github.com/acme/app/pull/77",
      files: [],
      issueComments: [],
      reviewComments: [],
      reviews: [],
      repoGuidance: [],
    };

    const runWithHosts = async (hosts: Array<{ id: string; name: string; status: string }>) => {
      let prepareCalled = false;
      const { bb, harness } = createFakePluginHost({
        pluginId: "pr-samurai",
        sdk: {
          hosts: { list: async () => hosts as never },
          projects: {
            list: async () => [
              { id: "proj_standard", name: "Repo", kind: "standard" } as never,
              { id: "proj_personal", name: "Personal", kind: "personal" } as never,
            ],
          },
          threads: {
            spawn: async () => makeThreadResponse({ id: "thr_fallback" }),
            wait: async () => ({
              matched: true,
              target: { kind: "status", status: "idle" },
              threadId: "thr_fallback",
              thread: makeThreadResponse({ id: "thr_fallback", status: "idle" }),
            }),
            output: async () => ({
              output: '<review verdict="can_merge">\n<reply>\n@alice Clean.\n</reply>\n</review>',
            }),
            archive: async () => ({ archivedThreadIds: ["thr_fallback"] } as never),
            stop: async () => ({ ok: true }),
          },
        },
      });
      await createPlugin({
        createClient: () => makeMockGitHubClient(pr, [], { mode: "gh-cli", botSlug: "alice" }),
        prepareCheckout: async () => {
          prepareCalled = true;
          throw new Error("should not run");
        },
      })(bb);
      await harness.behavior.callRpc("saveSettings", {
        authMode: "gh-cli",
        repositories: "acme",
        allowedAuthors: "alice",
        reviewContextMode: "local-checkout",
      });
      const res = await harness.behavior.runCli(["review", "acme/app#77", "--dry-run", "--json"]);
      const spawnArg = harness.inspection.sdk.callsTo("threads.spawn")[0]![0] as Record<string, unknown>;
      await harness.lifecycle.dispose();
      return { res, spawnArg, prepareCalled };
    };

    // Case 1: disconnected local + connected remote (different hostname) -> must NOT pick remote
    const multiHost = await runWithHosts([
      { id: "host_offline_local", name: "offline-workstation", status: "disconnected" },
      { id: "host_remote_srv", name: "remote-build-server-999", status: "connected" },
    ]);
    expect(multiHost.res.exitCode).toBe(0);
    expect(multiHost.prepareCalled).toBe(false);
    expect(multiHost.spawnArg.projectId).toBe("proj_personal");
    expect(multiHost.spawnArg.environment).toEqual({ type: "project-default" });
    expect(JSON.parse(multiHost.res.stdout).bodyPreview).toContain(
      "No connected local BB host available",
    );

    // Case 2: single host but disconnected -> must NOT pick disconnected host
    const allOffline = await runWithHosts([
      { id: "host_only_offline", name: "local", status: "disconnected" },
    ]);
    expect(allOffline.res.exitCode).toBe(0);
    expect(allOffline.prepareCalled).toBe(false);
    expect(allOffline.spawnArg.projectId).toBe("proj_personal");
    expect(allOffline.spawnArg.environment).toEqual({ type: "project-default" });
  });
});
