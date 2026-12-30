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

function cleanGitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_")) {
      env[key] = value;
    }
  }
  return { ...env, ...extra };
}

describe("isGeneratedDiffPath", () => {
  test("classifies lockfiles, generated artifacts, and baselines as generated", () => {
    const cases: readonly (readonly [path: string, generated: boolean])[] = [
      ["bun.lock", true],
      ["packages/core/Cargo.lock", true],
      ["packages/app-capacitor/Gemfile.lock", true],
      ["generated/openapi.json", true],
      ["packages/core/src/generated/sync_types_pb.ts", true],
      ["packages/core/src/generatedNativeAbi.ts", true],
      ["packages/core/src/avatarGallerySlots.ts", true],
      ["packages/core/include/tearleads_native.h", true],
      ["packages/api-shared/drizzle/0001_init.sql", true],
      ["packages/app/test-timings.json", true],
      ["packages/metrics/data/codeHealth.json", true],
      [
        "packages/core/crates/tearleads-core/src/canonical/vectors/nfc.tsv",
        true,
      ],
      [
        "packages/core/crates/tearleads-engine/src/auth/vectors/device.jsonl",
        true,
      ],
      ["scripts/checks/duplicationBaseline.json", true],
      ["packages/metrics/data/milestones.json", false],
      ["packages/core/crates/tearleads-core/src/lib.rs", false],
      ["packages/app/src/App.tsx", false],
    ];
    for (const [filePath, expected] of cases) {
      expect(isGeneratedDiffPath(filePath), filePath).toBe(expected);
    }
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
  test("groups hunks per file, ignores deleted `-- ` lines, and skips new or generated files", () => {
    const diff = [
      "diff --git a/packages/app/src/newFile.ts b/packages/app/src/newFile.ts",
      "--- /dev/null",
      "+++ b/packages/app/src/newFile.ts",
      "@@ -0,0 +1,5 @@",
      "+export const x = 1;",
      "diff --git a/generated/openapi.json b/generated/openapi.json",
      "--- a/generated/openapi.json",
      "+++ b/generated/openapi.json",
      "@@ -10,2 +10,2 @@",
      "-old",
      "+new",
      "diff --git a/formal/lean/Proof.lean b/formal/lean/Proof.lean",
      "--- a/formal/lean/Proof.lean",
      "+++ b/formal/lean/Proof.lean",
      "@@ -14,3 +14,2 @@",
      "--- deleted Lean comment starting with double dash",
      "-b",
      "-c",
      "@@ -42,0 +41,2 @@",
      "+inserted",
    ].join("\n");

    expect(parseDiffBlameTargets(diff)).toEqual([
      {
        path: "formal/lean/Proof.lean",
        ranges: [
          { startLine: 14, endLine: 16 },
          { startLine: 42, endLine: 42 },
        ],
      },
    ]);
  });

  test("retains every hunk beyond 25 without truncating later hunks", () => {
    const hunks = Array.from({ length: 30 }, (_, index) => {
      const line = (index + 1) * 10;
      return `@@ -${line},1 +${line},1 @@\n-old ${line}\n+new ${line}`;
    });
    const diff = [
      "diff --git a/src/many.ts b/src/many.ts",
      "--- a/src/many.ts",
      "+++ b/src/many.ts",
      ...hunks,
    ].join("\n");

    const parsed = parseDiffBlameTargets(diff);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.ranges).toHaveLength(30);
    expect(parsed[0]?.ranges.at(-1)).toEqual({ startLine: 300, endLine: 300 });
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
        nonGeneratedLinesChanged: index >= 8 ? 3_200 : 950,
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

  test("computes nearest-rank percentiles accurately", () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([100, 10, 50, 20, 40], 50)).toBe(40);
    // 10 items: rank ceil(0.9 * 10) = 9th smallest, not the 10th (maximum).
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 999], 90)).toBe(9);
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

  test("rejects invalid flags, trailing junk, floats for integer flags, and out-of-range values", () => {
    expect(() => parseStabilizationGateArgs(["--bogus"])).toThrow();
    expect(() => parseStabilizationGateArgs(["--window-days", "0"])).toThrow();
    expect(() =>
      parseStabilizationGateArgs(["--window-days", "14abc"]),
    ).toThrow();
    expect(() => parseStabilizationGateArgs(["--min-prs", "2.5"])).toThrow();
    expect(() =>
      parseStabilizationGateArgs(["--max-regression-rate", "0.2xyz"]),
    ).toThrow();
    expect(() =>
      parseStabilizationGateArgs(["--max-regression-rate", "1.5"]),
    ).toThrow();
  });
});

describe("measureStabilizationGate (real git fixture)", () => {
  test("catches >25th-hunk regressions, ignores pure renames and older/generated fixes, and resists diff.noprefix", () => {
    const repo = mkdtempSync(join(tmpdir(), "tearleads-stab-gate-"));
    try {
      const gitRun = (args: readonly string[], epoch?: number) =>
        execFileSync("git", [...args], {
          cwd: repo,
          env: cleanGitEnv(
            epoch === undefined
              ? {}
              : {
                  GIT_AUTHOR_NAME: "Test",
                  GIT_AUTHOR_EMAIL: "test@example.com",
                  GIT_COMMITTER_NAME: "Test",
                  GIT_COMMITTER_EMAIL: "test@example.com",
                  GIT_AUTHOR_DATE: `${epoch} +0000`,
                  GIT_COMMITTER_DATE: `${epoch} +0000`,
                },
          ),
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
        gitRun(["add", relPath]);
        gitRun(["commit", "--no-gpg-sign", "-m", message], epoch);
      };

      gitRun(["init", "-q"]);
      gitRun(["config", "core.hooksPath", "/dev/null"]);
      // Simulate developers with diff.noprefix and log.showSignature enabled.
      gitRun(["config", "diff.noprefix", "true"]);
      gitRun(["config", "log.showSignature", "true"]);

      const baseEpoch = 1_767_000_000;
      const day = 86_400;

      // 30 days ago: 60-line legacy file (every even line editable)
      const legacyLines = Array.from(
        { length: 60 },
        (_, i) => `export const v${i} = ${i};`,
      );
      commitFile(
        "src/legacy.ts",
        `${legacyLines.join("\n")}\n`,
        "feat: add legacy file",
        baseEpoch - 30 * day,
      );
      // 5 days ago: recent feature file + 1 recent line at bottom of src/legacy.ts
      commitFile(
        "src/recent.ts",
        "export const b = 1;\nexport const c = 2;\n",
        "feat: add recent file",
        baseEpoch - 5 * day,
      );
      const withRecentTail = [...legacyLines, "export const recentTail = 1;"];
      commitFile(
        "src/legacy.ts",
        `${withRecentTail.join("\n")}\n`,
        "feat: append recent tail",
        baseEpoch - 4 * day,
      );
      // 3 days ago: fix touching only 30-day-old line -> NOT a recent regression
      const editedOld = [...withRecentTail];
      editedOld[0] = "export const v0 = 999;";
      commitFile(
        "src/legacy.ts",
        `${editedOld.join("\n")}\n`,
        "fix: correct legacy v0",
        baseEpoch - 3 * day,
      );
      // 2 days ago: pure rename of recent file -> NOT a recent regression
      gitRun(["mv", "src/recent.ts", "src/recentMoved.ts"]);
      gitRun(
        ["commit", "--no-gpg-sign", "-m", "fix: move recent module"],
        baseEpoch - 2 * day,
      );
      // 2 days ago: fix touching only generated output (120 lines > 100 p90 gate) -> excluded
      commitFile(
        "generated/openapi.json",
        `${'{"line":1}\n'.repeat(120)}`,
        "fix: regenerate openapi",
        baseEpoch - 2 * day + 60,
      );
      // 1 day ago: fix with 27 separate hunks where ONLY the 27th hunk edits recentTail -> IS a recent regression
      const editedMany = [...editedOld];
      for (let i = 2; i <= 52; i += 2) {
        editedMany[i] = `export const v${i} = ${i + 100};`;
      }
      editedMany[60] = "export const recentTail = 2;";
      commitFile(
        "src/legacy.ts",
        `${editedMany.join("\n")}\n`,
        "fix: update many lines including recent tail",
        baseEpoch - 1 * day,
      );

      const report = measureStabilizationGate(repo, {
        ref: "HEAD",
        json: false,
        strict: false,
        windowDays: 14,
        regressionLookbackDays: 14,
        minPrs: 6,
        maxRecentRegressionRate: 0.25,
        maxMedianNonGeneratedLines: 50,
        maxP90NonGeneratedLines: 100,
      });

      expect(report.totalPrs).toBe(6);
      expect(report.fixPrs).toBe(4);
      expect(report.recentRegressionPrs).toBe(1);
      expect(report.recentRegressionRate).toBeCloseTo(1 / 6);
      expect(report.medianNonGeneratedLines).toBe(1);
      expect(report.p90NonGeneratedLines).toBe(54);
      expect(report.medianTotalLines).toBe(2);
      expect(report.p90TotalLines).toBe(120);
      expect(report.thresholds).toEqual({
        windowDays: 14,
        regressionLookbackDays: 14,
        minPrs: 6,
        maxRecentRegressionRate: 0.25,
        maxMedianNonGeneratedLines: 50,
        maxP90NonGeneratedLines: 100,
      });
      expect(report.passed).toBe(true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
