import type { PluginKvStorage } from "@get-bb/plugin-sdk";
import type {
  PluginMetaState,
  PollSummary,
  PrReviewState,
  ReviewRunRecord,
  ReviewVerdict,
} from "./types.ts";

const META_KEY = "meta:v1";
const PR_PREFIX = "pr:v1:";
const MAX_PROCESSED_COMMENT_IDS = 500;
const MAX_RECENT_RUNS = 30;
const STALE_LOCK_EXTRA_MS = 120_000;

export function prStateKey(owner: string, repo: string, pullNumber: number): string {
  return `${PR_PREFIX}${owner.toLowerCase()}/${repo.toLowerCase()}#${pullNumber}`;
}

export function emptyPrState(): PrReviewState {
  return {
    processedCommentIds: [],
    lastReviewedSha: null,
    lastReviewedAt: null,
    lastVerdict: null,
    lastSeenUpdatedAt: null,
    inFlightKey: null,
    inFlightStartedAt: null,
  };
}

export function emptyMetaState(): PluginMetaState {
  return {
    lastPollAt: null,
    lastPollSummary: null,
    recentRuns: [],
  };
}

/**
 * KV-backed state store with in-process serialization so parallel polls/CLI runs
 * never clobber idempotency records or duplicate a review for the same comment or headSha.
 */
export class ReviewStateStore {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly kv: PluginKvStorage) {}

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async getPrState(owner: string, repo: string, pullNumber: number): Promise<PrReviewState> {
    const raw = await this.kv.get<Partial<PrReviewState>>(prStateKey(owner, repo, pullNumber));
    if (!raw || typeof raw !== "object") return emptyPrState();
    return {
      processedCommentIds: Array.isArray(raw.processedCommentIds)
        ? raw.processedCommentIds.filter((id: unknown): id is string => typeof id === "string")
        : [],
      lastReviewedSha: typeof raw.lastReviewedSha === "string" ? raw.lastReviewedSha : null,
      lastReviewedAt: typeof raw.lastReviewedAt === "string" ? raw.lastReviewedAt : null,
      lastVerdict: (raw.lastVerdict as ReviewVerdict | null) ?? null,
      lastSeenUpdatedAt: typeof raw.lastSeenUpdatedAt === "string" ? raw.lastSeenUpdatedAt : null,
      inFlightKey: typeof raw.inFlightKey === "string" ? raw.inFlightKey : null,
      inFlightStartedAt: typeof raw.inFlightStartedAt === "string" ? raw.inFlightStartedAt : null,
    };
  }

  async markPrSeenUpdatedAt(
    owner: string,
    repo: string,
    pullNumber: number,
    updatedAt: string,
  ): Promise<void> {
    await this.serialize(async () => {
      const key = prStateKey(owner, repo, pullNumber);
      const state = await this.getPrState(owner, repo, pullNumber);
      if (state.lastSeenUpdatedAt === updatedAt) return;
      await this.kv.set(key, { ...state, lastSeenUpdatedAt: updatedAt });
    });
  }

  /**
   * Atomically claim an idempotent review run for a PR.
   * Returns `false` if:
   * - All triggering comment IDs were already processed;
   * - A PR-open review (`commentIds.length === 0`) already succeeded for `headSha`;
   * - Another review is actively in flight for this PR (within the stale-lock window).
   */
  async tryClaimReview(options: {
    owner: string;
    repo: string;
    pullNumber: number;
    dedupKey: string;
    headSha?: string;
    commentIds: readonly string[];
    staleLockMs: number;
    nowMs?: number;
  }): Promise<{ claimed: boolean; reason: string }> {
    return this.serialize(async () => {
      const key = prStateKey(options.owner, options.repo, options.pullNumber);
      const state = await this.getPrState(options.owner, options.repo, options.pullNumber);
      const nowMs = options.nowMs ?? Date.now();

      if (options.commentIds.length > 0) {
        const processed = new Set(state.processedCommentIds);
        const allAlreadyProcessed = options.commentIds.every((id) => processed.has(id));
        if (allAlreadyProcessed) {
          return { claimed: false, reason: "comments_already_processed" };
        }
      } else if (options.headSha && state.lastReviewedSha === options.headSha) {
        return { claimed: false, reason: "sha_already_reviewed" };
      }

      if (state.inFlightKey && state.inFlightStartedAt) {
        const startedMs = Date.parse(state.inFlightStartedAt);
        const maxAgeMs = Math.max(60_000, options.staleLockMs + STALE_LOCK_EXTRA_MS);
        if (Number.isFinite(startedMs) && nowMs - startedMs < maxAgeMs) {
          return { claimed: false, reason: "review_already_in_flight" };
        }
      }

      const updated: PrReviewState = {
        ...state,
        inFlightKey: options.dedupKey,
        inFlightStartedAt: new Date(nowMs).toISOString(),
      };
      await this.kv.set(key, updated);
      return { claimed: true, reason: "claimed" };
    });
  }

  /**
   * Mark a claimed review as finished: records processedCommentIds, headSha, and updatedAt
   * on success, and clears the in-flight lock unconditionally.
   */
  async completeClaim(options: {
    owner: string;
    repo: string;
    pullNumber: number;
    dedupKey: string;
    succeeded: boolean;
    headSha: string;
    commentIds: readonly string[];
    verdict: ReviewVerdict | null;
    updatedAt?: string;
    nowMs?: number;
  }): Promise<void> {
    await this.serialize(async () => {
      const key = prStateKey(options.owner, options.repo, options.pullNumber);
      const state = await this.getPrState(options.owner, options.repo, options.pullNumber);
      const nowIso = new Date(options.nowMs ?? Date.now()).toISOString();

      let processedIds = state.processedCommentIds;
      if (options.succeeded && options.commentIds.length > 0) {
        const set = new Set(processedIds);
        for (const id of options.commentIds) set.add(id);
        processedIds = Array.from(set).slice(-MAX_PROCESSED_COMMENT_IDS);
      }

      const next: PrReviewState = {
        processedCommentIds: processedIds,
        lastReviewedSha: options.succeeded ? options.headSha : state.lastReviewedSha,
        lastReviewedAt: options.succeeded ? nowIso : state.lastReviewedAt,
        lastVerdict: options.succeeded ? options.verdict : state.lastVerdict,
        lastSeenUpdatedAt:
          options.succeeded && options.updatedAt ? options.updatedAt : state.lastSeenUpdatedAt,
        inFlightKey: state.inFlightKey === options.dedupKey ? null : state.inFlightKey,
        inFlightStartedAt: state.inFlightKey === options.dedupKey ? null : state.inFlightStartedAt,
      };
      await this.kv.set(key, next);
    });
  }

  async getMeta(): Promise<PluginMetaState> {
    const raw = await this.kv.get<Partial<PluginMetaState>>(META_KEY);
    if (!raw || typeof raw !== "object") return emptyMetaState();
    return {
      lastPollAt: typeof raw.lastPollAt === "string" ? raw.lastPollAt : null,
      lastPollSummary: raw.lastPollSummary ?? null,
      recentRuns: Array.isArray(raw.recentRuns) ? raw.recentRuns : [],
    };
  }

  async recordPollSummary(summary: PollSummary): Promise<void> {
    await this.serialize(async () => {
      const meta = await this.getMeta();
      await this.kv.set(META_KEY, {
        ...meta,
        lastPollAt: summary.at,
        lastPollSummary: summary,
      } satisfies PluginMetaState);
    });
  }

  async upsertRunRecord(record: ReviewRunRecord): Promise<void> {
    await this.serialize(async () => {
      const meta = await this.getMeta();
      const filtered = meta.recentRuns.filter((r) => r.id !== record.id);
      filtered.unshift(record);
      await this.kv.set(META_KEY, {
        ...meta,
        recentRuns: filtered.slice(0, MAX_RECENT_RUNS),
      } satisfies PluginMetaState);
    });
  }
}
