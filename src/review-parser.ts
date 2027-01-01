import { z } from "zod";
import { partitionInlineComments } from "./diff-hunks.ts";
import { PLUGIN_IDENTITY } from "./identity.ts";
import type {
  AuthMode,
  DiffLineMap,
  FallbackInlineComment,
  GitHubInlineComment,
  GitHubReviewEvent,
  ParsedReviewOutput,
  ResolvedReviewLanguage,
  ReviewVerdict,
} from "./types.ts";

const inlineCommentSchema = z.object({
  path: z.string().min(1),
  line: z.coerce.number().int().positive(),
  side: z.enum(["LEFT", "RIGHT"]).default("RIGHT"),
  startLine: z.coerce.number().int().positive().optional(),
  severity: z.enum(["blocking", "limited", "cosmetic", "question"]).default("limited"),
  body: z.string().min(1),
});

const reviewerJsonSchema = z.object({
  verdict: z.enum(["can_merge", "needs_changes", "blocked", "comment_only"]),
  reply: z.string().default(""),
  summary: z.string().default(""),
  inlineComments: z.array(inlineCommentSchema).default([]),
  coverage: z.array(z.string()).default([]),
  followUpQuestions: z.array(z.string()).default([]),
});

const FENCE_OPEN_RE = /^[ \t]*(`{3,})([^`\r\n]*)$/;

/**
 * Scan Markdown fenced code blocks line-by-line so non-JSON code blocks (e.g. ```ts ... ```)
 * consume their own closing fences and never desynchronize a subsequent ```json block.
 */
function extractJsonFenceCandidates(text: string): string[] {
  const lines = text.split(/\r?\n/);
  const candidates: string[] = [];
  let activeTicks = 0;
  let activeLang = "";
  let buffer: string[] = [];

  for (const line of lines) {
    if (activeTicks === 0) {
      const openMatch = FENCE_OPEN_RE.exec(line);
      if (openMatch) {
        activeTicks = openMatch[1]!.length;
        activeLang = openMatch[2]!.trim().toLowerCase();
        buffer = [];
      }
      continue;
    }

    const trimmed = line.trim();
    if (trimmed.length >= activeTicks && /^`+$/.test(trimmed)) {
      if (activeLang === "" || activeLang === "json") {
        const body = buffer.join("\n").trim();
        if (body) candidates.push(body);
      }
      activeTicks = 0;
      activeLang = "";
      buffer = [];
      continue;
    }

    buffer.push(line);
  }

  return candidates;
}

/**
 * Parse structured reviewer output from the BB agent's final assistant reply.
 * Falls back cleanly to a `comment_only` review if the agent replied with plain Markdown.
 */
export function parseReviewerOutput(rawOutput: string): ParsedReviewOutput {
  const trimmed = rawOutput.trim();
  if (!trimmed) {
    throw new Error("Reviewer thread returned an empty response.");
  }

  const candidates = extractJsonFenceCandidates(trimmed);

  // Also consider raw JSON if the response itself starts with `{`.
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  // Prefer the last valid JSON block matching our schema (models sometimes show draft blocks earlier).
  for (let i = candidates.length - 1; i >= 0; i--) {
    const candidate = candidates[i]!;
    try {
      const parsedJson: unknown = JSON.parse(candidate);
      const checked = reviewerJsonSchema.safeParse(parsedJson);
      if (checked.success) {
        return {
          verdict: checked.data.verdict,
          reply: checked.data.reply.trim(),
          summary: checked.data.summary.trim(),
          inlineComments: checked.data.inlineComments.map((c) => ({
            path: c.path,
            line: c.line,
            side: c.side,
            startLine: c.startLine,
            severity: c.severity,
            body: c.body.trim(),
          })),
          coverage: checked.data.coverage.map((x) => x.trim()).filter(Boolean),
          followUpQuestions: checked.data.followUpQuestions.map((x) => x.trim()).filter(Boolean),
          rawFallback: false,
        };
      }
    } catch {
      // Try next candidate block.
    }
  }

  // Graceful fallback: never crash or lose the review if the model responded in plain prose.
  return {
    verdict: "comment_only",
    reply: "",
    summary: trimmed,
    inlineComments: [],
    coverage: ["Reviewer returned unstructured text; posted as a general COMMENT review."],
    followUpQuestions: [],
    rawFallback: true,
  };
}

/** Map internal review verdict + auth mode to GitHub's PR Review event. */
export function resolveGitHubReviewEvent(
  verdict: ReviewVerdict,
  authMode: AuthMode,
): GitHubReviewEvent {
  if (authMode === "gh-cli") {
    return "COMMENT";
  }
  switch (verdict) {
    case "can_merge":
      return "APPROVE";
    case "needs_changes":
    case "blocked":
      return "REQUEST_CHANGES";
    case "comment_only":
      return "COMMENT";
  }
}

export interface FormattedGitHubReview {
  event: GitHubReviewEvent;
  body: string;
  comments: GitHubInlineComment[];
  relocatedInlineCount: number;
}

export function formatReviewForGitHub(options: {
  parsed: ParsedReviewOutput;
  diffLineMap: DiffLineMap;
  headSha: string;
  authMode: AuthMode;
  language: ResolvedReviewLanguage;
  rulesUsed: readonly string[];
  truncatedFiles: readonly string[];
  binaryOrPatchlessFiles: readonly string[];
  filesPaginationTruncated?: boolean;
}): FormattedGitHubReview {
  const {
    parsed,
    diffLineMap,
    headSha,
    authMode,
    language,
    rulesUsed,
    truncatedFiles,
    binaryOrPatchlessFiles,
    filesPaginationTruncated,
  } = options;

  const { validInline, fallbackToSummary } = partitionInlineComments(
    parsed.inlineComments,
    diffLineMap,
  );

  const event = resolveGitHubReviewEvent(parsed.verdict, authMode);
  const ru = language === "ru";

  const lines: string[] = [];

  if (parsed.reply) {
    lines.push(parsed.reply, "");
  }

  const verdictLabel = formatVerdictBadge(parsed.verdict, ru);
  const eventNote =
    authMode === "gh-cli" && parsed.verdict !== "comment_only"
      ? ru
        ? " _(gh CLI fallback: отправлено как `COMMENT`)_"
        : " _(gh CLI fallback: posted as `COMMENT`)_"
      : "";

  lines.push(
    `**${ru ? "Вердикт" : "Verdict"}:** ${verdictLabel}${eventNote} · **HEAD:** \`${headSha}\``,
  );

  if (parsed.summary) {
    lines.push("", `### ${ru ? "Общие замечания" : "Summary"}`, "", parsed.summary);
  }

  if (fallbackToSummary.length > 0) {
    lines.push(
      "",
      `### ${ru ? "Дополнительные замечания по файлам (вне diff hunk)" : "Additional file notes (outside diff hunks)"}`,
      "",
    );
    for (const item of fallbackToSummary) {
      lines.push(formatFallbackLine(item));
    }
  }

  if (parsed.followUpQuestions.length > 0) {
    lines.push("", `### ${ru ? "Вопросы" : "Questions"}`, "");
    for (const q of parsed.followUpQuestions) {
      lines.push(`- ${q}`);
    }
  }

  const coverageItems = [...parsed.coverage];
  if (rulesUsed.length > 0) {
    coverageItems.push(
      ru
        ? `Применённые правила: ${rulesUsed.join(", ")}`
        : `Rules applied: ${rulesUsed.join(", ")}`,
    );
  }
  if (filesPaginationTruncated) {
    coverageItems.push(
      ru
        ? "Список файлов PR достиг лимита пагинации (загружены только первые 300 файлов)."
        : "PR file list hit the pagination cap (only the first 300 files were fetched).",
    );
  }
  if (truncatedFiles.length > 0) {
    coverageItems.push(
      ru
        ? `Не полностью проверены из-за лимита диффа: ${truncatedFiles.join(", ")}`
        : `Truncated/omitted due to diff size cap: ${truncatedFiles.join(", ")}`,
    );
  }
  if (binaryOrPatchlessFiles.length > 0) {
    coverageItems.push(
      ru
        ? `Без текстового патча (бинарные или скрыты GitHub): ${binaryOrPatchlessFiles.join(", ")}`
        : `No text patch (binary or omitted by GitHub): ${binaryOrPatchlessFiles.join(", ")}`,
    );
  }
  if (validInline.length > 0) {
    coverageItems.push(
      ru
        ? `Inline-комментариев привязано к строкам диффа: ${validInline.length}`
        : `Inline comments attached to diff lines: ${validInline.length}`,
    );
  }

  lines.push("", `### ${ru ? "Покрытие (Coverage)" : "Coverage"}`, "");
  if (coverageItems.length > 0) {
    for (const item of coverageItems) {
      lines.push(`- ${item}`);
    }
  } else {
    lines.push(
      ru
        ? "- Статический read-only анализ диффа (тесты и код из PR не запускались)."
        : "- Read-only static diff review (PR code and test suites were not executed).",
    );
  }

  lines.push("", `<!-- ${PLUGIN_IDENTITY.markerPrefix}:sha=${headSha}:verdict=${parsed.verdict} -->`);

  return {
    event,
    body: lines.join("\n"),
    comments: validInline,
    relocatedInlineCount: fallbackToSummary.length,
  };
}

function formatVerdictBadge(verdict: ReviewVerdict, ru: boolean): string {
  switch (verdict) {
    case "can_merge":
      return ru ? "`can_merge` (можно мержить)" : "`can_merge`";
    case "needs_changes":
      return ru ? "`needs_changes` (нужны правки)" : "`needs_changes`";
    case "blocked":
      return ru ? "`blocked` (блокирующие замечания)" : "`blocked`";
    case "comment_only":
      return ru ? "`comment_only` (комментарий)" : "`comment_only`";
  }
}

function formatFallbackLine(item: FallbackInlineComment): string {
  return `- **[${item.severity}]** \`${item.path}:${item.line}\` (${item.side}, ${item.reason}): ${item.body}`;
}
