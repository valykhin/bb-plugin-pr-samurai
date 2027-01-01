import { z } from "zod";
import { partitionInlineComments } from "./diff-hunks.ts";
import { PLUGIN_IDENTITY } from "./identity.ts";
import type {
  AuthMode,
  DiffLineMap,
  FallbackInlineComment,
  FindingSeverity,
  GeneralFinding,
  GitHubInlineComment,
  GitHubReviewEvent,
  ParsedReviewOutput,
  ResolvedReviewLanguage,
  ReviewVerdict,
} from "./types.ts";

const VALID_SEVERITIES = new Set<FindingSeverity>(["blocking", "limited", "cosmetic", "question"]);
const VALID_AXIS_STATES = new Set([
  "ok",
  "findings",
  "recommendations",
  "findings + recommendations",
  "not applicable",
  "not checked",
] as const);

function normalizeSeverity(raw: unknown): FindingSeverity {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (VALID_SEVERITIES.has(s as FindingSeverity)) return s as FindingSeverity;
  if (s === "critical" || s === "blocker" || s === "high") return "blocking";
  if (s === "medium" || s === "major" || s === "important") return "limited";
  if (s === "minor" || s === "low" || s === "nit") return "cosmetic";
  return "limited";
}

function normalizeAxisState(
  raw: unknown,
): "ok" | "findings" | "recommendations" | "findings + recommendations" | "not applicable" | "not checked" {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (VALID_AXIS_STATES.has(s as never)) {
    return s as "ok" | "findings" | "recommendations" | "findings + recommendations" | "not applicable" | "not checked";
  }
  if (s.includes("finding") && s.includes("recommend")) return "findings + recommendations";
  if (s.includes("finding") || s.includes("issue")) return "findings";
  if (s.includes("recommend")) return "recommendations";
  if (s.includes("not applicable") || s === "n/a") return "not applicable";
  if (s.includes("not checked") || s.includes("skipped")) return "not checked";
  return "ok";
}

function normalizeEarlierState(raw: unknown): "resolved" | "still open" | "answered" {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (s === "still open" || s === "open" || s === "unresolved") return "still open";
  if (s === "answered" || s === "discussed" || s === "acknowledged") return "answered";
  return "resolved";
}

function firstNonEmptyString(...values: unknown[]): string {
  for (const v of values) {
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

const inlineCommentSchema = z
  .unknown()
  .transform((raw) => {
    if (!raw || typeof raw !== "object") return null;
    const obj = raw as Record<string, unknown>;
    const path = firstNonEmptyString(obj.path, obj.file);
    const lineNum = Number(obj.line);
    const body = firstNonEmptyString(obj.body, obj.comment, obj.message);
    if (!path || !Number.isInteger(lineNum) || lineNum <= 0 || !body) return null;
    const sideRaw = typeof obj.side === "string" ? obj.side.trim().toUpperCase() : "RIGHT";
    const side: "LEFT" | "RIGHT" = sideRaw === "LEFT" ? "LEFT" : "RIGHT";
    const startRaw = obj.startLine !== undefined ? Number(obj.startLine) : NaN;
    const startLine = Number.isInteger(startRaw) && startRaw > 0 ? startRaw : undefined;
    return {
      path,
      line: lineNum,
      side,
      startLine,
      severity: normalizeSeverity(obj.severity),
      body,
    };
  });

const generalFindingSchema = z
  .unknown()
  .transform((raw) => {
    if (!raw || typeof raw !== "object") return null;
    const obj = raw as Record<string, unknown>;
    const area = firstNonEmptyString(obj.area, obj.location, obj.path, obj.id, "General");
    const body = firstNonEmptyString(obj.body, obj.finding, obj.description, obj.message);
    if (!body) return null;
    return {
      severity: normalizeSeverity(obj.severity),
      area,
      body,
    };
  });

const fiveAxisEntrySchema = z
  .unknown()
  .transform((raw) => {
    if (!raw || typeof raw !== "object") return null;
    const obj = raw as Record<string, unknown>;
    const axis = firstNonEmptyString(obj.axis, obj.name, obj.title);
    const takeaway = firstNonEmptyString(obj.takeaway, obj.summary, obj.note, obj.details);
    if (!axis || !takeaway) return null;
    return {
      axis,
      state: normalizeAxisState(obj.state ?? obj.status),
      takeaway,
    };
  });

const earlierCommentStatusSchema = z
  .unknown()
  .transform((raw) => {
    if (typeof raw === "string" && raw.trim()) {
      return { item: raw.trim(), state: "resolved" as const, note: undefined };
    }
    if (!raw || typeof raw !== "object") return null;
    const obj = raw as Record<string, unknown>;
    const id = firstNonEmptyString(obj.id);
    const label = firstNonEmptyString(obj.item, obj.area, obj.title, obj.location);
    const item = id && label && !label.startsWith(id) ? `${id}: ${label}` : label || id;
    if (!item) return null;
    const note = firstNonEmptyString(obj.note, obj.evidence, obj.details, obj.reason) || undefined;
    return {
      item,
      state: normalizeEarlierState(obj.state ?? obj.status),
      note,
    };
  });

const tolerantString = z
  .union([z.string(), z.null(), z.undefined()])
  .transform((v) => (typeof v === "string" ? v : ""));

const tolerantStringArray = z
  .union([
    z.array(z.string()),
    z.string().transform((s) =>
      s
        .split(/\r?\n+/)
        .map((line) => line.replace(/^[-*•]\s*/, "").trim())
        .filter(Boolean),
    ),
    z.null().transform(() => [] as string[]),
    z.undefined().transform(() => [] as string[]),
  ])
  .default([]);

function tolerantObjectArray<T>(itemSchema: z.ZodType<T | null>) {
  return z
    .union([
      z.array(itemSchema).transform((items) => items.filter((x): x is T => x !== null)),
      z.null().transform(() => [] as T[]),
      z.undefined().transform(() => [] as T[]),
    ])
    .default([]);
}

const reviewerJsonSchema = z.object({
  verdict: z.enum(["can_merge", "needs_changes", "blocked", "comment_only"]),
  reply: tolerantString,
  summary: tolerantString,
  fiveAxisSummary: tolerantObjectArray(fiveAxisEntrySchema),
  generalFindings: tolerantObjectArray(generalFindingSchema),
  inlineComments: tolerantObjectArray(inlineCommentSchema),
  missingTests: tolerantStringArray,
  recommendations: tolerantStringArray,
  earlierComments: tolerantObjectArray(earlierCommentStatusSchema),
  coverage: tolerantStringArray,
  followUpQuestions: tolerantStringArray,
});

const SEVERITY_ORDER: Record<FindingSeverity, number> = {
  blocking: 0,
  limited: 1,
  cosmetic: 2,
  question: 3,
};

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
          fiveAxisSummary: checked.data.fiveAxisSummary.map((a) => ({
            axis: a.axis.trim(),
            state: a.state,
            takeaway: a.takeaway.trim(),
          })),
          generalFindings: checked.data.generalFindings.map((f) => ({
            severity: f.severity,
            area: f.area.trim(),
            body: f.body.trim(),
          })),
          inlineComments: checked.data.inlineComments.map((c) => ({
            path: c.path,
            line: c.line,
            side: c.side,
            startLine: c.startLine,
            severity: c.severity,
            body: c.body.trim(),
          })),
          missingTests: checked.data.missingTests.map((x) => x.trim()).filter(Boolean),
          recommendations: checked.data.recommendations.map((x) => x.trim()).filter(Boolean),
          earlierComments: checked.data.earlierComments.map((e) => ({
            item: e.item.trim(),
            state: e.state,
            note: e.note?.trim() || undefined,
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
    fiveAxisSummary: [],
    generalFindings: [],
    inlineComments: [],
    missingTests: [],
    recommendations: [],
    earlierComments: [],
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

  const allStructuredFindings = buildStructuredFindingRows(
    parsed.inlineComments,
    parsed.generalFindings,
    validInline,
    fallbackToSummary,
  );
  const counts = countBySeverity(allStructuredFindings);
  const severitySummary = formatSeverityCounts(counts, ru);

  const verdictLabel = formatVerdictBadge(parsed.verdict, ru);
  const eventNote =
    authMode === "gh-cli" && parsed.verdict !== "comment_only"
      ? ru
        ? " _(gh CLI fallback: отправлено как `COMMENT`)_"
        : " _(gh CLI fallback: posted as `COMMENT`)_"
      : "";

  lines.push(
    `**${ru ? "Вердикт" : "Verdict"}:** ${verdictLabel}${eventNote} · **HEAD:** \`${headSha}\``,
    `**${ru ? "Находки" : "Findings"}:** ${severitySummary}`,
  );

  if (parsed.fiveAxisSummary.length > 0) {
    lines.push(
      "",
      `### ${ru ? "Оценка по 5 осям" : "Five-Axis Summary"}`,
      "",
      ru ? "| Ось | Статус | Вывод |" : "| Axis | State | Takeaway |",
      "|---|---|---|",
    );
    for (const axis of parsed.fiveAxisSummary) {
      lines.push(
        `| ${escapeTableCell(axis.axis)} | \`${axis.state}\` | ${escapeTableCell(axis.takeaway)} |`,
      );
    }
  }

  if (allStructuredFindings.length > 0) {
    lines.push(
      "",
      `### ${ru ? "Находки по критичности" : "Findings by Severity"}`,
      "",
      ru
        ? "| Критичность | Место | Замечание |"
        : "| Severity | Location | Finding |",
      "|---|---|---|",
    );
    for (const row of allStructuredFindings) {
      lines.push(
        `| ${formatSeverityLabel(row.severity, ru)} | ${escapeTableCell(row.location)} | ${escapeTableCell(row.summary)} |`,
      );
    }
  }

  if (parsed.earlierComments.length > 0) {
    lines.push("", `### ${ru ? "Статус прошлых замечаний" : "Earlier Comments"}`, "");
    for (const ec of parsed.earlierComments) {
      const note = ec.note ? ` — ${ec.note}` : "";
      lines.push(`- ${ec.item}: **\`${ec.state}\`**${note}`);
    }
  }

  if (parsed.missingTests.length > 0) {
    lines.push("", `### ${ru ? "Недостающие тесты" : "Missing Tests"}`, "");
    for (const mt of parsed.missingTests) {
      lines.push(`- ${mt}`);
    }
  }

  if (parsed.recommendations.length > 0) {
    lines.push(
      "",
      `### ${ru ? "Рекомендации (не блокируют мерж)" : "Recommendations (non-blocking)"}`,
      "",
    );
    for (const rec of parsed.recommendations) {
      lines.push(`- ${rec}`);
    }
  }

  if (parsed.summary) {
    lines.push("", `### ${ru ? "Общие замечания" : "Summary"}`, "", parsed.summary);
  }

  if (fallbackToSummary.length > 0) {
    lines.push(
      "",
      `### ${ru ? "Подробности замечаний вне diff hunk" : "Details for notes outside diff hunks"}`,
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

  const coverageSummaryLabel = ru
    ? `Покрытие (Coverage)${validInline.length > 0 ? ` · inline: ${validInline.length}` : ""}${truncatedFiles.length > 0 ? ` · усечено файлов: ${truncatedFiles.length}` : ""}`
    : `Coverage${validInline.length > 0 ? ` · inline: ${validInline.length}` : ""}${truncatedFiles.length > 0 ? ` · truncated files: ${truncatedFiles.length}` : ""}`;

  lines.push("", "<details>", `<summary>${coverageSummaryLabel}</summary>`, "");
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
  lines.push("", "</details>");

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

interface StructuredFindingRow {
  severity: FindingSeverity;
  location: string;
  summary: string;
}

function buildStructuredFindingRows(
  inlineCandidates: readonly ParsedReviewOutput["inlineComments"][number][],
  generalFindings: readonly GeneralFinding[],
  validInline: readonly GitHubInlineComment[],
  fallbackToSummary: readonly FallbackInlineComment[],
): StructuredFindingRow[] {
  const rows: StructuredFindingRow[] = [];

  // Map valid inline comments back to their severity via candidate order & coordinates.
  const validSet = new Set(validInline.map((c) => `${c.path}:${c.line}:${c.side}`));
  const fallbackSet = new Set(fallbackToSummary.map((c) => `${c.path}:${c.line}:${c.side}`));

  for (const c of inlineCandidates) {
    const cleanPath = c.path.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
    const strippedPath =
      cleanPath.startsWith("a/") || cleanPath.startsWith("b/") ? cleanPath.slice(2) : cleanPath;
    const range = c.startLine && c.startLine < c.line ? `${c.startLine}-${c.line}` : `${c.line}`;
    const key = `${strippedPath}:${c.line}:${c.side}`;
    const anchorNote = validSet.has(key)
      ? "inline"
      : fallbackSet.has(key)
        ? "outside hunk"
        : "inline";
    rows.push({
      severity: c.severity,
      location: `\`${strippedPath}:${range}\` (${anchorNote})`,
      summary: summarizeForTable(c.body),
    });
  }

  for (const g of generalFindings) {
    rows.push({
      severity: g.severity,
      location: `\`${g.area}\``,
      summary: summarizeForTable(g.body),
    });
  }

  rows.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  return rows;
}

function countBySeverity(rows: readonly StructuredFindingRow[]): Record<FindingSeverity, number> {
  const counts: Record<FindingSeverity, number> = {
    blocking: 0,
    limited: 0,
    cosmetic: 0,
    question: 0,
  };
  for (const r of rows) counts[r.severity] += 1;
  return counts;
}

function formatSeverityCounts(counts: Record<FindingSeverity, number>, ru: boolean): string {
  const total = counts.blocking + counts.limited + counts.cosmetic + counts.question;
  if (total === 0) {
    return ru ? "0 замечаний" : "0 findings";
  }
  const parts: string[] = [];
  if (counts.blocking > 0) parts.push(`\`blocking\`: ${counts.blocking}`);
  if (counts.limited > 0) parts.push(`\`limited\`: ${counts.limited}`);
  if (counts.cosmetic > 0) parts.push(`\`cosmetic\`: ${counts.cosmetic}`);
  if (counts.question > 0) parts.push(`\`question\`: ${counts.question}`);
  return parts.join(" · ");
}

function formatSeverityLabel(severity: FindingSeverity, ru: boolean): string {
  switch (severity) {
    case "blocking":
      return ru ? "**`blocking`** (критично)" : "**`blocking`**";
    case "limited":
      return ru ? "**`limited`** (важно)" : "**`limited`**";
    case "cosmetic":
      return "`cosmetic`";
    case "question":
      return "`question`";
  }
}

function summarizeForTable(body: string): string {
  const oneLine = body.replace(/\r?\n+/g, " ").replace(/\s+/g, " ").trim();
  return oneLine.length > 220 ? `${oneLine.slice(0, 217)}...` : oneLine;
}

function escapeTableCell(value: string): string {
  return value.replace(/\|/g, "\\|");
}
