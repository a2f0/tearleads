/**
 * Closed-schema types for the pre-aggregated public agent-review summary
 * (`REVIEWS_SUMMARY_PATH`).
 */

export const REVIEWS_SUMMARY_SCHEMA_VERSION = 1 as const;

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

export interface ReviewTotals {
  readonly runs: number;
  readonly liveRuns: number;
  readonly backfillRuns: number;
  readonly reviewed: number;
  readonly blocking: number;
  readonly failed: number;
  readonly abandoned: number;
  readonly inProgress: number;
  readonly carried: number;
  readonly matchedPrs: number;
  readonly totalCostUsd: number | null;
}

export interface ReviewGroupSummary {
  readonly reviewer: ReviewerName;
  readonly model: string | null;
  readonly effort: ReviewEffort;
  readonly runs: number;
  readonly liveRuns: number;
  readonly backfillRuns: number;
  readonly reviewed: number;
  readonly blocking: number;
  readonly failed: number;
  readonly abandoned: number;
  readonly p50DurationMs: number | null;
  readonly p90DurationMs: number | null;
  readonly maxDurationMs: number | null;
  readonly durationCount: number;
  readonly totalCostUsd: number | null;
}

export interface ReviewDaySummary {
  readonly date: string;
  readonly runs: number;
  readonly liveRuns: number;
  readonly backfillRuns: number;
  readonly reviewed: number;
  readonly blocking: number;
  readonly failed: number;
  readonly abandoned: number;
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

export interface ReviewsSummary {
  readonly schemaVersion: typeof REVIEWS_SUMMARY_SCHEMA_VERSION;
  readonly generatedAt: string;
  readonly newestEventAt: string | null;
  readonly repositories: readonly string[];
  readonly agentToolVersionCoverage: AgentToolVersionCoverage;
  readonly totals: ReviewTotals;
  readonly groups: readonly ReviewGroupSummary[];
  readonly daily: readonly ReviewDaySummary[];
  readonly failuresByReason: Readonly<Record<string, number>>;
  readonly blockingByRound: readonly ReviewRoundBucket[];
  readonly recentPrs: readonly ReviewedPrSummary[];
}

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
export const TOTALS_KEYS: ReadonlySet<string> = new Set([
  "runs",
  "liveRuns",
  "backfillRuns",
  "reviewed",
  "blocking",
  "failed",
  "abandoned",
  "inProgress",
  "carried",
  "matchedPrs",
  "totalCostUsd",
]);
export const GROUP_KEYS: ReadonlySet<string> = new Set([
  "reviewer",
  "model",
  "effort",
  "runs",
  "liveRuns",
  "backfillRuns",
  "reviewed",
  "blocking",
  "failed",
  "abandoned",
  "p50DurationMs",
  "p90DurationMs",
  "maxDurationMs",
  "durationCount",
  "totalCostUsd",
]);
export const DAY_KEYS: ReadonlySet<string> = new Set([
  "date",
  "runs",
  "liveRuns",
  "backfillRuns",
  "reviewed",
  "blocking",
  "failed",
  "abandoned",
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
