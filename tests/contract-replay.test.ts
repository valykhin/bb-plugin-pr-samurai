import { describe, expect, it } from "vitest";
import { verifyReviewContracts } from "../eval/contracts.ts";
import { runAllReplayCassettes, runReplayCassette } from "../eval/replay-runner.ts";
import { REPLAY_CASSETTES } from "../eval/replays/cassettes.ts";
import { buildDiffLineMap } from "../src/diff-hunks.ts";
import { diffFilePriority } from "../src/prompt-builder.ts";
import { formatReviewForGitHub, parseReviewerOutput } from "../src/review-parser.ts";

describe("L4-replay: polyglot contract verifier & recorded LLM cassettes ($0)", () => {
  it("passes all 10+ recorded polyglot cassettes across C-01..C-10", () => {
    const summaries = runAllReplayCassettes();
    expect(summaries.length).toBe(REPLAY_CASSETTES.length);

    for (const s of summaries) {
      expect(s.report.failedIds, `${s.cassette.id} (${s.cassette.title}) failed`).toEqual([]);
      expect(s.report.passed).toBe(true);
      if (s.cassette.minAnchoredInline !== undefined) {
        expect(s.inlineCount).toBeGreaterThanOrEqual(s.cassette.minAnchoredInline);
      }
      if (s.cassette.expectedRelocatedInline !== undefined) {
        expect(s.relocatedCount).toBe(s.cassette.expectedRelocatedInline);
      }
    }
  });

  it("prioritizes polyglot source files ahead of tests, configs, lockfiles, and generated files", () => {
    // Source code (priority 0)
    expect(diffFilePriority("internal/worker/pool.go")).toBe(0);
    expect(diffFilePriority("harness/metrics.py")).toBe(0);
    expect(diffFilePriority("src/digest.rs")).toBe(0);
    expect(diffFilePriority("src/main/java/App.java")).toBe(0);

    // Tests & configs (priority 1)
    expect(diffFilePriority("internal/worker/pool_test.go")).toBe(1);
    expect(diffFilePriority("tests/test_metrics.py")).toBe(1);
    expect(diffFilePriority("src/test/java/AppTest.java")).toBe(1);
    expect(diffFilePriority("Services/AuthTests.cs")).toBe(1);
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

  it("detects contract violations cleanly (verifying the C-01..C-08 detectors)", () => {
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
    expect(rawReport.failedIds).toContain("C-01");
    expect(rawReport.failedIds).toContain("C-04");
    expect(rawReport.failedIds).toContain("C-05");

    // 2. C-03, C-05, C-06, C-07, C-08 all trigger when violated
    const brokenOutput = [
      '<review verdict="can_merge">',
      "<reply>",
      "Shogun, all good (togi) — leaked token ghs_1234567890abcdef",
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

    // 3. PS-10 adversarial cassette passes cleanly and suppresses diff-cap wall in local-checkout
    const ps10 = runReplayCassette(REPLAY_CASSETTES.find((c) => c.id === "PS-10")!);
    expect(ps10.report.passed).toBe(true);
    expect(ps10.promptTruncatedFiles).toBeGreaterThan(0);
  });
});
