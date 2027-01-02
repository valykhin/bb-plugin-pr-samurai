import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
type ThreadSpawnArgs = Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0];
import { validateConfigForPolling, type ResolvedConfig } from "./config.ts";
import { findLastBotReviewedSha } from "./dialogue.ts";
import { buildDiffLineMap } from "./diff-hunks.ts";
import type { GitHubClient } from "./github-client.ts";
import { buildReviewPrompt } from "./prompt-builder.ts";
import {
  preparePrCheckout,
  sanitizeGitOutput,
  type PrepareCheckoutOptions,
  type PreparedPrCheckout,
} from "./repo-checkout.ts";
import { formatReviewForGitHub, parseReviewerOutput } from "./review-parser.ts";
import { loadReviewRulesAsync } from "./rules-loader.ts";
import type { ReviewStateStore } from "./state-store.ts";
import { canSkipUnchangedPr, collectPendingTrigger, resolveReviewLanguage } from "./trigger.ts";
import type {
  GitHubReactionTarget,
  GitHubReviewEvent,
  PollSummary,
  PullRequestContext,
  ReviewContextMode,
  ReviewTelemetry,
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
  /** True when the caller already atomically claimed the PR in ReviewStateStore. */
  preClaimed?: boolean;
  commentIds?: readonly string[];
  dedupKey?: string;
  expectedHeadSha?: string;
  prUpdatedAt?: string;
  triggerAuthor?: string;
  triggerText?: string;
  /** Raw human text used for `reviewLanguage: "auto"` (empty when synthetic). */
  languageSampleText?: string;
  focusNote?: string;
  languageOverride?: "en" | "ru";
  contextModeOverride?: ReviewContextMode;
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

export class ReviewSkippedError extends Error {
  constructor(
    public readonly reason: string,
    message: string,
  ) {
    super(message);
    this.name = "ReviewSkippedError";
  }
}

interface SettlementSlot {
  earlyNotice: ThreadSettlementNotice | null;
  waiter: ((notice: ThreadSettlementNotice) => void) | null;
}

const MAX_RECENT_UNMATCHED_SETTLEMENTS = 64;
const RECENT_SETTLEMENT_TTL_MS = 30_000;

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
  private readonly settlements = new Map<string, SettlementSlot>();
  private readonly recentUnmatchedSettlements = new Map<
    string,
    { notice: ThreadSettlementNotice; atMs: number }
  >();

  constructor(
    private readonly bb: Pick<BbPluginApi, "sdk" | "log">,
    private readonly store: ReviewStateStore,
    private readonly prepareCheckoutFn: (
      opts: PrepareCheckoutOptions,
    ) => Promise<PreparedPrCheckout> = preparePrCheckout,
  ) {}

  get activeReviews(): number {
    return this.concurrency.activeCount;
  }

  /** Called by server.ts when `experimental_thread.settled` fires. */
  notifyThreadSettled(threadId: string, notice: ThreadSettlementNotice): void {
    const slot = this.settlements.get(threadId);
    if (!slot) {
      const nowMs = Date.now();
      this.recentUnmatchedSettlements.set(threadId, { notice, atMs: nowMs });
      if (this.recentUnmatchedSettlements.size > MAX_RECENT_UNMATCHED_SETTLEMENTS) {
        const oldestKey = this.recentUnmatchedSettlements.keys().next().value;
        if (oldestKey !== undefined) this.recentUnmatchedSettlements.delete(oldestKey);
      }
      return;
    }
    if (slot.waiter) {
      const waiter = slot.waiter;
      slot.waiter = null;
      this.settlements.delete(threadId);
      waiter(notice);
    } else if (!slot.earlyNotice) {
      // Buffer early settlement that arrived between `threads.spawn` returning and `waitForThreadOutput`.
      slot.earlyNotice = notice;
    }
  }

  private async resolveLocalHostId(signal?: AbortSignal): Promise<string | null> {
    try {
      const hosts = await Promise.resolve().then(() =>
        this.bb.sdk.hosts?.list?.({ signal }),
      );
      if (!Array.isArray(hosts) || hosts.length === 0) return null;
      const connected = hosts.filter((h) => h.status === "connected");
      if (connected.length === 0) return null;
      const localName = hostname().trim().toLowerCase();
      const exact = connected.find((h) => h.name.trim().toLowerCase() === localName);
      if (exact) return exact.id;
      // Only fall back when this machine is the sole enrolled host and it is connected;
      // with multiple hosts, never guess a remote machine that cannot open a local worktree.
      return hosts.length === 1 && connected.length === 1 ? (connected[0]?.id ?? null) : null;
    } catch {
      return null;
    }
  }

  private async resolveProjectId(
    config: ResolvedConfig,
    options: { requireStandard?: boolean; fullRepo?: string; signal?: AbortSignal },
  ): Promise<{ projectId: string; isPersonal: boolean; personalProjectId: string | null }> {
    if (config.projectId) {
      return { projectId: config.projectId, isPersonal: false, personalProjectId: null };
    }
    const projects = await this.bb.sdk.projects.list({
      includePersonal: true,
      signal: options.signal,
    });
    const personal = projects.find((p) => (p as { kind?: string }).kind === "personal");
    const standards = projects.filter((p) => (p as { kind?: string }).kind !== "personal");

    if (options.requireStandard) {
      const repoNeedle = options.fullRepo?.toLowerCase();
      const matchingRepo = repoNeedle
        ? standards.find((p) => {
            const remote = ((p as { gitRemoteUrl?: string | null }).gitRemoteUrl ?? "").toLowerCase();
            return (
              remote.includes(`/${repoNeedle}.git`) ||
              remote.endsWith(`/${repoNeedle}`) ||
              remote.includes(`:${repoNeedle}.git`)
            );
          })
        : undefined;
      const chosen = matchingRepo ?? standards[0];
      if (chosen) {
        return {
          projectId: chosen.id,
          isPersonal: false,
          personalProjectId: personal?.id ?? null,
        };
      }
      if (personal) {
        return { projectId: personal.id, isPersonal: true, personalProjectId: personal.id };
      }
    }

    const chosen = personal ?? projects[0];
    if (!chosen) {
      throw new Error(
        "No BB project found for spawning reviewer threads. Set projectId in plugin settings or create a project in bb.",
      );
    }
    return {
      projectId: chosen.id,
      isPersonal: (chosen as { kind?: string }).kind === "personal",
      personalProjectId: personal?.id ?? null,
    };
  }

  async reviewPullRequest(options: ReviewExecutionOptions): Promise<ReviewExecutionResult> {
    const { owner, repo, pullNumber, config, github } = options;
    const fullRepo = `${owner}/${repo}`;
    const dryRun = Boolean(options.dryRun);
    const commentIds = options.commentIds ?? [];
    const dedupKey = options.dedupKey ?? `manual:${Date.now()}:${randomBytes(4).toString("hex")}`;
    const managesClaim = !dryRun && !options.isManualCli;

    if (managesClaim && !options.preClaimed) {
      const claim = await this.store.tryClaimReview({
        owner,
        repo,
        pullNumber,
        dedupKey,
        headSha: options.expectedHeadSha,
        commentIds,
        staleLockMs: config.reviewTimeoutSeconds * 1000,
      });
      if (!claim.claimed) {
        throw new ReviewSkippedError(
          claim.reason,
          `Skipped ${fullRepo}#${pullNumber}: ${claim.reason}`,
        );
      }
    }

    let releaseSlot: (() => void) | null = null;
    const runId = `rev_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
    const startedAt = new Date().toISOString();
    let headSha = options.expectedHeadSha ?? "";
    let threadId: string | null = null;
    let checkout: PreparedPrCheckout | null = null;
    let succeeded = false;
    let finalVerdict: ReviewVerdict | null = null;

    try {
      releaseSlot = await this.concurrency.acquire(config.maxConcurrency, options.signal);

      const [rawPr, botSlug, actorLogin, existingPrState] = await Promise.all([
        options.prefetchedContext
          ? Promise.resolve(options.prefetchedContext)
          : github.getPullRequestContext(owner, repo, pullNumber, options.signal),
        options.prefetchedBotSlug
          ? Promise.resolve(options.prefetchedBotSlug)
          : github.resolveBotSlug(options.signal),
        github.resolveActorLogin
          ? github.resolveActorLogin(options.signal)
          : Promise.resolve(undefined),
        this.store.getPrState(owner, repo, pullNumber),
      ]);

      // On follow-up rounds where new commits arrived since our last review, fetch the read-only
      // incremental comparison (`lastReviewedSha...headSha`) so new fixes are never truncated away.
      let pr = rawPr;
      const lastReviewedSha =
        findLastBotReviewedSha(pr, botSlug, { authMode: github.mode, actorLogin }) ??
        existingPrState.lastReviewedSha;
      if (pr.incrementalDiff === undefined && github.compareCommits) {
        if (lastReviewedSha && lastReviewedSha.toLowerCase() !== pr.headSha.toLowerCase()) {
          const comparison = await github
            .compareCommits(owner, repo, lastReviewedSha, pr.headSha, options.signal)
            .catch(() => null);
          if (comparison) {
            pr = { ...pr, incrementalDiff: comparison };
          }
        }
      }
      headSha = pr.headSha;

      const requestedContextMode: ReviewContextMode =
        options.contextModeOverride ?? config.reviewContextMode;
      let effectiveContextMode: ReviewContextMode = requestedContextMode;
      let checkoutFallbackReason: string | null = null;
      let checkoutHostId: string | null = null;

      const resolvedProject = await this.resolveProjectId(config, {
        requireStandard: requestedContextMode === "local-checkout",
        fullRepo,
        signal: options.signal,
      });

      if (requestedContextMode === "local-checkout") {
        if (resolvedProject.isPersonal) {
          effectiveContextMode = "diff-only";
          checkoutFallbackReason =
            "BB Personal project cannot mount unmanaged worktree directories (add any standard project in BB to enable local-checkout)";
          this.bb.log.warn(
            `Local checkout skipped for ${fullRepo}#${pullNumber}, falling back to diff-only: ${checkoutFallbackReason}`,
          );
        } else {
          checkoutHostId = await this.resolveLocalHostId(options.signal);
          if (!checkoutHostId) {
            effectiveContextMode = "diff-only";
            checkoutFallbackReason = "No connected local BB host available for unmanaged worktree";
            this.bb.log.warn(
              `Local checkout skipped for ${fullRepo}#${pullNumber}, falling back to diff-only: ${checkoutFallbackReason}`,
            );
          } else {
            try {
              const cloneToken = github.getGitCloneToken
                ? await github.getGitCloneToken(owner, repo, options.signal).catch(() => null)
                : null;
              checkout = await this.prepareCheckoutFn({
                owner,
                repo,
                pullNumber,
                headSha: pr.headSha,
                baseSha: pr.baseSha,
                baseRef: pr.baseRef,
                lastReviewedSha,
                runId,
                token: cloneToken,
                signal: options.signal,
              });
            } catch (err) {
              if (options.signal?.aborted) {
                throw err;
              }
              effectiveContextMode = "diff-only";
              checkoutFallbackReason = sanitizeGitOutput(
                err instanceof Error ? err.message : String(err),
              );
              this.bb.log.warn(
                `Local checkout failed for ${fullRepo}#${pullNumber}, falling back to diff-only: ${checkoutFallbackReason}`,
              );
            }
          }
        }
      }

      const triggerAuthor = options.triggerAuthor ?? pr.author;
      const triggerText = options.triggerText ?? `Review pull request #${pr.number}`;
      const languagePrimary = [options.languageSampleText ?? "", options.focusNote ?? ""]
        .filter((part) => part.trim().length > 0)
        .join("\n");
      const language =
        options.languageOverride ??
        resolveReviewLanguage(config.reviewLanguage, languagePrimary, `${pr.title}\n${pr.body}`);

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

      const rules = await loadReviewRulesAsync({
        castframePath: config.castframePath,
        files: pr.files,
        repoGuidance: pr.repoGuidance,
        signal: options.signal,
        onWarn: (msg) => this.bb.log.warn(msg),
      });

      const built = buildReviewPrompt({
        pr,
        config,
        language,
        rules,
        botSlug,
        authMode: github.mode,
        actorLogin,
        triggerAuthor,
        triggerText,
        focusNote: options.focusNote,
        contextMode: effectiveContextMode,
        checkoutFallbackReason,
      });

      const useUnmanagedWorktree = Boolean(checkout && checkoutHostId);
      const projectId = useUnmanagedWorktree
        ? resolvedProject.projectId
        : (resolvedProject.personalProjectId ?? resolvedProject.projectId);
      const environment: ThreadSpawnArgs["environment"] =
        useUnmanagedWorktree && checkout && checkoutHostId
          ? {
              type: "host",
              hostId: checkoutHostId,
              workspace: {
                type: "unmanaged",
                path: checkout.worktreeDir,
              },
            }
          : { type: "project-default" };
      const spawnArgs: ThreadSpawnArgs = {
        projectId,
        environment,
        prompt: built.prompt,
        title: `PR Review: ${fullRepo}#${pr.number} (${headSha.slice(0, 7)})`,
        visibility: "hidden",
        parentNotifications: "off",
        pluginMetadata: {
          kind: "pr-review",
          repo: fullRepo,
          prNumber: pr.number,
          headSha,
          contextMode: effectiveContextMode,
        },
        ...(config.providerId ? { providerId: config.providerId } : {}),
        ...(config.model ? { model: config.model } : {}),
        ...(config.reasoningLevel ? { reasoningLevel: config.reasoningLevel } : {}),
      };

      const reviewStartedMs = Date.now();
      const worker = await this.bb.sdk.threads.spawn(spawnArgs);
      threadId = worker.id;
      // Register settlement slot synchronously BEFORE the next `await` so fast failures
      // flushed by core right after `spawn` returns are never missed.
      const unmatched = this.recentUnmatchedSettlements.get(threadId);
      this.recentUnmatchedSettlements.delete(threadId);
      const earlyNotice =
        unmatched && Date.now() - unmatched.atMs <= RECENT_SETTLEMENT_TTL_MS
          ? unmatched.notice
          : null;
      this.settlements.set(threadId, { earlyNotice, waiter: null });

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
      const telemetry = await this.collectReviewTelemetry({
        threadId: worker.id,
        worker,
        config,
        durationMs: Math.max(1, Date.now() - reviewStartedMs),
        signal: options.signal,
      });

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
        filesPaginationTruncated: pr.filesPaginationTruncated,
        contextMode: effectiveContextMode,
        checkoutFallbackReason,
        telemetry,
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
        this.settlements.delete(threadId);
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
      if (checkout) {
        try {
          await checkout.cleanup();
        } catch (e) {
          this.bb.log.warn(`Failed to remove temporary PR checkout ${checkout.worktreeDir}: ${String(e)}`);
        }
      }

      if (managesClaim) {
        try {
          await this.store.completeClaim({
            owner,
            repo,
            pullNumber,
            dedupKey,
            succeeded,
            headSha,
            commentIds,
            verdict: finalVerdict,
            updatedAt: options.prUpdatedAt,
          });
        } catch (e) {
          this.bb.log.warn(`Failed to complete review claim for ${fullRepo}#${pullNumber}: ${String(e)}`);
        }
      }

      releaseSlot?.();
    }
  }

  private async resolveSettlementNotice(
    threadId: string,
    notice: ThreadSettlementNotice,
    parentSignal?: AbortSignal,
  ): Promise<string> {
    if (notice.outcome === "failed") {
      throw new Error(`Reviewer thread ${threadId} failed: ${notice.error ?? "unknown error"}`);
    }
    if (notice.outcome !== "completed") {
      throw new Error(`Reviewer thread ${threadId} ended unexpectedly (${notice.outcome}).`);
    }
    if (notice.lastAssistantText && notice.lastAssistantText.trim()) {
      return notice.lastAssistantText;
    }
    const outputRes = await this.bb.sdk.threads.output({ threadId, signal: parentSignal });
    if (!outputRes.output || !outputRes.output.trim()) {
      throw new Error(`Reviewer thread ${threadId} finished without assistant output.`);
    }
    return outputRes.output;
  }

  private async collectReviewTelemetry(options: {
    threadId: string;
    worker: { providerId?: string; model?: string; reasoningLevel?: string };
    config: ResolvedConfig;
    durationMs: number;
    signal?: AbortSignal;
  }): Promise<ReviewTelemetry> {
    let harness: string | null = options.worker.providerId ?? options.config.providerId ?? null;
    let model: string | null = options.worker.model ?? options.config.model ?? null;
    let reasoningLevel: string | null =
      options.worker.reasoningLevel ?? options.config.reasoningLevel ?? null;
    let contextTokens: number | null = null;

    const [infoRes, execRes, headRes] = await Promise.allSettled([
      Promise.resolve().then(() =>
        typeof this.bb.sdk.threads.get === "function"
          ? this.bb.sdk.threads.get({ threadId: options.threadId, signal: options.signal })
          : null,
      ),
      Promise.resolve().then(() =>
        typeof this.bb.sdk.threads.defaultExecutionOptions === "function"
          ? this.bb.sdk.threads.defaultExecutionOptions({
              threadId: options.threadId,
              signal: options.signal,
            })
          : null,
      ),
      Promise.resolve().then(() =>
        typeof this.bb.sdk.threads.experimental_headState === "function"
          ? this.bb.sdk.threads.experimental_headState({
              threadId: options.threadId,
              signal: options.signal,
            })
          : null,
      ),
    ]);

    if (infoRes.status === "fulfilled" && infoRes.value) {
      const info = infoRes.value as {
        providerId?: string | null;
        model?: string | null;
        reasoningLevel?: string | null;
        execution?: {
          providerId?: string | null;
          model?: string | null;
          reasoningLevel?: string | null;
        } | null;
      };
      harness = info.providerId ?? info.execution?.providerId ?? harness;
      model = info.model ?? info.execution?.model ?? model;
      reasoningLevel = info.reasoningLevel ?? info.execution?.reasoningLevel ?? reasoningLevel;
    }

    if (execRes.status === "fulfilled" && execRes.value) {
      if (execRes.value.model) model = execRes.value.model;
      if (execRes.value.reasoningLevel) reasoningLevel = execRes.value.reasoningLevel;
    }

    if (headRes.status === "fulfilled" && headRes.value?.contextWindowUsage) {
      const usage = headRes.value.contextWindowUsage;
      if (
        typeof usage.usedTokens === "number" &&
        Number.isFinite(usage.usedTokens) &&
        usage.usedTokens > 0
      ) {
        contextTokens = usage.usedTokens;
      }
      if (usage.snapshot?.model) {
        model = usage.snapshot.model;
      }
    }

    return {
      durationMs: options.durationMs,
      harness,
      model,
      reasoningLevel,
      contextTokens,
    };
  }

  private async waitForThreadOutput(
    threadId: string,
    timeoutMs: number,
    parentSignal?: AbortSignal,
  ): Promise<string> {
    const slot = this.settlements.get(threadId) ?? { earlyNotice: null, waiter: null };
    this.settlements.set(threadId, slot);

    if (slot.earlyNotice) {
      const early = slot.earlyNotice;
      this.settlements.delete(threadId);
      return this.resolveSettlementNotice(threadId, early, parentSignal);
    }

    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    if (parentSignal?.aborted) {
      controller.abort();
    } else {
      parentSignal?.addEventListener("abort", onParentAbort, { once: true });
    }

    let settledNotice: ThreadSettlementNotice | null = null;
    const settlementPromise = new Promise<ThreadSettlementNotice>((resolveNotice) => {
      slot.waiter = (notice) => {
        settledNotice = notice;
        controller.abort();
        resolveNotice(notice);
      };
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
        return this.resolveSettlementNotice(threadId, raced.notice, parentSignal);
      }

      const outputRes = await this.bb.sdk.threads.output({ threadId, signal: parentSignal });
      if (!outputRes.output || !outputRes.output.trim()) {
        throw new Error(`Reviewer thread ${threadId} finished without assistant output.`);
      }
      return outputRes.output;
    } catch (err) {
      if (settledNotice) {
        return this.resolveSettlementNotice(threadId, settledNotice, parentSignal);
      }
      throw err;
    } finally {
      this.settlements.delete(threadId);
      parentSignal?.removeEventListener("abort", onParentAbort);
    }
  }

  /**
   * Poll all configured repositories for open PRs with pending allowed triggers.
   *
   * Efficiency & safety invariants:
   * - Enforces fail-closed `allowedAuthors` policy before scanning any PR.
   * - Skips unchanged open PRs (`lastSeenUpdatedAt === prSummary.updatedAt`) with zero extra requests.
   * - Fetches only lightweight comments for changed PRs; fetches full diff/guidance ONLY when a trigger matches.
   * - Never mutates persisted poll metadata during `--dry-run`.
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
      if (!dryRun) {
        await this.store.recordPollSummary(summary);
      }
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

        const prState = await this.store.getPrState(repo.owner, repo.repo, prSummary.number);
        if (
          canSkipUnchangedPr(prSummary, prState, {
            reviewOnOpen: config.reviewOnOpen,
            allowedAuthors: config.allowedAuthors,
            botSlug,
            authMode: github.mode,
          })
        ) {
          continue;
        }

        let commentsSnapshot;
        try {
          commentsSnapshot = await github.getPullRequestComments(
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

        const pending = collectPendingTrigger(
          {
            author: prSummary.author,
            draft: prSummary.draft,
            headSha: prSummary.headSha,
            issueComments: commentsSnapshot.issueComments,
            reviewComments: commentsSnapshot.reviewComments,
          },
          prState,
          config,
          botSlug,
          github.mode,
        );

        if (!pending) {
          if (!dryRun) {
            await this.store.markPrSeenUpdatedAt(
              repo.owner,
              repo.repo,
              prSummary.number,
              prSummary.updatedAt,
            );
          }
          continue;
        }

        if (dryRun) {
          if (prState.inFlightKey && prState.inFlightStartedAt) {
            const ageMs = Date.now() - Date.parse(prState.inFlightStartedAt);
            if (Number.isFinite(ageMs) && ageMs < config.reviewTimeoutSeconds * 1000 + 120_000) {
              continue;
            }
          }
          reviewsTriggered += 1;
          this.bb.log.info(
            `[dry-run] Would review ${repo.fullName}#${prSummary.number} (trigger=${pending.kind} by @${pending.triggerAuthor})`,
          );
          continue;
        }

        const claim = await this.store.tryClaimReview({
          owner: repo.owner,
          repo: repo.repo,
          pullNumber: prSummary.number,
          dedupKey: pending.dedupKey,
          headSha: prSummary.headSha,
          commentIds: pending.commentIds,
          staleLockMs: config.reviewTimeoutSeconds * 1000,
        });
        if (!claim.claimed) {
          // Concurrent poll or duplicate trigger already claimed — clean skip, never an error.
          continue;
        }

        // Immediately acknowledge the triggering comment (or PR on reviewOnOpen) with 👀
        // so the author knows PR Samurai picked it up while the isolated review runs.
        await this.acknowledgeTriggerWithEyes(
          github,
          repo.owner,
          repo.repo,
          prSummary.number,
          pending.commentIds,
          pending.kind,
          signal,
        );

        reviewsTriggered += 1;
        const task = this.reviewPullRequest({
          owner: repo.owner,
          repo: repo.repo,
          pullNumber: prSummary.number,
          config,
          github,
          dryRun: false,
          isManualCli: false,
          preClaimed: true,
          commentIds: pending.commentIds,
          dedupKey: pending.dedupKey,
          expectedHeadSha: prSummary.headSha,
          prUpdatedAt: prSummary.updatedAt,
          triggerAuthor: pending.triggerAuthor,
          triggerText: pending.triggerText,
          languageSampleText: pending.languageSampleText,
          prefetchedBotSlug: botSlug,
          signal,
        })
          .then((res) => {
            this.bb.log.info(
              `Reviewed ${res.repo}#${res.prNumber} @ ${res.headSha.slice(0, 7)}: ${res.verdict} (${res.event}, ${res.inlinePosted} inline)`,
            );
          })
          .catch((err) => {
            if (err instanceof ReviewSkippedError) return;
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
    if (!dryRun) {
      await this.store.recordPollSummary(summary);
    }
    return summary;
  }

  private async acknowledgeTriggerWithEyes(
    github: GitHubClient,
    owner: string,
    repo: string,
    pullNumber: number,
    commentIds: readonly string[],
    triggerKind: "comments" | "pr-open",
    signal?: AbortSignal,
  ): Promise<void> {
    if (!github.addReaction) return;
    const targets: GitHubReactionTarget[] = [];
    for (const rawId of commentIds) {
      const m = /^(issue|review):(\d+)$/.exec(rawId);
      if (!m) continue;
      const numericId = Number.parseInt(m[2]!, 10);
      if (!Number.isSafeInteger(numericId) || numericId <= 0) continue;
      targets.push({
        kind: m[1] === "issue" ? "issue-comment" : "review-comment",
        id: numericId,
      });
    }
    if (targets.length === 0 && triggerKind === "pr-open") {
      targets.push({ kind: "issue", id: pullNumber });
    }
    if (targets.length === 0) return;

    await Promise.allSettled(
      targets.map(async (target) => {
        try {
          await github.addReaction!(owner, repo, target, "eyes", signal);
        } catch (err) {
          this.bb.log.warn(
            `Best-effort 👀 reaction failed on ${owner}/${repo}#${pullNumber} (${target.kind}:${target.id}): ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }),
    );
  }
}
