/**
 * Closed-schema types for the pre-aggregated public agent-review summary
 * (`REVIEWS_SUMMARY_PATH`). Schema versions 1 and 2 each have their own exact
 * key sets; version 2 adds usage, stratified tables, and compact run rows.
 */

export type ReviewerName = "agy" | "claude" | "codex" | "opencode";
export type ReviewEffort = "low" | "medium" | "high" | "xhigh" | "max";
export type ReviewVerdict =
  | "CLEAN"
  | "SUGGESTION"
  | "MINOR"
  | "MAJOR"
  | "BLOCKER";
export type PrState = "OPEN" | "MERGED" | "CLOSED";

export interface AgentToolVersionCoverage {
  readonly liveRuns: number;
  readonly liveWithVersion: number;
  readonly versions: Readonly<Record<string, number>>;
}

export interface ReviewRunCounts {
  readonly runs: number;
  readonly liveRuns: number;
  readonly backfillRuns: number;
  readonly reviewed: number;
  readonly blocking: number;
  readonly failed: number;
  readonly abandoned: number;
}

export interface ReviewTotals extends ReviewRunCounts {
  readonly inProgress: number;
  readonly carried: number;
  readonly matchedPrs: number;
  readonly totalCostUsd: number | null;
}

export interface ReviewGroupSummary extends ReviewRunCounts {
  readonly reviewer: ReviewerName;
  readonly model: string | null;
  readonly effort: ReviewEffort;
  readonly p50DurationMs: number | null;
  readonly p90DurationMs: number | null;
  readonly maxDurationMs: number | null;
  readonly durationCount: number;
  readonly totalCostUsd: number | null;
}

export interface ReviewDaySummary extends ReviewRunCounts {
  readonly date: string;
}

export interface ReviewRoundBucket {
  readonly round: number;
  readonly prs: number;
  readonly runs: number;
  readonly reviewed: number;
  readonly blockingRuns: number;
  readonly blockingPrs: number;
}

export interface ReviewedPrSummary {
  readonly repo: string;
  readonly number: number;
  readonly url: string;
  readonly state: PrState;
  readonly createdAt: string;
  readonly mergedAt: string | null;
  readonly rounds: number;
  readonly runs: number;
  readonly carried: number;
  readonly finalVerdict: ReviewVerdict | null;
  readonly reviewers: readonly ReviewerName[];
  readonly hasBackfill: boolean;
  readonly lastReviewedAt: string;
}

/** Who asked for a review; `unknown` when the ledger has no `requestedBy`. */
export type ReviewCaller =
  | "agy"
  | "claude"
  | "codex"
  | "opencode"
  | "hermes"
  | "omp"
  | "unknown";
/** Diff size bucket: xs <= 5 KiB, s <= 25, m <= 100, l <= 300, xl > 300 KiB. */
export type DiffBucket = "xs" | "s" | "m" | "l" | "xl" | "unknown";
export type ReviewRunSource = "live" | "backfill";
/** Exclusive run status: `reviewed` here means a non-blocking verdict. */
export type ReviewRunStatus =
  | "reviewed"
  | "blocking"
  | "failed"
  | "abandoned"
  | "inProgress";

export interface UsageTotals {
  readonly runsWithUsage: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
}

export interface ReviewTotalsV2 extends ReviewTotals {
  readonly usage: UsageTotals;
}

export interface ReviewGroupSummaryV2 extends ReviewGroupSummary {
  readonly usage: UsageTotals;
}

/** Aggregate counts; `reviewed` includes blocking runs, as in v1 counts. */
export interface CallerReviewerCell {
  readonly requestedBy: ReviewCaller;
  readonly reviewer: ReviewerName;
  readonly runs: number;
  readonly reviewed: number;
  readonly blocking: number;
  readonly failed: number;
  readonly medianRounds: number | null;
}

/** Aggregate counts; `reviewed` includes blocking runs, as in v1 counts. */
export type DiffSizeBucket = { readonly bucket: DiffBucket } & {
  readonly [key in "runs" | "reviewed" | "blocking" | "failed"]: number;
} & {
  readonly [key in
    | "p50DurationMs"
    | "p90DurationMs"
    | "msPerKib"
    | "usdPerKib"]: number | null;
};

export interface RetryStats {
  readonly runsWithAttempts: number;
  readonly multiAttemptRuns: number;
  readonly recoveredRuns: number;
  readonly totalAttempts: number;
}

export interface TurnaroundStats {
  readonly prs: number;
  readonly p50FirstReviewToCleanMs: number | null;
  readonly p90FirstReviewToCleanMs: number | null;
  readonly medianReviewShareOfLifetime: number | null;
}

export interface RepositoryBreakdown extends ReviewRunCounts {
  readonly repo: string;
  readonly prs: number;
  readonly totalCostUsd: number | null;
}

/** One allowed run; `repoIndex` indexes the summary's `repositories`. */
export type ReviewRunRow = readonly [
  date: string,
  repoIndex: number,
  reviewer: ReviewerName,
  effort: ReviewEffort,
  source: ReviewRunSource,
  status: ReviewRunStatus,
  durationMs: number | null,
  requestedBy: ReviewCaller,
  diffBucket: DiffBucket,
];

interface ReviewsSummaryBase {
  readonly generatedAt: string;
  readonly newestEventAt: string | null;
  readonly repositories: readonly string[];
  readonly agentToolVersionCoverage: AgentToolVersionCoverage;
  readonly daily: readonly ReviewDaySummary[];
  readonly failuresByReason: Readonly<Record<string, number>>;
  readonly blockingByRound: readonly ReviewRoundBucket[];
  readonly recentPrs: readonly ReviewedPrSummary[];
}

export interface ReviewsSummaryV1 extends ReviewsSummaryBase {
  readonly schemaVersion: 1;
  readonly totals: ReviewTotals;
  readonly groups: readonly ReviewGroupSummary[];
}

export interface ReviewsSummaryV2 extends ReviewsSummaryBase {
  readonly schemaVersion: 2;
  readonly totals: ReviewTotalsV2;
  readonly groups: readonly ReviewGroupSummaryV2[];
  readonly callerReviewerMatrix: readonly CallerReviewerCell[];
  readonly byDiffSize: readonly DiffSizeBucket[];
  readonly retryStats: RetryStats;
  readonly turnaround: TurnaroundStats;
  readonly byRepository: readonly RepositoryBreakdown[];
  readonly runRows: readonly ReviewRunRow[];
}

export type ReviewsSummary = ReviewsSummaryV1 | ReviewsSummaryV2;

export const ROOT_KEYS: ReadonlySet<string> = new Set([
  "schemaVersion",
  "generatedAt",
  "newestEventAt",
  "repositories",
  "agentToolVersionCoverage",
  "totals",
  "groups",
  "daily",
  "failuresByReason",
  "blockingByRound",
  "recentPrs",
]);
export const COVERAGE_KEYS: ReadonlySet<string> = new Set([
  "liveRuns",
  "liveWithVersion",
  "versions",
]);
const RUN_COUNT_KEYS = [
  "runs",
  "liveRuns",
  "backfillRuns",
  "reviewed",
  "blocking",
  "failed",
  "abandoned",
] as const;
export const TOTALS_KEYS: ReadonlySet<string> = new Set([
  ...RUN_COUNT_KEYS,
  "inProgress",
  "carried",
  "matchedPrs",
  "totalCostUsd",
]);
export const GROUP_KEYS: ReadonlySet<string> = new Set([
  "reviewer",
  "model",
  "effort",
  ...RUN_COUNT_KEYS,
  "p50DurationMs",
  "p90DurationMs",
  "maxDurationMs",
  "durationCount",
  "totalCostUsd",
]);
export const DAY_KEYS: ReadonlySet<string> = new Set([
  "date",
  ...RUN_COUNT_KEYS,
]);
export const ROUND_KEYS: ReadonlySet<string> = new Set([
  "round",
  "prs",
  "runs",
  "reviewed",
  "blockingRuns",
  "blockingPrs",
]);
export const PR_KEYS: ReadonlySet<string> = new Set([
  "repo",
  "number",
  "url",
  "state",
  "createdAt",
  "mergedAt",
  "rounds",
  "runs",
  "carried",
  "finalVerdict",
  "reviewers",
  "hasBackfill",
  "lastReviewedAt",
]);

export const ROOT_KEYS_V2: ReadonlySet<string> = new Set([
  ...ROOT_KEYS,
  "callerReviewerMatrix",
  "byDiffSize",
  "retryStats",
  "turnaround",
  "byRepository",
  "runRows",
]);
export const TOTALS_KEYS_V2: ReadonlySet<string> = new Set([
  ...TOTALS_KEYS,
  "usage",
]);
export const GROUP_KEYS_V2: ReadonlySet<string> = new Set([
  ...GROUP_KEYS,
  "usage",
]);
export const USAGE_KEYS: ReadonlySet<string> = new Set([
  "runsWithUsage",
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheCreationTokens",
]);
export const MATRIX_KEYS: ReadonlySet<string> = new Set([
  "requestedBy",
  "reviewer",
  "runs",
  "reviewed",
  "blocking",
  "failed",
  "medianRounds",
]);
export const DIFF_SIZE_KEYS: ReadonlySet<string> = new Set([
  "bucket",
  "runs",
  "reviewed",
  "blocking",
  "failed",
  "p50DurationMs",
  "p90DurationMs",
  "msPerKib",
  "usdPerKib",
]);
export const RETRY_KEYS: ReadonlySet<string> = new Set([
  "runsWithAttempts",
  "multiAttemptRuns",
  "recoveredRuns",
  "totalAttempts",
]);
export const TURNAROUND_KEYS: ReadonlySet<string> = new Set([
  "prs",
  "p50FirstReviewToCleanMs",
  "p90FirstReviewToCleanMs",
  "medianReviewShareOfLifetime",
]);
export const REPOSITORY_KEYS: ReadonlySet<string> = new Set([
  "repo",
  ...RUN_COUNT_KEYS,
  "prs",
  "totalCostUsd",
]);
/** Every v2 diff bucket, in the order `byDiffSize` must list them. */
export const DIFF_BUCKETS: readonly DiffBucket[] = [
  "xs",
  "s",
  "m",
  "l",
  "xl",
  "unknown",
];
