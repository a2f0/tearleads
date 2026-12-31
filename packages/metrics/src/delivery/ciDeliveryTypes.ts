/**
 * Closed-schema types and exact key allowlists for the external CI timings
 * (`CI_TIMINGS_PATH`) and Delivery (`DELIVERY_SUMMARY_PATH`) summaries
 * generated outside Git by `matrix`.
 */

export const CI_TIMINGS_SCHEMA_VERSION = 1 as const;
export const DELIVERY_SCHEMA_VERSION = 1 as const;

export const DELIVERY_SIZE_BUCKETS = ["xs", "s", "m", "l", "xl"] as const;
export type DeliverySizeBucketName = (typeof DELIVERY_SIZE_BUCKETS)[number];

export const DELIVERY_COMMIT_TYPES = [
  "feat",
  "fix",
  "perf",
  "refactor",
  "test",
  "chore",
  "other",
] as const;
export type DeliveryCommitType = (typeof DELIVERY_COMMIT_TYPES)[number];

export interface CiTurboRates {
  readonly hit: number;
  readonly miss: number;
  readonly bypass: number;
  readonly hitRate: number | null;
}

export interface CiBucketStats {
  readonly runs: number;
  readonly success: number;
  readonly failure: number;
  readonly cancelled: number;
  readonly other: number;
  readonly reruns: number;
  readonly rerunRate: number | null;
  readonly flakyPasses: number;
  readonly timedRuns: number;
  readonly wallP50Ms: number | null;
  readonly wallP90Ms: number | null;
  readonly startLagP50Ms: number | null;
  readonly startLagP90Ms: number | null;
  readonly turbo: CiTurboRates | null;
}

export interface CiDayBucket extends CiBucketStats {
  readonly date: string;
}

export interface CiWeekBucket extends CiBucketStats {
  readonly week: string;
}

export interface CiLaneShare {
  readonly lane: string;
  readonly runs: number;
  readonly share: number;
}

export interface CiStreak {
  readonly job: string;
  readonly runs: number;
  readonly passes: number;
  readonly failures: number;
  readonly current: number;
  readonly longest: number;
  readonly lastConclusion: string | null;
  readonly lastRunDate: string | null;
}

export interface CiWorkflowSummary {
  readonly workflow: string;
  readonly gate: string | null;
  readonly firstRunDate: string | null;
  readonly lastRunDate: string | null;
  readonly totals: CiBucketStats;
  readonly lastToFinish: readonly CiLaneShare[];
  readonly lastToFinishRecent: readonly CiLaneShare[];
  readonly daily: readonly CiDayBucket[];
  readonly weekly: readonly CiWeekBucket[];
  readonly streaks: readonly CiStreak[];
}

export interface CiTimingsSummary {
  readonly schemaVersion: typeof CI_TIMINGS_SCHEMA_VERSION;
  readonly generatedAt: string;
  readonly repo: string;
  readonly recentDays: number;
  readonly workflows: readonly CiWorkflowSummary[];
}

export interface DeliverySizeBucketDef {
  readonly bucket: DeliverySizeBucketName;
  readonly minLines: number;
  readonly maxLines: number | null;
}

export type DeliverySizeCounts = Readonly<
  Record<DeliverySizeBucketName, number>
>;
export type DeliveryTypeCounts = Readonly<Record<DeliveryCommitType, number>>;

export interface DeliveryStats {
  readonly mergedPrs: number;
  readonly medianLeadTimeMs: number | null;
  readonly p90LeadTimeMs: number | null;
  readonly medianLinesChanged: number | null;
  readonly sizes: DeliverySizeCounts;
  readonly types: DeliveryTypeCounts;
}

export interface DeliveryDayBucket extends DeliveryStats {
  readonly date: string;
}

export interface DeliveryWeekBucket extends DeliveryStats {
  readonly week: string;
}

export interface DeliveryTrafficDay {
  readonly date: string;
  readonly views: number;
  readonly uniques: number;
}

export interface DeliveryTrafficWeek {
  readonly week: string;
  readonly days: number;
  readonly views: number;
  readonly uniques: number;
}

export interface DeliveryTraffic {
  readonly asOf: string;
  readonly firstDate: string | null;
  readonly lastDate: string | null;
  readonly daily: readonly DeliveryTrafficDay[];
  readonly weekly: readonly DeliveryTrafficWeek[];
}

export interface DeliverySummary {
  readonly schemaVersion: typeof DELIVERY_SCHEMA_VERSION;
  readonly generatedAt: string;
  readonly repo: string;
  readonly since: string | null;
  readonly firstMergedDate: string | null;
  readonly lastMergedDate: string | null;
  readonly sizeBuckets: readonly DeliverySizeBucketDef[];
  readonly totals: DeliveryStats;
  readonly daily: readonly DeliveryDayBucket[];
  readonly weekly: readonly DeliveryWeekBucket[];
  readonly traffic: DeliveryTraffic | null;
}

export const CI_ROOT_KEYS: ReadonlySet<string> = new Set([
  "schemaVersion",
  "generatedAt",
  "repo",
  "recentDays",
  "workflows",
]);

export const CI_WORKFLOW_KEYS: ReadonlySet<string> = new Set([
  "workflow",
  "gate",
  "firstRunDate",
  "lastRunDate",
  "totals",
  "lastToFinish",
  "lastToFinishRecent",
  "daily",
  "weekly",
  "streaks",
]);

const CI_BUCKET_KEY_LIST = [
  "runs",
  "success",
  "failure",
  "cancelled",
  "other",
  "reruns",
  "rerunRate",
  "flakyPasses",
  "timedRuns",
  "wallP50Ms",
  "wallP90Ms",
  "startLagP50Ms",
  "startLagP90Ms",
  "turbo",
] as const;

export const CI_BUCKET_KEYS: ReadonlySet<string> = new Set(CI_BUCKET_KEY_LIST);
export const CI_DAY_KEYS: ReadonlySet<string> = new Set([
  "date",
  ...CI_BUCKET_KEY_LIST,
]);
export const CI_WEEK_KEYS: ReadonlySet<string> = new Set([
  "week",
  ...CI_BUCKET_KEY_LIST,
]);

export const CI_TURBO_KEYS: ReadonlySet<string> = new Set([
  "hit",
  "miss",
  "bypass",
  "hitRate",
]);

export const CI_LANE_SHARE_KEYS: ReadonlySet<string> = new Set([
  "lane",
  "runs",
  "share",
]);

export const CI_STREAK_KEYS: ReadonlySet<string> = new Set([
  "job",
  "runs",
  "passes",
  "failures",
  "current",
  "longest",
  "lastConclusion",
  "lastRunDate",
]);

export const DELIVERY_ROOT_KEYS: ReadonlySet<string> = new Set([
  "schemaVersion",
  "generatedAt",
  "repo",
  "since",
  "firstMergedDate",
  "lastMergedDate",
  "sizeBuckets",
  "totals",
  "daily",
  "weekly",
  "traffic",
]);

export const DELIVERY_SIZE_BUCKET_DEF_KEYS: ReadonlySet<string> = new Set([
  "bucket",
  "minLines",
  "maxLines",
]);

const DELIVERY_STATS_KEY_LIST = [
  "mergedPrs",
  "medianLeadTimeMs",
  "p90LeadTimeMs",
  "medianLinesChanged",
  "sizes",
  "types",
] as const;

export const DELIVERY_STATS_KEYS: ReadonlySet<string> = new Set(
  DELIVERY_STATS_KEY_LIST,
);
export const DELIVERY_DAY_KEYS: ReadonlySet<string> = new Set([
  "date",
  ...DELIVERY_STATS_KEY_LIST,
]);
export const DELIVERY_WEEK_KEYS: ReadonlySet<string> = new Set([
  "week",
  ...DELIVERY_STATS_KEY_LIST,
]);

export const DELIVERY_SIZE_KEYS: ReadonlySet<string> = new Set(
  DELIVERY_SIZE_BUCKETS,
);
export const DELIVERY_TYPE_KEYS: ReadonlySet<string> = new Set(
  DELIVERY_COMMIT_TYPES,
);

export const DELIVERY_TRAFFIC_KEYS: ReadonlySet<string> = new Set([
  "asOf",
  "firstDate",
  "lastDate",
  "daily",
  "weekly",
]);

export const DELIVERY_TRAFFIC_DAY_KEYS: ReadonlySet<string> = new Set([
  "date",
  "views",
  "uniques",
]);

export const DELIVERY_TRAFFIC_WEEK_KEYS: ReadonlySet<string> = new Set([
  "week",
  "days",
  "views",
  "uniques",
]);
