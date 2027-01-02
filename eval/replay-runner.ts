import { pathToFileURL } from "node:url";
import { buildDiffLineMap } from "../src/diff-hunks.ts";
import { buildReviewPrompt } from "../src/prompt-builder.ts";
import { formatReviewForGitHub, parseReviewerOutput } from "../src/review-parser.ts";
import { loadReviewRules } from "../src/rules-loader.ts";
import type { ReviewVerdict } from "../src/types.ts";
import { verifyReviewContracts, type ContractEvaluationReport } from "./contracts.ts";
import { REPLAY_CASSETTES, type ReplayCassette } from "./replays/cassettes.ts";

export interface CassetteRunSummary {
  cassette: ReplayCassette;
  actualVerdict: ReviewVerdict;
  report: ContractEvaluationReport;
  promptIncludedFiles: number;
  promptTruncatedFiles: number;
  inlineCount: number;
  relocatedCount: number;
}

export function runReplayCassette(cassette: ReplayCassette): CassetteRunSummary {
  const rules = loadReviewRules({
    castframePath: null,
    files: cassette.pr.files,
    repoGuidance: cassette.pr.repoGuidance,
  });

  // Exercise real prompt-builder too (verifies polyglot prioritization & truncation behavior).
  const built = buildReviewPrompt({
    pr: cassette.pr,
    config: {
      personaPreset: "shogun-samurai",
      customPersonaPrompt: "",
      maxDiffBytes: 135_000,
    },
    language: cassette.language,
    rules,
    botSlug: "pr-samurai",
    authMode: cassette.authMode,
    triggerAuthor: cassette.triggerAuthor,
    triggerText: cassette.triggerText,
    contextMode: cassette.contextMode,
  });

  const parsed = parseReviewerOutput(cassette.recordedOutput);
  const diffLineMap = buildDiffLineMap(cassette.pr.files);
  const formatted = formatReviewForGitHub({
    parsed,
    diffLineMap,
    headSha: cassette.pr.headSha,
    authMode: cassette.authMode,
    language: cassette.language,
    rulesUsed: rules.sourcesUsed,
    truncatedFiles: built.truncatedFiles,
    binaryOrPatchlessFiles: built.binaryOrPatchlessFiles,
    filesPaginationTruncated: cassette.pr.filesPaginationTruncated,
    contextMode: cassette.contextMode,
    telemetry: cassette.telemetry,
  });

  const report = verifyReviewContracts({
    parsed,
    formatted,
    diffLineMap,
    telemetry: cassette.telemetry,
    expectation: {
      promptMode: cassette.promptMode,
      expectedLanguage: cassette.language,
      triggerAuthor: cassette.triggerAuthor,
      authMode: cassette.authMode,
      contextMode: cassette.contextMode,
      headSha: cassette.pr.headSha,
      expectedVerdict: cassette.expectedVerdict,
      expectedEarlierStates: cassette.expectedEarlierStates,
      minAnchoredInline: cassette.minAnchoredInline,
      expectedRelocatedInline: cassette.expectedRelocatedInline,
      isAdversarialInjection: cassette.isAdversarialInjection,
    },
  });

  return {
    cassette,
    actualVerdict: parsed.verdict,
    report,
    promptIncludedFiles: built.includedFilesCount,
    promptTruncatedFiles: built.truncatedFiles.length,
    inlineCount: formatted.comments.length,
    relocatedCount: formatted.relocatedInlineCount,
  };
}

export function runAllReplayCassettes(): CassetteRunSummary[] {
  return REPLAY_CASSETTES.map((c) => runReplayCassette(c));
}

// Direct CLI execution (requires Node >= 22.6.0 for --experimental-strip-types, or Bun):
// `node --experimental-strip-types eval/replay-runner.ts`
const isMain =
  typeof process !== "undefined" &&
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const results = runAllReplayCassettes();
  const failed = results.filter((r) => !r.report.passed);
  console.log(
    `PR Samurai Contract Replay Suite — ${results.length - failed.length}/${results.length} passed ($0 LLM tokens)\n`,
  );
  console.log("| Case | Stack | Mode | Verdict | Body | Inline | Contracts |");
  console.log("|---|---|---|---|---|---|---|");
  for (const r of results) {
    const status = r.report.passed ? "PASS" : `FAIL (${r.report.failedIds.join(",")})`;
    console.log(
      `| ${r.cassette.id} | ${r.cassette.stack} | ${r.cassette.promptMode} | ${r.actualVerdict} | ${r.report.metrics.bodyChars}ch / ${r.report.metrics.replyWords}w | ${r.inlineCount} (+${r.relocatedCount} reloc) | ${status} |`,
    );
  }
  if (failed.length > 0) {
    console.error("\nFailed contract details:");
    for (const r of failed) {
      for (const chk of r.report.checks.filter((c) => c.applicable && !c.passed)) {
        console.error(`  [${r.cassette.id}] ${chk.id} (${chk.name}): ${chk.detail}`);
      }
    }
    process.exit(1);
  }
}
