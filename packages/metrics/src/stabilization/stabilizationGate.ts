/**
 * Pure measurement and evaluation logic for the post-#4643 roadmap
 * stabilization gate (#4671 Item 5.1).
 *
 * Tracks two signals on first-parent `main` history rather than raw 30-day fix
 * percentage:
 * 1. Recent-regression rate: share of merged PRs in the rolling window that are
 *    `fix` commits modifying non-generated lines landed within the preceding
 *    `regressionLookbackDays` (default 14 days).
 * 2. Non-generated PR diff size: median and p90 of additions + deletions across
 *    hand-authored files (excluding lockfiles, generated code/specs, snapshots,
 *    ratchet baselines, and recorded benchmark/metrics data).
 */

import { nearestRank } from "../health/codeHealthStatic";
import { isExcludedMetricsPath } from "../tokeiParser";

export const DEFAULT_STABILIZATION_GATE_THRESHOLDS = {
  windowDays: 14,
  regressionLookbackDays: 14,
  minPrs: 10,
  maxRecentRegressionRate: 0.15,
  maxMedianNonGeneratedLines: 800,
  maxP90NonGeneratedLines: 2500,
} as const;

export interface StabilizationGateThresholds {
  readonly windowDays: number;
  readonly regressionLookbackDays: number;
  readonly minPrs: number;
  readonly maxRecentRegressionRate: number;
  readonly maxMedianNonGeneratedLines: number;
  readonly maxP90NonGeneratedLines: number;
}

export interface StabilizationGateCliOptions
  extends StabilizationGateThresholds {
  readonly ref: string;
  readonly json: boolean;
  readonly strict: boolean;
}

export interface LineRange {
  readonly startLine: number;
  readonly endLine: number;
}

export interface FileBlameTargets {
  readonly path: string;
  readonly ranges: readonly LineRange[];
}

export interface MeasuredCommit {
  readonly sha: string;
  readonly committedAtUnixSeconds: number;
  readonly subject: string;
  readonly isFix: boolean;
  readonly isRecentRegression: boolean;
  readonly totalLinesChanged: number;
  readonly nonGeneratedLinesChanged: number;
}

export interface StabilizationGateCheck {
  readonly name: string;
  readonly passed: boolean;
  readonly actual: string;
  readonly threshold: string;
}

export interface StabilizationGateReport {
  readonly ref: string;
  readonly asOfUnixSeconds: number;
  readonly windowStartUnixSeconds: number;
  readonly thresholds: StabilizationGateThresholds;
  readonly totalPrs: number;
  readonly fixPrs: number;
  readonly recentRegressionPrs: number;
  readonly rawFixRate: number | null;
  readonly recentRegressionRate: number | null;
  readonly recentRegressionShareOfFixes: number | null;
  readonly medianTotalLines: number | null;
  readonly p90TotalLines: number | null;
  readonly medianNonGeneratedLines: number | null;
  readonly p90NonGeneratedLines: number | null;
  readonly checks: readonly StabilizationGateCheck[];
  readonly passed: boolean;
}

const GENERATED_DIFF_PATTERNS: readonly RegExp[] = [
  /^bun\.lock$/u,
  /^mise\.lock$/u,
  /^packages\/core\/Cargo\.lock$/u,
  /^packages\/app-capacitor\/Gemfile\.lock$/u,
  /^generated\//u,
  /^docs\/openapi\.json$/u,
  /^docs\/database\/(?:postgres|sqlite)\.json$/u,
  /^packages\/validators\/src\/operation\/generatedOpenApi\.ts$/u,
  /^packages\/core\/src\/generated\//u,
  /^packages\/core\/src\/generatedNativeAbi\.ts$/u,
  /^packages\/core\/src\/avatarGallerySlots\.ts$/u,
  /^packages\/core\/include\/tearleads_native\.h$/u,
  /^packages\/api-shared\/drizzle\/[^/]+\.sql$/u,
  /^packages\/api-shared\/drizzle\/meta\/[^/]+\.json$/u,
  /^formal\/lean\/vectors\/[^/]+\.json$/u,
  /^packages\/core\/crates\/tearleads-core\/src\/keying\/vectors\/.+\.jsonl$/u,
  /^packages\/core\/crates\/tearleads-core\/src\/canonical\/vectors\/.+\.tsv$/u,
  /^packages\/core\/crates\/tearleads-engine\/src\/(?:admin|auth)\/vectors\/.+\.jsonl$/u,
  /^packages\/[^/]+\/(?:test|e2e)-timings\.json$/u,
  /^packages\/performance\/results\/epoch-\d+\//u,
  /^packages\/performance\/results\/rust-core\/benchmarks\.json$/u,
  /^packages\/performance\/results\/engine-worker\/.+\.json$/u,
  /^packages\/metrics\/data\/(?:codebaseLines|apiSurface|codeHealth|formalVerification)\.json$/u,
  /^packages\/app-capacitor\/ios\/App\/App\.xcodeproj\/project\.pbxproj$/u,
  /^scripts\/checks\/(?:sourceShape|duplication)Baseline\.json$/u,
];

const FIX_SUBJECT_PATTERN = /^fix(?:\([^)]+\))?!?:/u;
const HUNK_HEADER_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;

export function isGeneratedDiffPath(filePath: string): boolean {
  const normalized = filePath.replaceAll("\\", "/").replace(/^\.\//u, "");
  return (
    isExcludedMetricsPath(normalized) ||
    GENERATED_DIFF_PATTERNS.some((pattern) => pattern.test(normalized))
  );
}

export function isFixSubject(subject: string): boolean {
  return FIX_SUBJECT_PATTERN.test(subject.trim());
}

/**
 * Unwraps a Git rename path from `--numstat` (`a/{old => new}/f` or
 * `old => new`) to its destination path for generated-path classification.
 */
export function resolveNumstatPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  const braceRename = /^([^{]*)\{[^}]* => ([^}]*)\}(.*)$/u.exec(trimmed);
  if (braceRename) {
    const [, prefix = "", next = "", suffix = ""] = braceRename;
    return `${prefix}${next}${suffix}`.replace(/\/{2,}/gu, "/");
  }
  const plainRename = /^.+ => (.+)$/u.exec(trimmed);
  if (plainRename?.[1]) {
    return plainRename[1].trim();
  }
  return trimmed;
}

export function parseNumstatNonGeneratedLines(numstatOutput: string): {
  readonly totalLines: number;
  readonly nonGeneratedLines: number;
} {
  let totalLines = 0;
  let nonGeneratedLines = 0;
  for (const rawLine of numstatOutput.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const [addedText = "", deletedText = "", ...pathParts] = parts;
    if (addedText === "-" || deletedText === "-") continue;
    const added = Number.parseInt(addedText, 10);
    const deleted = Number.parseInt(deletedText, 10);
    if (!Number.isFinite(added) || !Number.isFinite(deleted)) continue;
    const delta = added + deleted;
    totalLines += delta;
    const filePath = resolveNumstatPath(pathParts.join("\t"));
    if (!isGeneratedDiffPath(filePath)) {
      nonGeneratedLines += delta;
    }
  }
  return { totalLines, nonGeneratedLines };
}

function parseHunkRange(line: string): LineRange | null {
  const match = HUNK_HEADER_PATTERN.exec(line);
  if (!match) return null;
  const oldStart = Number.parseInt(match[1] ?? "0", 10);
  const oldCount = match[2] === undefined ? 1 : Number.parseInt(match[2], 10);
  if (
    !Number.isFinite(oldStart) ||
    !Number.isFinite(oldCount) ||
    oldStart <= 0
  ) {
    return null;
  }
  return {
    startLine: oldStart,
    endLine: oldCount > 0 ? oldStart + oldCount - 1 : oldStart,
  };
}

function parseDiffHeaderPath(line: string): string | null {
  if (!line.startsWith("--- a/")) return null;
  const candidate = line.slice("--- a/".length).trim();
  return isGeneratedDiffPath(candidate) ? null : candidate;
}

/**
 * Parses `git show --unified=0 --src-prefix=a/ --dst-prefix=b/ --no-ext-diff`
 * output into per-file parent line ranges to blame, covering every hunk with
 * no silent truncation.
 *
 * File headers (`--- a/...`) are recognized only inside the header block
 * between `diff --git ` and the first `@@ ` hunk so deleted lines starting
 * with `-- ` (e.g. SQL or Lean comments rendered as `--- ...`) never reset the
 * active file path. Newly created files (`--- /dev/null`) and generated files
 * are skipped; pure-insertion hunks (`oldCount === 0`) blame the adjacent
 * parent line (`oldStart`) when `oldStart > 0`.
 */
export function parseDiffBlameTargets(
  unifiedZeroDiff: string,
): FileBlameTargets[] {
  const byPath = new Map<string, LineRange[]>();
  let currentPath: string | null = null;
  let inHeader = true;

  for (const line of unifiedZeroDiff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      currentPath = null;
      inHeader = true;
      continue;
    }
    if (inHeader && line.startsWith("--- ")) {
      currentPath = parseDiffHeaderPath(line);
      continue;
    }
    if (!line.startsWith("@@ ")) continue;
    inHeader = false;
    if (currentPath === null) continue;
    const range = parseHunkRange(line);
    if (!range) continue;
    const existing = byPath.get(currentPath);
    if (existing) {
      existing.push(range);
    } else {
      byPath.set(currentPath, [range]);
    }
  }

  return [...byPath.entries()].map(([path, ranges]) => ({ path, ranges }));
}

export function parseBlameCommitterTimes(porcelainOutput: string): number[] {
  const timestamps: number[] = [];
  const prefix = "committer-time ";
  for (const line of porcelainOutput.split("\n")) {
    if (!line.startsWith(prefix)) continue;
    const parsed = Number.parseInt(line.slice(prefix.length).trim(), 10);
    if (Number.isFinite(parsed)) {
      timestamps.push(parsed);
    }
  }
  return timestamps;
}

export function hasRecentRegressionLine(
  commitUnixSeconds: number,
  blamedUnixSeconds: readonly number[],
  lookbackDays: number,
): boolean {
  const lookbackSeconds = lookbackDays * 86_400;
  return blamedUnixSeconds.some(
    (originSeconds) =>
      commitUnixSeconds >= originSeconds &&
      commitUnixSeconds - originSeconds <= lookbackSeconds,
  );
}

export function percentile(
  values: readonly number[],
  pct: number,
): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return nearestRank(sorted, pct);
}

function formatPercent(value: number | null): string {
  return value === null ? "n/a" : `${(value * 100).toFixed(1)}%`;
}

function formatLines(value: number | null): string {
  return value === null ? "n/a" : `${value.toLocaleString("en-US")} lines`;
}

export function evaluateStabilizationGate(params: {
  readonly ref: string;
  readonly asOfUnixSeconds: number;
  readonly commits: readonly MeasuredCommit[];
  readonly thresholds?: StabilizationGateThresholds;
}): StabilizationGateReport {
  const thresholds = params.thresholds ?? DEFAULT_STABILIZATION_GATE_THRESHOLDS;
  const windowStartUnixSeconds =
    params.asOfUnixSeconds - thresholds.windowDays * 86_400;
  const inWindow = params.commits.filter(
    (commit) =>
      commit.committedAtUnixSeconds >= windowStartUnixSeconds &&
      commit.committedAtUnixSeconds <= params.asOfUnixSeconds,
  );
  const totalPrs = inWindow.length;
  const fixPrs = inWindow.filter((commit) => commit.isFix).length;
  const recentRegressionPrs = inWindow.filter(
    (commit) => commit.isRecentRegression,
  ).length;
  const rawFixRate = totalPrs === 0 ? null : fixPrs / totalPrs;
  const recentRegressionRate =
    totalPrs === 0 ? null : recentRegressionPrs / totalPrs;
  const recentRegressionShareOfFixes =
    fixPrs === 0 ? null : recentRegressionPrs / fixPrs;

  const totalLineCounts = inWindow.map((commit) => commit.totalLinesChanged);
  const nonGeneratedLineCounts = inWindow.map(
    (commit) => commit.nonGeneratedLinesChanged,
  );
  const medianTotalLines = percentile(totalLineCounts, 50);
  const p90TotalLines = percentile(totalLineCounts, 90);
  const medianNonGeneratedLines = percentile(nonGeneratedLineCounts, 50);
  const p90NonGeneratedLines = percentile(nonGeneratedLineCounts, 90);

  const checks: StabilizationGateCheck[] = [
    {
      name: "sample-size",
      passed: totalPrs >= thresholds.minPrs,
      actual: `${totalPrs} PRs`,
      threshold: `>= ${thresholds.minPrs} PRs`,
    },
    {
      name: "recent-regression-rate",
      passed:
        recentRegressionRate !== null &&
        recentRegressionRate <= thresholds.maxRecentRegressionRate,
      actual: `${formatPercent(recentRegressionRate)} (${recentRegressionPrs}/${totalPrs})`,
      threshold: `<= ${formatPercent(thresholds.maxRecentRegressionRate)}`,
    },
    {
      name: "median-non-generated-diff",
      passed:
        medianNonGeneratedLines !== null &&
        medianNonGeneratedLines <= thresholds.maxMedianNonGeneratedLines,
      actual: formatLines(medianNonGeneratedLines),
      threshold: `<= ${formatLines(thresholds.maxMedianNonGeneratedLines)}`,
    },
    {
      name: "p90-non-generated-diff",
      passed:
        p90NonGeneratedLines !== null &&
        p90NonGeneratedLines <= thresholds.maxP90NonGeneratedLines,
      actual: formatLines(p90NonGeneratedLines),
      threshold: `<= ${formatLines(thresholds.maxP90NonGeneratedLines)}`,
    },
  ];

  return {
    ref: params.ref,
    asOfUnixSeconds: params.asOfUnixSeconds,
    windowStartUnixSeconds,
    thresholds,
    totalPrs,
    fixPrs,
    recentRegressionPrs,
    rawFixRate,
    recentRegressionRate,
    recentRegressionShareOfFixes,
    medianTotalLines,
    p90TotalLines,
    medianNonGeneratedLines,
    p90NonGeneratedLines,
    checks,
    passed: checks.every((check) => check.passed),
  };
}

export function formatStabilizationGateReport(
  report: StabilizationGateReport,
): string {
  const asOfIso = new Date(report.asOfUnixSeconds * 1000).toISOString();
  const lines = [
    `Stabilization gate (${report.ref} as of ${asOfIso}, ${report.thresholds.windowDays}d window, ${report.thresholds.regressionLookbackDays}d blame lookback): ${report.passed ? "PASS" : "HOLD"}`,
    `  PRs in window: ${report.totalPrs} | raw fixes: ${report.fixPrs} (${formatPercent(report.rawFixRate)}) | recent ${report.thresholds.regressionLookbackDays}d regressions: ${report.recentRegressionPrs} (${formatPercent(report.recentRegressionRate)})`,
    `  Diff size (non-generated / total): median ${formatLines(report.medianNonGeneratedLines)} / ${formatLines(report.medianTotalLines)}, p90 ${formatLines(report.p90NonGeneratedLines)} / ${formatLines(report.p90TotalLines)}`,
  ];
  for (const check of report.checks) {
    lines.push(
      `  [${check.passed ? "PASS" : "FAIL"}] ${check.name}: ${check.actual} (gate ${check.threshold})`,
    );
  }
  return lines.join("\n");
}

function parseStrictNumber(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return Number.NaN;
  return Number(raw);
}

function parsePositiveInt(flag: string, raw: string | undefined): number {
  const parsed = parseStrictNumber(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${flag} requires a positive integer`);
  }
  return parsed;
}

function parseUnitRate(flag: string, raw: string | undefined): number {
  const parsed = parseStrictNumber(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    throw new Error(`${flag} requires a number between 0 and 1`);
  }
  return parsed;
}

interface MutableCliOptions {
  ref: string;
  json: boolean;
  strict: boolean;
  windowDays: number;
  regressionLookbackDays: number;
  minPrs: number;
  maxRecentRegressionRate: number;
  maxMedianNonGeneratedLines: number;
  maxP90NonGeneratedLines: number;
}

const VALUE_FLAG_HANDLERS: Readonly<
  Record<
    string,
    (options: MutableCliOptions, value: string | undefined) => void
  >
> = {
  "--ref": (options, value) => {
    if (!value) throw new Error("--ref requires a git revision");
    options.ref = value;
  },
  "--window-days": (options, value) => {
    options.windowDays = parsePositiveInt("--window-days", value);
  },
  "--lookback-days": (options, value) => {
    options.regressionLookbackDays = parsePositiveInt("--lookback-days", value);
  },
  "--min-prs": (options, value) => {
    options.minPrs = parsePositiveInt("--min-prs", value);
  },
  "--max-regression-rate": (options, value) => {
    options.maxRecentRegressionRate = parseUnitRate(
      "--max-regression-rate",
      value,
    );
  },
  "--max-median-lines": (options, value) => {
    options.maxMedianNonGeneratedLines = parsePositiveInt(
      "--max-median-lines",
      value,
    );
  },
  "--max-p90-lines": (options, value) => {
    options.maxP90NonGeneratedLines = parsePositiveInt(
      "--max-p90-lines",
      value,
    );
  },
};

export function parseStabilizationGateArgs(
  argv: readonly string[],
): StabilizationGateCliOptions {
  const options: MutableCliOptions = {
    ref: "HEAD",
    json: false,
    strict: false,
    ...DEFAULT_STABILIZATION_GATE_THRESHOLDS,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "--json") {
      options.json = true;
      continue;
    }
    if (arg === "--strict") {
      options.strict = true;
      continue;
    }
    const handler = VALUE_FLAG_HANDLERS[arg];
    if (!handler) {
      throw new Error(`Unknown argument: ${arg}`);
    }
    handler(options, argv[index + 1]);
    index += 1;
  }

  return options;
}
