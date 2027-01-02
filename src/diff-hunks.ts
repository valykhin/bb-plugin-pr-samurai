import { PLUGIN_IDENTITY } from "./identity.ts";
import type {
  DiffLineMap,
  DiffSide,
  FallbackInlineComment,
  FileDiffLineMap,
  GitHubInlineComment,
  InlineCommentCandidate,
  PullRequestFile,
} from "./types.ts";

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Normalize a relative repo path that an LLM may accidentally prefix with `./` or `a/`/`b/`. */
export function normalizeDiffPath(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");
}

/**
 * Parse a unified diff patch (as returned by GitHub's PR files API) into valid
 * `RIGHT` (new file) and `LEFT` (old file) line numbers along with their hunk index.
 */
export function parsePatchValidLines(path: string, patch: string | undefined): FileDiffLineMap {
  const rightLines = new Map<number, { hunkIndex: number }>();
  const leftLines = new Map<number, { hunkIndex: number }>();
  const normalizedPath = normalizeDiffPath(path);

  if (!patch) {
    return { path: normalizedPath, rightLines, leftLines };
  }

  const lines = patch.split(/\r?\n/);
  let oldLine = 0;
  let newLine = 0;
  let hunkIndex = -1;

  for (const rawLine of lines) {
    const hunkMatch = HUNK_HEADER_RE.exec(rawLine);
    if (hunkMatch) {
      oldLine = Number.parseInt(hunkMatch[1]!, 10);
      newLine = Number.parseInt(hunkMatch[3]!, 10);
      hunkIndex += 1;
      continue;
    }

    if (hunkIndex < 0) continue;
    if (rawLine.startsWith("\\")) {
      // "\ No newline at end of file" does not advance either side.
      continue;
    }

    const prefix = rawLine[0];
    if (prefix === "+") {
      rightLines.set(newLine, { hunkIndex });
      newLine += 1;
    } else if (prefix === "-") {
      leftLines.set(oldLine, { hunkIndex });
      oldLine += 1;
    } else if (prefix === " ") {
      leftLines.set(oldLine, { hunkIndex });
      rightLines.set(newLine, { hunkIndex });
      oldLine += 1;
      newLine += 1;
    }
  }

  return { path: normalizedPath, rightLines, leftLines };
}

/** Build a lookup map from normalized file path -> valid diff lines. */
export function buildDiffLineMap(files: readonly PullRequestFile[]): DiffLineMap {
  const map: DiffLineMap = new Map();
  for (const file of files) {
    const parsed = parsePatchValidLines(file.filename, file.patch);
    map.set(parsed.path, parsed);
  }
  return map;
}

/**
 * Annotate every line in a unified diff patch with its exact GitHub review line number
 * (`R<n>` for RIGHT/added/context lines, `L<n>` for LEFT/deleted lines) so the reviewer
 * agent can emit accurate inline coordinates.
 */
export function annotatePatchWithLineNumbers(patch: string): string {
  const lines = patch.split(/\r?\n/);
  const out: string[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  for (const rawLine of lines) {
    const hunkMatch = HUNK_HEADER_RE.exec(rawLine);
    if (hunkMatch) {
      oldLine = Number.parseInt(hunkMatch[1]!, 10);
      newLine = Number.parseInt(hunkMatch[3]!, 10);
      inHunk = true;
      out.push(rawLine);
      continue;
    }

    if (!inHunk || rawLine.startsWith("\\")) {
      out.push(rawLine);
      continue;
    }

    const prefix = rawLine[0];
    if (prefix === "+") {
      out.push(`R${newLine} | ${rawLine}`);
      newLine += 1;
    } else if (prefix === "-") {
      out.push(`L${oldLine} | ${rawLine}`);
      oldLine += 1;
    } else if (prefix === " ") {
      out.push(`R${newLine} | ${rawLine}`);
      oldLine += 1;
      newLine += 1;
    } else {
      out.push(rawLine);
    }
  }

  return out.join("\n");
}

export function resolveFileEntry(
  diffLineMap: DiffLineMap,
  candidatePath: string,
): FileDiffLineMap | undefined {
  const normalized = normalizeDiffPath(candidatePath);
  const direct = diffLineMap.get(normalized);
  if (direct) return direct;
  // Handle accidental git diff prefixes like `b/src/foo.ts` or `a/src/foo.ts`.
  if (normalized.startsWith("b/") || normalized.startsWith("a/")) {
    return diffLineMap.get(normalized.slice(2));
  }
  return undefined;
}

function getSideMap(file: FileDiffLineMap, side: DiffSide): Map<number, { hunkIndex: number }> {
  return side === "LEFT" ? file.leftLines : file.rightLines;
}

/**
 * Partition candidate inline comments into:
 * - `validInline`: strictly verified inside a PR diff hunk (safe for GitHub PR Reviews API)
 * - `fallbackToSummary`: comments whose file/line falls outside the diff hunks (moved to PR body so GitHub never returns 422)
 */
export function partitionInlineComments(
  candidates: readonly InlineCommentCandidate[],
  diffLineMap: DiffLineMap,
): {
  validInline: GitHubInlineComment[];
  fallbackToSummary: FallbackInlineComment[];
} {
  const validInline: GitHubInlineComment[] = [];
  const fallbackToSummary: FallbackInlineComment[] = [];

  for (const candidate of candidates) {
    const body = candidate.body.trim();
    if (!body) continue;

    const normalizedPath = normalizeDiffPath(candidate.path);
    const fileMap = resolveFileEntry(diffLineMap, normalizedPath);
    if (!fileMap) {
      fallbackToSummary.push({
        path: normalizedPath,
        line: candidate.line,
        side: candidate.side,
        severity: candidate.severity,
        body,
        reason: "file not present in PR diff",
      });
      continue;
    }

    if (fileMap.rightLines.size === 0 && fileMap.leftLines.size === 0) {
      fallbackToSummary.push({
        path: fileMap.path,
        line: candidate.line,
        side: candidate.side,
        severity: candidate.severity,
        body,
        reason: "file has no text diff patch (binary or truncated by GitHub)",
      });
      continue;
    }

    const sideMap = getSideMap(fileMap, candidate.side);
    const endEntry = Number.isInteger(candidate.line) ? sideMap.get(candidate.line) : undefined;
    if (!endEntry) {
      fallbackToSummary.push({
        path: fileMap.path,
        line: candidate.line,
        side: candidate.side,
        severity: candidate.severity,
        body,
        reason: `line ${candidate.line} (${candidate.side}) is outside diff hunks`,
      });
      continue;
    }

    const severityPrefix = formatSeverityTag(candidate.severity);
    const taggedBody = body.startsWith("**[") ? body : `${severityPrefix} ${body}`;
    const inlineMarker = `<!-- ${PLUGIN_IDENTITY.markerPrefix}:inline -->`;
    const formattedBody = taggedBody.includes(`<!-- ${PLUGIN_IDENTITY.markerPrefix}:`)
      ? taggedBody
      : `${taggedBody}\n${inlineMarker}`;

    const comment: GitHubInlineComment = {
      path: fileMap.path,
      line: candidate.line,
      side: candidate.side,
      body: formattedBody,
    };

    // Multi-line inline comments require start_line < line AND both lines inside the same hunk.
    if (
      candidate.startLine !== undefined &&
      Number.isInteger(candidate.startLine) &&
      candidate.startLine < candidate.line
    ) {
      const startEntry = sideMap.get(candidate.startLine);
      if (startEntry && startEntry.hunkIndex === endEntry.hunkIndex) {
        comment.start_line = candidate.startLine;
        comment.start_side = candidate.side;
      }
    }

    validInline.push(comment);
  }

  return { validInline, fallbackToSummary };
}

function formatSeverityTag(severity: InlineCommentCandidate["severity"]): string {
  switch (severity) {
    case "blocking":
      return "**[blocking]**";
    case "limited":
      return "**[limited]**";
    case "cosmetic":
      return "**[cosmetic]**";
    case "question":
      return "**[question]**";
  }
}
