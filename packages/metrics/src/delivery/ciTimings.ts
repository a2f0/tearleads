/**
 * Closed-schema loader and validator for the external CI timings summary
 * (`CI_TIMINGS_PATH`, generated outside Git by `matrix`).
 */

import {
  createExternalJsonLoader,
  expectArray,
  expectExactObject,
  expectIso,
  expectNonNegInt,
  expectNullableCalendarDate,
  expectNullableNonNegInt,
  expectNullableUnitRate,
  expectUnitRate,
  parseAscendingSeries,
  REPO_PATTERN,
} from "../reviews/reviewsFields";
import {
  CI_BUCKET_KEYS,
  CI_DAY_KEYS,
  CI_LANE_SHARE_KEYS,
  CI_ROOT_KEYS,
  CI_STREAK_KEYS,
  CI_TIMINGS_SCHEMA_VERSION,
  CI_TURBO_KEYS,
  CI_WEEK_KEYS,
  CI_WORKFLOW_KEYS,
  type CiBucketStats,
  type CiLaneShare,
  type CiStreak,
  type CiTimingsSummary,
  type CiTurboRates,
  type CiWorkflowSummary,
} from "./ciDeliveryTypes";

const ALLOWED_CI_DELIVERY_REPOS: ReadonlySet<string> = new Set([
  "a2f0/tearleads",
]);
const WORKFLOW_PATTERN = /^[A-Za-z0-9_.-]{1,100}\.ya?ml$/;
/**
 * Safe public lane or job label: printable, bounded, no markup, and nothing
 * shaped like a branch ref (`feat/x`) or commit SHA.
 */
const SAFE_LABEL_PATTERN =
  /^(?!.*\S\/\S)(?!.*[0-9a-f]{12})[\p{L}\p{N} _.,:;()[\]/&+#'-]{1,120}$/iu;
const CONCLUSION_PATTERN = /^[a-z_]{1,40}$/;
const SUBJECT = "ci-timings summary";

export function expectAllowedCiDeliveryRepo(
  value: unknown,
  label: string,
): string {
  if (typeof value !== "string" || !REPO_PATTERN.test(value)) {
    throw new Error(`Invalid repo slug in ${label}`);
  }
  if (!ALLOWED_CI_DELIVERY_REPOS.has(value)) {
    throw new Error(
      `Repo '${value}' in ${label} is not an allowed public repo`,
    );
  }
  return value;
}

export function assertCiDeliveryDateRange(
  first: string | null,
  last: string | null,
  label: string,
): void {
  if (first !== null && last !== null && first > last) {
    throw new Error(`Date range inverted in ${label} (${first} > ${last})`);
  }
}

function expectPattern(
  value: unknown,
  pattern: RegExp,
  label: string,
  description: string,
): string {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new Error(`Invalid ${description} in ${label}`);
  }
  return value;
}

function parseCiTurbo(raw: unknown, label: string): CiTurboRates | null {
  if (raw === null) return null;
  const { hit, miss, bypass, hitRate } = expectExactObject(
    raw,
    CI_TURBO_KEYS,
    label,
    SUBJECT,
  );
  return {
    hit: expectNonNegInt(hit, `${label}.hit`),
    miss: expectNonNegInt(miss, `${label}.miss`),
    bypass: expectNonNegInt(bypass, `${label}.bypass`),
    hitRate: expectNullableUnitRate(hitRate, `${label}.hitRate`),
  };
}

function parseCiBucketFields(
  obj: Record<string, unknown>,
  label: string,
): CiBucketStats {
  const { rerunRate, turbo } = obj;
  const intField = (key: string) =>
    expectNonNegInt(obj[key], `${label}.${key}`);
  const optInt = (key: string) =>
    expectNullableNonNegInt(obj[key], `${label}.${key}`);
  return {
    runs: intField("runs"),
    success: intField("success"),
    failure: intField("failure"),
    cancelled: intField("cancelled"),
    other: intField("other"),
    reruns: intField("reruns"),
    rerunRate: expectNullableUnitRate(rerunRate, `${label}.rerunRate`),
    flakyPasses: intField("flakyPasses"),
    timedRuns: intField("timedRuns"),
    wallP50Ms: optInt("wallP50Ms"),
    wallP90Ms: optInt("wallP90Ms"),
    startLagP50Ms: optInt("startLagP50Ms"),
    startLagP90Ms: optInt("startLagP90Ms"),
    turbo: parseCiTurbo(turbo, `${label}.turbo`),
  };
}

function parseCiLaneShare(raw: unknown, label: string): CiLaneShare {
  const { lane, runs, share } = expectExactObject(
    raw,
    CI_LANE_SHARE_KEYS,
    label,
    SUBJECT,
  );
  return {
    lane: expectPattern(lane, SAFE_LABEL_PATTERN, `${label}.lane`, "lane name"),
    runs: expectNonNegInt(runs, `${label}.runs`),
    share: expectUnitRate(share, `${label}.share`),
  };
}

function parseCiStreak(raw: unknown, label: string): CiStreak {
  const {
    job,
    runs,
    passes,
    failures,
    current,
    longest,
    lastConclusion,
    lastRunDate,
  } = expectExactObject(raw, CI_STREAK_KEYS, label, SUBJECT);
  return {
    job: expectPattern(job, SAFE_LABEL_PATTERN, `${label}.job`, "job name"),
    runs: expectNonNegInt(runs, `${label}.runs`),
    passes: expectNonNegInt(passes, `${label}.passes`),
    failures: expectNonNegInt(failures, `${label}.failures`),
    current: expectNonNegInt(current, `${label}.current`),
    longest: expectNonNegInt(longest, `${label}.longest`),
    lastConclusion:
      lastConclusion === null
        ? null
        : expectPattern(
            lastConclusion,
            CONCLUSION_PATTERN,
            `${label}.lastConclusion`,
            "conclusion",
          ),
    lastRunDate: expectNullableCalendarDate(
      lastRunDate,
      `${label}.lastRunDate`,
    ),
  };
}

function parseCiWorkflow(raw: unknown, index: number): CiWorkflowSummary {
  const label = `workflows[${index}]`;
  const {
    workflow,
    gate,
    firstRunDate: rawFirstRunDate,
    lastRunDate: rawLastRunDate,
    totals,
    lastToFinish,
    lastToFinishRecent,
    daily,
    weekly,
    streaks,
  } = expectExactObject(raw, CI_WORKFLOW_KEYS, label, SUBJECT);
  const firstRunDate = expectNullableCalendarDate(
    rawFirstRunDate,
    `${label}.firstRunDate`,
  );
  const lastRunDate = expectNullableCalendarDate(
    rawLastRunDate,
    `${label}.lastRunDate`,
  );
  assertCiDeliveryDateRange(firstRunDate, lastRunDate, label);

  return {
    workflow: expectPattern(
      workflow,
      WORKFLOW_PATTERN,
      `${label}.workflow`,
      "workflow filename",
    ),
    gate:
      gate === null
        ? null
        : expectPattern(gate, SAFE_LABEL_PATTERN, `${label}.gate`, "gate name"),
    firstRunDate,
    lastRunDate,
    totals: parseCiBucketFields(
      expectExactObject(totals, CI_BUCKET_KEYS, `${label}.totals`, SUBJECT),
      `${label}.totals`,
    ),
    lastToFinish: expectArray(lastToFinish, `${label}.lastToFinish`).map(
      (item, i) => parseCiLaneShare(item, `${label}.lastToFinish[${i}]`),
    ),
    lastToFinishRecent: expectArray(
      lastToFinishRecent,
      `${label}.lastToFinishRecent`,
    ).map((item, i) =>
      parseCiLaneShare(item, `${label}.lastToFinishRecent[${i}]`),
    ),
    daily: parseAscendingSeries(
      daily,
      "date",
      CI_DAY_KEYS,
      `${label}.daily`,
      SUBJECT,
      (date, itemObj, itemLabel) => ({
        date,
        ...parseCiBucketFields(itemObj, itemLabel),
      }),
    ),
    weekly: parseAscendingSeries(
      weekly,
      "week",
      CI_WEEK_KEYS,
      `${label}.weekly`,
      SUBJECT,
      (week, itemObj, itemLabel) => ({
        week,
        ...parseCiBucketFields(itemObj, itemLabel),
      }),
    ),
    streaks: expectArray(streaks, `${label}.streaks`).map((item, i) =>
      parseCiStreak(item, `${label}.streaks[${i}]`),
    ),
  };
}

/** Validate parsed JSON against the closed `CiTimingsSummary` schema v1. */
export function parseCiTimingsSummary(raw: unknown): CiTimingsSummary {
  const {
    schemaVersion,
    generatedAt,
    repo,
    recentDays: rawRecentDays,
    workflows: rawWorkflows,
  } = expectExactObject(raw, CI_ROOT_KEYS, "root", SUBJECT);
  if (schemaVersion !== CI_TIMINGS_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported ci-timings schemaVersion '${String(schemaVersion)}'`,
    );
  }
  const recentDays = expectNonNegInt(rawRecentDays, "recentDays");
  if (recentDays < 1) {
    throw new Error("Expected positive integer for recentDays");
  }
  const workflows = expectArray(rawWorkflows, "workflows").map(parseCiWorkflow);
  const seen = new Set<string>();
  for (const wf of workflows) {
    if (seen.has(wf.workflow)) {
      throw new Error(`Duplicate workflow '${wf.workflow}' in workflows`);
    }
    seen.add(wf.workflow);
  }
  return {
    schemaVersion: CI_TIMINGS_SCHEMA_VERSION,
    generatedAt: expectIso(generatedAt, "generatedAt"),
    repo: expectAllowedCiDeliveryRepo(repo, "repo"),
    recentDays,
    workflows,
  };
}

const ciTimingsLoader = createExternalJsonLoader(parseCiTimingsSummary, {
  label: "CI timings summary",
  envName: "CI_TIMINGS_MAX_AGE_HOURS",
});

export const assertCiTimingsFresh = ciTimingsLoader.assertFresh;
export const loadCiTimingsSummary = ciTimingsLoader.load;
export const loadOptionalCiTimingsSummary = ciTimingsLoader.loadOptional;
