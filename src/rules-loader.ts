import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expandHomePath } from "./github-auth.ts";
import type { PullRequestFile, RepoGuidanceFile } from "./types.ts";

const DOC_EXTENSION_RE = /\.(md|mdx|markdown|rst|adoc|txt)$/i;
const DOC_PATH_RE = /(^|\/)(docs?|documentation|adr|rfc|changelog|readme|license)\b/i;
const MAX_RULE_FILE_BYTES = 18_000;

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
 * Load applicable Castframe review rules (read-only from disk when castframePath is configured)
 * and combine them with read-only repo guidance files (AGENTS.md / CLAUDE.md fetched at headSha).
 */
export function loadReviewRules(options: {
  castframePath: string | null;
  files: readonly PullRequestFile[];
  repoGuidance: readonly RepoGuidanceFile[];
}): LoadedReviewRules {
  const classification = classifyDiffFiles(options.files);
  const castframeRules: Array<{ label: string; content: string }> = [];
  const sourcesUsed: string[] = [];

  if (options.castframePath) {
    const root = expandHomePath(options.castframePath);
    const candidates: Array<{ label: string; relPath: string }> = [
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

    for (const candidate of candidates) {
      const fullPath = join(root, candidate.relPath);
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
