import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_HTTP_TIMEOUT_MS,
  createRequestSignal,
  expandHomePath,
  type FetchLike,
} from "./github-auth.ts";
import { PLUGIN_IDENTITY } from "./identity.ts";
import type { PullRequestFile, RepoGuidanceFile } from "./types.ts";

const DOC_EXTENSION_RE = /\.(md|mdx|markdown|rst|adoc|txt)$/i;
const DOC_PATH_RE = /(^|\/)(docs?|documentation|adr|rfc|changelog|readme|license)\b/i;
const MAX_RULE_FILE_BYTES = 18_000;

const SEMVER_TAG_RE = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const LOCAL_PATH_RE = /^(?:[a-zA-Z]:[\\/]|\\\\|~(?:[\\/]|$)|\/|\.\.?[\\/])/;
const GITHUB_URL_RE =
  /^https?:\/\/github\.com\/([a-zA-Z0-9._-]+)\/([a-zA-Z0-9._-]+?)(?:\.git)?(?:\/tree\/([^?#]+?))?\/?$/i;
const EXPLICIT_REPO_REF_RE =
  /^(?:github:)?([a-zA-Z0-9._-]+)\/([a-zA-Z0-9._-]+)(?:@([a-zA-Z0-9._/-]+))?$/;

const IMMUTABLE_CACHE_TTL_MS = 24 * 60 * 60_000;
const BRANCH_CACHE_TTL_MS = 15 * 60_000;

interface RemoteRuleCacheEntry {
  content: string | null;
  expiresAtMs: number;
}

const remoteRuleCache = new Map<string, RemoteRuleCacheEntry>();

export function clearRemoteRulesCache(): void {
  remoteRuleCache.clear();
}

export type CastframeSource =
  | { kind: "local"; path: string }
  | { kind: "github"; owner: string; repo: string; ref: string };

export interface DiffClassification {
  hasCode: boolean;
  hasDocs: boolean;
  codeFiles: string[];
  docFiles: string[];
}

export interface LoadedReviewRules {
  classification: DiffClassification;
  castframeRules: Array<{ label: string; content: string }>;
  repoGuidance: RepoGuidanceFile[];
  sourcesUsed: string[];
}

interface RuleCandidate {
  label: string;
  relPath: string;
}

/**
 * Parse `castframePath` as either:
 * - a bare version/tag/ref (e.g. `v0.58.0`, `0.58.0`, `main`, or 40-char SHA) against `defaultRepo`,
 * - an explicit GitHub repo/ref (`owner/repo@v0.58.0`, `github:owner/repo@ref`, or `https://github.com/owner/repo[/tree/ref]`),
 * - or a local filesystem path (`D:\projects\castframe`, `~/castframe`, `./castframe`).
 */
export function parseCastframeSource(
  raw: string | null | undefined,
  defaultRepo: string = PLUGIN_IDENTITY.defaultCastframeRepo,
): CastframeSource | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;

  if (LOCAL_PATH_RE.test(trimmed)) {
    return { kind: "local", path: expandHomePath(trimmed) };
  }

  const urlMatch = GITHUB_URL_RE.exec(trimmed);
  if (urlMatch) {
    const owner = urlMatch[1]!;
    const repo = urlMatch[2]!;
    const ref = (urlMatch[3] ?? "main").replace(/^\/+|\/+$/g, "") || "main";
    return { kind: "github", owner, repo, ref };
  }

  if (trimmed.startsWith("github:") || trimmed.includes("@")) {
    const repoMatch = EXPLICIT_REPO_REF_RE.exec(trimmed);
    if (repoMatch) {
      const owner = repoMatch[1]!;
      const repo = repoMatch[2]!;
      const ref = normalizeGitRef(repoMatch[3] ?? "main");
      return { kind: "github", owner, repo, ref };
    }
  }

  if (SEMVER_TAG_RE.test(trimmed) || FULL_SHA_RE.test(trimmed) || trimmed === "main") {
    const [defaultOwner, defaultName] = defaultRepo.split("/");
    if (defaultOwner && defaultName) {
      return {
        kind: "github",
        owner: defaultOwner,
        repo: defaultName,
        ref: normalizeGitRef(trimmed),
      };
    }
  }

  return { kind: "local", path: expandHomePath(trimmed) };
}

function normalizeGitRef(rawRef: string): string {
  const trimmed = rawRef.trim();
  if (!trimmed) return "main";
  if (/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(trimmed)) {
    return `v${trimmed}`;
  }
  return trimmed;
}

function selectRuleCandidates(classification: DiffClassification): RuleCandidate[] {
  const candidates: RuleCandidate[] = [
    {
      label: "Castframe change-review-method",
      relPath: ".agents/skills/references/change-review-method.md",
    },
  ];

  if (classification.hasCode || !classification.hasDocs) {
    candidates.push(
      {
        label: "Castframe code-review",
        relPath: ".agents/skills/code-review/SKILL.md",
      },
      {
        label: "Castframe engineering-review-axes",
        relPath: ".agents/skills/references/engineering-review-axes.md",
      },
    );
  }

  if (classification.hasDocs) {
    candidates.push({
      label: "Castframe document-review",
      relPath: ".agents/skills/document-review/SKILL.md",
    });
  }

  return candidates;
}

/** Classify PR files into code vs documentation files to pick the right review rules. */
export function classifyDiffFiles(files: readonly PullRequestFile[]): DiffClassification {
  const codeFiles: string[] = [];
  const docFiles: string[] = [];

  for (const file of files) {
    const path = file.filename.replace(/\\/g, "/");
    if (DOC_EXTENSION_RE.test(path) || DOC_PATH_RE.test(path)) {
      docFiles.push(path);
    } else {
      codeFiles.push(path);
    }
  }

  return {
    hasCode: codeFiles.length > 0,
    hasDocs: docFiles.length > 0,
    codeFiles,
    docFiles,
  };
}

/**
 * Synchronously load Castframe review rules from a local checkout path
 * and combine them with read-only repo guidance files (AGENTS.md / CLAUDE.md fetched at baseSha).
 */
export function loadReviewRules(options: {
  castframePath: string | null;
  files: readonly PullRequestFile[];
  repoGuidance: readonly RepoGuidanceFile[];
}): LoadedReviewRules {
  const classification = classifyDiffFiles(options.files);
  const castframeRules: Array<{ label: string; content: string }> = [];
  const sourcesUsed: string[] = [];

  const source = parseCastframeSource(options.castframePath);
  if (source?.kind === "local") {
    const candidates = selectRuleCandidates(classification);
    for (const candidate of candidates) {
      const fullPath = join(source.path, candidate.relPath);
      if (!existsSync(fullPath)) continue;
      try {
        const content = readFileSync(fullPath, "utf8").trim().slice(0, MAX_RULE_FILE_BYTES);
        if (content) {
          castframeRules.push({ label: candidate.label, content });
          sourcesUsed.push(candidate.label);
        }
      } catch {
        // Ignore unreadable optional rule file; reported implicitly by omission from sourcesUsed.
      }
    }
  }

  for (const guidance of options.repoGuidance) {
    sourcesUsed.push(`repo:${guidance.path}`);
  }

  return {
    classification,
    castframeRules,
    repoGuidance: [...options.repoGuidance],
    sourcesUsed,
  };
}

/**
 * Load Castframe review rules from either a local checkout or a versioned GitHub ref
 * (`raw.githubusercontent.com/<owner>/<repo>/<ref>/.agents/skills/...`) with in-memory TTL caching.
 */
export async function loadReviewRulesAsync(options: {
  castframePath: string | null;
  files: readonly PullRequestFile[];
  repoGuidance: readonly RepoGuidanceFile[];
  fetchImpl?: FetchLike;
  signal?: AbortSignal;
  onWarn?: (message: string) => void;
  defaultCastframeRepo?: string;
}): Promise<LoadedReviewRules> {
  const source = parseCastframeSource(options.castframePath, options.defaultCastframeRepo);
  if (!source || source.kind === "local") {
    return loadReviewRules(options);
  }

  const classification = classifyDiffFiles(options.files);
  const candidates = selectRuleCandidates(classification);
  const fetchImpl = options.fetchImpl ?? fetch;
  const isImmutable = SEMVER_TAG_RE.test(source.ref) || FULL_SHA_RE.test(source.ref);
  const ttlMs = isImmutable ? IMMUTABLE_CACHE_TTL_MS : BRANCH_CACHE_TTL_MS;
  const encodedRef = source.ref
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");

  const fetched = await Promise.all(
    candidates.map(async (candidate) => {
      const url = `https://raw.githubusercontent.com/${encodeURIComponent(source.owner)}/${encodeURIComponent(source.repo)}/${encodedRef}/${candidate.relPath}`;
      const cached = remoteRuleCache.get(url);
      if (cached && cached.expiresAtMs > Date.now()) {
        return { candidate, content: cached.content };
      }

      try {
        const res = await fetchImpl(url, {
          method: "GET",
          signal: createRequestSignal(options.signal, DEFAULT_HTTP_TIMEOUT_MS),
          headers: { "User-Agent": PLUGIN_IDENTITY.userAgent },
        });
        if (!res.ok) {
          if (res.status === 404) {
            remoteRuleCache.set(url, { content: null, expiresAtMs: Date.now() + BRANCH_CACHE_TTL_MS });
          }
          options.onWarn?.(
            `Could not fetch ${candidate.label} from ${source.owner}/${source.repo}@${source.ref} (HTTP ${res.status})`,
          );
          return { candidate, content: null };
        }
        const text = (await res.text()).trim().slice(0, MAX_RULE_FILE_BYTES);
        const content = text || null;
        remoteRuleCache.set(url, { content, expiresAtMs: Date.now() + ttlMs });
        return { candidate, content };
      } catch (err) {
        options.onWarn?.(
          `Failed to fetch ${candidate.label} from ${source.owner}/${source.repo}@${source.ref}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        return { candidate, content: null };
      }
    }),
  );

  const castframeRules: Array<{ label: string; content: string }> = [];
  const sourcesUsed: string[] = [];
  for (const item of fetched) {
    if (!item.content) continue;
    const labelWithRef = `${item.candidate.label} (${source.ref})`;
    castframeRules.push({ label: labelWithRef, content: item.content });
    sourcesUsed.push(labelWithRef);
  }

  for (const guidance of options.repoGuidance) {
    sourcesUsed.push(`repo:${guidance.path}`);
  }

  return {
    classification,
    castframeRules,
    repoGuidance: [...options.repoGuidance],
    sourcesUsed,
  };
}
