import { spawn } from "node:child_process";
import type { ResolvedConfig } from "./config.ts";
import {
  DEFAULT_HTTP_TIMEOUT_MS,
  GitHubAppTokenManager,
  createRequestSignal,
  loadPrivateKeyPem,
  readHttpErrorDetail,
  type FetchLike,
} from "./github-auth.ts";
import { PLUGIN_IDENTITY } from "./identity.ts";
import type {
  AuthMode,
  AuthTestResult,
  CommitComparisonResult,
  GitHubInlineComment,
  GitHubReactionContent,
  GitHubReactionTarget,
  GitHubReviewEvent,
  PullRequestComment,
  PullRequestCommentsSnapshot,
  PullRequestCommitSummary,
  PullRequestContext,
  PullRequestFile,
  PullRequestReviewEntry,
  PullRequestSummary,
  RepoGuidanceFile,
  RepoRef,
  SubmitReviewPayload,
  SubmitReviewResult,
} from "./types.ts";

const PR_URL_RE =
  /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:[/?#].*)?$/i;
const PR_SHORTHAND_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/;
const REPO_GUIDANCE_FILES = ["AGENTS.md", "CLAUDE.md"] as const;
const MAX_GUIDANCE_BYTES = 24_000;
const GH_CLI_TIMEOUT_MS = 30_000;
const MAX_FILE_PAGES = 3; // Up to 300 files
const MAX_COMMENT_PAGES = 10; // Up to 1,000 comments so long active PRs never stall
const MAX_REVIEW_PAGES = 5; // Up to 500 reviews
const MAX_REPO_PAGES = 10; // Up to 1,000 repos per owner/installation

export interface ParsedPrReference {
  owner: string;
  repo: string;
  number: number;
}

export function parsePullRequestRef(input: string): ParsedPrReference {
  const trimmed = input.trim();
  const match = PR_URL_RE.exec(trimmed) ?? PR_SHORTHAND_RE.exec(trimmed);
  if (!match) {
    throw new Error(
      `Invalid pull request reference "${input}". Expected https://github.com/<owner>/<repo>/pull/<number> or <owner>/<repo>#<number>.`,
    );
  }
  const number = Number.parseInt(match[3]!, 10);
  if (!Number.isInteger(number) || number <= 0) {
    throw new Error(`Invalid pull request number in "${input}".`);
  }
  return {
    owner: match[1]!,
    repo: match[2]!,
    number,
  };
}

export interface GitHubClient {
  readonly mode: AuthMode;
  testAuth(signal?: AbortSignal): Promise<AuthTestResult>;
  resolveBotSlug(signal?: AbortSignal): Promise<string>;
  /** Optional actual posting login (used in gh-cli mode when botLogin override differs from gh api user). */
  resolveActorLogin?(signal?: AbortSignal): Promise<string>;
  listReposForOwners(
    owners: readonly string[],
    includeRepos: readonly string[],
    ignoreRepos: readonly string[],
    signal?: AbortSignal,
  ): Promise<RepoRef[]>;
  listOpenPullRequests(
    owner: string,
    repo: string,
    signal?: AbortSignal,
  ): Promise<PullRequestSummary[]>;
  /** Lightweight comments-only fetch used during polling before loading full diffs and guidance. */
  getPullRequestComments(
    owner: string,
    repo: string,
    pullNumber: number,
    signal?: AbortSignal,
  ): Promise<PullRequestCommentsSnapshot>;
  getPullRequestContext(
    owner: string,
    repo: string,
    pullNumber: number,
    signal?: AbortSignal,
  ): Promise<PullRequestContext>;
  submitPullRequestReview(
    owner: string,
    repo: string,
    pullNumber: number,
    payload: SubmitReviewPayload,
    signal?: AbortSignal,
  ): Promise<SubmitReviewResult>;
  /** Best-effort reaction (e.g. `eyes`) to acknowledge that a trigger comment or PR was picked up. */
  addReaction?(
    owner: string,
    repo: string,
    target: GitHubReactionTarget,
    content: GitHubReactionContent,
    signal?: AbortSignal,
  ): Promise<void>;
  /** Best-effort read-only commit comparison (`baseSha...headSha`) for incremental follow-up reviews. */
  compareCommits?(
    owner: string,
    repo: string,
    baseSha: string,
    headSha: string,
    signal?: AbortSignal,
  ): Promise<CommitComparisonResult | null>;
  /** Short-lived read-only git clone token for `local-checkout` mode (never persisted to disk). */
  getGitCloneToken?(owner: string, repo: string, signal?: AbortSignal): Promise<string | null>;
}

function buildReactionPath(owner: string, repo: string, target: GitHubReactionTarget): string {
  const base = `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  switch (target.kind) {
    case "issue-comment":
      return `${base}/issues/comments/${target.id}/reactions`;
    case "review-comment":
      return `${base}/pulls/comments/${target.id}/reactions`;
    case "issue":
      return `${base}/issues/${target.id}/reactions`;
  }
}

/** Filter repositories by owners, optional includeRepos allowlist, and optional ignoreRepos denylist. */
export function filterRepositories(
  repos: readonly RepoRef[],
  owners: readonly string[],
  includeRepos: readonly string[],
  ignoreRepos: readonly string[],
): RepoRef[] {
  const ownerSet = new Set(owners.map((o) => o.toLowerCase()));
  const includeSet = new Set(includeRepos.map((r) => r.toLowerCase()));
  const ignoreSet = new Set(ignoreRepos.map((r) => r.toLowerCase()));

  const seen = new Set<string>();
  const out: RepoRef[] = [];
  for (const repo of repos) {
    const key = repo.fullName.toLowerCase();
    if (seen.has(key)) continue;
    if (ignoreSet.has(key)) continue;
    if (ownerSet.size > 0 || includeSet.size > 0) {
      const matchesOwner = ownerSet.has(repo.owner.toLowerCase());
      const matchesExplicit = includeSet.has(key);
      if (!matchesOwner && !matchesExplicit) continue;
    }
    seen.add(key);
    out.push(repo);
  }
  return out;
}

/** Append inline comments into the review body when GitHub rejects inline positions with 422. */
export function appendRelocatedInlineComments(
  body: string,
  comments: readonly GitHubInlineComment[],
): string {
  if (comments.length === 0) return body;
  const lines = [
    body.trimEnd(),
    "",
    "### Inline notes (relocated to summary after GitHub rejected line anchors)",
    "",
  ];
  for (const c of comments) {
    const range = c.start_line ? `${c.start_line}-${c.line}` : `${c.line}`;
    lines.push(`- \`${c.path}:${range}\` (${c.side}): ${c.body}`);
  }
  return lines.join("\n");
}

class GitHubHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly path: string,
    message: string,
  ) {
    super(message);
    this.name = "GitHubHttpError";
  }
}

async function paginatePages<T>(
  fetchPage: (page: number) => Promise<T[]>,
  maxPages: number,
): Promise<{ items: T[]; truncated: boolean }> {
  const out: T[] = [];
  let truncated = false;
  for (let page = 1; page <= maxPages; page++) {
    const pageItems = await fetchPage(page);
    out.push(...pageItems);
    if (pageItems.length < 100) {
      return { items: out, truncated: false };
    }
    if (page === maxPages) {
      truncated = true;
    }
  }
  return { items: out, truncated };
}

async function fetchRepoGuidanceFiles(
  fetchFile: (filePath: string) => Promise<{ type?: string; encoding?: string; content?: string }>,
): Promise<RepoGuidanceFile[]> {
  const results: RepoGuidanceFile[] = [];
  for (const filePath of REPO_GUIDANCE_FILES) {
    try {
      const data = await fetchFile(filePath);
      if (data.type === "file" && data.encoding === "base64" && data.content) {
        const decoded = Buffer.from(data.content, "base64").toString("utf8");
        results.push({ path: filePath, content: decoded.slice(0, MAX_GUIDANCE_BYTES) });
      }
    } catch (err) {
      if (err instanceof GitHubHttpError && err.status === 404) continue;
      // Optional guidance files never abort a review on transient read failures.
    }
  }
  return results;
}

async function submitReviewWith422Fallback(
  postReview: (body: Record<string, unknown>) => Promise<{ id: number; html_url?: string }>,
  payload: SubmitReviewPayload,
  effectiveEvent: GitHubReviewEvent,
): Promise<SubmitReviewResult> {
  const requestBody: Record<string, unknown> = {
    commit_id: payload.commitId,
    event: effectiveEvent,
    body: payload.body,
    ...(payload.comments.length > 0 ? { comments: payload.comments } : {}),
  };

  try {
    const created = await postReview(requestBody);
    return {
      id: created.id,
      htmlUrl: created.html_url ?? "",
      event: effectiveEvent,
      inlinePosted: payload.comments.length,
      inlineMovedToBody: 0,
    };
  } catch (err) {
    if (err instanceof GitHubHttpError && err.status === 422 && payload.comments.length > 0) {
      const fallbackBody = appendRelocatedInlineComments(payload.body, payload.comments);
      const created = await postReview({
        commit_id: payload.commitId,
        event: effectiveEvent,
        body: fallbackBody,
      });
      return {
        id: created.id,
        htmlUrl: created.html_url ?? "",
        event: effectiveEvent,
        inlinePosted: 0,
        inlineMovedToBody: payload.comments.length,
      };
    }
    throw err;
  }
}

export class GitHubAppClient implements GitHubClient {
  readonly mode: AuthMode = "github-app";
  private readonly apiBaseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly requestTimeoutMs: number;

  constructor(
    private readonly tokenManager: GitHubAppTokenManager,
    private readonly explicitBotLogin?: string,
    private readonly explicitInstallationId?: string,
    options?: { apiBaseUrl?: string; fetchImpl?: FetchLike; requestTimeoutMs?: number },
  ) {
    this.apiBaseUrl = (options?.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.requestTimeoutMs = options?.requestTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  }

  private async requestWithToken<T>(
    token: string,
    path: string,
    init?: RequestInit & { signal?: AbortSignal },
  ): Promise<T> {
    const response = await this.fetchImpl(`${this.apiBaseUrl}${path}`, {
      ...init,
      signal: createRequestSignal(init?.signal, this.requestTimeoutMs),
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": PLUGIN_IDENTITY.userAgent,
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
        ...(init?.headers ?? {}),
      },
    });
    if (!response.ok) {
      const detail = await readHttpErrorDetail(response);
      throw new GitHubHttpError(
        response.status,
        path,
        `GitHub API ${init?.method ?? "GET"} ${path} failed (${response.status}): ${detail}`,
      );
    }
    return (await response.json()) as T;
  }

  private async tokenForRepo(owner: string, repo: string, signal?: AbortSignal): Promise<string> {
    const installationId = await this.tokenManager.resolveInstallationIdForRepo(owner, repo, signal);
    return this.tokenManager.getInstallationToken(installationId, signal);
  }

  async resolveBotSlug(signal?: AbortSignal): Promise<string> {
    if (this.explicitBotLogin) return this.explicitBotLogin;
    return this.tokenManager.getAppSlug(signal);
  }

  async testAuth(signal?: AbortSignal): Promise<AuthTestResult> {
    const slug = await this.tokenManager.getAppSlug(signal);
    const installations = await this.tokenManager.listInstallations(signal);

    if (this.explicitInstallationId) {
      const id = Number.parseInt(this.explicitInstallationId, 10);
      if (!Number.isFinite(id) || id <= 0) {
        return {
          mode: this.mode,
          ok: false,
          login: `${slug}[bot]`,
          botSlug: this.explicitBotLogin ?? slug,
          detail: `Invalid installationId "${this.explicitInstallationId}".`,
        };
      }
      await this.tokenManager.getInstallationToken(id, signal);
    } else if (installations.length > 0) {
      await this.tokenManager.getInstallationToken(installations[0]!.id, signal);
    }

    return {
      mode: this.mode,
      ok: true,
      login: `${slug}[bot]`,
      botSlug: this.explicitBotLogin ?? slug,
      installations: installations.map((i) => ({
        id: i.id,
        account: i.accountLogin,
        targetType: i.accountType,
      })),
      detail:
        installations.length > 0
          ? `Authenticated as GitHub App ${slug}[bot] with ${installations.length} installation(s).`
          : `Authenticated as GitHub App ${slug}[bot], but no installations were found yet. Install the app on your account or repositories.`,
    };
  }

  async listReposForOwners(
    owners: readonly string[],
    includeRepos: readonly string[],
    ignoreRepos: readonly string[],
    signal?: AbortSignal,
  ): Promise<RepoRef[]> {
    const targetOwners = new Set<string>(owners.map((o) => o.toLowerCase()));
    for (const full of includeRepos) {
      const [owner] = full.split("/");
      if (owner) targetOwners.add(owner.toLowerCase());
    }

    let installationIds: number[] = [];
    if (this.explicitInstallationId) {
      const id = Number.parseInt(this.explicitInstallationId, 10);
      if (!Number.isFinite(id) || id <= 0) {
        throw new Error(`Invalid installationId "${this.explicitInstallationId}".`);
      }
      installationIds = [id];
    } else {
      const installations = await this.tokenManager.listInstallations(signal);
      installationIds = installations
        .filter((inst) =>
          targetOwners.size === 0 ? true : targetOwners.has(inst.accountLogin.toLowerCase()),
        )
        .map((inst) => inst.id);
    }

    const collected: RepoRef[] = [];
    for (const installationId of installationIds) {
      const token = await this.tokenManager.getInstallationToken(installationId, signal);
      const { items } = await paginatePages(async (page) => {
        const res = await this.requestWithToken<{ repositories?: RawGitHubRepo[] }>(
          token,
          `/installation/repositories?per_page=100&page=${page}`,
          { signal },
        );
        return res.repositories ?? [];
      }, MAX_REPO_PAGES);

      for (const r of items) {
        if (r.archived || r.disabled) continue;
        const ownerLogin = r.owner?.login ?? r.full_name.split("/")[0] ?? "";
        collected.push({
          owner: ownerLogin,
          repo: r.name,
          fullName: r.full_name,
          isPrivate: Boolean(r.private),
          defaultBranch: r.default_branch ?? "main",
        });
      }
    }

    return filterRepositories(collected, owners, includeRepos, ignoreRepos);
  }

  async listOpenPullRequests(
    owner: string,
    repo: string,
    signal?: AbortSignal,
  ): Promise<PullRequestSummary[]> {
    const token = await this.tokenForRepo(owner, repo, signal);
    const raw = await this.requestWithToken<RawGitHubPr[]>(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=open&sort=updated&direction=desc&per_page=50`,
      { signal },
    );
    return raw.map((pr) => mapPullRequestSummary(owner, repo, pr));
  }

  async getPullRequestComments(
    owner: string,
    repo: string,
    pullNumber: number,
    signal?: AbortSignal,
  ): Promise<PullRequestCommentsSnapshot> {
    const token = await this.tokenForRepo(owner, repo, signal);
    const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const [issueComments, reviewComments] = await Promise.all([
      paginatePages(
        (page) =>
          this.requestWithToken<RawGitHubIssueComment[]>(
            token,
            `${base}/issues/${pullNumber}/comments?per_page=100&page=${page}`,
            { signal },
          ),
        MAX_COMMENT_PAGES,
      ),
      paginatePages(
        (page) =>
          this.requestWithToken<RawGitHubReviewComment[]>(
            token,
            `${base}/pulls/${pullNumber}/comments?per_page=100&page=${page}`,
            { signal },
          ),
        MAX_COMMENT_PAGES,
      ),
    ]);

    return {
      issueComments: issueComments.items.map(mapIssueComment),
      reviewComments: reviewComments.items.map(mapReviewComment),
    };
  }

  async getPullRequestContext(
    owner: string,
    repo: string,
    pullNumber: number,
    signal?: AbortSignal,
  ): Promise<PullRequestContext> {
    const token = await this.tokenForRepo(owner, repo, signal);
    const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

    const [pr, filesPage, issuePage, reviewCommentPage, reviewsPage, rawCommits] = await Promise.all([
      this.requestWithToken<RawGitHubPr>(token, `${base}/pulls/${pullNumber}`, { signal }),
      paginatePages(
        (page) =>
          this.requestWithToken<RawGitHubFile[]>(
            token,
            `${base}/pulls/${pullNumber}/files?per_page=100&page=${page}`,
            { signal },
          ),
        MAX_FILE_PAGES,
      ),
      paginatePages(
        (page) =>
          this.requestWithToken<RawGitHubIssueComment[]>(
            token,
            `${base}/issues/${pullNumber}/comments?per_page=100&page=${page}`,
            { signal },
          ),
        MAX_COMMENT_PAGES,
      ),
      paginatePages(
        (page) =>
          this.requestWithToken<RawGitHubReviewComment[]>(
            token,
            `${base}/pulls/${pullNumber}/comments?per_page=100&page=${page}`,
            { signal },
          ),
        MAX_COMMENT_PAGES,
      ),
      paginatePages(
        (page) =>
          this.requestWithToken<RawGitHubReview[]>(
            token,
            `${base}/pulls/${pullNumber}/reviews?per_page=100&page=${page}`,
            { signal },
          ),
        MAX_REVIEW_PAGES,
      ),
      this.requestWithToken<RawGitHubCommit[]>(
        token,
        `${base}/pulls/${pullNumber}/commits?per_page=100`,
        { signal },
      ).catch(() => [] as RawGitHubCommit[]),
    ]);

    // Fetch repository guidance from the trusted base branch SHA so an untrusted PR cannot
    // tamper with AGENTS.md / CLAUDE.md in its own head branch.
    const repoGuidance = await fetchRepoGuidanceFiles((filePath) =>
      this.requestWithToken(
        token,
        `${base}/contents/${encodeURIComponent(filePath)}?ref=${encodeURIComponent(pr.base.sha)}`,
        { signal },
      ),
    );

    return buildPrContext(
      owner,
      repo,
      pr,
      filesPage.items,
      filesPage.truncated,
      issuePage.items,
      reviewCommentPage.items,
      reviewsPage.items,
      repoGuidance,
      rawCommits,
    );
  }

  async submitPullRequestReview(
    owner: string,
    repo: string,
    pullNumber: number,
    payload: SubmitReviewPayload,
    signal?: AbortSignal,
  ): Promise<SubmitReviewResult> {
    const token = await this.tokenForRepo(owner, repo, signal);
    const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/reviews`;

    return submitReviewWith422Fallback(
      (body) =>
        this.requestWithToken(token, path, {
          method: "POST",
          body: JSON.stringify(body),
          signal,
        }),
      payload,
      payload.event,
    );
  }

  async addReaction(
    owner: string,
    repo: string,
    target: GitHubReactionTarget,
    content: GitHubReactionContent,
    signal?: AbortSignal,
  ): Promise<void> {
    const token = await this.tokenForRepo(owner, repo, signal);
    const path = `/${buildReactionPath(owner, repo, target)}`;
    await this.requestWithToken(token, path, {
      method: "POST",
      body: JSON.stringify({ content }),
      signal,
    });
  }

  async compareCommits(
    owner: string,
    repo: string,
    baseSha: string,
    headSha: string,
    signal?: AbortSignal,
  ): Promise<CommitComparisonResult | null> {
    try {
      const token = await this.tokenForRepo(owner, repo, signal);
      const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/compare/${encodeURIComponent(baseSha)}...${encodeURIComponent(headSha)}`;
      const raw = await this.requestWithToken<RawGitHubCompare>(token, path, { signal });
      return mapCommitComparison(baseSha, headSha, raw);
    } catch {
      return null;
    }
  }

  async getGitCloneToken(
    owner: string,
    repo: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    return this.tokenForRepo(owner, repo, signal);
  }
}

export interface GhExecFn {
  (
    args: readonly string[],
    options?: { stdin?: string; signal?: AbortSignal },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

/** Run `gh` directly via child_process.spawn without a shell. */
export function defaultGhExec(
  args: readonly string[],
  options?: { stdin?: string; signal?: AbortSignal },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  if (options?.signal?.aborted) {
    return Promise.reject(new Error("gh CLI call aborted"));
  }

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("gh", [...args], {
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      rejectPromise(new Error(`gh ${args[0] ?? ""} timed out after ${GH_CLI_TIMEOUT_MS}ms`));
    }, GH_CLI_TIMEOUT_MS);

    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      rejectPromise(new Error("gh CLI call aborted"));
    };
    options?.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options?.signal?.removeEventListener("abort", onAbort);
      rejectPromise(
        new Error(
          `Failed to execute gh CLI (${(err as NodeJS.ErrnoException).code ?? err.message}). Ensure GitHub CLI is installed and on PATH.`,
        ),
      );
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options?.signal?.removeEventListener("abort", onAbort);
      resolvePromise({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });

    // Guard against EPIPE when `gh` exits before consuming stdin.
    child.stdin.on("error", () => {});
    if (options?.stdin !== undefined) {
      child.stdin.write(options.stdin, "utf8");
    }
    child.stdin.end();
  });
}

const HTTP_422_RE = /\bHTTP\s+422\b|unprocessable/i;
const HTTP_404_RE = /\bHTTP\s+404\b|not found/i;

export class GhCliClient implements GitHubClient {
  readonly mode: AuthMode = "gh-cli";
  private cachedLogin: string | null = null;

  constructor(
    private readonly explicitBotLogin?: string,
    private readonly execGh: GhExecFn = defaultGhExec,
  ) {}

  private async apiJson<T>(
    endpoint: string,
    options?: { method?: string; body?: unknown; signal?: AbortSignal },
  ): Promise<T> {
    const args = ["api", "-H", "Accept: application/vnd.github+json"];
    if (options?.method) {
      args.push("-X", options.method);
    }
    args.push(endpoint);
    let stdin: string | undefined;
    if (options?.body !== undefined) {
      args.push("--input", "-");
      stdin = JSON.stringify(options.body);
    }

    const res = await this.execGh(args, { stdin, signal: options?.signal });
    if (res.exitCode !== 0) {
      const detail = (res.stderr || res.stdout).trim().slice(0, 400);
      if (HTTP_422_RE.test(detail)) {
        throw new GitHubHttpError(422, endpoint, `gh api ${endpoint} failed (422): ${detail}`);
      }
      if (HTTP_404_RE.test(detail)) {
        throw new GitHubHttpError(404, endpoint, `gh api ${endpoint} failed (404): ${detail}`);
      }
      throw new Error(`gh api ${endpoint} failed (exit ${res.exitCode}): ${detail}`);
    }
    return JSON.parse(res.stdout) as T;
  }

  private async resolveAuthenticatedLogin(
    signal?: AbortSignal,
    options?: { bypassCache?: boolean },
  ): Promise<string> {
    if (!options?.bypassCache && this.cachedLogin) return this.cachedLogin;
    try {
      const user = await this.apiJson<{ login?: string }>("user", { signal });
      const login = (user.login ?? "").trim();
      if (!login) throw new Error("gh api user did not return a login.");
      this.cachedLogin = login;
      return login;
    } catch (err) {
      if (options?.bypassCache) {
        this.cachedLogin = null;
      }
      throw err;
    }
  }

  async resolveBotSlug(signal?: AbortSignal): Promise<string> {
    if (this.explicitBotLogin) return this.explicitBotLogin;
    return this.resolveAuthenticatedLogin(signal);
  }

  async resolveActorLogin(signal?: AbortSignal): Promise<string> {
    return this.resolveAuthenticatedLogin(signal);
  }

  async testAuth(signal?: AbortSignal): Promise<AuthTestResult> {
    const login = await this.resolveAuthenticatedLogin(signal, { bypassCache: true });
    const botSlug = this.explicitBotLogin ?? login;
    return {
      mode: this.mode,
      ok: true,
      login,
      botSlug,
      detail: `Authenticated via gh CLI as @${login} (fallback mode: reviews are posted as COMMENT).`,
    };
  }

  private async listOwnerRepos(
    owner: string,
    authedLogin: string,
    signal?: AbortSignal,
  ): Promise<RawGitHubRepo[]> {
    if (owner.toLowerCase() === authedLogin) {
      const { items } = await paginatePages(
        (page) =>
          this.apiJson<RawGitHubRepo[]>(
            `user/repos?affiliation=owner&sort=updated&per_page=100&page=${page}`,
            { signal },
          ),
        MAX_REPO_PAGES,
      );
      return items;
    }

    // Try organization endpoint first so private/internal org repos are included; fall back to users/{owner}/repos on 404.
    try {
      const { items } = await paginatePages(
        (page) =>
          this.apiJson<RawGitHubRepo[]>(
            `orgs/${encodeURIComponent(owner)}/repos?type=all&sort=updated&per_page=100&page=${page}`,
            { signal },
          ),
        MAX_REPO_PAGES,
      );
      return items;
    } catch (err) {
      if (!(err instanceof GitHubHttpError && err.status === 404)) throw err;
    }

    const { items } = await paginatePages(
      (page) =>
        this.apiJson<RawGitHubRepo[]>(
          `users/${encodeURIComponent(owner)}/repos?sort=updated&per_page=100&page=${page}`,
          { signal },
        ),
      MAX_REPO_PAGES,
    );
    return items;
  }

  async listReposForOwners(
    owners: readonly string[],
    includeRepos: readonly string[],
    ignoreRepos: readonly string[],
    signal?: AbortSignal,
  ): Promise<RepoRef[]> {
    const collected: RepoRef[] = [];
    const uniqueOwnersByLower = new Map<string, string>();
    for (const rawOwner of owners) {
      const trimmed = rawOwner.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (!uniqueOwnersByLower.has(key)) uniqueOwnersByLower.set(key, trimmed);
    }
    for (const full of includeRepos) {
      const [owner] = full.split("/");
      const trimmed = owner?.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (!uniqueOwnersByLower.has(key)) uniqueOwnersByLower.set(key, trimmed);
    }

    const authedLogin = (await this.resolveAuthenticatedLogin(signal)).toLowerCase();
    for (const owner of uniqueOwnersByLower.values()) {
      const repos = await this.listOwnerRepos(owner, authedLogin, signal);
      for (const r of repos) {
        if (r.archived || r.disabled) continue;
        collected.push({
          owner: r.owner?.login ?? owner,
          repo: r.name,
          fullName: r.full_name,
          isPrivate: Boolean(r.private),
          defaultBranch: r.default_branch ?? "main",
        });
      }
    }

    return filterRepositories(collected, owners, includeRepos, ignoreRepos);
  }

  async listOpenPullRequests(
    owner: string,
    repo: string,
    signal?: AbortSignal,
  ): Promise<PullRequestSummary[]> {
    const raw = await this.apiJson<RawGitHubPr[]>(
      `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=open&sort=updated&direction=desc&per_page=50`,
      { signal },
    );
    return raw.map((pr) => mapPullRequestSummary(owner, repo, pr));
  }

  async getPullRequestComments(
    owner: string,
    repo: string,
    pullNumber: number,
    signal?: AbortSignal,
  ): Promise<PullRequestCommentsSnapshot> {
    const base = `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const [issuePage, reviewCommentPage] = await Promise.all([
      paginatePages(
        (page) =>
          this.apiJson<RawGitHubIssueComment[]>(
            `${base}/issues/${pullNumber}/comments?per_page=100&page=${page}`,
            { signal },
          ),
        MAX_COMMENT_PAGES,
      ),
      paginatePages(
        (page) =>
          this.apiJson<RawGitHubReviewComment[]>(
            `${base}/pulls/${pullNumber}/comments?per_page=100&page=${page}`,
            { signal },
          ),
        MAX_COMMENT_PAGES,
      ),
    ]);

    return {
      issueComments: issuePage.items.map(mapIssueComment),
      reviewComments: reviewCommentPage.items.map(mapReviewComment),
    };
  }

  async getPullRequestContext(
    owner: string,
    repo: string,
    pullNumber: number,
    signal?: AbortSignal,
  ): Promise<PullRequestContext> {
    const base = `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const [pr, filesPage, issuePage, reviewCommentPage, reviewsPage, rawCommits] = await Promise.all([
      this.apiJson<RawGitHubPr>(`${base}/pulls/${pullNumber}`, { signal }),
      paginatePages(
        (page) =>
          this.apiJson<RawGitHubFile[]>(
            `${base}/pulls/${pullNumber}/files?per_page=100&page=${page}`,
            { signal },
          ),
        MAX_FILE_PAGES,
      ),
      paginatePages(
        (page) =>
          this.apiJson<RawGitHubIssueComment[]>(
            `${base}/issues/${pullNumber}/comments?per_page=100&page=${page}`,
            { signal },
          ),
        MAX_COMMENT_PAGES,
      ),
      paginatePages(
        (page) =>
          this.apiJson<RawGitHubReviewComment[]>(
            `${base}/pulls/${pullNumber}/comments?per_page=100&page=${page}`,
            { signal },
          ),
        MAX_COMMENT_PAGES,
      ),
      paginatePages(
        (page) =>
          this.apiJson<RawGitHubReview[]>(
            `${base}/pulls/${pullNumber}/reviews?per_page=100&page=${page}`,
            { signal },
          ),
        MAX_REVIEW_PAGES,
      ),
      this.apiJson<RawGitHubCommit[]>(`${base}/pulls/${pullNumber}/commits?per_page=100`, {
        signal,
      }).catch(() => [] as RawGitHubCommit[]),
    ]);

    // Fetch repository guidance from the trusted base branch SHA so an untrusted PR cannot
    // tamper with AGENTS.md / CLAUDE.md in its own head branch.
    const repoGuidance = await fetchRepoGuidanceFiles((filePath) =>
      this.apiJson(
        `${base}/contents/${encodeURIComponent(filePath)}?ref=${encodeURIComponent(pr.base.sha)}`,
        { signal },
      ),
    );

    return buildPrContext(
      owner,
      repo,
      pr,
      filesPage.items,
      filesPage.truncated,
      issuePage.items,
      reviewCommentPage.items,
      reviewsPage.items,
      repoGuidance,
      rawCommits,
    );
  }

  async submitPullRequestReview(
    owner: string,
    repo: string,
    pullNumber: number,
    payload: SubmitReviewPayload,
    signal?: AbortSignal,
  ): Promise<SubmitReviewResult> {
    // gh CLI runs under the operator's personal account; always post COMMENT to avoid self-review errors.
    const endpoint = `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/reviews`;

    return submitReviewWith422Fallback(
      (body) => this.apiJson(endpoint, { method: "POST", body, signal }),
      payload,
      "COMMENT",
    );
  }

  async addReaction(
    owner: string,
    repo: string,
    target: GitHubReactionTarget,
    content: GitHubReactionContent,
    signal?: AbortSignal,
  ): Promise<void> {
    const endpoint = buildReactionPath(owner, repo, target);
    await this.apiJson(endpoint, { method: "POST", body: { content }, signal });
  }

  async compareCommits(
    owner: string,
    repo: string,
    baseSha: string,
    headSha: string,
    signal?: AbortSignal,
  ): Promise<CommitComparisonResult | null> {
    try {
      const endpoint = `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/compare/${encodeURIComponent(baseSha)}...${encodeURIComponent(headSha)}`;
      const raw = await this.apiJson<RawGitHubCompare>(endpoint, { signal });
      return mapCommitComparison(baseSha, headSha, raw);
    } catch {
      return null;
    }
  }

  async getGitCloneToken(
    _owner: string,
    _repo: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    try {
      const res = await this.execGh(["auth", "token"], { signal });
      if (res.exitCode !== 0) return null;
      const token = res.stdout.trim();
      return token || null;
    } catch {
      return null;
    }
  }
}

/** Construct the configured GitHubClient adapter from resolved plugin settings. */
export function createGitHubClient(
  config: ResolvedConfig,
  options?: { apiBaseUrl?: string; fetchImpl?: FetchLike; execGh?: GhExecFn },
): GitHubClient {
  if (config.authMode === "gh-cli") {
    return new GhCliClient(config.botLogin || undefined, options?.execGh);
  }
  if (!config.appId) {
    throw new Error("GitHub App ID (appId) is not configured.");
  }
  const pem = loadPrivateKeyPem({
    privateKeyPath: config.privateKeyPath,
    privateKeyPem: config.privateKeyPem,
  });
  const tokenManager = new GitHubAppTokenManager(
    {
      appId: config.appId,
      privateKeyPem: pem,
      installationId: config.installationId || undefined,
    },
    { apiBaseUrl: options?.apiBaseUrl, fetchImpl: options?.fetchImpl },
  );
  return new GitHubAppClient(
    tokenManager,
    config.botLogin || undefined,
    config.installationId || undefined,
    { apiBaseUrl: options?.apiBaseUrl, fetchImpl: options?.fetchImpl },
  );
}

interface RawGitHubRepo {
  name: string;
  full_name: string;
  private?: boolean;
  archived?: boolean;
  disabled?: boolean;
  default_branch?: string;
  owner?: { login?: string };
}

interface RawGitHubPr {
  number: number;
  title: string;
  body: string | null;
  state: string;
  draft?: boolean;
  html_url: string;
  updated_at: string;
  user?: { login?: string } | null;
  head: { sha: string; ref: string };
  base: { sha: string; ref: string; repo?: { private?: boolean } };
}

interface RawGitHubFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
  previous_filename?: string;
}

interface RawGitHubIssueComment {
  id: number;
  body?: string | null;
  created_at: string;
  updated_at: string;
  html_url?: string;
  user?: { login?: string; type?: string } | null;
}

interface RawGitHubReviewComment extends RawGitHubIssueComment {
  path?: string;
  line?: number | null;
  original_line?: number | null;
  in_reply_to_id?: number;
}

interface RawGitHubReview {
  id: number;
  state?: string;
  body?: string | null;
  commit_id?: string;
  submitted_at?: string;
  user?: { login?: string; type?: string } | null;
}

interface RawGitHubCommit {
  sha: string;
  commit?: {
    message?: string;
    author?: { name?: string; date?: string } | null;
  } | null;
  author?: { login?: string } | null;
}

interface RawGitHubCompare {
  status?: string;
  commits?: RawGitHubCommit[];
  files?: RawGitHubFile[];
}

function mapPullRequestCommit(c: RawGitHubCommit): PullRequestCommitSummary {
  const firstLine = (c.commit?.message ?? "").split(/\r?\n/, 1)[0]?.trim() ?? "";
  return {
    sha: c.sha,
    message: firstLine,
    author: c.author?.login ?? c.commit?.author?.name ?? "",
    date: c.commit?.author?.date ?? "",
  };
}

function mapPullRequestFile(f: RawGitHubFile): PullRequestFile {
  return {
    filename: f.filename,
    status: f.status,
    additions: f.additions,
    deletions: f.deletions,
    changes: f.changes,
    patch: f.patch,
    previousFilename: f.previous_filename,
  };
}

function mapCommitComparison(
  baseSha: string,
  headSha: string,
  raw: RawGitHubCompare,
): CommitComparisonResult {
  return {
    baseSha,
    headSha,
    status: raw.status ?? "ahead",
    commits: (raw.commits ?? []).slice(-25).map(mapPullRequestCommit),
    files: (raw.files ?? []).map(mapPullRequestFile),
  };
}

function mapPullRequestSummary(owner: string, repo: string, pr: RawGitHubPr): PullRequestSummary {
  return {
    owner,
    repo,
    number: pr.number,
    title: pr.title,
    author: pr.user?.login ?? "",
    headSha: pr.head.sha,
    baseRef: pr.base.ref,
    headRef: pr.head.ref,
    htmlUrl: pr.html_url,
    draft: Boolean(pr.draft),
    isPrivate: Boolean(pr.base.repo?.private),
    updatedAt: pr.updated_at,
  };
}

function mapIssueComment(c: RawGitHubIssueComment): PullRequestComment {
  return {
    id: `issue:${c.id}`,
    numericId: c.id,
    kind: "issue",
    author: c.user?.login ?? "",
    authorType: c.user?.type ?? "User",
    body: c.body ?? "",
    createdAt: c.created_at,
    updatedAt: c.updated_at,
    htmlUrl: c.html_url,
  };
}

function mapReviewComment(c: RawGitHubReviewComment): PullRequestComment {
  return {
    id: `review:${c.id}`,
    numericId: c.id,
    kind: "review",
    author: c.user?.login ?? "",
    authorType: c.user?.type ?? "User",
    body: c.body ?? "",
    createdAt: c.created_at,
    updatedAt: c.updated_at,
    htmlUrl: c.html_url,
    path: c.path,
    line: c.line ?? c.original_line ?? null,
    inReplyToId: c.in_reply_to_id,
  };
}

function buildPrContext(
  owner: string,
  repo: string,
  pr: RawGitHubPr,
  files: RawGitHubFile[],
  filesPaginationTruncated: boolean,
  issueComments: RawGitHubIssueComment[],
  reviewComments: RawGitHubReviewComment[],
  reviews: RawGitHubReview[],
  repoGuidance: RepoGuidanceFile[],
  rawCommits: RawGitHubCommit[] = [],
): PullRequestContext {
  return {
    owner,
    repo,
    number: pr.number,
    title: pr.title,
    body: pr.body ?? "",
    author: pr.user?.login ?? "",
    state: pr.state,
    draft: Boolean(pr.draft),
    isPrivate: Boolean(pr.base.repo?.private),
    headSha: pr.head.sha,
    baseSha: pr.base.sha,
    baseRef: pr.base.ref,
    headRef: pr.head.ref,
    htmlUrl: pr.html_url,
    files: files.map(mapPullRequestFile),
    filesPaginationTruncated,
    issueComments: issueComments.map(mapIssueComment),
    reviewComments: reviewComments.map(mapReviewComment),
    reviews: reviews.map(
      (r): PullRequestReviewEntry => ({
        id: r.id,
        author: r.user?.login ?? "",
        authorType: r.user?.type ?? "User",
        state: r.state ?? "COMMENTED",
        body: r.body ?? "",
        commitId: r.commit_id ?? "",
        submittedAt: r.submitted_at ?? "",
      }),
    ),
    repoGuidance,
    commits: rawCommits.slice(-25).map(mapPullRequestCommit),
  };
}
