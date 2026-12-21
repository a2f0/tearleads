/**
 * Validators for the sections schema version 2 of the public reviews summary
 * adds: token usage, the caller x reviewer matrix, diff-size buckets, retry
 * and turnaround statistics, the per-repository breakdown, and compact run
 * rows. Every repository string must be one of the summary's `repositories`.
 */

import {
  expectArray,
  expectEnum,
  expectExactObject,
  expectNonNegInt,
  expectNullableNonNegInt,
  expectNullableNonNegNumber,
  isRealCalendarDate,
  parseEffort,
  parseReviewer,
  parseRunCounts,
} from "./reviewsFields";
import {
  type CallerReviewerCell,
  DIFF_BUCKETS,
  DIFF_SIZE_KEYS,
  type DiffBucket,
  type DiffSizeBucket,
  MATRIX_KEYS,
  REPOSITORY_KEYS,
  RETRY_KEYS,
  type RepositoryBreakdown,
  type RetryStats,
  type ReviewCaller,
  type ReviewRunRow,
  type ReviewRunSource,
  type ReviewRunStatus,
  type ReviewsSummaryV2,
  TURNAROUND_KEYS,
  type TurnaroundStats,
  USAGE_KEYS,
  type UsageTotals,
} from "./reviewsTypes";

const CALLERS: readonly ReviewCaller[] = [
  "agy",
  "claude",
  "codex",
  "opencode",
  "hermes",
  "omp",
  "unknown",
];
const SOURCES: readonly ReviewRunSource[] = ["live", "backfill"];
const RUN_STATUSES: readonly ReviewRunStatus[] = [
  "reviewed",
  "blocking",
  "failed",
  "abandoned",
  "inProgress",
];
const RUN_ROW_LENGTH = 9;

export function parseUsage(raw: unknown, label: string): UsageTotals {
  const {
    runsWithUsage,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
  } = expectExactObject(raw, USAGE_KEYS, label);
  return {
    runsWithUsage: expectNonNegInt(runsWithUsage, `${label}.runsWithUsage`),
    inputTokens: expectNonNegInt(inputTokens, `${label}.inputTokens`),
    outputTokens: expectNonNegInt(outputTokens, `${label}.outputTokens`),
    cacheReadTokens: expectNonNegInt(
      cacheReadTokens,
      `${label}.cacheReadTokens`,
    ),
    cacheCreationTokens: expectNonNegInt(
      cacheCreationTokens,
      `${label}.cacheCreationTokens`,
    ),
  };
}

function parseMatrixCell(raw: unknown, index: number): CallerReviewerCell {
  const label = `callerReviewerMatrix[${index}]`;
  const {
    requestedBy,
    reviewer,
    runs,
    reviewed,
    blocking,
    failed,
    medianRounds,
  } = expectExactObject(raw, MATRIX_KEYS, label);
  return {
    requestedBy: expectEnum(requestedBy, CALLERS, "requestedBy", label),
    reviewer: parseReviewer(reviewer, label),
    runs: expectNonNegInt(runs, `${label}.runs`),
    reviewed: expectNonNegInt(reviewed, `${label}.reviewed`),
    blocking: expectNonNegInt(blocking, `${label}.blocking`),
    failed: expectNonNegInt(failed, `${label}.failed`),
    medianRounds: expectNullableNonNegNumber(
      medianRounds,
      `${label}.medianRounds`,
    ),
  };
}

function parseCallerReviewerMatrix(raw: unknown): CallerReviewerCell[] {
  const cells = expectArray(raw, "callerReviewerMatrix").map(parseMatrixCell);
  const seen = new Set<string>();
  for (const cell of cells) {
    const key = `${cell.requestedBy}/${cell.reviewer}`;
    if (seen.has(key)) {
      throw new Error(`Duplicate callerReviewerMatrix pair '${key}'`);
    }
    seen.add(key);
  }
  return cells;
}

function parseDiffBucket(raw: unknown, index: number): DiffSizeBucket {
  const label = `byDiffSize[${index}]`;
  const {
    bucket: rawBucket,
    runs,
    reviewed,
    blocking,
    failed,
    p50DurationMs,
    p90DurationMs,
    msPerKib: rawMsPerKib,
    usdPerKib: rawUsdPerKib,
  } = expectExactObject(raw, DIFF_SIZE_KEYS, label);
  const expected = DIFF_BUCKETS[index];
  if (rawBucket !== expected) {
    throw new Error(`Expected bucket '${String(expected)}' in ${label}`);
  }
  const bucket: DiffBucket = expectEnum(
    rawBucket,
    DIFF_BUCKETS,
    "bucket",
    label,
  );
  const msPerKib = expectNullableNonNegNumber(rawMsPerKib, `${label}.msPerKib`);
  const usdPerKib = expectNullableNonNegNumber(
    rawUsdPerKib,
    `${label}.usdPerKib`,
  );
  if (bucket === "unknown" && (msPerKib !== null || usdPerKib !== null)) {
    throw new Error(`Expected null per-KiB rates in ${label}`);
  }
  return {
    bucket,
    runs: expectNonNegInt(runs, `${label}.runs`),
    reviewed: expectNonNegInt(reviewed, `${label}.reviewed`),
    blocking: expectNonNegInt(blocking, `${label}.blocking`),
    failed: expectNonNegInt(failed, `${label}.failed`),
    p50DurationMs: expectNullableNonNegInt(
      p50DurationMs,
      `${label}.p50DurationMs`,
    ),
    p90DurationMs: expectNullableNonNegInt(
      p90DurationMs,
      `${label}.p90DurationMs`,
    ),
    msPerKib,
    usdPerKib,
  };
}

function parseByDiffSize(raw: unknown): DiffSizeBucket[] {
  const items = expectArray(raw, "byDiffSize");
  if (items.length !== DIFF_BUCKETS.length) {
    throw new Error(
      `Expected ${DIFF_BUCKETS.length} buckets (${DIFF_BUCKETS.join(", ")}) in byDiffSize`,
    );
  }
  return items.map(parseDiffBucket);
}

function parseRetryStats(raw: unknown): RetryStats {
  const label = "retryStats";
  const { runsWithAttempts, multiAttemptRuns, recoveredRuns, totalAttempts } =
    expectExactObject(raw, RETRY_KEYS, label);
  const stats = {
    runsWithAttempts: expectNonNegInt(
      runsWithAttempts,
      `${label}.runsWithAttempts`,
    ),
    multiAttemptRuns: expectNonNegInt(
      multiAttemptRuns,
      `${label}.multiAttemptRuns`,
    ),
    recoveredRuns: expectNonNegInt(recoveredRuns, `${label}.recoveredRuns`),
    totalAttempts: expectNonNegInt(totalAttempts, `${label}.totalAttempts`),
  };
  if (
    stats.recoveredRuns > stats.multiAttemptRuns ||
    stats.multiAttemptRuns > stats.runsWithAttempts ||
    stats.runsWithAttempts > stats.totalAttempts
  ) {
    throw new Error(
      `Expected recoveredRuns <= multiAttemptRuns <= runsWithAttempts <= totalAttempts in ${label}`,
    );
  }
  return stats;
}

function parseTurnaround(raw: unknown): TurnaroundStats {
  const label = "turnaround";
  const {
    prs,
    p50FirstReviewToCleanMs,
    p90FirstReviewToCleanMs,
    medianReviewShareOfLifetime,
  } = expectExactObject(raw, TURNAROUND_KEYS, label);
  const share = expectNullableNonNegNumber(
    medianReviewShareOfLifetime,
    `${label}.medianReviewShareOfLifetime`,
  );
  if (share !== null && share > 1) {
    throw new Error(`Expected share within [0, 1] in ${label}`);
  }
  return {
    prs: expectNonNegInt(prs, `${label}.prs`),
    p50FirstReviewToCleanMs: expectNullableNonNegInt(
      p50FirstReviewToCleanMs,
      `${label}.p50FirstReviewToCleanMs`,
    ),
    p90FirstReviewToCleanMs: expectNullableNonNegInt(
      p90FirstReviewToCleanMs,
      `${label}.p90FirstReviewToCleanMs`,
    ),
    medianReviewShareOfLifetime: share,
  };
}

function parseRepositoryRow(
  raw: unknown,
  index: number,
  allowedRepos: ReadonlySet<string>,
): RepositoryBreakdown {
  const label = `byRepository[${index}]`;
  const obj = expectExactObject(raw, REPOSITORY_KEYS, label);
  const { repo, prs, totalCostUsd } = obj;
  if (typeof repo !== "string" || !allowedRepos.has(repo)) {
    throw new Error(`Repo in ${label} is not listed in repositories`);
  }
  return {
    repo,
    ...parseRunCounts(obj, label),
    prs: expectNonNegInt(prs, `${label}.prs`),
    totalCostUsd: expectNullableNonNegNumber(
      totalCostUsd,
      `${label}.totalCostUsd`,
    ),
  };
}

function parseByRepository(
  raw: unknown,
  allowedRepos: ReadonlySet<string>,
): RepositoryBreakdown[] {
  const rows = expectArray(raw, "byRepository").map((item, idx) =>
    parseRepositoryRow(item, idx, allowedRepos),
  );
  const repos = new Set(rows.map((row) => row.repo));
  if (repos.size !== rows.length) {
    throw new Error("Duplicate repo in byRepository");
  }
  return rows;
}

function parseRunRow(
  raw: unknown,
  index: number,
  repoCount: number,
): ReviewRunRow {
  const label = `runRows[${index}]`;
  const row = expectArray(raw, label);
  if (row.length !== RUN_ROW_LENGTH) {
    throw new Error(`Expected ${RUN_ROW_LENGTH} elements in ${label}`);
  }
  const [date, repoIndex, reviewer, effort, source, status, duration] = row;
  const [, , , , , , , requestedBy, diffBucket] = row;
  if (!isRealCalendarDate(date)) {
    throw new Error(`Invalid YYYY-MM-DD date in ${label}`);
  }
  const repo = expectNonNegInt(repoIndex, `${label}.repoIndex`);
  if (repo >= repoCount) {
    throw new Error(`repoIndex out of range in ${label}`);
  }
  return [
    date,
    repo,
    parseReviewer(reviewer, label),
    parseEffort(effort, label),
    expectEnum(source, SOURCES, "source", label),
    expectEnum(status, RUN_STATUSES, "status", label),
    expectNullableNonNegInt(duration, `${label}.durationMs`),
    expectEnum(requestedBy, CALLERS, "requestedBy", label),
    expectEnum(diffBucket, DIFF_BUCKETS, "diffBucket", label),
  ];
}

export type ReviewsV2Sections = Pick<
  ReviewsSummaryV2,
  | "callerReviewerMatrix"
  | "byDiffSize"
  | "retryStats"
  | "turnaround"
  | "byRepository"
  | "runRows"
>;

/** Validate the root sections only schema version 2 carries. */
export function parseReviewsV2Sections(
  root: Record<string, unknown>,
  repositories: readonly string[],
): ReviewsV2Sections {
  const allowedRepos = new Set(repositories);
  if (allowedRepos.size !== repositories.length) {
    throw new Error("Duplicate repo in repositories");
  }
  const {
    callerReviewerMatrix,
    byDiffSize,
    retryStats,
    turnaround,
    byRepository,
    runRows,
  } = root;
  return {
    callerReviewerMatrix: parseCallerReviewerMatrix(callerReviewerMatrix),
    byDiffSize: parseByDiffSize(byDiffSize),
    retryStats: parseRetryStats(retryStats),
    turnaround: parseTurnaround(turnaround),
    byRepository: parseByRepository(byRepository, allowedRepos),
    runRows: expectArray(runRows, "runRows").map((item, idx) =>
      parseRunRow(item, idx, repositories.length),
    ),
  };
}
