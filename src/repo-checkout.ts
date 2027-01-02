import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const SAFE_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const SAFE_RUN_ID_RE = /^[A-Za-z0-9_-]+$/;
const DEFAULT_GIT_TIMEOUT_MS = 120_000;

export interface PreparedPrCheckout {
  worktreeDir: string;
  bareDir: string;
  headSha: string;
  baseSha: string;
  cleanup: () => Promise<void>;
}

export interface GitExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface GitExecFn {
  (
    args: readonly string[],
    options?: {
      cwd?: string;
      env?: NodeJS.ProcessEnv;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<GitExecResult>;
}

export interface PrepareCheckoutOptions {
  owner: string;
  repo: string;
  pullNumber: number;
  headSha: string;
  baseSha: string;
  baseRef: string;
  lastReviewedSha?: string | null;
  runId: string;
  token?: string | null;
  /** Override clone URL (useful for local bare-repo tests). Defaults to https://github.com/<owner>/<repo>.git */
  remoteUrl?: string;
  /** Override base storage root. Defaults to ~/.bb/plugins/pr-samurai */
  cacheRootDir?: string;
  gitExec?: GitExecFn;
  signal?: AbortSignal;
}

const repoMutexes = new Map<string, Promise<void>>();

async function withRepoLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = repoMutexes.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((res) => {
    release = res;
  });
  const chained = previous.then(() => current);
  repoMutexes.set(key, chained);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (repoMutexes.get(key) === chained) {
      repoMutexes.delete(key);
    }
  }
}

export function sanitizeGitOutput(text: string): string {
  return text
    .replace(/AUTHORIZATION:\s*basic\s+[A-Za-z0-9+/=]+/gi, "AUTHORIZATION: basic [REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/https?:\/\/[^/\s@]+@/gi, "https://[REDACTED]@")
    .replace(/\bgithub_pat_[A-Za-z0-9_]+\b/g, "[REDACTED_TOKEN]")
    .replace(/\bgh[psour]_[A-Za-z0-9_]+\b/g, "[REDACTED_TOKEN]");
}

/** Run `git` directly via child_process.spawn with shell disabled. */
export function defaultGitExec(
  args: readonly string[],
  options?: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<GitExecResult> {
  if (options?.signal?.aborted) {
    return Promise.reject(new Error("git command aborted"));
  }
  const timeoutMs = options?.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("git", [...args], {
      cwd: options?.cwd,
      env: options?.env ?? process.env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      rejectPromise(new Error(`git ${args[0] ?? ""} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      rejectPromise(new Error("git command aborted"));
    };
    options?.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options?.signal?.removeEventListener("abort", onAbort);
      rejectPromise(err);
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
  });
}

/** Sanitized base env for local-only git commands (never contains auth tokens or trace vars). */
function buildLocalGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (
      upper.startsWith("GIT_TRACE") ||
      upper === "GIT_CURL_VERBOSE" ||
      upper === "GIT_CONFIG_PARAMETERS" ||
      upper === "GIT_CONFIG_COUNT" ||
      upper.startsWith("GIT_CONFIG_KEY_") ||
      upper.startsWith("GIT_CONFIG_VALUE_")
    ) {
      continue;
    }
    env[k] = v;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_ASKPASS = "";
  return env;
}

/** Scoped network env carrying the short-lived token ONLY for remote `git fetch` calls. */
function buildNetworkGitEnv(
  baseEnv: NodeJS.ProcessEnv,
  token: string | null | undefined,
  remoteUrl: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  const cleanToken = (token ?? "").trim();
  if (cleanToken && remoteUrl.startsWith("https://github.com/")) {
    const basic = Buffer.from(`x-access-token:${cleanToken}`, "utf8").toString("base64");
    env.GIT_CONFIG_COUNT = "2";
    env.GIT_CONFIG_KEY_0 = "credential.helper";
    env.GIT_CONFIG_VALUE_0 = "";
    env.GIT_CONFIG_KEY_1 = "http.https://github.com/.extraheader";
    env.GIT_CONFIG_VALUE_1 = `AUTHORIZATION: basic ${basic}`;
  }
  return env;
}

function assertSafeInput(options: PrepareCheckoutOptions): void {
  if (!SAFE_SEGMENT_RE.test(options.owner) || options.owner === "." || options.owner === "..") {
    throw new Error(`Unsafe repository owner: ${options.owner}`);
  }
  if (!SAFE_SEGMENT_RE.test(options.repo) || options.repo === "." || options.repo === "..") {
    throw new Error(`Unsafe repository name: ${options.repo}`);
  }
  if (!FULL_SHA_RE.test(options.headSha)) {
    throw new Error(`Invalid PR headSha: ${options.headSha}`);
  }
  if (!FULL_SHA_RE.test(options.baseSha)) {
    throw new Error(`Invalid PR baseSha: ${options.baseSha}`);
  }
  if (!SAFE_RUN_ID_RE.test(options.runId)) {
    throw new Error(`Unsafe runId: ${options.runId}`);
  }
}

async function hasCommit(
  gitExec: GitExecFn,
  bareDir: string,
  sha: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<boolean> {
  const res = await gitExec(["--git-dir", bareDir, "cat-file", "-e", `${sha}^{commit}`], {
    env,
    signal,
    timeoutMs: 15_000,
  });
  return res.exitCode === 0;
}

async function removeWorktreeBestEffort(
  gitExec: GitExecFn,
  safeGitFlags: readonly string[],
  bareDir: string,
  worktreeDir: string,
  localEnv: NodeJS.ProcessEnv,
  strictRemoval: boolean,
): Promise<void> {
  try {
    await gitExec(
      [...safeGitFlags, "--git-dir", bareDir, "worktree", "remove", "--force", worktreeDir],
      { env: localEnv, timeoutMs: 30_000 },
    );
  } catch {
    // Fallback rmSync below removes the directory.
  }

  let removalError: unknown = null;
  if (existsSync(worktreeDir)) {
    try {
      rmSync(worktreeDir, { recursive: true, force: true });
    } catch {
      await new Promise((r) => setTimeout(r, 250));
      try {
        rmSync(worktreeDir, { recursive: true, force: true });
      } catch (err) {
        removalError = err;
      }
    }
  }

  try {
    await gitExec([...safeGitFlags, "--git-dir", bareDir, "worktree", "prune"], {
      env: localEnv,
      timeoutMs: 15_000,
    });
  } catch {
    // Best-effort prune
  }

  if (strictRemoval && existsSync(worktreeDir)) {
    const detail = removalError instanceof Error ? removalError.message : "directory still exists";
    throw new Error(`Could not remove temporary worktree ${worktreeDir}: ${detail}`);
  }
}

/**
 * Prepare a clean, single-use detached git worktree at `headSha` backed by a cached bare mirror.
 *
 * Security invariants:
 * - `git init --bare --template=` avoids inheriting global hook templates; `core.hooksPath`,
 *   `core.fsmonitor`, `core.symlinks`, `submodule.recurse`, and LFS smudge filters are persisted
 *   in `bareDir/config` so subsequent read-only `git` commands in the worktree remain hardened.
 * - Auth tokens are scoped strictly to remote `git fetch` calls via `GIT_CONFIG_COUNT` env vars,
 *   never passed to local git commands or held in `cleanup()`, never written to `.git/config`,
 *   and redacted from all error outputs.
 * - Full (non-promisor) fetches guarantee offline `git diff`/`git show` in private repos without
 *   failing on lazy blob downloads.
 * - Per-repo serialization prevents concurrent `git fetch` / `git worktree` lock races.
 */
export async function preparePrCheckout(
  options: PrepareCheckoutOptions,
): Promise<PreparedPrCheckout> {
  assertSafeInput(options);

  const gitExec = options.gitExec ?? defaultGitExec;
  const cacheRoot = resolve(
    options.cacheRootDir ?? join(homedir(), ".bb", "plugins", "pr-samurai"),
  );
  const emptyHooksDir = join(cacheRoot, "empty-hooks");
  const bareDir = join(
    cacheRoot,
    "repos",
    options.owner.toLowerCase(),
    `${options.repo.toLowerCase()}.git`,
  );
  const worktreesRoot = join(cacheRoot, "worktrees");
  const worktreeDir = join(worktreesRoot, options.runId);
  const remoteUrl =
    options.remoteUrl ?? `https://github.com/${options.owner}/${options.repo}.git`;
  const localEnv = buildLocalGitEnv();
  const lockKey = `${options.owner.toLowerCase()}/${options.repo.toLowerCase()}`;

  const safeGitFlags = [
    "-c",
    `core.hooksPath=${emptyHooksDir}`,
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.symlinks=false",
    "-c",
    "submodule.recurse=false",
    "-c",
    "filter.lfs.smudge=",
    "-c",
    "filter.lfs.process=",
    "-c",
    "filter.lfs.required=false",
  ];

  await withRepoLock(lockKey, async () => {
    const networkEnv = buildNetworkGitEnv(localEnv, options.token, remoteUrl);
    mkdirSync(emptyHooksDir, { recursive: true });
    mkdirSync(join(cacheRoot, "repos", options.owner.toLowerCase()), { recursive: true });
    mkdirSync(worktreesRoot, { recursive: true });

    if (!existsSync(join(bareDir, "HEAD"))) {
      mkdirSync(bareDir, { recursive: true });
      const initRes = await gitExec(
        [
          ...safeGitFlags,
          "-c",
          "init.defaultBranch=main",
          "init",
          "--bare",
          "--template=",
          bareDir,
        ],
        { env: localEnv, signal: options.signal },
      );
      if (initRes.exitCode !== 0) {
        throw new Error(`git init --bare failed: ${sanitizeGitOutput(initRes.stderr.trim())}`);
      }
    }

    // Set origin URL idempotently (recovers cleanly if an earlier init was interrupted before
    // configuring origin, and never stores credentials in .git/config).
    const remoteRes = await gitExec(
      ["--git-dir", bareDir, "config", "remote.origin.url", remoteUrl],
      { env: localEnv, signal: options.signal },
    );
    if (remoteRes.exitCode !== 0) {
      throw new Error(
        `git config remote.origin.url failed: ${sanitizeGitOutput(remoteRes.stderr.trim())}`,
      );
    }

    // Persist hardening settings into bareDir/config so subsequent read-only `git` commands in
    // detached worktrees stay locked down and clear any legacy promisor/partial-clone flags.
    const persistentConfigs: Array<[string, string]> = [
      ["core.hooksPath", emptyHooksDir],
      ["core.fsmonitor", "false"],
      ["core.symlinks", "false"],
      ["submodule.recurse", "false"],
      ["filter.lfs.smudge", ""],
      ["filter.lfs.process", ""],
      ["filter.lfs.required", "false"],
    ];
    for (const [k, v] of persistentConfigs) {
      await gitExec(["--git-dir", bareDir, "config", k, v], {
        env: localEnv,
        signal: options.signal,
      });
    }
    await gitExec(["--git-dir", bareDir, "config", "--unset-all", "remote.origin.promisor"], {
      env: localEnv,
      signal: options.signal,
    }).catch(() => undefined);
    await gitExec(
      ["--git-dir", bareDir, "config", "--unset-all", "remote.origin.partialclonefilter"],
      { env: localEnv, signal: options.signal },
    ).catch(() => undefined);

    const [haveHead, haveBase] = await Promise.all([
      hasCommit(gitExec, bareDir, options.headSha, localEnv, options.signal),
      hasCommit(gitExec, bareDir, options.baseSha, localEnv, options.signal),
    ]);

    if (!haveHead || !haveBase) {
      const refspecs: string[] = [];
      if (options.pullNumber > 0) {
        refspecs.push(
          `+refs/pull/${options.pullNumber}/head:refs/pr-samurai/pr-${options.pullNumber}`,
        );
      }
      if (options.baseRef && !options.baseRef.includes("..") && !/\s/.test(options.baseRef)) {
        refspecs.push(`+refs/heads/${options.baseRef}:refs/pr-samurai/base-${options.baseRef}`);
      }

      const fetchBaseArgs = [...safeGitFlags, "--git-dir", bareDir, "fetch", "--no-tags", "--quiet"];

      if (refspecs.length > 0) {
        const res = await gitExec([...fetchBaseArgs, "origin", ...refspecs], {
          env: networkEnv,
          signal: options.signal,
        });
        if (res.exitCode !== 0) {
          const shaRes = await gitExec(
            [...fetchBaseArgs, "origin", options.headSha, options.baseSha],
            { env: networkEnv, signal: options.signal },
          );
          if (shaRes.exitCode !== 0) {
            throw new Error(
              `git fetch failed for ${options.owner}/${options.repo}#${options.pullNumber}: ${sanitizeGitOutput(
                (shaRes.stderr || res.stderr).trim(),
              )}`,
            );
          }
        }
      }

      if (!(await hasCommit(gitExec, bareDir, options.headSha, localEnv, options.signal))) {
        const headRes = await gitExec([...fetchBaseArgs, "origin", options.headSha], {
          env: networkEnv,
          signal: options.signal,
        });
        if (headRes.exitCode !== 0) {
          throw new Error(
            `git fetch headSha ${options.headSha.slice(0, 7)} failed: ${sanitizeGitOutput(
              headRes.stderr.trim(),
            )}`,
          );
        }
      }
      if (!(await hasCommit(gitExec, bareDir, options.baseSha, localEnv, options.signal))) {
        await gitExec([...fetchBaseArgs, "origin", options.baseSha], {
          env: networkEnv,
          signal: options.signal,
        }).catch(() => undefined);
      }
    }

    // Best-effort fetch of previous reviewed SHA so `git diff <prev>...<head>` works offline in worktree.
    if (
      options.lastReviewedSha &&
      FULL_SHA_RE.test(options.lastReviewedSha) &&
      !(await hasCommit(gitExec, bareDir, options.lastReviewedSha, localEnv, options.signal))
    ) {
      await gitExec(
        [
          ...safeGitFlags,
          "--git-dir",
          bareDir,
          "fetch",
          "--no-tags",
          "--quiet",
          "origin",
          options.lastReviewedSha,
        ],
        { env: networkEnv, signal: options.signal, timeoutMs: 30_000 },
      ).catch(() => undefined);
    }

    if (existsSync(worktreeDir)) {
      await removeWorktreeBestEffort(gitExec, safeGitFlags, bareDir, worktreeDir, localEnv, false);
    }

    try {
      const addRes = await gitExec(
        [
          ...safeGitFlags,
          "--git-dir",
          bareDir,
          "worktree",
          "add",
          "--detach",
          "--force",
          worktreeDir,
          options.headSha,
        ],
        { env: localEnv, signal: options.signal },
      );
      if (addRes.exitCode !== 0) {
        throw new Error(
          `git worktree add failed at ${options.headSha.slice(0, 7)}: ${sanitizeGitOutput(
            addRes.stderr.trim(),
          )}`,
        );
      }
    } catch (err) {
      // Clean up any partial directory created before abort/timeout/failure so worktrees never leak.
      await removeWorktreeBestEffort(gitExec, safeGitFlags, bareDir, worktreeDir, localEnv, false);
      throw err;
    }
  });

  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    await withRepoLock(lockKey, async () => {
      await removeWorktreeBestEffort(gitExec, safeGitFlags, bareDir, worktreeDir, localEnv, true);
    });
  };

  return {
    worktreeDir,
    bareDir,
    headSha: options.headSha,
    baseSha: options.baseSha,
    cleanup,
  };
}
