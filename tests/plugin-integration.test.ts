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

  it("detaches in-flight sync CLI review from caller disconnect/timeout so the review still finishes and posts to GitHub", async () => {
    const headSha = "1212121212121212121212121212121212121212";
    const pr: PullRequestContext = {
      owner: "acme",
      repo: "app",
      number: 115,
      title: "Long review survives caller timeout",
      body: "",
      author: "alice",
      state: "open",
      draft: false,
      isPrivate: true,
      headSha,
      baseSha: "0000000000000000000000000000000000000000",
      baseRef: "main",
      headRef: "feat/detach",
      htmlUrl: "https://github.com/acme/app/pull/115",
      files: [],
      issueComments: [],
      reviewComments: [],
      reviews: [],
      repoGuidance: [],
    };

    const submitted: SubmitReviewPayload[] = [];
    let releaseWait!: () => void;
    const waitGate = new Promise<void>((res) => {
      releaseWait = res;
    });
    let waitStarted!: () => void;
    const waitStartedPromise = new Promise<void>((res) => {
      waitStarted = res;
    });
    let workerStopped!: () => void;
    const workerStoppedPromise = new Promise<void>((res) => {
      workerStopped = res;
    });
    let workerSignalAborted = false;

    const { bb, harness } = createFakePluginHost({
      pluginId: "pr-samurai",
      sdk: {
        projects: { list: async () => [{ id: "proj_p", name: "Personal", kind: "personal" } as never] },
        threads: {
          spawn: async () => makeThreadResponse({ id: "thr_detach_1" }),
          wait: async ({ signal }) => {
            signal?.addEventListener("abort", () => {
              workerSignalAborted = true;
            });
            waitStarted();
            await waitGate;
            return {
              matched: true,
              target: { kind: "status", status: "idle" },
              threadId: "thr_detach_1",
              thread: makeThreadResponse({ id: "thr_detach_1", status: "idle" }),
            };
          },
          output: async () => ({
            output: '<review verdict="can_merge">\n<reply>\n@alice Clean.\n</reply>\n<coverage>\n- Checked diff.\n</coverage>\n</review>',
          }),
          archive: async () => ({ archivedThreadIds: ["thr_detach_1"] } as never),
          stop: async () => {
            workerStopped();
            return { ok: true };
          },
        },
      },
    });

    await createPlugin({
      createClient: () => makeMockGitHubClient(pr, submitted, { mode: "github-app", botSlug: "pr-samurai" }),
    })(bb);
    await harness.behavior.callRpc("saveManualApp", {
      appId: "12345",
      privateKeyPath: "/tmp/dummy.pem",
    });
    await harness.behavior.callRpc("saveSettings", {
      authMode: "github-app",
      repositories: "acme",
      allowedAuthors: "alice",
      reviewContextMode: "diff-only",
    });

    const callerController = new AbortController();
    const cliPromise = harness.behavior.runCli(["review", "acme/app#115", "--json"], {
      signal: callerController.signal,
    });

    await waitStartedPromise;
    // Simulate external caller timeout (e.g. run_bb timeout=60s)
    callerController.abort();

    const cliRes = await cliPromise;
    expect(cliRes.exitCode).not.toBe(0);
    expect(cliRes.stderr).toContain("continues on the bb server");
    // Server-side worker must NOT have been aborted by the CLI caller disconnect!
    expect(workerSignalAborted).toBe(false);

    // Let the background worker finish and await its `finally` stop hook deterministically.
    releaseWait();
    await workerStoppedPromise;

    expect(submitted).toHaveLength(1);
    expect(submitted[0]!.event).toBe("APPROVE");
    expect(submitted[0]!.commitId).toBe(headSha);
    expect(harness.inspection.sdk.callsTo("threads.archive")).toHaveLength(1);
    expect(harness.inspection.sdk.callsTo("threads.stop")).toHaveLength(1);

    const statusJson = JSON.parse((await harness.behavior.runCli(["status", "--json"])).stdout);
    expect(statusJson.recentRuns[0].status).toBe("completed");
    expect(statusJson.recentRuns[0].verdict).toBe("can_merge");

    await harness.lifecycle.dispose();
  });

  it("supports --async fire-and-forget review with idempotent in-flight reuse, poll overlap guard, and FIFO concurrency queueing", async () => {
    const makePr = (num: number, shaChar: string): PullRequestContext => ({
      owner: "acme",
      repo: "app",
      number: num,
      title: `PR #${num}`,
      body: "",
      author: "alice",
      state: "open",
      draft: false,
      isPrivate: true,
      headSha: shaChar.repeat(40),
      baseSha: "0000000000000000000000000000000000000000",
      baseRef: "main",
      headRef: `feat/pr-${num}`,
      htmlUrl: `https://github.com/acme/app/pull/${num}`,
      files: [],
      issueComments: [
        {
          id: `issue:${900 + num}`,
          numericId: 900 + num,
          kind: "issue",
          author: "alice",
          authorType: "User",
          body: "@pr-samurai check this",
          createdAt: "2026-01-01T11:00:00Z",
          updatedAt: "2026-01-01T11:00:00Z",
        },
      ],
      reviewComments: [],
      reviews: [],
      repoGuidance: [],
    });

    const prs = new Map<number, PullRequestContext>([
      [1, makePr(1, "1")],
      [2, makePr(2, "2")],
      [3, makePr(3, "3")],
    ]);

    const submitted: Array<{ pr: number; event: string }> = [];
    const waitReleases = new Map<string, () => void>();
    const waitEntered = new Map<string, () => void>();
    const waitEnteredPromises = new Map<string, Promise<void>>();
    const stoppedResolvers = new Map<string, () => void>();
    const stoppedPromises = new Map<string, Promise<void>>();
    for (const id of ["thr_async_1", "thr_async_2", "thr_async_3"]) {
      waitEnteredPromises.set(id, new Promise<void>((res) => waitEntered.set(id, res)));
      stoppedPromises.set(id, new Promise<void>((res) => stoppedResolvers.set(id, res)));
    }
    const spawnedIds: string[] = [];
    let spawnSeq = 0;

    const multiClient: GitHubClient = {
      mode: "github-app",
      async testAuth() {
        return { mode: "github-app", ok: true, login: "pr-samurai[bot]", botSlug: "pr-samurai", detail: "ok" };
      },
      async resolveBotSlug() {
        return "pr-samurai";
      },
      async listReposForOwners() {
        return [{ owner: "acme", repo: "app", fullName: "acme/app", isPrivate: true, defaultBranch: "main" }];
      },
      async listOpenPullRequests() {
        const p1 = prs.get(1)!;
        return [
          {
            owner: p1.owner,
            repo: p1.repo,
            number: p1.number,
            title: p1.title,
            author: p1.author,
            headSha: p1.headSha,
            baseRef: p1.baseRef,
            headRef: p1.headRef,
            htmlUrl: p1.htmlUrl,
            draft: false,
            isPrivate: true,
            updatedAt: "2026-01-01T12:00:00Z",
          },
        ];
      },
      async getPullRequestComments(_o, _r, num) {
        const p = prs.get(num)!;
        return { issueComments: p.issueComments, reviewComments: p.reviewComments };
      },
      async getPullRequestContext(_o, _r, num) {
        return prs.get(num)!;
      },
      async submitPullRequestReview(_o, _r, num, payload) {
        submitted.push({ pr: num, event: payload.event });
        return {
          id: 200 + num,
          htmlUrl: `https://github.com/acme/app/pull/${num}#review-${200 + num}`,
          event: payload.event,
          inlinePosted: payload.comments.length,
          inlineMovedToBody: 0,
        };
      },
    };

    const { bb, harness } = createFakePluginHost({
      pluginId: "pr-samurai",
      sdk: {
        projects: { list: async () => [{ id: "proj_p", name: "Personal", kind: "personal" } as never] },
        threads: {
          spawn: async () => {
            spawnSeq += 1;
            const id = `thr_async_${spawnSeq}`;
            spawnedIds.push(id);
            return makeThreadResponse({ id });
          },
          wait: async ({ threadId }) => {
            await new Promise<void>((res) => {
              waitReleases.set(threadId, res);
              waitEntered.get(threadId)?.();
            });
            return {
              matched: true,
              target: { kind: "status", status: "idle" },
              threadId,
              thread: makeThreadResponse({ id: threadId, status: "idle" }),
            };
          },
          output: async () => ({
            output: '<review verdict="can_merge">\n<reply>\n@alice Clean.\n</reply>\n<coverage>\n- Checked diff.\n</coverage>\n</review>',
          }),
          archive: async ({ threadId }) => ({ archivedThreadIds: [threadId] } as never),
          stop: async ({ threadId }) => {
            stoppedResolvers.get(threadId)?.();
            return { ok: true };
          },
        },
      },
    });

    await createPlugin({ createClient: () => multiClient })(bb);
    await harness.behavior.callRpc("saveManualApp", {
      appId: "12345",
      privateKeyPath: "/tmp/dummy.pem",
    });
    await harness.behavior.callRpc("saveSettings", {
      authMode: "github-app",
      repositories: "acme",
      allowedAuthors: "alice",
      reviewContextMode: "diff-only",
    });

    // 0. Reject mutually exclusive --async --dry-run upfront
    const badCombo = await harness.behavior.runCli(["review", "acme/app#1", "--async", "--dry-run"]);
    expect(badCombo.exitCode).not.toBe(0);
    expect(badCombo.stderr).toContain("Cannot combine --async with --dry-run");

    // 1. Start PR #1 asynchronously (human-readable text mode)
    const r1Text = await harness.behavior.runCli(["review", "acme/app#1", "--async"]);
    expect(r1Text.exitCode).toBe(0);
    expect(r1Text.stdout).toContain("Review started (async):");
    expect(r1Text.stdout).toContain("acme/app#1 @");

    await waitEnteredPromises.get("thr_async_1")!;

    // 2. Second --async call for the SAME PR #1 attaches idempotently (both JSON and text output)
    const r1Dup = await harness.behavior.runCli(["review", "acme/app#1", "--async", "--json"]);
    expect(r1Dup.exitCode).toBe(0);
    const j1 = JSON.parse(r1Dup.stdout);
    expect(j1.reviewId).toMatch(/^rev_/);
    expect(j1.reused).toBe(true);
    expect(j1.threadId).toBe("thr_async_1");
    expect(j1.pr).toBe("acme/app#1");
    expect(j1.headSha).toBe("1".repeat(40));

    const r1DupText = await harness.behavior.runCli(["review", "acme/app#1", "--async"]);
    expect(r1DupText.exitCode).toBe(0);
    expect(r1DupText.stdout).toContain(`Attached to in-flight review: ${j1.reviewId}`);
    expect(r1DupText.stdout).toContain("Reviewer thread: thr_async_1");

    // 3. Poll while PR #1 is actively running must skip PR #1 (zero duplicate reviews)
    const pollOverlap = await harness.behavior.runCli(["poll", "--json"]);
    expect(pollOverlap.exitCode).toBe(0);
    expect(JSON.parse(pollOverlap.stdout).reviewsTriggered).toBe(0);

    // 4. Start PR #2 (fills 2nd concurrency slot -> running) and PR #3 (exceeds maxConcurrency=2 -> queued!)
    const r2 = await harness.behavior.runCli(["review", "acme/app#2", "--async", "--json"]);
    const j2 = JSON.parse(r2.stdout);
    expect(j2.status).toBe("running");

    const r3 = await harness.behavior.runCli(["review", "acme/app#3", "--async", "--json"]);
    const j3 = JSON.parse(r3.stdout);
    expect(r3.exitCode).toBe(0);
    expect(j3.status).toBe("queued");
    expect(j3.threadId).toBeNull();
    expect(j3.pr).toBe("acme/app#3");
    expect(j3.headSha).toBe("3".repeat(40));
    expect(j3.reused).toBe(false);

    await waitEnteredPromises.get("thr_async_2")!;
    expect(spawnedIds).toEqual(["thr_async_1", "thr_async_2"]);

    // Release PR #1 -> PR #3 automatically dequeues via FIFO handoff and spawns thr_async_3
    waitReleases.get("thr_async_1")!();
    await waitEnteredPromises.get("thr_async_3")!;
    expect(spawnedIds).toEqual(["thr_async_1", "thr_async_2", "thr_async_3"]);

    waitReleases.get("thr_async_2")!();
    waitReleases.get("thr_async_3")!();
    await Promise.all([
      stoppedPromises.get("thr_async_1")!,
      stoppedPromises.get("thr_async_2")!,
      stoppedPromises.get("thr_async_3")!,
    ]);
    // Yield one microtask so `finally` completes cleanly after `threads.stop`.
    await Promise.resolve();

    expect(submitted.map((s) => s.pr).sort()).toEqual([1, 2, 3]);
    const statusRes = await harness.behavior.runCli(["status"]);
    expect(statusRes.exitCode).toBe(0);
    expect(statusRes.stdout).toContain(j1.reviewId);
    expect(statusRes.stdout).toContain(j3.reviewId);

    await harness.lifecycle.dispose();
  });

  it("handles pre-aborted caller signal, --async preflight failure cleanup, and plugin dispose during running+queued runs", async () => {
    let contextCalls = 0;
    let failFirstContext = true;
    const prs = new Map<number, PullRequestContext>([
      [
        10,
        {
          owner: "acme",
          repo: "app",
          number: 10,
          title: "PR 10",
          body: "",
          author: "alice",
          state: "open",
          draft: false,
          isPrivate: true,
          headSha: "a".repeat(40),
          baseSha: "0".repeat(40),
          baseRef: "main",
          headRef: "feat/10",
          htmlUrl: "https://github.com/acme/app/pull/10",
          files: [],
          issueComments: [],
          reviewComments: [],
          reviews: [],
          repoGuidance: [],
        },
      ],
      [
        11,
        {
          owner: "acme",
          repo: "app",
          number: 11,
          title: "PR 11",
          body: "",
          author: "alice",
          state: "open",
          draft: false,
          isPrivate: true,
          headSha: "b".repeat(40),
          baseSha: "0".repeat(40),
          baseRef: "main",
          headRef: "feat/11",
          htmlUrl: "https://github.com/acme/app/pull/11",
          files: [],
          issueComments: [],
          reviewComments: [],
          reviews: [],
          repoGuidance: [],
        },
      ],
      [
        12,
        {
          owner: "acme",
          repo: "app",
          number: 12,
          title: "PR 12",
          body: "",
          author: "alice",
          state: "open",
          draft: false,
          isPrivate: true,
          headSha: "c".repeat(40),
          baseSha: "0".repeat(40),
          baseRef: "main",
          headRef: "feat/12",
          htmlUrl: "https://github.com/acme/app/pull/12",
          files: [],
          issueComments: [],
          reviewComments: [],
          reviews: [],
          repoGuidance: [],
        },
      ],
    ]);

    let spawnSeq = 0;
    const waitStartedResolvers = new Map<string, () => void>();
    const waitStartedPromises = new Map<string, Promise<void>>();
    const stoppedResolvers = new Map<string, () => void>();
    const stoppedPromises = new Map<string, Promise<void>>();
    for (const id of ["thr_disp_1", "thr_disp_2"]) {
      waitStartedPromises.set(id, new Promise<void>((res) => waitStartedResolvers.set(id, res)));
      stoppedPromises.set(id, new Promise<void>((res) => stoppedResolvers.set(id, res)));
    }

    const client: GitHubClient = {
      mode: "gh-cli",
      async testAuth() {
        return { mode: "gh-cli", ok: true, login: "alice", botSlug: "alice", detail: "ok" };
      },
      async resolveBotSlug() {
        return "alice";
      },
      async listReposForOwners() {
        return [];
      },
      async listOpenPullRequests() {
        return [];
      },
      async getPullRequestComments() {
        return { issueComments: [], reviewComments: [] };
      },
      async getPullRequestContext(_o, _r, num) {
        contextCalls += 1;
        if (num === 10 && failFirstContext) {
          failFirstContext = false;
          throw new Error("GitHub HTTP 404: Pull Request not found");
        }
        return prs.get(num)!;
      },
      async submitPullRequestReview(_o, _r, num, payload) {
        return {
          id: num,
          htmlUrl: `https://github.com/acme/app/pull/${num}#r`,
          event: payload.event,
          inlinePosted: 0,
          inlineMovedToBody: 0,
        };
      },
    };

    const { bb, harness } = createFakePluginHost({
      pluginId: "pr-samurai",
      sdk: {
        projects: { list: async () => [{ id: "proj_p", name: "Personal", kind: "personal" } as never] },
        threads: {
          spawn: async () => {
            spawnSeq += 1;
            return makeThreadResponse({ id: `thr_disp_${spawnSeq}` });
          },
          wait: async ({ threadId, signal }) => {
            waitStartedResolvers.get(threadId)?.();
            await new Promise<void>((_res, rej) => {
              if (signal?.aborted) {
                rej(new Error("aborted"));
                return;
              }
              signal?.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
            });
            throw new Error("unreachable");
          },
          output: async () => ({ output: null }),
          archive: async ({ threadId }) => ({ archivedThreadIds: [threadId] } as never),
          stop: async ({ threadId }) => {
            stoppedResolvers.get(threadId)?.();
            return { ok: true };
          },
        },
      },
    });

    await createPlugin({ createClient: () => client })(bb);
    await harness.behavior.callRpc("saveSettings", {
      authMode: "gh-cli",
      repositories: "acme",
      allowedAuthors: "alice",
      reviewContextMode: "diff-only",
    });

    // 1. Pre-aborted caller signal makes 0 GitHub/spawn calls
    const abortedCtrl = new AbortController();
    abortedCtrl.abort();
    const preAborted = await harness.behavior.runCli(["review", "acme/app#10", "--async"], {
      signal: abortedCtrl.signal,
    });
    expect(preAborted.exitCode).not.toBe(0);
    expect(contextCalls).toBe(0);

    // 2. Preflight getPullRequestContext error fails --async cleanly and clears activeRuns for retry
    const failedAsync = await harness.behavior.runCli(["review", "acme/app#10", "--async"]);
    expect(failedAsync.exitCode).not.toBe(0);
    expect(failedAsync.stderr).toContain("404");

    // 3. Retry succeeds, fills both slots (#10, #11) and queues #12, then plugin dispose aborts all cleanly
    const s1 = await harness.behavior.runCli(["review", "acme/app#10", "--async", "--json"]);
    expect(s1.exitCode).toBe(0);
    expect(JSON.parse(s1.stdout).status).toBe("running");

    const s2 = await harness.behavior.runCli(["review", "acme/app#11", "--async", "--json"]);
    expect(s2.exitCode).toBe(0);
    expect(JSON.parse(s2.stdout).status).toBe("running");

    const s3 = await harness.behavior.runCli(["review", "acme/app#12", "--async", "--json"]);
    expect(s3.exitCode).toBe(0);
    expect(JSON.parse(s3.stdout).status).toBe("queued");

    await Promise.all([
      waitStartedPromises.get("thr_disp_1")!,
      waitStartedPromises.get("thr_disp_2")!,
    ]);

    // Plugin reload/dispose must drain & cancel both running threads and the queued run cleanly
    // with 0 unhandled rejections, persisting all 3 as failed before the replacement instance starts.
    const reloaded = await harness.lifecycle.reload(createPlugin({ createClient: () => client }));
    await Promise.all([
      stoppedPromises.get("thr_disp_1")!,
      stoppedPromises.get("thr_disp_2")!,
    ]);
    const statusAfter = JSON.parse(
      (await reloaded.harness.behavior.runCli(["status", "--json"])).stdout,
    );
    expect(statusAfter.activeReviews).toBe(0);
    const statuses = new Map<number, string>(
      statusAfter.recentRuns.map((r: { prNumber: number; status: string }) => [r.prNumber, r.status]),
    );
    expect(statuses.get(10)).toBe("failed");
    expect(statuses.get(11)).toBe("failed");
    expect(statuses.get(12)).toBe("failed");
    expect(harness.inspection.sdk.callsTo("threads.stop")).toHaveLength(2);
    await reloaded.harness.lifecycle.dispose();
  });

  it("cancels --dry-run on caller abort, keeps poll-triggered shared reviews alive on poll disconnect, prevents FIFO barging during KV writes, and drains in-progress finally cleanup on reload", async () => {
    const makePr = (num: number, shaChar: string): PullRequestContext => ({
      owner: "acme",
      repo: "app",
      number: num,
      title: `PR #${num}`,
      body: "",
      author: "alice",
      state: "open",
      draft: false,
      isPrivate: true,
      headSha: shaChar.repeat(40),
      baseSha: "0".repeat(40),
      baseRef: "main",
      headRef: `feat/p${num}`,
      htmlUrl: `https://github.com/acme/app/pull/${num}`,
      files: [],
      issueComments: [
        {
          id: `issue:${700 + num}`,
          numericId: 700 + num,
          kind: "issue",
          author: "alice",
          authorType: "User",
          body: "@pr-samurai please check",
          createdAt: "2026-01-01T11:00:00Z",
          updatedAt: "2026-01-01T11:00:00Z",
        },
      ],
      reviewComments: [],
      reviews: [],
      repoGuidance: [],
    });

    // 1. Aborting a --dry-run CLI call cancels the worker thread (does not burn tokens detached)
    {
      const pr = makePr(20, "2");
      let workerAborted = false;
      let waitEntered!: () => void;
      const waitEnteredP = new Promise<void>((r) => {
        waitEntered = r;
      });
      const { bb, harness } = createFakePluginHost({
        pluginId: "pr-samurai",
        sdk: {
          projects: { list: async () => [{ id: "proj_p", name: "Personal", kind: "personal" } as never] },
          threads: {
            spawn: async () => makeThreadResponse({ id: "thr_dry_cancel" }),
            wait: async ({ signal }) => {
              waitEntered();
              await new Promise<void>((_res, rej) => {
                signal?.addEventListener(
                  "abort",
                  () => {
                    workerAborted = true;
                    rej(new Error("aborted"));
                  },
                  { once: true },
                );
              });
              throw new Error("unreachable");
            },
            output: async () => ({ output: null }),
            archive: async () => ({ archivedThreadIds: ["thr_dry_cancel"] } as never),
            stop: async () => ({ ok: true }),
          },
        },
      });
      await createPlugin({ createClient: () => makeMockGitHubClient(pr, [], { mode: "gh-cli", botSlug: "alice" }) })(bb);
      await harness.behavior.callRpc("saveSettings", {
        authMode: "gh-cli",
        repositories: "acme",
        allowedAuthors: "alice",
        reviewContextMode: "diff-only",
      });
      const callerCtrl = new AbortController();
      const cliP = harness.behavior.runCli(["review", "acme/app#20", "--dry-run"], {
        signal: callerCtrl.signal,
      });
      await waitEnteredP;
      callerCtrl.abort();
      const res = await cliP;
      expect(res.exitCode).not.toBe(0);
      expect(workerAborted).toBe(true);
      await harness.lifecycle.dispose();
    }

    // 2. Disconnecting `bb pr-samurai poll` does NOT abort a shared review that `--async` attached to
    {
      const pr = makePr(21, "3");
      const submitted: SubmitReviewPayload[] = [];
      let releaseWait!: () => void;
      const waitGate = new Promise<void>((r) => {
        releaseWait = r;
      });
      let waitEntered!: () => void;
      const waitEnteredP = new Promise<void>((r) => {
        waitEntered = r;
      });
      let stopped!: () => void;
      const stoppedP = new Promise<void>((r) => {
        stopped = r;
      });
      let workerAborted = false;

      const { bb, harness } = createFakePluginHost({
        pluginId: "pr-samurai",
        sdk: {
          projects: { list: async () => [{ id: "proj_p", name: "Personal", kind: "personal" } as never] },
          threads: {
            spawn: async () => makeThreadResponse({ id: "thr_poll_shared" }),
            wait: async ({ signal }) => {
              signal?.addEventListener("abort", () => {
                workerAborted = true;
              });
              waitEntered();
              await waitGate;
              return {
                matched: true,
                target: { kind: "status", status: "idle" },
                threadId: "thr_poll_shared",
                thread: makeThreadResponse({ id: "thr_poll_shared", status: "idle" }),
              };
            },
            output: async () => ({
              output: '<review verdict="can_merge">\n<reply>\n@alice Clean.\n</reply>\n<coverage>\n- Checked diff.\n</coverage>\n</review>',
            }),
            archive: async () => ({ archivedThreadIds: ["thr_poll_shared"] } as never),
            stop: async () => {
              stopped();
              return { ok: true };
            },
          },
        },
      });
      await createPlugin({
        createClient: () => makeMockGitHubClient(pr, submitted, { mode: "github-app", botSlug: "pr-samurai" }),
      })(bb);
      await harness.behavior.callRpc("saveManualApp", { appId: "12345", privateKeyPath: "/tmp/dummy.pem" });
      await harness.behavior.callRpc("saveSettings", {
        authMode: "github-app",
        repositories: "acme",
        allowedAuthors: "alice",
        reviewContextMode: "diff-only",
      });

      const pollCtrl = new AbortController();
      const pollP = harness.behavior.runCli(["poll", "--json"], { signal: pollCtrl.signal });
      await waitEnteredP;

      // Attach --async to the poll-triggered review, then disconnect poll CLI
      const attached = JSON.parse(
        (await harness.behavior.runCli(["review", "acme/app#21", "--async", "--json"])).stdout,
      );
      expect(attached.reused).toBe(true);
      expect(attached.threadId).toBe("thr_poll_shared");

      pollCtrl.abort();
      const pollRes = await pollP;
      expect(pollRes.exitCode).not.toBe(0);
      expect(workerAborted).toBe(false);

      releaseWait();
      await stoppedP;
      expect(submitted).toHaveLength(1);
      expect(submitted[0]!.event).toBe("APPROVE");
      await harness.lifecycle.dispose();
    }

    // 3. drainActiveReviews waits for in-progress `finally` cleanup (checkout.cleanup + threads.stop)
    //    even AFTER `activeRuns` has already been cleared.
    {
      const pr = makePr(22, "4");
      let releaseCleanup!: () => void;
      const cleanupGate = new Promise<void>((r) => {
        releaseCleanup = r;
      });
      let cleanupEntered!: () => void;
      const cleanupEnteredP = new Promise<void>((r) => {
        cleanupEntered = r;
      });
      let cleanupFinished = false;

      const { bb, harness } = createFakePluginHost({
        pluginId: "pr-samurai",
        sdk: {
          hosts: { list: async () => [{ id: "host_1", name: "local", status: "connected" } as never] },
          projects: {
            list: async () => [
              { id: "proj_std", name: "Repo", kind: "standard" } as never,
              { id: "proj_p", name: "Personal", kind: "personal" } as never,
            ],
          },
          threads: {
            spawn: async () => makeThreadResponse({ id: "thr_drain_fin" }),
            wait: async () => ({
              matched: true,
              target: { kind: "status", status: "idle" },
              threadId: "thr_drain_fin",
              thread: makeThreadResponse({ id: "thr_drain_fin", status: "idle" }),
            }),
            output: async () => ({
              output: '<review verdict="can_merge">\n<reply>\n@alice OK.\n</reply>\n<coverage>\n- Checked.\n</coverage>\n</review>',
            }),
            archive: async () => ({ archivedThreadIds: ["thr_drain_fin"] } as never),
            stop: async () => ({ ok: true }),
          },
        },
      });
      await createPlugin({
        createClient: () => makeMockGitHubClient(pr, [], { mode: "gh-cli", botSlug: "alice" }),
        prepareCheckout: async (opts) => ({
          worktreeDir: `/tmp/wt/${opts.runId}`,
          bareDir: "/tmp/bare.git",
          headSha: opts.headSha,
          baseSha: opts.baseSha,
          cleanup: async () => {
            cleanupEntered();
            await cleanupGate;
            cleanupFinished = true;
          },
        }),
      })(bb);
      await harness.behavior.callRpc("saveSettings", {
        authMode: "gh-cli",
        repositories: "acme",
        allowedAuthors: "alice",
        reviewContextMode: "local-checkout",
      });

      const started = await harness.behavior.runCli(["review", "acme/app#22", "--async", "--json"]);
      expect(started.exitCode).toBe(0);

      // Wait until the review has exited `activeRuns` and entered `checkout.cleanup()` inside `finally`
      await cleanupEnteredP;
      let disposeResolved = false;
      const disposeP = harness.lifecycle.dispose().then(() => {
        disposeResolved = true;
      });
      await new Promise((r) => setTimeout(r, 20));
      // `onDispose` MUST still be waiting for `checkout.cleanup()` to complete!
      expect(disposeResolved).toBe(false);
      releaseCleanup();
      await disposeP;
      expect(cleanupFinished).toBe(true);
    }

    // 4. FIFO reservation prevents a later PR from barging ahead during queued `upsertRunRecord`
    {
      const prMap = new Map<number, PullRequestContext>([
        [31, makePr(31, "5")],
        [32, makePr(32, "6")],
        [33, makePr(33, "7")],
        [34, makePr(34, "8")],
      ]);
      const waitReleases = new Map<string, () => void>();
      const waitEntered = new Map<string, () => void>();
      const waitEnteredP = new Map<string, Promise<void>>();
      const spawnOrder: number[] = [];
      let spawnSeq = 0;

      const fifoClient: GitHubClient = {
        mode: "gh-cli",
        async testAuth() {
          return { mode: "gh-cli", ok: true, login: "alice", botSlug: "alice", detail: "ok" };
        },
        async resolveBotSlug() {
          return "alice";
        },
        async listReposForOwners() {
          return [];
        },
        async listOpenPullRequests() {
          return [];
        },
        async getPullRequestComments() {
          return { issueComments: [], reviewComments: [] };
        },
        async getPullRequestContext(_o, _r, num) {
          return prMap.get(num)!;
        },
        async submitPullRequestReview(_o, _r, num, payload) {
          return { id: num, htmlUrl: `https://github.com/acme/app/pull/${num}#r`, event: payload.event, inlinePosted: 0, inlineMovedToBody: 0 };
        },
      };

      const { bb, harness } = createFakePluginHost({
        pluginId: "pr-samurai",
        sdk: {
          projects: { list: async () => [{ id: "proj_p", name: "Personal", kind: "personal" } as never] },
          threads: {
            spawn: async (args) => {
              spawnSeq += 1;
              const id = `thr_fifo_${spawnSeq}`;
              const meta = (args as { pluginMetadata?: { prNumber?: number } }).pluginMetadata;
              if (meta?.prNumber) spawnOrder.push(meta.prNumber);
              waitEnteredP.set(id, new Promise<void>((r) => waitEntered.set(id, r)));
              return makeThreadResponse({ id });
            },
            wait: async ({ threadId }) => {
              await new Promise<void>((r) => {
                waitReleases.set(threadId, r);
                waitEntered.get(threadId)?.();
              });
              return {
                matched: true,
                target: { kind: "status", status: "idle" },
                threadId,
                thread: makeThreadResponse({ id: threadId, status: "idle" }),
              };
            },
            output: async () => ({
              output: '<review verdict="can_merge">\n<reply>\n@alice OK.\n</reply>\n<coverage>\n- Checked.\n</coverage>\n</review>',
            }),
            archive: async ({ threadId }) => ({ archivedThreadIds: [threadId] } as never),
            stop: async () => ({ ok: true }),
          },
        },
      });
      await createPlugin({ createClient: () => fifoClient })(bb);
      await harness.behavior.callRpc("saveSettings", {
        authMode: "gh-cli",
        repositories: "acme",
        allowedAuthors: "alice",
        reviewContextMode: "diff-only",
      });

      // Fill both slots (#31, #32)
      await harness.behavior.runCli(["review", "acme/app#31", "--async", "--json"]);
      await harness.behavior.runCli(["review", "acme/app#32", "--async", "--json"]);
      for (let i = 0; i < 40 && waitReleases.size < 2; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }

      // Queue #33 first, then release #31 and immediately submit #34 — #33 MUST run before #34!
      const q33P = harness.behavior.runCli(["review", "acme/app#33", "--async", "--json"]);
      await q33P;
      waitReleases.get("thr_fifo_1")!();
      const q34P = harness.behavior.runCli(["review", "acme/app#34", "--async", "--json"]);
      await q34P;

      for (let i = 0; i < 40 && spawnOrder.length < 3; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(spawnOrder.slice(0, 3)).toEqual([31, 32, 33]);

      waitReleases.get("thr_fifo_2")!();
      waitReleases.get("thr_fifo_3")?.();
      for (let i = 0; i < 40 && spawnOrder.length < 4; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(spawnOrder).toEqual([31, 32, 33, 34]);
      waitReleases.get("thr_fifo_4")?.();
      await harness.lifecycle.dispose();
    }
  });
});
