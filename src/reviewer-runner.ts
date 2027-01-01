import { randomBytes } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
type ThreadSpawnArgs = Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0];
import { validateConfigForPolling, type ResolvedConfig } from "./config.ts";
import { buildDiffLineMap } from "./diff-hunks.ts";
import type { GitHubClient } from "./github-client.ts";
import { buildReviewPrompt } from "./prompt-builder.ts";
import { formatReviewForGitHub, parseReviewerOutput } from "./review-parser.ts";
import { loadReviewRules } from "./rules-loader.ts";
import type { ReviewStateStore } from "./state-store.ts";
import { collectPendingTrigger, resolveReviewLanguage } from "./trigger.ts";
import type {
  GitHubReviewEvent,
  PollSummary,
  PullRequestContext,
  ReviewRunRecord,
  ReviewVerdict,
} from "./types.ts";

export interface ThreadSettlementNotice {
  outcome: "completed" | "failed" | "archived" | "deleted" | "cancelled";
  lastAssistantText?: string | null;
  error?: string | null;
}

export interface ReviewExecutionOptions {
  owner: string;
  repo: string;
  pullNumber: number;
  config: ResolvedConfig;
  github: GitHubClient;
  dryRun?: boolean;
  isManualCli?: boolean;
  commentIds?: readonly string[];
  dedupKey?: string;
  triggerAuthor?: string;
  triggerText?: string;
  focusNote?: string;
  languageOverride?: "en" | "ru";
  prefetchedContext?: PullRequestContext;
  prefetchedBotSlug?: string;
  signal?: AbortSignal;
}

export interface ReviewExecutionResult {
  repo: string;
  prNumber: number;
  headSha: string;
  verdict: ReviewVerdict;
  event: GitHubReviewEvent;
  inlinePosted: number;
  inlineMovedToBody: number;
  reviewUrl: string;
  threadId: string;
  dryRun: boolean;
  bodyPreview?: string;
}

class ConcurrencyGate {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  get activeCount(): number {
    return this.active;
  }

  async acquire(limit: number, signal?: AbortSignal): Promise<() => void> {
    while (this.active >= limit) {
      if (signal?.aborted) {
        throw new Error("Review aborted while waiting for a concurrency slot.");
      }
      await new Promise<void>((resolveWait, rejectWait) => {
        const onSlot = () => {
          signal?.removeEventListener("abort", onAbort);
          resolveWait();
        };
        const onAbort = () => {
          const idx = this.waiters.indexOf(onSlot);
          if (idx !== -1) this.waiters.splice(idx, 1);
          rejectWait(new Error("Review aborted while waiting for a concurrency slot."));
        };
        this.waiters.push(onSlot);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }

    this.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      const next = this.waiters.shift();
      next?.();
    };
  }
}

export class ReviewRunner {
  private readonly concurrency = new ConcurrencyGate();
  private readonly settlementWaiters = new Map<string, (notice: ThreadSettlementNotice) => void>();

  constructor(
    private readonly bb: Pick<BbPluginApi, "sdk" | "log">,
    private readonly store: ReviewStateStore,
  ) {}

  get activeReviews(): number {
    return this.concurrency.activeCount;
  }

  /** Called by server.ts when `experimental_thread.settled` fires. */
  notifyThreadSettled(threadId: string, notice: ThreadSettlementNotice): void {
    const waiter = this.settlementWaiters.get(threadId);
    if (!waiter) return;
    this.settlementWaiters.delete(threadId);
    waiter(notice);
  }

  private async resolveProjectId(config: ResolvedConfig, signal?: AbortSignal): Promise<string> {
    if (config.projectId) return config.projectId;
    const projects = await this.bb.sdk.projects.list({ includePersonal: true, signal });
    const first = projects[0];
    if (!first) {
      throw new Error(
        "No BB project found for spawning reviewer threads. Set projectId in plugin settings or create a project in bb.",
      );
    }
    return first.id;
  }

  async reviewPullRequest(options: ReviewExecutionOptions): Promise<ReviewExecutionResult> {
    const { owner, repo, pullNumber, config, github } = options;
    const fullRepo = `${owner}/${repo}`;
    const dryRun = Boolean(options.dryRun);
    const commentIds = options.commentIds ?? [];
    const dedupKey = options.dedupKey ?? `manual:${Date.now()}:${randomBytes(4).toString("hex")}`;

    if (!dryRun && !options.isManualCli) {
      const claim = await this.store.tryClaimReview({
        owner,
        repo,
        pullNumber,
        dedupKey,
        commentIds,
        staleLockMs: config.reviewTimeoutSeconds * 1000,
      });
      if (!claim.claimed) {
        throw new Error(`Skipped ${fullRepo}#${pullNumber}: ${claim.reason}`);
      }
    }

    const releaseSlot = await this.concurrency.acquire(config.maxConcurrency, options.signal);
    const runId = `rev_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
    const startedAt = new Date().toISOString();
    let headSha = "";
    let threadId: string | null = null;
    let succeeded = false;
    let finalVerdict: ReviewVerdict | null = null;

    try {
      const [pr, botSlug] = await Promise.all([
        options.prefetchedContext
          ? Promise.resolve(options.prefetchedContext)
          : github.getPullRequestContext(owner, repo, pullNumber, options.signal),
        options.prefetchedBotSlug
          ? Promise.resolve(options.prefetchedBotSlug)
          : github.resolveBotSlug(options.signal),
      ]);
      headSha = pr.headSha;

      const triggerAuthor = options.triggerAuthor ?? pr.author;
      const triggerText = options.triggerText ?? `Review pull request #${pr.number}`;
      const language =
        options.languageOverride ??
        resolveReviewLanguage(config.reviewLanguage, triggerText, `${pr.title}\n${pr.body}`);

      await this.store.upsertRunRecord({
        id: runId,
        repo: fullRepo,
        prNumber: pullNumber,
        headSha,
        trigger: triggerAuthor,
        verdict: null,
        event: null,
        inlineCount: 0,
        status: "running",
        threadId: null,
        startedAt,
        finishedAt: null,
      });

      const rules = loadReviewRules({
        castframePath: config.castframePath,
        files: pr.files,
        repoGuidance: pr.repoGuidance,
      });

      const built = buildReviewPrompt({
        pr,
        config,
        language,
        rules,
        botSlug,
        triggerAuthor,
        triggerText,
        focusNote: options.focusNote,
      });

      const projectId = await this.resolveProjectId(config, options.signal);
      const spawnArgs: ThreadSpawnArgs = {
        projectId,
        environment: { type: "project-default" },
        prompt: built.prompt,
        title: `PR Review: ${fullRepo}#${pr.number} (${headSha.slice(0, 7)})`,
        visibility: "hidden",
        parentNotifications: "off",
        pluginMetadata: {
          kind: "pr-review",
          repo: fullRepo,
          prNumber: pr.number,
          headSha,
        },
        ...(config.providerId ? { providerId: config.providerId } : {}),
        ...(config.model ? { model: config.model } : {}),
        ...(config.reasoningLevel ? { reasoningLevel: config.reasoningLevel } : {}),
      };

      const worker = await this.bb.sdk.threads.spawn(spawnArgs);
      threadId = worker.id;

      await this.store.upsertRunRecord({
        id: runId,
        repo: fullRepo,
        prNumber: pullNumber,
        headSha,
        trigger: triggerAuthor,
        verdict: null,
        event: null,
        inlineCount: 0,
        status: "running",
        threadId,
        startedAt,
        finishedAt: null,
      });

      const rawOutput = await this.waitForThreadOutput(
        worker.id,
        config.reviewTimeoutSeconds * 1000,
        options.signal,
      );

      const parsed = parseReviewerOutput(rawOutput);
      const diffLineMap = buildDiffLineMap(pr.files);
      const formatted = formatReviewForGitHub({
        parsed,
        diffLineMap,
        headSha,
        authMode: github.mode,
        language,
        rulesUsed: rules.sourcesUsed,
        truncatedFiles: built.truncatedFiles,
        binaryOrPatchlessFiles: built.binaryOrPatchlessFiles,
      });

      finalVerdict = parsed.verdict;

      if (dryRun) {
        succeeded = true;
        await this.store.upsertRunRecord({
          id: runId,
          repo: fullRepo,
          prNumber: pullNumber,
          headSha,
          trigger: triggerAuthor,
          verdict: parsed.verdict,
          event: formatted.event,
          inlineCount: formatted.comments.length,
          status: "dry-run",
          threadId,
          startedAt,
          finishedAt: new Date().toISOString(),
        });
        return {
          repo: fullRepo,
          prNumber: pullNumber,
          headSha,
          verdict: parsed.verdict,
          event: formatted.event,
          inlinePosted: formatted.comments.length,
          inlineMovedToBody: formatted.relocatedInlineCount,
          reviewUrl: "",
          threadId,
          dryRun: true,
          bodyPreview: formatted.body,
        };
      }

      const submitted = await github.submitPullRequestReview(
        owner,
        repo,
        pullNumber,
        {
          commitId: headSha,
          event: formatted.event,
          body: formatted.body,
          comments: formatted.comments,
        },
        options.signal,
      );

      succeeded = true;
      await this.store.upsertRunRecord({
        id: runId,
        repo: fullRepo,
        prNumber: pullNumber,
        headSha,
        trigger: triggerAuthor,
        verdict: parsed.verdict,
        event: submitted.event,
        inlineCount: submitted.inlinePosted,
        status: "completed",
        threadId,
        startedAt,
        finishedAt: new Date().toISOString(),
      });

      return {
        repo: fullRepo,
        prNumber: pullNumber,
        headSha,
        verdict: parsed.verdict,
        event: submitted.event,
        inlinePosted: submitted.inlinePosted,
        inlineMovedToBody: formatted.relocatedInlineCount + submitted.inlineMovedToBody,
        reviewUrl: submitted.htmlUrl,
        threadId,
        dryRun: false,
      };
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      await this.store.upsertRunRecord({
        id: runId,
        repo: fullRepo,
        prNumber: pullNumber,
        headSha,
        trigger: options.triggerAuthor ?? "manual",
        verdict: finalVerdict,
        event: null,
        inlineCount: 0,
        status: "failed",
        threadId,
        startedAt,
        finishedAt: new Date().toISOString(),
        error: errorMsg.slice(0, 400),
      });
      throw err;
    } finally {
      if (threadId) {
        this.settlementWaiters.delete(threadId);
        if (config.autoArchiveThreads) {
          try {
            await this.bb.sdk.threads.archive({ threadId });
          } catch (e) {
            this.bb.log.warn(`Failed to archive review thread ${threadId}: ${String(e)}`);
          }
        }
        try {
          await this.bb.sdk.threads.stop({ threadId });
        } catch (e) {
          this.bb.log.warn(`Failed to stop review thread ${threadId}: ${String(e)}`);
        }
      }

      if (!dryRun && !options.isManualCli) {
        await this.store.completeClaim({
          owner,
          repo,
          pullNumber,
          dedupKey,
          succeeded,
          headSha,
          commentIds,
          verdict: finalVerdict,
        });
      }

      releaseSlot();
    }
  }

  private async waitForThreadOutput(
    threadId: string,
    timeoutMs: number,
    parentSignal?: AbortSignal,
  ): Promise<string> {
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    parentSignal?.addEventListener("abort", onParentAbort, { once: true });

    let settledNotice: ThreadSettlementNotice | null = null;
    const settlementPromise = new Promise<ThreadSettlementNotice>((resolveNotice) => {
      this.settlementWaiters.set(threadId, (notice) => {
        settledNotice = notice;
        controller.abort();
        resolveNotice(notice);
      });
    });

    try {
      const waitPromise = this.bb.sdk.threads
        .wait({
          threadId,
          status: "idle",
          timeoutMs,
          signal: controller.signal,
        })
        .then(() => ({ kind: "waited" as const }));

      const raced = await Promise.race([
        waitPromise,
        settlementPromise.then((notice) => ({ kind: "settled" as const, notice })),
      ]);

      if (raced.kind === "settled") {
        const notice = raced.notice;
        if (notice.outcome === "failed") {
          throw new Error(`Reviewer thread ${threadId} failed: ${notice.error ?? "unknown error"}`);
        }
        if (notice.outcome !== "completed") {
          throw new Error(`Reviewer thread ${threadId} ended unexpectedly (${notice.outcome}).`);
        }
        if (notice.lastAssistantText && notice.lastAssistantText.trim()) {
          return notice.lastAssistantText;
        }
      }

      const outputRes = await this.bb.sdk.threads.output({ threadId, signal: parentSignal });
      if (!outputRes.output || !outputRes.output.trim()) {
        throw new Error(`Reviewer thread ${threadId} finished without assistant output.`);
      }
      return outputRes.output;
    } catch (err) {
      if (settledNotice) {
        const n = settledNotice as ThreadSettlementNotice;
        if (n.outcome === "failed") {
          throw new Error(`Reviewer thread ${threadId} failed: ${n.error ?? "unknown error"}`);
        }
        if (n.outcome === "completed") {
          if (n.lastAssistantText && n.lastAssistantText.trim()) return n.lastAssistantText;
          const outputRes = await this.bb.sdk.threads.output({ threadId, signal: parentSignal });
          if (outputRes.output && outputRes.output.trim()) return outputRes.output;
        }
      }
      throw err;
    } finally {
      this.settlementWaiters.delete(threadId);
      parentSignal?.removeEventListener("abort", onParentAbort);
    }
  }

  /**
   * Poll all configured repositories for open PRs with pending allowed triggers.
   * Enforces fail-closed `allowedAuthors` policy before scanning any PR.
   */
  async pollOnce(options: {
    config: ResolvedConfig;
    github: GitHubClient;
    dryRun?: boolean;
    signal?: AbortSignal;
  }): Promise<PollSummary> {
    const { config, github, dryRun, signal } = options;
    const at = new Date().toISOString();
    const errors: string[] = [];

    const configIssues = validateConfigForPolling(config);
    if (configIssues.length > 0) {
      const summary: PollSummary = {
        at,
        reposScanned: 0,
        prsChecked: 0,
        reviewsTriggered: 0,
        skippedReason: configIssues.join("; "),
        errors,
      };
      await this.store.recordPollSummary(summary);
      return summary;
    }

    const botSlug = await github.resolveBotSlug(signal);
    const repos = await github.listReposForOwners(
      config.owners,
      config.includeRepos,
      config.ignoreRepos,
      signal,
    );

    let prsChecked = 0;
    let reviewsTriggered = 0;
    const reviewTasks: Promise<void>[] = [];

    for (const repo of repos) {
      if (signal?.aborted) break;
      let openPrs;
      try {
        openPrs = await github.listOpenPullRequests(repo.owner, repo.repo, signal);
      } catch (err) {
        errors.push(`${repo.fullName}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }

      for (const prSummary of openPrs) {
        if (signal?.aborted) break;
        prsChecked += 1;

        let prContext: PullRequestContext;
        try {
          prContext = await github.getPullRequestContext(
            repo.owner,
            repo.repo,
            prSummary.number,
            signal,
          );
        } catch (err) {
          errors.push(
            `${repo.fullName}#${prSummary.number}: ${err instanceof Error ? err.message : String(err)}`,
          );
          continue;
        }

        const prState = await this.store.getPrState(repo.owner, repo.repo, prSummary.number);
        const pending = collectPendingTrigger(prContext, prState, config, botSlug);
        if (!pending) continue;

        reviewsTriggered += 1;
        if (dryRun) {
          this.bb.log.info(
            `[dry-run] Would review ${repo.fullName}#${prSummary.number} (trigger=${pending.kind} by @${pending.triggerAuthor})`,
          );
          continue;
        }

        const task = this.reviewPullRequest({
          owner: repo.owner,
          repo: repo.repo,
          pullNumber: prSummary.number,
          config,
          github,
          dryRun: false,
          isManualCli: false,
          commentIds: pending.commentIds,
          dedupKey: pending.dedupKey,
          triggerAuthor: pending.triggerAuthor,
          triggerText: pending.triggerText,
          prefetchedContext: prContext,
          prefetchedBotSlug: botSlug,
          signal,
        })
          .then((res) => {
            this.bb.log.info(
              `Reviewed ${res.repo}#${res.prNumber} @ ${res.headSha.slice(0, 7)}: ${res.verdict} (${res.event}, ${res.inlinePosted} inline)`,
            );
          })
          .catch((err) => {
            const msg = `${repo.fullName}#${prSummary.number}: ${err instanceof Error ? err.message : String(err)}`;
            errors.push(msg);
            this.bb.log.warn(`PR review failed: ${msg}`);
          });
        reviewTasks.push(task);
      }
    }

    await Promise.all(reviewTasks);

    const summary: PollSummary = {
      at,
      reposScanned: repos.length,
      prsChecked,
      reviewsTriggered,
      errors,
    };
    await this.store.recordPollSummary(summary);
    return summary;
  }
}
