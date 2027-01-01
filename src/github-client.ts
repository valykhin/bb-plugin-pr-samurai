import { spawn } from "node:child_process";
import type { ResolvedConfig } from "./config.ts";
import {
  GitHubAppTokenManager,
  loadPrivateKeyPem,
  type FetchLike,
} from "./github-auth.ts";
import { PLUGIN_IDENTITY } from "./identity.ts";
import type {
  AuthMode,
  AuthTestResult,
  GitHubInlineComment,
  GitHubReviewEvent,
  PullRequestComment,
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
    if (includeSet.size > 0) {
      if (!includeSet.has(key)) continue;
    } else if (ownerSet.size > 0 && !ownerSet.has(repo.owner.toLowerCase())) {
      continue;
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

export class GitHubAppClient implements GitHubClient {
  readonly mode: AuthMode = "github-app";
  private readonly apiBaseUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(
    private readonly tokenManager: GitHubAppTokenManager,
    private readonly explicitBotLogin?: string,
    private readonly explicitInstallationId?: string,
    options?: { apiBaseUrl?: string; fetchImpl?: FetchLike },
  ) {
    this.apiBaseUrl = (options?.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
    this.fetchImpl = options?.fetchImpl ?? fetch;
  }

  private async requestWithToken<T>(
    token: string,
    path: string,
    init?: RequestInit & { signal?: AbortSignal },
  ): Promise<T> {
    const response = await this.fetchImpl(`${this.apiBaseUrl}${path}`, {
      ...init,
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
          botSlug: slug,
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
      botSlug: slug,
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
      for (let page = 1; page <= 10; page++) {
        const res = await this.requestWithToken<{
          repositories?: Array<{
            name: string;
            full_name: string;
            private?: boolean;
            archived?: boolean;
            disabled?: boolean;
            default_branch?: string;
            owner?: { login?: string };
          }>;
        }>(token, `/installation/repositories?per_page=100&page=${page}`, { signal });
        const repos = res.repositories ?? [];
        for (const r of repos) {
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
        if (repos.length < 100) break;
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

  async getPullRequestContext(
    owner: string,
    repo: string,
    pullNumber: number,
    signal?: AbortSignal,
  ): Promise<PullRequestContext> {
    const token = await this.tokenForRepo(owner, repo, signal);
    const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

    const [pr, files, issueComments, reviewComments, reviews] = await Promise.all([
      this.requestWithToken<RawGitHubPr>(token, `${base}/pulls/${pullNumber}`, { signal }),
      this.paginateArray<RawGitHubFile>(token, `${base}/pulls/${pullNumber}/files`, 3, signal),
      this.paginateArray<RawGitHubIssueComment>(
        token,
        `${base}/issues/${pullNumber}/comments`,
        2,
        signal,
      ),
      this.paginateArray<RawGitHubReviewComment>(
        token,
        `${base}/pulls/${pullNumber}/comments`,
        2,
        signal,
      ),
      this.paginateArray<RawGitHubReview>(
        token,
        `${base}/pulls/${pullNumber}/reviews`,
        2,
        signal,
      ),
    ]);

    const headSha = pr.head.sha;
    const repoGuidance = await this.fetchRepoGuidance(token, base, headSha, signal);

    return buildPrContext(owner, repo, pr, files, issueComments, reviewComments, reviews, repoGuidance);
  }

  private async paginateArray<T>(
    token: string,
    basePath: string,
    maxPages: number,
    signal?: AbortSignal,
  ): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const sep = basePath.includes("?") ? "&" : "?";
      const pageItems = await this.requestWithToken<T[]>(
        token,
        `${basePath}${sep}per_page=100&page=${page}`,
        { signal },
      );
      out.push(...pageItems);
      if (pageItems.length < 100) break;
    }
    return out;
  }

  private async fetchRepoGuidance(
    token: string,
    repoBasePath: string,
    headSha: string,
    signal?: AbortSignal,
  ): Promise<RepoGuidanceFile[]> {
    const results: RepoGuidanceFile[] = [];
    for (const filePath of REPO_GUIDANCE_FILES) {
      try {
        const data = await this.requestWithToken<{
          type?: string;
          encoding?: string;
          content?: string;
        }>(
          token,
          `${repoBasePath}/contents/${encodeURIComponent(filePath)}?ref=${encodeURIComponent(headSha)}`,
          { signal },
        );
        if (data.type === "file" && data.encoding === "base64" && data.content) {
          const decoded = Buffer.from(data.content, "base64").toString("utf8");
          results.push({ path: filePath, content: decoded.slice(0, MAX_GUIDANCE_BYTES) });
        }
      } catch (err) {
        if (err instanceof GitHubHttpError && err.status === 404) continue;
        // Non-404 read errors for optional guidance files do not abort the review.
      }
    }
    return results;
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

    const requestBody: Record<string, unknown> = {
      commit_id: payload.commitId,
      event: payload.event,
      body: payload.body,
      ...(payload.comments.length > 0 ? { comments: payload.comments } : {}),
    };

    try {
      const created = await this.requestWithToken<{ id: number; html_url?: string }>(token, path, {
        method: "POST",
        body: JSON.stringify(requestBody),
        signal,
      });
      return {
        id: created.id,
        htmlUrl: created.html_url ?? "",
        event: payload.event,
        inlinePosted: payload.comments.length,
        inlineMovedToBody: 0,
      };
    } catch (err) {
      if (err instanceof GitHubHttpError && err.status === 422 && payload.comments.length > 0) {
        const fallbackBody = appendRelocatedInlineComments(payload.body, payload.comments);
        const created = await this.requestWithToken<{ id: number; html_url?: string }>(
          token,
          path,
          {
            method: "POST",
            body: JSON.stringify({
              commit_id: payload.commitId,
              event: payload.event,
              body: fallbackBody,
            }),
            signal,
          },
        );
        return {
          id: created.id,
          htmlUrl: created.html_url ?? "",
          event: payload.event,
          inlinePosted: 0,
          inlineMovedToBody: payload.comments.length,
        };
      }
      throw err;
    }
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

    if (options?.stdin !== undefined) {
      child.stdin.write(options.stdin, "utf8");
    }
    child.stdin.end();
  });
}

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
      const is422 = detail.includes("422") || detail.toLowerCase().includes("unprocessable");
      if (is422) {
        throw new GitHubHttpError(422, endpoint, `gh api ${endpoint} failed (422): ${detail}`);
      }
      const is404 = detail.includes("404") || detail.toLowerCase().includes("not found");
      if (is404) {
        throw new GitHubHttpError(404, endpoint, `gh api ${endpoint} failed (404): ${detail}`);
      }
      throw new Error(`gh api ${endpoint} failed (exit ${res.exitCode}): ${detail}`);
    }
    return JSON.parse(res.stdout) as T;
  }

  async resolveBotSlug(signal?: AbortSignal): Promise<string> {
    if (this.explicitBotLogin) return this.explicitBotLogin;
    if (this.cachedLogin) return this.cachedLogin;
    const user = await this.apiJson<{ login?: string }>("user", { signal });
    const login = (user.login ?? "").trim();
    if (!login) throw new Error("gh api user did not return a login.");
    this.cachedLogin = login;
    return login;
  }

  async testAuth(signal?: AbortSignal): Promise<AuthTestResult> {
    const login = await this.resolveBotSlug(signal);
    return {
      mode: this.mode,
      ok: true,
      login,
      botSlug: login,
      detail: `Authenticated via gh CLI as @${login} (fallback mode: reviews are posted as COMMENT).`,
    };
  }

  async listReposForOwners(
    owners: readonly string[],
    includeRepos: readonly string[],
    ignoreRepos: readonly string[],
    signal?: AbortSignal,
  ): Promise<RepoRef[]> {
    const collected: RepoRef[] = [];
    const uniqueOwners = new Set(owners.map((o) => o.trim()).filter(Boolean));
    for (const full of includeRepos) {
      const [owner] = full.split("/");
      if (owner) uniqueOwners.add(owner);
    }

    const authedLogin = (await this.resolveBotSlug(signal)).toLowerCase();
    for (const owner of uniqueOwners) {
      const endpoint =
        owner.toLowerCase() === authedLogin
          ? "user/repos?affiliation=owner&sort=updated&per_page=100"
          : `users/${encodeURIComponent(owner)}/repos?sort=updated&per_page=100`;
      const repos = await this.apiJson<
        Array<{
          name: string;
          full_name: string;
          private?: boolean;
          archived?: boolean;
          disabled?: boolean;
          default_branch?: string;
          owner?: { login?: string };
        }>
      >(endpoint, { signal });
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

  async getPullRequestContext(
    owner: string,
    repo: string,
    pullNumber: number,
    signal?: AbortSignal,
  ): Promise<PullRequestContext> {
    const base = `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const [pr, files, issueComments, reviewComments, reviews] = await Promise.all([
      this.apiJson<RawGitHubPr>(`${base}/pulls/${pullNumber}`, { signal }),
      this.apiJson<RawGitHubFile[]>(`${base}/pulls/${pullNumber}/files?per_page=100`, { signal }),
      this.apiJson<RawGitHubIssueComment[]>(`${base}/issues/${pullNumber}/comments?per_page=100`, {
        signal,
      }),
      this.apiJson<RawGitHubReviewComment[]>(`${base}/pulls/${pullNumber}/comments?per_page=100`, {
        signal,
      }),
      this.apiJson<RawGitHubReview[]>(`${base}/pulls/${pullNumber}/reviews?per_page=100`, {
        signal,
      }),
    ]);

    const repoGuidance: RepoGuidanceFile[] = [];
    for (const filePath of REPO_GUIDANCE_FILES) {
      try {
        const data = await this.apiJson<{
          type?: string;
          encoding?: string;
          content?: string;
        }>(
          `${base}/contents/${encodeURIComponent(filePath)}?ref=${encodeURIComponent(pr.head.sha)}`,
          { signal },
        );
        if (data.type === "file" && data.encoding === "base64" && data.content) {
          const decoded = Buffer.from(data.content, "base64").toString("utf8");
          repoGuidance.push({ path: filePath, content: decoded.slice(0, MAX_GUIDANCE_BYTES) });
        }
      } catch (err) {
        if (err instanceof GitHubHttpError && err.status === 404) continue;
      }
    }

    return buildPrContext(owner, repo, pr, files, issueComments, reviewComments, reviews, repoGuidance);
  }

  async submitPullRequestReview(
    owner: string,
    repo: string,
    pullNumber: number,
    payload: SubmitReviewPayload,
    signal?: AbortSignal,
  ): Promise<SubmitReviewResult> {
    // gh CLI runs under the operator's personal account; always post COMMENT to avoid self-review errors.
    const effectiveEvent: GitHubReviewEvent = "COMMENT";
    const endpoint = `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/reviews`;

    const requestBody: Record<string, unknown> = {
      commit_id: payload.commitId,
      event: effectiveEvent,
      body: payload.body,
      ...(payload.comments.length > 0 ? { comments: payload.comments } : {}),
    };

    try {
      const created = await this.apiJson<{ id: number; html_url?: string }>(endpoint, {
        method: "POST",
        body: requestBody,
        signal,
      });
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
        const created = await this.apiJson<{ id: number; html_url?: string }>(endpoint, {
          method: "POST",
          body: {
            commit_id: payload.commitId,
            event: effectiveEvent,
            body: fallbackBody,
          },
          signal,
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

function buildPrContext(
  owner: string,
  repo: string,
  pr: RawGitHubPr,
  files: RawGitHubFile[],
  issueComments: RawGitHubIssueComment[],
  reviewComments: RawGitHubReviewComment[],
  reviews: RawGitHubReview[],
  repoGuidance: RepoGuidanceFile[],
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
    files: files.map(
      (f): PullRequestFile => ({
        filename: f.filename,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
        changes: f.changes,
        patch: f.patch,
        previousFilename: f.previous_filename,
      }),
    ),
    issueComments: issueComments.map(
      (c): PullRequestComment => ({
        id: `issue:${c.id}`,
        numericId: c.id,
        kind: "issue",
        author: c.user?.login ?? "",
        authorType: c.user?.type ?? "User",
        body: c.body ?? "",
        createdAt: c.created_at,
        updatedAt: c.updated_at,
        htmlUrl: c.html_url,
      }),
    ),
    reviewComments: reviewComments.map(
      (c): PullRequestComment => ({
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
      }),
    ),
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
  };
}

async function readHttpErrorDetail(response: Response): Promise<string> {
  try {
    const text = (await response.text()).trim();
    if (!text) return response.statusText || "empty response";
    try {
      const parsed = JSON.parse(text) as { message?: string; errors?: unknown[] };
      if (parsed.message) {
        const extra = Array.isArray(parsed.errors) && parsed.errors.length > 0
          ? ` (${JSON.stringify(parsed.errors).slice(0, 200)})`
          : "";
        return `${parsed.message}${extra}`.slice(0, 350);
      }
    } catch {
      // Ignore JSON parse error.
    }
    return text.slice(0, 350);
  } catch {
    return response.statusText || "unreadable response";
  }
}
