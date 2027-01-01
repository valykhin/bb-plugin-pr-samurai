import { describe, expect, it } from "vitest";
import {
  annotatePatchWithLineNumbers,
  buildDiffLineMap,
  parsePatchValidLines,
  partitionInlineComments,
} from "../src/diff-hunks.ts";
import type { InlineCommentCandidate, PullRequestFile } from "../src/types.ts";

const SAMPLE_PATCH = [
  "@@ -10,4 +10,6 @@ function compute() {",
  " const a = 1;",
  "-const b = 2;",
  "+const b = 20;",
  "+const c = 30;",
  " return a + b;",
  "\\ No newline at end of file",
  "@@ -40 +42,2 @@ function tail() {",
  "-return false;",
  "+return true;",
  "+// done",
].join("\n");

describe("diff hunk parser and inline comment partitioner", () => {
  it("parses RIGHT and LEFT line numbers across multiple hunks including single-line hunks and no-newline markers", () => {
    const parsed = parsePatchValidLines("src/math.ts", SAMPLE_PATCH);
    // Hunk 0: RIGHT has 10 (context), 11 (+b=20), 12 (+c=30), 13 (context)
    expect(parsed.rightLines.get(10)?.hunkIndex).toBe(0);
    expect(parsed.rightLines.get(11)?.hunkIndex).toBe(0);
    expect(parsed.rightLines.get(12)?.hunkIndex).toBe(0);
    expect(parsed.rightLines.get(13)?.hunkIndex).toBe(0);
    expect(parsed.rightLines.has(14)).toBe(false);

    // Hunk 0: LEFT has 10 (context), 11 (-b=2), 12 (context)
    expect(parsed.leftLines.get(11)?.hunkIndex).toBe(0);
    expect(parsed.leftLines.get(12)?.hunkIndex).toBe(0);

    // Hunk 1: LEFT has 40, RIGHT has 42 and 43
    expect(parsed.leftLines.get(40)?.hunkIndex).toBe(1);
    expect(parsed.rightLines.get(42)?.hunkIndex).toBe(1);
    expect(parsed.rightLines.get(43)?.hunkIndex).toBe(1);
  });

  it("annotates diff lines with exact R/L line numbers", () => {
    const annotated = annotatePatchWithLineNumbers(SAMPLE_PATCH);
    expect(annotated).toContain("L11 | -const b = 2;");
    expect(annotated).toContain("R11 | +const b = 20;");
    expect(annotated).toContain("R12 | +const c = 30;");
    expect(annotated).toContain("R42 | +return true;");
  });

  it("partitions valid inline comments vs out-of-hunk/binary fallbacks and strips cross-hunk startLine", () => {
    const files: PullRequestFile[] = [
      {
        filename: "src/math.ts",
        status: "modified",
        additions: 4,
        deletions: 2,
        changes: 6,
        patch: SAMPLE_PATCH,
      },
      {
        filename: "assets/logo.png",
        status: "added",
        additions: 0,
        deletions: 0,
        changes: 0,
      },
    ];

    const diffMap = buildDiffLineMap(files);
    const candidates: InlineCommentCandidate[] = [
      // Valid multi-line inside hunk 0 (with accidental b/ prefix)
      {
        path: "b/src/math.ts",
        startLine: 11,
        line: 12,
        side: "RIGHT",
        severity: "blocking",
        body: "b and c overflow int32",
      },
      // Valid line in hunk 1, but startLine is in hunk 0 -> start_line must be dropped cleanly
      {
        path: "src/math.ts",
        startLine: 12,
        line: 43,
        side: "RIGHT",
        severity: "limited",
        body: "Cross-hunk range should downgrade to single line",
      },
      // Line outside all hunks -> moved to summary fallback
      {
        path: "src/math.ts",
        line: 25,
        side: "RIGHT",
        severity: "limited",
        body: "Outside diff hunk",
      },
      // Binary file with no patch -> moved to summary fallback
      {
        path: "assets/logo.png",
        line: 1,
        side: "RIGHT",
        severity: "cosmetic",
        body: "Optimize PNG size",
      },
      // Unchanged file -> moved to summary fallback
      {
        path: "src/other.ts",
        line: 5,
        side: "RIGHT",
        severity: "question",
        body: "Did you update caller?",
      },
    ];

    const { validInline, fallbackToSummary } = partitionInlineComments(candidates, diffMap);
    expect(validInline).toHaveLength(2);
    expect(validInline[0]).toEqual({
      path: "src/math.ts",
      line: 12,
      side: "RIGHT",
      start_line: 11,
      start_side: "RIGHT",
      body: "**[blocking]** b and c overflow int32\n<!-- bb-pr-reviewer:inline -->",
    });
    expect(validInline[1]).toEqual({
      path: "src/math.ts",
      line: 43,
      side: "RIGHT",
      body: "**[limited]** Cross-hunk range should downgrade to single line\n<!-- bb-pr-reviewer:inline -->",
    });

    expect(fallbackToSummary).toHaveLength(3);
    expect(fallbackToSummary.map((f) => f.path)).toEqual([
      "src/math.ts",
      "assets/logo.png",
      "src/other.ts",
    ]);
  });
});
