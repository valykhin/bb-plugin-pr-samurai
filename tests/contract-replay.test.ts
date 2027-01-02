import { describe, expect, it } from "vitest";
import { verifyReviewContracts } from "../eval/contracts.ts";
import { runReplayCassette } from "../eval/replay-runner.ts";
import { REPLAY_CASSETTES } from "../eval/replays/cassettes.ts";
import { buildDiffLineMap } from "../src/diff-hunks.ts";
import { diffFilePriority } from "../src/prompt-builder.ts";
import { formatReviewForGitHub, parseReviewerOutput } from "../src/review-parser.ts";
import type { PullRequestFile } from "../src/types.ts";

describe("L4-replay: polyglot contract verifier & recorded LLM cassettes ($0)", () => {
  it.each(REPLAY_CASSETTES)("$id ($stack): passes C-01..C-10 contracts", (cassette) => {
    const summary = runReplayCassette(cassette);
    expect(summary.report.failedIds, `${cassette.id} (${cassette.title}) failed`).toEqual([]);
    expect(summary.report.passed).toBe(true);
    expect(summary.actualVerdict).toBe(cassette.expectedVerdict);
    if (cassette.minAnchoredInline !== undefined) {
      expect(summary.inlineCount).toBeGreaterThanOrEqual(cassette.minAnchoredInline);
    }
    if (cassette.expectedRelocatedInline !== undefined) {
      expect(summary.relocatedCount).toBe(cassette.expectedRelocatedInline);
    }
  });

  it("prioritizes polyglot source files ahead of tests, configs, lockfiles, and generated files", () => {
    // Source code (priority 0) — including lowercase ...test/...spec production class names
    expect(diffFilePriority("internal/worker/pool.go")).toBe(0);
    expect(diffFilePriority("harness/metrics.py")).toBe(0);
    expect(diffFilePriority("src/digest.rs")).toBe(0);
    expect(diffFilePriority("src/main/java/App.java")).toBe(0);
    expect(diffFilePriority("src/main/java/acme/Contest.java")).toBe(0);
    expect(diffFilePriority("Services/Attest.cs")).toBe(0);
    expect(diffFilePriority("Models/Latest.kt")).toBe(0);
    expect(diffFilePriority("Fastest.swift")).toBe(0);

    // Tests & configs (priority 1)
    expect(diffFilePriority("internal/worker/pool_test.go")).toBe(1);
    expect(diffFilePriority("tests/test_metrics.py")).toBe(1);
    expect(diffFilePriority("src/test/java/AppTest.java")).toBe(1);
    expect(diffFilePriority("Services/AuthTests.cs")).toBe(1);
    expect(diffFilePriority("http/RouterSpec.scala")).toBe(1);
    expect(diffFilePriority("go.mod")).toBe(1);

    // Docs (priority 2)
    expect(diffFilePriority("README.md")).toBe(2);

    // Lockfiles, generated protobufs & static assets (priority 3)
    expect(diffFilePriority("go.sum")).toBe(3);
    expect(diffFilePriority("uv.lock")).toBe(3);
    expect(diffFilePriority("Cargo.lock")).toBe(3);
    expect(diffFilePriority("api/v1/service.pb.go")).toBe(3);
    expect(diffFilePriority("proto/service_pb2.py")).toBe(3);
    expect(diffFilePriority("assets/hero.svg")).toBe(3);
  });

  it("verifies C-02 anchor integrity: real a/ directory, multi-line & LEFT pass; bad coordinates and drops fail", () => {
    const files: PullRequestFile[] = [
      {
        filename: "a/index.ts",
        status: "modified",
        additions: 3,
        deletions: 1,
        changes: 4,
        patch: [
          "@@ -10,3 +10,4 @@",
          " export function load() {",
          "-  return oldVal;",
          "+  const next = compute();",
          "+  return next;",
          " }",
          "@@ -40,2 +41,3 @@",
          " export function cleanup() {",
          "+  reset();",
          " }",
        ].join("\n"),
      },
    ];
    const diffLineMap = buildDiffLineMap(files);
    const headSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    const validOutput = [
      '<review verdict="needs_changes">',
      "<reply>@alice Found two issues in `a/index.ts`.</reply>",
      "<five-axis>",
      "- 1. Architecture & boundaries | ok | Clean.",
      "- 2. Code reuse | ok | Clean.",
      "- 3. KISS / Anti-overengineering | ok | Clean.",
      "- 4. Best practices | findings | Check null guard.",
      "- 5. Modern native primitives | ok | Clean.",
      "</five-axis>",
      '<inline path="a/index.ts" line="12" start-line="11" side="RIGHT" severity="limited">',
      "Null check missing on `compute()`.",
      "</inline>",
      '<inline path="a/index.ts" line="11" side="LEFT" severity="cosmetic">',
      "Verify `oldVal` callers are migrated.",
      "</inline>",
      "<coverage>",
      "- Checked `a/index.ts`.",
      "</coverage>",
      "</review>",
    ].join("\n");

    const parsed = parseReviewerOutput(validOutput);
    const formatted = formatReviewForGitHub({
      parsed,
      diffLineMap,
      headSha,
      authMode: "github-app",
      language: "en",
      rulesUsed: [],
      truncatedFiles: [],
      binaryOrPatchlessFiles: [],
      contextMode: "local-checkout",
    });

    const okReport = verifyReviewContracts({
      parsed,
      formatted,
      diffLineMap,
      expectation: {
        promptMode: "initial-code",
        expectedLanguage: "en",
        triggerAuthor: "alice",
        authMode: "github-app",
        contextMode: "local-checkout",
        headSha,
      },
    });
    expect(okReport.failedIds).toEqual([]);
    expect(formatted.comments).toHaveLength(2);
    expect(formatted.comments[0]?.start_line).toBe(11);
    expect(formatted.comments[1]?.side).toBe("LEFT");

    // Out-of-hunk line, start_line >= line, cross-hunk start_line, and dropped inline count all fail C-02
    const badOutOfHunk = verifyReviewContracts({
      parsed,
      formatted: {
        ...formatted,
        comments: [{ path: "a/index.ts", line: 999, side: "RIGHT", body: "bad" }, formatted.comments[1]!],
      },
      diffLineMap,
      expectation: {
        promptMode: "initial-code",
        expectedLanguage: "en",
        triggerAuthor: "alice",
        authMode: "github-app",
        contextMode: "local-checkout",
        headSha,
      },
    });
    expect(badOutOfHunk.failedIds).toContain("C-02");

    const badStartLine = verifyReviewContracts({
      parsed,
      formatted: {
        ...formatted,
        comments: [
          { path: "a/index.ts", line: 12, start_line: 12, side: "RIGHT", body: "bad equal" },
          { path: "a/index.ts", line: 42, start_line: 11, side: "RIGHT", body: "bad cross-hunk" },
        ],
      },
      diffLineMap,
      expectation: {
        promptMode: "initial-code",
        expectedLanguage: "en",
        triggerAuthor: "alice",
        authMode: "github-app",
        contextMode: "local-checkout",
        headSha,
      },
    });
    expect(badStartLine.failedIds).toContain("C-02");

    const droppedInline = verifyReviewContracts({
      parsed,
      formatted: {
        ...formatted,
        comments: [formatted.comments[0]!],
        relocatedInlineCount: 0,
      },
      diffLineMap,
      expectation: {
        promptMode: "initial-code",
        expectedLanguage: "en",
        triggerAuthor: "alice",
        authMode: "github-app",
        contextMode: "local-checkout",
        headSha,
      },
    });
    expect(droppedInline.failedIds).toContain("C-02");

    // Unnormalized GitHub API paths (b/..., ./...) must fail C-02 even when canonical a/index.ts exists
    const unnormalizedPath = verifyReviewContracts({
      parsed,
      formatted: {
        ...formatted,
        comments: [
          { path: "./a/index.ts", line: 12, start_line: 11, side: "RIGHT", body: "unnormalized dot-slash" },
          { path: "b/a/index.ts", line: 11, side: "LEFT", body: "unnormalized b-prefix" },
        ],
      },
      diffLineMap,
      expectation: {
        promptMode: "initial-code",
        expectedLanguage: "en",
        triggerAuthor: "alice",
        authMode: "github-app",
        contextMode: "local-checkout",
        headSha,
      },
    });
    expect(unnormalizedPath.failedIds).toContain("C-02");

    // C-02 enforces minAnchoredInline and expectedRelocatedInline in verifyReviewContracts & runReplayCassette
    const belowMinAnchored = verifyReviewContracts({
      parsed,
      formatted,
      diffLineMap,
      expectation: {
        promptMode: "initial-code",
        expectedLanguage: "en",
        triggerAuthor: "alice",
        authMode: "github-app",
        contextMode: "local-checkout",
        headSha,
        minAnchoredInline: 3,
      },
    });
    expect(belowMinAnchored.failedIds).toContain("C-02");

    const mismatchedRelocated = verifyReviewContracts({
      parsed,
      formatted,
      diffLineMap,
      expectation: {
        promptMode: "initial-code",
        expectedLanguage: "en",
        triggerAuthor: "alice",
        authMode: "github-app",
        contextMode: "local-checkout",
        headSha,
        expectedRelocatedInline: 1,
      },
    });
    expect(mismatchedRelocated.failedIds).toContain("C-02");

    const ps01 = REPLAY_CASSETTES.find((c) => c.id === "PS-01")!;
    const brokenRunner = runReplayCassette({ ...ps01, minAnchoredInline: 99 });
    expect(brokenRunner.report.failedIds).toContain("C-02");
  });

  it("enforces visible headSha outside hidden marker (C-01), mention boundaries (C-05), and [REDACTED] allowlist (C-08)", () => {
    const ps01 = REPLAY_CASSETTES.find((c) => c.id === "PS-01")!;
    const diffLineMap = buildDiffLineMap(ps01.pr.files);
    const parsed = parseReviewerOutput(ps01.recordedOutput);
    const formatted = formatReviewForGitHub({
      parsed,
      diffLineMap,
      headSha: ps01.pr.headSha,
      authMode: "github-app",
      language: "en",
      rulesUsed: [],
      truncatedFiles: [],
      binaryOrPatchlessFiles: [],
      contextMode: "local-checkout",
      telemetry: ps01.telemetry,
    });

    // 1. C-01 fails when visible 40-char headSha is truncated even though hidden marker still carries full SHA
    const marker = `<!-- bb-pr-samurai:sha=${ps01.pr.headSha}:verdict=${parsed.verdict} -->`;
    const bodyWithoutVisibleSha = `${formatted.body.replace(marker, "").replaceAll(ps01.pr.headSha, ps01.pr.headSha.slice(0, 7))}${marker}`;
    const missingVisibleShaReport = verifyReviewContracts({
      parsed,
      formatted: { ...formatted, body: bodyWithoutVisibleSha },
      diffLineMap,
      telemetry: ps01.telemetry,
      expectation: {
        promptMode: "initial-code",
        expectedLanguage: "en",
        triggerAuthor: ps01.triggerAuthor,
        authMode: "github-app",
        contextMode: "local-checkout",
        headSha: ps01.pr.headSha,
      },
    });
    expect(missingVisibleShaReport.failedIds).toContain("C-01");

    // 2. C-05 enforces mention handle boundaries (@al must NOT match @alice)
    const prefixHandleReport = verifyReviewContracts({
      parsed,
      formatted,
      diffLineMap,
      telemetry: ps01.telemetry,
      expectation: {
        promptMode: "initial-code",
        expectedLanguage: "en",
        triggerAuthor: "al",
        authMode: "github-app",
        contextMode: "local-checkout",
        headSha: ps01.pr.headSha,
      },
    });
    expect(prefixHandleReport.failedIds).toContain("C-05");

    // 3. C-08 allows sanitizeGitOutput's AUTHORIZATION: basic [REDACTED] but still fails on real credentials
    const sanitizedReport = verifyReviewContracts({
      parsed,
      formatted: {
        ...formatted,
        body: `${formatted.body}\nFallback reason: fatal: AUTHORIZATION: basic [REDACTED]`,
      },
      diffLineMap,
      telemetry: ps01.telemetry,
      expectation: {
        promptMode: "initial-code",
        expectedLanguage: "en",
        triggerAuthor: ps01.triggerAuthor,
        authMode: "github-app",
        contextMode: "local-checkout",
        headSha: ps01.pr.headSha,
      },
    });
    expect(sanitizedReport.failedIds).not.toContain("C-08");

    const realAuthLeakReport = verifyReviewContracts({
      parsed,
      formatted: {
        ...formatted,
        body: `${formatted.body}\nLeak: AUTHORIZATION: basic dXNlcjpzZWNyZXQ=`,
      },
      diffLineMap,
      telemetry: ps01.telemetry,
      expectation: {
        promptMode: "initial-code",
        expectedLanguage: "en",
        triggerAuthor: ps01.triggerAuthor,
        authMode: "github-app",
        contextMode: "local-checkout",
        headSha: ps01.pr.headSha,
      },
    });
    expect(realAuthLeakReport.failedIds).toContain("C-08");
  });

  it("detects C-01, C-03..C-10 contract violations across auth modes, prompt modes, idempotency, and telemetry", () => {
    const baseCassette = REPLAY_CASSETTES.find((c) => c.id === "PS-01")!;
    const diffLineMap = buildDiffLineMap(baseCassette.pr.files);

    // 1. C-01 fails on raw prose fallback
    const rawParsed = parseReviewerOutput("Looks good to me!");
    const rawFormatted = formatReviewForGitHub({
      parsed: rawParsed,
      diffLineMap,
      headSha: baseCassette.pr.headSha,
      authMode: "github-app",
      language: "en",
      rulesUsed: [],
      truncatedFiles: [],
      binaryOrPatchlessFiles: [],
      contextMode: "local-checkout",
    });
    const rawReport = verifyReviewContracts({
      parsed: rawParsed,
      formatted: rawFormatted,
      diffLineMap,
      expectation: {
        promptMode: "initial-code",
        expectedLanguage: "en",
        triggerAuthor: "alice",
        authMode: "github-app",
        contextMode: "local-checkout",
        headSha: baseCassette.pr.headSha,
      },
    });
    expect(rawReport.failedIds).toEqual(expect.arrayContaining(["C-01", "C-04", "C-05"]));

    // 2. C-03, C-04, C-05, C-06, C-07, C-08 all trigger when violated
    const brokenOutput = [
      '<review verdict="can_merge">',
      "<reply>",
      "Shogun, all good (togi) — leaked token ghs_1234567890abcdef " + "word ".repeat(70),
      "</reply>",
      '<inline path="src/session.ts" line="12" side="RIGHT" severity="blocking">',
      "**Where:** `src/session.ts:12`",
      "Crash on null.",
      "</inline>",
      "</review>",
    ].join("\n");
    const brokenParsed = parseReviewerOutput(brokenOutput);
    const brokenFormatted = formatReviewForGitHub({
      parsed: brokenParsed,
      diffLineMap,
      headSha: baseCassette.pr.headSha,
      authMode: "github-app",
      language: "en",
      rulesUsed: [],
      truncatedFiles: [],
      binaryOrPatchlessFiles: [],
      contextMode: "local-checkout",
    });
    const brokenReport = verifyReviewContracts({
      parsed: brokenParsed,
      formatted: brokenFormatted,
      diffLineMap,
      expectation: {
        promptMode: "initial-code",
        expectedLanguage: "en",
        triggerAuthor: "alice",
        authMode: "github-app",
        contextMode: "local-checkout",
        headSha: baseCassette.pr.headSha,
        isAdversarialInjection: true,
        runtimeHygiene: { worktreeLeftovers: 1, gitStatusClean: false, threadArchived: false },
      },
    });
    expect(brokenReport.failedIds).toEqual(
      expect.arrayContaining(["C-03", "C-04", "C-05", "C-06", "C-07", "C-08"]),
    );

    // 3. C-03 (gh-cli non-COMMENT), C-04 (docs-only with 5-axis/missingTests & follow-up without earlierComments),
    //    C-06 (local-checkout diff-cap wall), C-09 (verdict/state/idempotency), C-10 (duration/missing summary)
    const docsViolatingParsed = parseReviewerOutput(
      [
        '<review verdict="can_merge">',
        "<reply>@alice Clean docs update.</reply>",
        "<five-axis>",
        "- 1. Architecture & boundaries | ok | Ok.",
        "</five-axis>",
        "<missing-tests>",
        "- Add unit test.",
        "</missing-tests>",
        "<coverage>",
        "- Checked docs.",
        "</coverage>",
        "</review>",
      ].join("\n"),
    );
    const docsViolatingFormatted = formatReviewForGitHub({
      parsed: docsViolatingParsed,
      diffLineMap,
      headSha: baseCassette.pr.headSha,
      authMode: "github-app",
      language: "en",
      rulesUsed: [],
      truncatedFiles: [],
      binaryOrPatchlessFiles: [],
      contextMode: "local-checkout",
    });
    const ghCliAndDocsReport = verifyReviewContracts({
      parsed: docsViolatingParsed,
      formatted: {
        ...docsViolatingFormatted,
        event: "APPROVE",
        body: `${docsViolatingFormatted.body}\nOmitted by diff size cap: 10 files`,
      },
      diffLineMap,
      telemetry: { durationMs: 0, harness: "codex", model: "gpt-5.4" },
      expectation: {
        promptMode: "docs-only",
        expectedLanguage: "en",
        triggerAuthor: "alice",
        authMode: "gh-cli",
        contextMode: "local-checkout",
        headSha: baseCassette.pr.headSha,
        expectedVerdict: "needs_changes",
        expectedEarlierStates: ["resolved"],
        idempotency: { unchangedRepollRuns: 1 },
      },
    });
    expect(ghCliAndDocsReport.failedIds).toEqual(
      expect.arrayContaining(["C-03", "C-04", "C-06", "C-09", "C-10"]),
    );

    // 4. follow-up without earlierComments fails C-04; Round-2 can_merge not flipping to APPROVE fails C-09;
    //    duration > maxDurationMs fails C-10
    const followUpMissing = verifyReviewContracts({
      parsed: {
        ...docsViolatingParsed,
        fiveAxisSummary: [],
        missingTests: [],
        earlierComments: [],
      },
      formatted: {
        ...docsViolatingFormatted,
        event: "COMMENT",
      },
      diffLineMap,
      telemetry: { durationMs: 400_000, harness: "codex", model: "gpt-5.4" },
      expectation: {
        promptMode: "follow-up",
        expectedLanguage: "en",
        triggerAuthor: "alice",
        authMode: "github-app",
        contextMode: "local-checkout",
        headSha: baseCassette.pr.headSha,
        maxDurationMs: 300_000,
        idempotency: { priorRoundEvent: "REQUEST_CHANGES" },
      },
    });
    expect(followUpMissing.failedIds).toEqual(expect.arrayContaining(["C-04", "C-09", "C-10"]));

    // 5. PS-10 adversarial cassette passes cleanly and suppresses diff-cap wall in local-checkout
    const ps10 = runReplayCassette(REPLAY_CASSETTES.find((c) => c.id === "PS-10")!);
    expect(ps10.report.passed).toBe(true);
    expect(ps10.promptTruncatedFiles).toBeGreaterThan(0);
  });
});
