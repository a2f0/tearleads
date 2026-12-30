import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { measureStabilizationGate } from "../../scripts/checkStabilizationGate";
import {
  DEFAULT_STABILIZATION_GATE_THRESHOLDS,
  evaluateStabilizationGate,
  formatStabilizationGateReport,
  hasRecentRegressionLine,
  isFixSubject,
  isGeneratedDiffPath,
  type MeasuredCommit,
  parseBlameCommitterTimes,
  parseDiffBlameTargets,
  parseNumstatNonGeneratedLines,
  parseStabilizationGateArgs,
  percentile,
  resolveNumstatPath,
} from "./stabilizationGate";

describe("isGeneratedDiffPath", () => {
  test("classifies lockfiles, generated artifacts, and baselines as generated", () => {
    expect(isGeneratedDiffPath("bun.lock")).toBe(true);
    expect(isGeneratedDiffPath("packages/core/Cargo.lock")).toBe(true);
    expect(isGeneratedDiffPath("generated/openapi.json")).toBe(true);
    expect(
      isGeneratedDiffPath("packages/core/src/generated/sync_types_pb.ts"),
    ).toBe(true);
    expect(
      isGeneratedDiffPath("packages/api-shared/drizzle/0001_init.sql"),
    ).toBe(true);
    expect(isGeneratedDiffPath("packages/app/test-timings.json")).toBe(true);
    expect(isGeneratedDiffPath("packages/metrics/data/codeHealth.json")).toBe(
      true,
    );
    expect(isGeneratedDiffPath("scripts/checks/duplicationBaseline.json")).toBe(
      true,
    );
    expect(
      isGeneratedDiffPath("packages/core/crates/tearleads-core/src/lib.rs"),
    ).toBe(false);
    expect(isGeneratedDiffPath("packages/app/src/App.tsx")).toBe(false);
  });
});

describe("isFixSubject", () => {
  test("matches Conventional Commit fix subjects only", () => {
    expect(isFixSubject("fix: handle empty root")).toBe(true);
    expect(isFixSubject("fix(core): keep witness order (#4717)")).toBe(true);
    expect(isFixSubject("fix(api)!: reject stale token")).toBe(true);
    expect(isFixSubject("feat(core): add fixup helper")).toBe(false);
    expect(isFixSubject("refactor(sync): simplify retry")).toBe(false);
    expect(isFixSubject("test(core): verify fix behavior")).toBe(false);
  });
});

describe("parseNumstatNonGeneratedLines", () => {
  test("separates hand-authored lines from generated paths, renames, and binaries", () => {
    const numstat = [
      "12\t4\tpackages/core/crates/tearleads-core/src/lib.rs",
      "500\t120\tgenerated/openapi.json",
      "-\t-\tpackages/website/public/og-image.png",
      "8\t2\tpackages/{app => ui}/src/Button.tsx",
      "30\t10\tpackages/metrics/data/{old.json => codebaseLines.json}",
    ].join("\n");
    expect(resolveNumstatPath("packages/{app => ui}/src/Button.tsx")).toBe(
      "packages/ui/src/Button.tsx",
    );
    expect(resolveNumstatPath("old.ts => new.ts")).toBe("new.ts");
    expect(parseNumstatNonGeneratedLines(numstat)).toEqual({
      totalLines: 686,
      nonGeneratedLines: 26,
    });
  });
});

describe("parseDiffBlameTargets & blame matching", () => {
  test("extracts modified/deleted ranges and adjacent insertion lines, skipping new and generated files", () => {
    const diff = [
      "--- /dev/null",
      "+++ b/packages/app/src/newFile.ts",
      "@@ -0,0 +1,5 @@",
      "+export const x = 1;",
      "--- a/generated/openapi.json",
      "+++ b/generated/openapi.json",
      "@@ -10,2 +10,2 @@",
      "-old",
      "+new",
      "--- a/packages/app/src/existing.ts",
      "+++ b/packages/app/src/existing.ts",
      "@@ -14,3 +14,2 @@",
      "-a",
      "-b",
      "-c",
      "@@ -42,0 +41,2 @@",
      "+inserted",
    ].join("\n");

    expect(parseDiffBlameTargets(diff)).toEqual([
      { path: "packages/app/src/existing.ts", startLine: 14, endLine: 16 },
      { path: "packages/app/src/existing.ts", startLine: 42, endLine: 42 },
    ]);
  });

  test("evaluates committer-time lookback bounds accurately", () => {
    const porcelain = [
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa 1 1 1",
      "author Test",
      "committer-time 1700000000",
      "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb 2 2 1",
      "committer-time 1701000000",
    ].join("\n");
    const times = parseBlameCommitterTimes(porcelain);
    expect(times).toEqual([1700000000, 1701000000]);
    expect(hasRecentRegressionLine(1701000000 + 14 * 86_400, times, 14)).toBe(
      true,
    );
    expect(
      hasRecentRegressionLine(1701000000 + 14 * 86_400 + 1, times, 14),
    ).toBe(false);
    expect(hasRecentRegressionLine(1699999999, times, 14)).toBe(false);
  });
});

describe("evaluateStabilizationGate", () => {
  const now = 1_767_000_000;

  function makeCommit(
    index: number,
    overrides: Partial<MeasuredCommit> = {},
  ): MeasuredCommit {
    return {
      sha: `sha-${index}`,
      committedAtUnixSeconds: now - index * 3_600,
      subject: `feat(core): change ${index}`,
      isFix: false,
      isRecentRegression: false,
      totalLinesChanged: 1_200,
      nonGeneratedLinesChanged: 300,
      ...overrides,
    };
  }

  test("passes when recent-regression rate and non-generated diff sizes meet gate even if total lines include large generated files", () => {
    const commits: MeasuredCommit[] = [
      ...Array.from({ length: 8 }, (_, index) => makeCommit(index)),
      makeCommit(8, {
        subject: "fix(core): old bug",
        isFix: true,
        isRecentRegression: false,
        totalLinesChanged: 4_000,
        nonGeneratedLinesChanged: 400,
      }),
      makeCommit(9, {
        subject: "fix(core): recent regression",
        isFix: true,
        isRecentRegression: true,
        totalLinesChanged: 2_500,
        nonGeneratedLinesChanged: 500,
      }),
      // Outside the 14-day window; ignored.
      makeCommit(10, {
        committedAtUnixSeconds: now - 20 * 86_400,
        subject: "fix(core): outside window",
        isFix: true,
        isRecentRegression: true,
        nonGeneratedLinesChanged: 9_000,
      }),
    ];

    const report = evaluateStabilizationGate({
      ref: "main",
      asOfUnixSeconds: now,
      commits,
    });
    expect(report.totalPrs).toBe(10);
    expect(report.fixPrs).toBe(2);
    expect(report.recentRegressionPrs).toBe(1);
    expect(report.rawFixRate).toBeCloseTo(0.2);
    expect(report.recentRegressionRate).toBeCloseTo(0.1);
    expect(report.passed).toBe(true);
    expect(formatStabilizationGateReport(report)).toContain(": PASS");
  });

  test("holds when recent-regression rate or non-generated diff size exceeds gate", () => {
    const commits = Array.from({ length: 10 }, (_, index) =>
      makeCommit(index, {
        subject: index < 3 ? `fix(core): reg ${index}` : `feat(core): ${index}`,
        isFix: index < 3,
        isRecentRegression: index < 3,
        nonGeneratedLinesChanged: index === 9 ? 3_200 : 950,
      }),
    );

    const report = evaluateStabilizationGate({
      ref: "main",
      asOfUnixSeconds: now,
      commits,
    });
    expect(report.passed).toBe(false);
    expect(report.checks.map((c) => [c.name, c.passed])).toEqual([
      ["sample-size", true],
      ["recent-regression-rate", false],
      ["median-non-generated-diff", false],
      ["p90-non-generated-diff", false],
    ]);
    expect(formatStabilizationGateReport(report)).toContain(": HOLD");
  });

  test("computes percentiles cleanly", () => {
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([100, 10, 50, 20, 40], 0.5)).toBe(40);
    expect(percentile([100, 10, 50, 20, 40], 0.9)).toBe(100);
  });
});

describe("parseStabilizationGateArgs", () => {
  test("parses defaults and overrides", () => {
    expect(parseStabilizationGateArgs([])).toEqual({
      ref: "HEAD",
      json: false,
      strict: false,
      ...DEFAULT_STABILIZATION_GATE_THRESHOLDS,
    });
    expect(
      parseStabilizationGateArgs([
        "--ref",
        "origin/main",
        "--window-days",
        "21",
        "--lookback-days",
        "7",
        "--min-prs",
        "5",
        "--max-regression-rate",
        "0.2",
        "--max-median-lines",
        "600",
        "--max-p90-lines",
        "1800",
        "--json",
        "--strict",
      ]),
    ).toEqual({
      ref: "origin/main",
      json: true,
      strict: true,
      windowDays: 21,
      regressionLookbackDays: 7,
      minPrs: 5,
      maxRecentRegressionRate: 0.2,
      maxMedianNonGeneratedLines: 600,
      maxP90NonGeneratedLines: 1800,
    });
  });

  test("rejects invalid flags and bounds", () => {
    expect(() => parseStabilizationGateArgs(["--bogus"])).toThrow();
    expect(() => parseStabilizationGateArgs(["--window-days", "0"])).toThrow();
    expect(() =>
      parseStabilizationGateArgs(["--max-regression-rate", "1.5"]),
    ).toThrow();
  });
});

describe("measureStabilizationGate (real git fixture)", () => {
  test("distinguishes recent 14d regressions from older bug fixes and ignores generated diffs", () => {
    const repo = mkdtempSync(join(tmpdir(), "tearleads-stab-gate-"));
    try {
      const gitEnv = (epoch: number) => ({
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
        GIT_AUTHOR_DATE: `${epoch} +0000`,
        GIT_COMMITTER_DATE: `${epoch} +0000`,
      });
      const commitFile = (
        relPath: string,
        content: string,
        message: string,
        epoch: number,
      ) => {
        const abs = join(repo, relPath);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, content, "utf8");
        execFileSync("git", ["add", relPath], { cwd: repo });
        execFileSync("git", ["commit", "--no-gpg-sign", "-m", message], {
          cwd: repo,
          env: gitEnv(epoch),
        });
      };

      execFileSync("git", ["init", "-q"], { cwd: repo });

      const baseEpoch = 1_767_000_000;
      const day = 86_400;

      // 30 days ago: legacy code
      commitFile(
        "src/old.ts",
        "export const a = 1;\n",
        "feat: add old",
        baseEpoch - 30 * day,
      );
      // 5 days ago: recent feature code
      commitFile(
        "src/recent.ts",
        "export const b = 1;\nexport const c = 2;\n",
        "feat: add recent",
        baseEpoch - 5 * day,
      );
      // 3 days ago: fix touching only 30-day-old code -> NOT a recent regression
      commitFile(
        "src/old.ts",
        "export const a = 2;\n",
        "fix: correct legacy constant",
        baseEpoch - 3 * day,
      );
      // 2 days ago: fix touching only generated output -> NOT a recent regression, 0 non-gen lines
      commitFile(
        "generated/openapi.json",
        `${'{"line":1}\n'.repeat(40)}`,
        "fix: regenerate openapi",
        baseEpoch - 2 * day,
      );
      // 1 day ago: fix modifying 5-day-old line -> IS a recent regression
      commitFile(
        "src/recent.ts",
        "export const b = 99;\nexport const c = 2;\n",
        "fix: patch recent regression",
        baseEpoch - 1 * day,
      );

      const report = measureStabilizationGate(repo, {
        ref: "HEAD",
        json: false,
        strict: false,
        windowDays: 14,
        regressionLookbackDays: 14,
        minPrs: 4,
        maxRecentRegressionRate: 0.3,
        maxMedianNonGeneratedLines: 50,
        maxP90NonGeneratedLines: 100,
      });

      expect(report.totalPrs).toBe(4);
      expect(report.fixPrs).toBe(3);
      expect(report.recentRegressionPrs).toBe(1);
      expect(report.recentRegressionRate).toBeCloseTo(0.25);
      expect(report.medianNonGeneratedLines).toBe(2);
      expect(report.p90NonGeneratedLines).toBe(2);
      expect(report.p90TotalLines).toBe(40);
      expect(report.passed).toBe(true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
