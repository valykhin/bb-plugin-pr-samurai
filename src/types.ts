export type AuthMode = "github-app" | "gh-cli";
export type ReviewContextMode = "local-checkout" | "diff-only";
export type ReviewLanguageSetting = "auto" | "en" | "ru";
export type ResolvedReviewLanguage = "en" | "ru";
export type PersonaPreset = "shogun-samurai" | "calm-sensei" | "neutral-engineer" | "custom";
export type ReviewVerdict = "can_merge" | "needs_changes" | "blocked" | "comment_only";
export type GitHubReviewEvent = "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
export type DiffSide = "LEFT" | "RIGHT";
export type FindingSeverity = "blocking" | "limited" | "cosmetic" | "question";
export type GitHubReactionContent =
  | "+1"
  | "-1"
  | "laugh"
  | "confused"
  | "heart"
  | "hooray"
  | "rocket"
  | "eyes";

export interface GitHubReactionTarget {
  kind: "issue-comment" | "review-comment" | "issue";
  id: number;
}

export interface RepoRef {
  owner: string;
  repo: string;
  fullName: string;
  isPrivate: boolean;
  defaultBranch: string;
}

export interface PullRequestSummary {
  owner: string;
  repo: string;
  number: number;
  title: string;
  author: string;
  headSha: string;
  baseRef: string;
  headRef: string;
  htmlUrl: string;
  draft: boolean;
  isPrivate: boolean;
  updatedAt: string;
}

export interface PullRequestFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
  previousFilename?: string;
}

export interface PullRequestComment {
  /** Unique prefixed ID ("issue:<id>" or "review:<id>") so issue & review comment IDs never collide. */
  id: string;
  numericId: number;
  kind: "issue" | "review";
  author: string;
  authorType: string;
  body: string;
  createdAt: string;
  updatedAt: string;
  htmlUrl?: string;
  path?: string;
  line?: number | null;
  inReplyToId?: number;
}

export interface PullRequestReviewEntry {
  id: number;
  author: string;
  authorType: string;
  state: string;
  body: string;
  commitId: string;
  submittedAt: string;
}

export interface RepoGuidanceFile {
  path: string;
  content: string;
}

export interface PullRequestCommitSummary {
  sha: string;
  message: string;
  author: string;
  date: string;
}

export interface CommitComparisonResult {
  baseSha: string;
  headSha: string;
  status: "ahead" | "behind" | "diverged" | "identical" | string;
  commits: PullRequestCommitSummary[];
  files: PullRequestFile[];
}

export interface PullRequestContext {
  owner: string;
  repo: string;
  number: number;
  title: string;
  body: string;
  author: string;
  state: string;
  draft: boolean;
  isPrivate: boolean;
  headSha: string;
  baseSha: string;
  baseRef: string;
  headRef: string;
  htmlUrl: string;
  files: PullRequestFile[];
  filesPaginationTruncated?: boolean;
  issueComments: PullRequestComment[];
  reviewComments: PullRequestComment[];
  reviews: PullRequestReviewEntry[];
  repoGuidance: RepoGuidanceFile[];
  /** Latest commits on the PR (newest last, capped). */
  commits?: PullRequestCommitSummary[];
  /** Incremental diff since the bot's previous reviewed SHA on follow-up rounds. */
  incrementalDiff?: CommitComparisonResult | null;
}

export interface PullRequestCommentsSnapshot {
  issueComments: PullRequestComment[];
  reviewComments: PullRequestComment[];
}

export interface DiffLineEntry {
  hunkIndex: number;
}

export interface FileDiffLineMap {
  path: string;
  rightLines: Map<number, DiffLineEntry>;
  leftLines: Map<number, DiffLineEntry>;
}

export type DiffLineMap = Map<string, FileDiffLineMap>;

export interface InlineCommentCandidate {
  path: string;
  line: number;
  side: DiffSide;
  startLine?: number;
  severity: FindingSeverity;
  body: string;
}

export interface GitHubInlineComment {
  path: string;
  line: number;
  side: DiffSide;
  start_line?: number;
  start_side?: DiffSide;
  body: string;
}

export interface FallbackInlineComment {
  path: string;
  line: number;
  side: DiffSide;
  severity: FindingSeverity;
  body: string;
  reason: string;
}

export type AxisState =
  | "ok"
  | "findings"
  | "recommendations"
  | "findings + recommendations"
  | "not applicable"
  | "not checked";

export interface FiveAxisEntry {
  axis: string;
  state: AxisState;
  takeaway: string;
}

export interface EarlierCommentStatus {
  item: string;
  state: "resolved" | "still open" | "answered";
  note?: string;
}

export interface GeneralFinding {
  severity: FindingSeverity;
  area: string;
  body: string;
}

export interface ParsedReviewOutput {
  verdict: ReviewVerdict;
  reply: string;
  summary: string;
  fiveAxisSummary: FiveAxisEntry[];
  generalFindings: GeneralFinding[];
  inlineComments: InlineCommentCandidate[];
  missingTests: string[];
  recommendations: string[];
  earlierComments: EarlierCommentStatus[];
  coverage: string[];
  followUpQuestions: string[];
  rawFallback: boolean;
}

export interface SubmitReviewPayload {
  commitId: string;
  event: GitHubReviewEvent;
  body: string;
  comments: GitHubInlineComment[];
}

export interface SubmitReviewResult {
  id: number;
  htmlUrl: string;
  event: GitHubReviewEvent;
  inlinePosted: number;
  inlineMovedToBody: number;
}

export interface AuthTestResult {
  mode: AuthMode;
  ok: boolean;
  login: string | null;
  botSlug: string | null;
  installations?: Array<{ id: number; account: string; targetType: string }>;
  detail: string;
}

export interface PrReviewState {
  processedCommentIds: string[];
  lastReviewedSha: string | null;
  lastReviewedAt: string | null;
  lastVerdict: ReviewVerdict | null;
  lastSeenUpdatedAt: string | null;
  inFlightKey: string | null;
  inFlightStartedAt: string | null;
}

export interface ReviewTelemetry {
  durationMs: number;
  harness?: string | null;
  model?: string | null;
  reasoningLevel?: string | null;
  contextTokens?: number | null;
}

export interface ReviewRunRecord {
  id: string;
  repo: string;
  prNumber: number;
  headSha: string;
  trigger: string;
  verdict: ReviewVerdict | null;
  event: GitHubReviewEvent | null;
  inlineCount: number;
  status: "queued" | "running" | "completed" | "failed" | "dry-run";
  threadId: string | null;
  startedAt: string;
  finishedAt: string | null;
  error?: string;
}

export interface PollSummary {
  at: string;
  reposScanned: number;
  prsChecked: number;
  reviewsTriggered: number;
  skippedReason?: string;
  errors: string[];
}

export interface PluginMetaState {
  lastPollAt: string | null;
  lastPollSummary: PollSummary | null;
  recentRuns: ReviewRunRecord[];
}
