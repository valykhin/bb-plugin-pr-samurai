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
  ReviewTelemetry,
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

const AXIS_KEY_LABELS: Record<string, string> = {
  architecture: "1. Architecture & boundaries",
  architectureandboundaries: "1. Architecture & boundaries",
  codereuse: "2. Code reuse",
  reuse: "2. Code reuse",
  antioverengineering: "3. Anti-overengineering (KISS)",
  kiss: "3. Anti-overengineering (KISS)",
  bestpractices: "4. Best practices",
  modernnativeprimitives: "5. Modern native primitives",
  modernprimitives: "5. Modern native primitives",
  nativeprimitives: "5. Modern native primitives",
};

function formatAxisKeyLabel(key: string): string {
  const compact = key.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  return AXIS_KEY_LABELS[compact] ?? key.trim();
}

function parseFiveAxisSummary(raw: unknown): ParsedReviewOutput["fiveAxisSummary"] {
  if (Array.isArray(raw)) {
    const out: ParsedReviewOutput["fiveAxisSummary"] = [];
    for (const item of raw) {
      const parsed = fiveAxisEntrySchema.safeParse(item);
      if (parsed.success && parsed.data) out.push(parsed.data);
    }
    return out;
  }
  if (raw && typeof raw === "object") {
    const out: ParsedReviewOutput["fiveAxisSummary"] = [];
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      const axis = formatAxisKeyLabel(key);
      if (typeof value === "string" && value.trim()) {
        out.push({ axis, state: "ok", takeaway: value.trim() });
      } else if (value && typeof value === "object") {
        const obj = value as Record<string, unknown>;
        const takeaway = firstNonEmptyString(obj.takeaway, obj.summary, obj.note, obj.details);
        if (takeaway) {
          out.push({
            axis: firstNonEmptyString(obj.axis, obj.name, obj.title) || axis,
            state: normalizeAxisState(obj.state ?? obj.status),
            takeaway,
          });
        }
      }
    }
    return out;
  }
  return [];
}

function parseTolerantStringList(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .map((item) => (typeof item === "string" ? item.trim() : ""))
      .filter(Boolean);
  }
  if (typeof raw === "string") {
    return raw
      .split(/\r?\n+/)
      .map((line) => line.replace(/^[-*•]\s*/, "").trim())
      .filter(Boolean);
  }
  return [];
}

function parseTolerantList<T>(raw: unknown, itemSchema: z.ZodType<T | null>): T[] {
  if (!Array.isArray(raw)) return [];
  const out: T[] = [];
  for (const item of raw) {
    const checked = itemSchema.safeParse(item);
    if (checked.success && checked.data !== null) {
      out.push(checked.data);
    }
  }
  return out;
}

const VALID_VERDICTS = new Set<ReviewVerdict>([
  "can_merge",
  "needs_changes",
  "blocked",
  "comment_only",
]);

function normalizeVerdict(raw: unknown): ReviewVerdict | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (VALID_VERDICTS.has(normalized as ReviewVerdict)) return normalized as ReviewVerdict;
  if (normalized === "approve" || normalized === "approved") return "can_merge";
  if (normalized === "request_changes" || normalized === "changes_requested") return "needs_changes";
  if (normalized === "comment") return "comment_only";
  return null;
}

function parseCandidateReviewObject(parsedJson: unknown): ParsedReviewOutput | null {
  if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
    return null;
  }
  const obj = parsedJson as Record<string, unknown>;
  const verdict = normalizeVerdict(obj.verdict);
  if (!verdict) return null;

  return {
    verdict,
    reply: typeof obj.reply === "string" ? obj.reply.trim() : "",
    summary: typeof obj.summary === "string" ? obj.summary.trim() : "",
    fiveAxisSummary: parseFiveAxisSummary(obj.fiveAxisSummary),
    generalFindings: parseTolerantList(obj.generalFindings, generalFindingSchema),
    inlineComments: parseTolerantList(obj.inlineComments, inlineCommentSchema),
    missingTests: parseTolerantStringList(obj.missingTests),
    recommendations: parseTolerantStringList(obj.recommendations),
    earlierComments: parseTolerantList(obj.earlierComments, earlierCommentStatusSchema),
    coverage: parseTolerantStringList(obj.coverage),
    followUpQuestions: parseTolerantStringList(obj.followUpQuestions),
    rawFallback: false,
  };
}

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

function parseTagAttributes(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([A-Za-z][A-Za-z0-9_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(rawAttrs)) !== null) {
    const key = match[1]!.toLowerCase();
    const val = (match[2] ?? match[3] ?? match[4] ?? "").trim();
    attrs[key] = val;
  }
  return attrs;
}

function extractSingleSection(inner: string, tagName: string): string {
  const re = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, "i");
  const match = re.exec(inner);
  return match ? match[1]!.trim() : "";
}

function parseBulletSection(raw: string): string[] {
  if (!raw.trim()) return [];
  const items: string[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("<!--")) continue;
    const bulletMatch = /^(?:[-*•]|\d+[.)])\s+(.*)$/.exec(trimmed);
    if (bulletMatch) {
      const content = bulletMatch[1]!.trim();
      if (content) items.push(content);
    } else if (items.length > 0) {
      items[items.length - 1] = `${items[items.length - 1]} ${trimmed}`;
    } else {
      items.push(trimmed);
    }
  }
  return items;
}

function parseTaggedFiveAxis(raw: string): ParsedReviewOutput["fiveAxisSummary"] {
  const out: ParsedReviewOutput["fiveAxisSummary"] = [];
  for (const item of parseBulletSection(raw)) {
    const parts = item.split("|");
    if (parts.length < 3) continue;
    const axis = parts[0]!.trim();
    const state = normalizeAxisState(parts[1]!.trim());
    // Join remaining segments so code like `X | Y` inside takeaway is preserved intact.
    const takeaway = parts.slice(2).join("|").trim();
    if (axis && takeaway) {
      out.push({ axis, state, takeaway });
    }
  }
  return out;
}

function parseTaggedEarlierComments(raw: string): ParsedReviewOutput["earlierComments"] {
  const out: ParsedReviewOutput["earlierComments"] = [];
  for (const item of parseBulletSection(raw)) {
    const parts = item.split("|");
    const label = parts[0]!.trim();
    if (!label) continue;
    const state = parts.length >= 2 ? normalizeEarlierState(parts[1]!.trim()) : "resolved";
    const note = parts.length >= 3 ? parts.slice(2).join("|").trim() || undefined : undefined;
    out.push({ item: label, state, note });
  }
  return out;
}

/**
 * Parse Markdown-native tagged review output (`<review verdict="...">...</review>`).
 * Because Markdown and code blocks live directly inside tags with zero JSON escaping,
 * unescaped quotes, backslashes, and multiline code fences never break parsing.
 */
function parseTaggedReviewOutput(rawOutput: string): ParsedReviewOutput | null {
  const openRe = /<review\b([^>]*)>/gi;
  let lastOpen: RegExpExecArray | null = null;
  let m: RegExpExecArray | null;
  while ((m = openRe.exec(rawOutput)) !== null) {
    if (/\bverdict\s*=/i.test(m[1] ?? "")) {
      lastOpen = m;
    }
  }
  if (!lastOpen) return null;

  const attrs = parseTagAttributes(lastOpen[1] ?? "");
  const verdict = normalizeVerdict(attrs.verdict);
  if (!verdict) return null;

  const bodyStart = lastOpen.index + lastOpen[0].length;
  const closeIdx = rawOutput.toLowerCase().lastIndexOf("</review>");
  const inner = (closeIdx > bodyStart ? rawOutput.slice(bodyStart, closeIdx) : rawOutput.slice(bodyStart)).trim();

  const inlineComments: ParsedReviewOutput["inlineComments"] = [];
  const inlineRe = /<inline\b([^>]*)>([\s\S]*?)<\/inline>/gi;
  let inl: RegExpExecArray | null;
  while ((inl = inlineRe.exec(inner)) !== null) {
    const a = parseTagAttributes(inl[1] ?? "");
    const path = (a.path ?? a.file ?? "").trim();
    const lineNum = Number(a.line);
    const body = inl[2]!.trim();
    if (!path || !Number.isInteger(lineNum) || lineNum <= 0 || !body) continue;
    const sideRaw = (a.side ?? "RIGHT").trim().toUpperCase();
    const side: "LEFT" | "RIGHT" = sideRaw === "LEFT" ? "LEFT" : "RIGHT";
    const startRaw = a["start-line"] ?? a.startline;
    const startNum = startRaw !== undefined ? Number(startRaw) : NaN;
    const startLine = Number.isInteger(startNum) && startNum > 0 ? startNum : undefined;
    inlineComments.push({
      path,
      line: lineNum,
      side,
      startLine,
      severity: normalizeSeverity(a.severity),
      body,
    });
  }

  const generalFindings: GeneralFinding[] = [];
  const findingRe = /<finding\b([^>]*)>([\s\S]*?)<\/finding>/gi;
  let fnd: RegExpExecArray | null;
  while ((fnd = findingRe.exec(inner)) !== null) {
    const a = parseTagAttributes(fnd[1] ?? "");
    const body = fnd[2]!.trim();
    if (!body) continue;
    generalFindings.push({
      severity: normalizeSeverity(a.severity),
      area: (a.area ?? a.location ?? a.path ?? "General").trim() || "General",
      body,
    });
  }

  return {
    verdict,
    reply: extractSingleSection(inner, "reply"),
    summary: extractSingleSection(inner, "summary"),
    fiveAxisSummary: parseTaggedFiveAxis(extractSingleSection(inner, "five-axis")),
    generalFindings,
    inlineComments,
    missingTests: parseBulletSection(extractSingleSection(inner, "missing-tests")),
    recommendations: parseBulletSection(extractSingleSection(inner, "recommendations")),
    earlierComments: parseTaggedEarlierComments(extractSingleSection(inner, "earlier-comments")),
    coverage: parseBulletSection(extractSingleSection(inner, "coverage")),
    followUpQuestions: parseBulletSection(extractSingleSection(inner, "questions")),
    rawFallback: false,
  };
}

/**
 * Parse structured reviewer output from the BB agent's final assistant reply.
 * Prefers the Markdown-native `<review verdict="...">` format (zero JSON escaping),
 * with full backwards-compatible fallback to JSON (including tolerant JSON repair)
 * and finally plain Markdown prose.
 */
export function parseReviewerOutput(rawOutput: string): ParsedReviewOutput {
  const trimmed = rawOutput.trim();
  if (!trimmed) {
    throw new Error("Reviewer thread returned an empty response.");
  }

  const tagged = parseTaggedReviewOutput(trimmed);
  if (tagged) {
    return tagged;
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
    const parsedJson = tryParseJsonTolerant(candidate);
    if (parsedJson !== undefined) {
      const checked = parseCandidateReviewObject(parsedJson);
      if (checked) {
        return checked;
      }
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
  telemetry?: ReviewTelemetry;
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
    telemetry,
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

  if (parsed.generalFindings.length > 0) {
    lines.push("", `### ${ru ? "Подробности общих находок" : "General Finding Details"}`);
    const sortedGeneral = [...parsed.generalFindings].sort(
      (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity],
    );
    for (const g of sortedGeneral) {
      lines.push(
        "",
        `#### ${formatSeverityHeading(g.severity, ru)} — \`${g.area}\``,
        "",
        g.body,
      );
    }
  }

  if (parsed.summary) {
    lines.push("", `### ${ru ? "Общие замечания" : "Summary"}`, "", parsed.summary);
  }

  if (fallbackToSummary.length > 0) {
    lines.push(
      "",
      `### ${ru ? "Подробности замечаний вне diff hunk" : "Details for notes outside diff hunks"}`,
    );
    for (const item of fallbackToSummary) {
      lines.push(
        "",
        `#### ${formatSeverityHeading(item.severity, ru)} — \`${item.path}:${item.line}\``,
        "",
        `- **${ru ? "Где" : "Where"}:** \`${item.path}:${item.line}\` (${item.side}, ${item.reason})`,
        "",
        item.body,
      );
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
    ? `Покрытие (Coverage)${validInline.length > 0 ? ` · inline: ${validInline.length}` : ""}${truncatedFiles.length > 0 ? ` · не влезло в лимит диффа: ${truncatedFiles.length}` : ""}`
    : `Coverage${validInline.length > 0 ? ` · inline: ${validInline.length}` : ""}${truncatedFiles.length > 0 ? ` · omitted by diff cap: ${truncatedFiles.length}` : ""}`;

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

  if (telemetry) {
    lines.push("", ...renderTelemetryDetails(telemetry, ru));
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
      return ru ? "🔴 **`blocking`** (критично)" : "🔴 **`blocking`**";
    case "limited":
      return ru ? "🟠 **`limited`** (важно)" : "🟠 **`limited`**";
    case "cosmetic":
      return ru ? "🟡 `cosmetic` (мелочь)" : "🟡 `cosmetic`";
    case "question":
      return ru ? "🔵 `question` (вопрос)" : "🔵 `question`";
  }
}

function formatSeverityHeading(severity: FindingSeverity, ru: boolean): string {
  switch (severity) {
    case "blocking":
      return ru ? "🔴 Критично" : "🔴 Blocking";
    case "limited":
      return ru ? "🟠 Важно" : "🟠 Limited";
    case "cosmetic":
      return ru ? "🟡 Мелочь" : "🟡 Cosmetic";
    case "question":
      return ru ? "🔵 Вопрос" : "🔵 Question";
  }
}

function summarizeForTable(body: string): string {
  // Strip fenced code blocks and pick the clean leading headline so table cells never break Markdown.
  const withoutCodeBlocks = body.replace(/```[\s\S]*?```/g, " ").trim();
  const firstLine =
    withoutCodeBlocks
      .split(/\r?\n+/)
      .map((l) => l.replace(/^#+\s*/, "").replace(/^[-*•]\s*/, "").trim())
      .find(Boolean) ?? "";
  const cleaned = firstLine.replace(/\s+/g, " ").replace(/`/g, "").replace(/\*\*/g, "").trim();
  return cleaned.length > 160 ? `${cleaned.slice(0, 157)}...` : cleaned;
}

function isValidNextJsonTokenAfterComma(raw: string, commaIdx: number): boolean {
  let k = commaIdx + 1;
  while (k < raw.length && (raw[k] === " " || raw[k] === "\t" || raw[k] === "\r" || raw[k] === "\n")) {
    k += 1;
  }
  if (k >= raw.length) return true;
  const c = raw[k]!;
  return (
    c === '"' ||
    c === "{" ||
    c === "[" ||
    c === "}" ||
    c === "]" ||
    c === "-" ||
    (c >= "0" && c <= "9") ||
    raw.startsWith("true", k) ||
    raw.startsWith("false", k) ||
    raw.startsWith("null", k)
  );
}

/**
 * Repair common LLM JSON slips inside string literals:
 * - unescaped double quotes inside prose/backticks (e.g. ``for `"judge"` instead``),
 * - raw newlines/tabs inside string literals,
 * - invalid backslash escapes (e.g. Windows paths `D:\projects` or regex `\s`),
 * - trailing commas before `}` or `]`.
 */
function repairLlmJson(raw: string): string {
  const out: string[] = [];
  let inString = false;
  let escaped = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;

    if (!inString) {
      if (ch === '"') {
        inString = true;
      }
      out.push(ch);
      continue;
    }

    if (escaped) {
      out.push(ch);
      escaped = false;
      continue;
    }

    if (ch === "\\") {
      const next = raw[i + 1];
      if (
        next === '"' ||
        next === "\\" ||
        next === "/" ||
        next === "b" ||
        next === "f" ||
        next === "n" ||
        next === "r" ||
        next === "t" ||
        (next === "u" && /^[0-9a-fA-F]{4}/.test(raw.slice(i + 2, i + 6)))
      ) {
        out.push(ch);
        escaped = true;
      } else {
        // Invalid JSON escape sequence (e.g. `\s`, `\_`, `D:\proj`) -> escape the backslash.
        out.push("\\\\");
      }
      continue;
    }

    if (ch === "\n") {
      out.push("\\n");
      continue;
    }
    if (ch === "\r") {
      continue;
    }
    if (ch === "\t") {
      out.push("\\t");
      continue;
    }

    if (ch === '"') {
      let j = i + 1;
      while (j < raw.length && (raw[j] === " " || raw[j] === "\t" || raw[j] === "\r" || raw[j] === "\n")) {
        j += 1;
      }
      const after = j < raw.length ? raw[j]! : "";
      const isStructuralClose =
        j >= raw.length ||
        after === ":" ||
        after === "}" ||
        after === "]" ||
        (after === "," && isValidNextJsonTokenAfterComma(raw, j));

      if (isStructuralClose) {
        inString = false;
        out.push('"');
      } else {
        out.push('\\"');
      }
      continue;
    }

    out.push(ch);
  }

  // Strip trailing commas before closing } or ] outside strings.
  const repaired = out.join("");
  return stripTrailingCommasOutsideStrings(repaired);
}

function stripTrailingCommasOutsideStrings(json: string): string {
  const out: string[] = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < json.length; i += 1) {
    const ch = json[i]!;
    if (inString) {
      out.push(ch);
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out.push(ch);
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < json.length && (json[j] === " " || json[j] === "\t" || json[j] === "\r" || json[j] === "\n")) {
        j += 1;
      }
      if (json[j] === "}" || json[j] === "]") {
        continue;
      }
    }
    out.push(ch);
  }
  return out.join("");
}

function tryParseJsonTolerant(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    const stripped = stripTrailingCommasOutsideStrings(raw);
    try {
      return JSON.parse(stripped);
    } catch {
      const repaired = repairLlmJson(raw);
      try {
        return JSON.parse(repaired);
      } catch {
        return undefined;
      }
    }
  }
}

function formatDuration(durationMs: number, ru: boolean): string {
  const totalSec = Math.max(1, Math.round(durationMs / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min === 0) return ru ? `${sec} с` : `${sec}s`;
  return ru ? `${min} мин ${sec} с` : `${min}m ${sec}s`;
}

function formatTokensCompact(tokens: number, ru: boolean): string {
  if (tokens >= 1000) {
    const k = Math.round(tokens / 1000);
    return ru ? `${k} тыс. токенов` : `${k}k tokens`;
  }
  return ru ? `${tokens} токенов` : `${tokens} tokens`;
}

function formatTokensExact(tokens: number, ru: boolean): string {
  return Math.round(tokens)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ru ? " " : ",");
}

function renderTelemetryDetails(telemetry: ReviewTelemetry, ru: boolean): string[] {
  const durationLabel = formatDuration(telemetry.durationMs, ru);
  const tokensCompact =
    typeof telemetry.contextTokens === "number" && telemetry.contextTokens > 0
      ? ` · ${formatTokensCompact(telemetry.contextTokens, ru)}`
      : "";

  const modelParts: string[] = [];
  if (telemetry.model) modelParts.push(`\`${telemetry.model}\``);
  if (telemetry.reasoningLevel) modelParts.push(`\`${telemetry.reasoningLevel}\``);
  const modelValue = modelParts.join(" / ");

  const rows: string[] = [
    "<details>",
    `<summary>⏱️ ${durationLabel}${tokensCompact}</summary>`,
    "",
    ru ? "| Расход на это ревью | |" : "| Review usage | |",
    "|---|---|",
  ];
  if (telemetry.harness) {
    rows.push(`| Harness | \`${escapeTableCell(telemetry.harness)}\` |`);
  }
  if (modelValue) {
    rows.push(`| ${ru ? "Модель" : "Model"} | ${modelValue} |`);
  }
  rows.push(`| ${ru ? "Время" : "Duration"} | ${durationLabel} |`);
  if (typeof telemetry.contextTokens === "number" && telemetry.contextTokens > 0) {
    rows.push(
      `| ${ru ? "Контекст (токены)" : "Context (tokens)"} | ${formatTokensExact(telemetry.contextTokens, ru)} |`,
    );
  }
  rows.push("", "</details>");
  return rows;
}

function escapeTableCell(value: string): string {
  return value.replace(/\|/g, "\\|");
}
