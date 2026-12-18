/**
 * Closed-schema loader and validator for the pre-aggregated public agent-review
 * summary (`REVIEWS_SUMMARY_PATH`, built outside Git by `matrix`'s nightly
 * `reviews:report` job).
 */

import { readFile } from "node:fs/promises";
import {
  type AgentToolVersionCoverage,
  COVERAGE_KEYS,
  DAY_KEYS,
  GROUP_KEYS,
  PR_KEYS,
  type PrState,
  REVIEWS_SUMMARY_SCHEMA_VERSION,
  type ReviewDaySummary,
  type ReviewEffort,
  type ReviewedPrSummary,
  type ReviewerName,
  type ReviewGroupSummary,
  type ReviewRoundBucket,
  type ReviewsSummary,
  type ReviewTotals,
  type ReviewVerdict,
  ROOT_KEYS,
  ROUND_KEYS,
  TOTALS_KEYS,
} from "./reviewsTypes";

const REVIEWERS = new Set<string>(["agy", "claude", "codex", "opencode"]);
const EFFORTS = new Set<string>(["low", "medium", "high", "xhigh", "max"]);
const VERDICTS = new Set<string>([
  "CLEAN",
  "SUGGESTION",
  "MINOR",
  "MAJOR",
  "BLOCKER",
]);
const PR_STATES = new Set<string>(["OPEN", "MERGED", "CLOSED"]);
const KNOWN_FAILURE_REASONS = new Set<string>([
  "timeout",
  "quota",
  "auth",
  "service-error",
  "invalid-request",
  "context-limit",
  "output-limit",
  "reviewer-unavailable",
  "degenerate-output",
  "interrupted",
  "head-moved",
  "reviewer-exit",
  "internal",
]);
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const MAX_FUTURE_SKEW_HOURS = 5 / 60;

function expectExactObject(
  value: unknown,
  allowed: ReadonlySet<string>,
  label: string,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Reviews summary ${label} must be an object`);
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new Error(`Unexpected field '${label}.${key}' in reviews summary`);
    }
  }
  for (const key of allowed) {
    if (!Object.hasOwn(obj, key)) {
      throw new Error(`Missing field '${label}.${key}' in reviews summary`);
    }
  }
  return obj;
}

function expectNonNegInt(value: unknown, label: string): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    !Number.isFinite(value) ||
    value < 0
  ) {
    throw new Error(`Expected non-negative integer for ${label}`);
  }
  return value;
}

function expectNullableNonNegNumber(
  value: unknown,
  label: string,
): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`Expected non-negative number or null for ${label}`);
  }
  return value;
}

function expectIso(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    !ISO_UTC_PATTERN.test(value) ||
    !Number.isFinite(Date.parse(value))
  ) {
    throw new Error(`Expected UTC ISO-8601 timestamp for ${label}`);
  }
  return value;
}

function expectNullableIso(value: unknown, label: string): string | null {
  return value === null ? null : expectIso(value, label);
}

function expectCountMap(
  value: unknown,
  label: string,
  allowedKeys?: ReadonlySet<string>,
): Readonly<Record<string, number>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Expected object map for ${label}`);
  }
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (!k.trim()) throw new Error(`Empty key in ${label}`);
    if (allowedKeys && !allowedKeys.has(k)) {
      throw new Error(`Unexpected key '${k}' in ${label}`);
    }
    out[k] = expectNonNegInt(v, `${label}.${k}`);
  }
  return out;
}

function parseRunCounts(obj: Record<string, unknown>, label: string) {
  const {
    runs,
    liveRuns,
    backfillRuns,
    reviewed,
    blocking,
    failed,
    abandoned,
  } = obj;
  return {
    runs: expectNonNegInt(runs, `${label}.runs`),
    liveRuns: expectNonNegInt(liveRuns, `${label}.liveRuns`),
    backfillRuns: expectNonNegInt(backfillRuns, `${label}.backfillRuns`),
    reviewed: expectNonNegInt(reviewed, `${label}.reviewed`),
    blocking: expectNonNegInt(blocking, `${label}.blocking`),
    failed: expectNonNegInt(failed, `${label}.failed`),
    abandoned: expectNonNegInt(abandoned, `${label}.abandoned`),
  };
}

function parseGroup(raw: unknown, index: number): ReviewGroupSummary {
  const label = `groups[${index}]`;
  const obj = expectExactObject(raw, GROUP_KEYS, label);
  const {
    reviewer,
    model,
    effort,
    p50DurationMs,
    p90DurationMs,
    maxDurationMs,
    durationCount,
    totalCostUsd,
  } = obj;
  if (typeof reviewer !== "string" || !REVIEWERS.has(reviewer)) {
    throw new Error(`Invalid reviewer in ${label}`);
  }
  if (model !== null && typeof model !== "string") {
    throw new Error(`Invalid model in ${label}`);
  }
  if (typeof effort !== "string" || !EFFORTS.has(effort)) {
    throw new Error(`Invalid effort in ${label}`);
  }
  return {
    reviewer: reviewer as ReviewerName,
    model,
    effort: effort as ReviewEffort,
    ...parseRunCounts(obj, label),
    p50DurationMs: expectNullableNonNegNumber(
      p50DurationMs,
      `${label}.p50DurationMs`,
    ),
    p90DurationMs: expectNullableNonNegNumber(
      p90DurationMs,
      `${label}.p90DurationMs`,
    ),
    maxDurationMs: expectNullableNonNegNumber(
      maxDurationMs,
      `${label}.maxDurationMs`,
    ),
    durationCount: expectNonNegInt(durationCount, `${label}.durationCount`),
    totalCostUsd: expectNullableNonNegNumber(
      totalCostUsd,
      `${label}.totalCostUsd`,
    ),
  };
}

function parseDay(raw: unknown, index: number): ReviewDaySummary {
  const label = `daily[${index}]`;
  const obj = expectExactObject(raw, DAY_KEYS, label);
  const { date } = obj;
  if (typeof date !== "string" || !DATE_PATTERN.test(date)) {
    throw new Error(`Invalid YYYY-MM-DD date in ${label}`);
  }
  return { date, ...parseRunCounts(obj, label) };
}

function parseRound(raw: unknown, index: number): ReviewRoundBucket {
  const label = `blockingByRound[${index}]`;
  const {
    round: rawRound,
    prs,
    runs,
    reviewed,
    blockingRuns,
    blockingPrs,
  } = expectExactObject(raw, ROUND_KEYS, label);
  const round = expectNonNegInt(rawRound, `${label}.round`);
  if (round < 1) throw new Error(`Expected positive round in ${label}`);
  return {
    round,
    prs: expectNonNegInt(prs, `${label}.prs`),
    runs: expectNonNegInt(runs, `${label}.runs`),
    reviewed: expectNonNegInt(reviewed, `${label}.reviewed`),
    blockingRuns: expectNonNegInt(blockingRuns, `${label}.blockingRuns`),
    blockingPrs: expectNonNegInt(blockingPrs, `${label}.blockingPrs`),
  };
}

function parseRecentPr(raw: unknown, index: number): ReviewedPrSummary {
  const label = `recentPrs[${index}]`;
  const {
    repo,
    number: rawNumber,
    url,
    state,
    createdAt,
    mergedAt,
    rounds,
    runs,
    carried,
    finalVerdict,
    reviewers,
    hasBackfill,
    lastReviewedAt,
  } = expectExactObject(raw, PR_KEYS, label);
  if (typeof repo !== "string" || !REPO_PATTERN.test(repo)) {
    throw new Error(`Invalid repo slug in ${label}`);
  }
  const number = expectNonNegInt(rawNumber, `${label}.number`);
  if (number < 1) throw new Error(`Invalid PR number in ${label}`);
  if (url !== `https://github.com/${repo}/pull/${number}`) {
    throw new Error(`Invalid GitHub PR URL in ${label}`);
  }
  if (typeof state !== "string" || !PR_STATES.has(state)) {
    throw new Error(`Invalid PR state in ${label}`);
  }
  if (
    finalVerdict !== null &&
    (typeof finalVerdict !== "string" || !VERDICTS.has(finalVerdict))
  ) {
    throw new Error(`Invalid finalVerdict in ${label}`);
  }
  if (
    !Array.isArray(reviewers) ||
    !reviewers.every((item) => typeof item === "string" && REVIEWERS.has(item))
  ) {
    throw new Error(`Invalid reviewers list in ${label}`);
  }
  if (typeof hasBackfill !== "boolean") {
    throw new Error(`Expected boolean for ${label}.hasBackfill`);
  }
  return {
    repo,
    number,
    url,
    state: state as PrState,
    createdAt: expectIso(createdAt, `${label}.createdAt`),
    mergedAt: expectNullableIso(mergedAt, `${label}.mergedAt`),
    rounds: expectNonNegInt(rounds, `${label}.rounds`),
    runs: expectNonNegInt(runs, `${label}.runs`),
    carried: expectNonNegInt(carried, `${label}.carried`),
    finalVerdict: finalVerdict as ReviewVerdict | null,
    reviewers: reviewers as ReviewerName[],
    hasBackfill,
    lastReviewedAt: expectIso(lastReviewedAt, `${label}.lastReviewedAt`),
  };
}

function parseCoverage(raw: unknown): AgentToolVersionCoverage {
  const { liveRuns, liveWithVersion, versions } = expectExactObject(
    raw,
    COVERAGE_KEYS,
    "agentToolVersionCoverage",
  );
  return {
    liveRuns: expectNonNegInt(liveRuns, "agentToolVersionCoverage.liveRuns"),
    liveWithVersion: expectNonNegInt(
      liveWithVersion,
      "agentToolVersionCoverage.liveWithVersion",
    ),
    versions: expectCountMap(versions, "agentToolVersionCoverage.versions"),
  };
}

function parseTotals(raw: unknown): ReviewTotals {
  const obj = expectExactObject(raw, TOTALS_KEYS, "totals");
  const { inProgress, carried, matchedPrs, totalCostUsd } = obj;
  return {
    ...parseRunCounts(obj, "totals"),
    inProgress: expectNonNegInt(inProgress, "totals.inProgress"),
    carried: expectNonNegInt(carried, "totals.carried"),
    matchedPrs: expectNonNegInt(matchedPrs, "totals.matchedPrs"),
    totalCostUsd: expectNullableNonNegNumber(
      totalCostUsd,
      "totals.totalCostUsd",
    ),
  };
}

/** Validate parsed JSON against the closed public `ReviewsSummary` v1 schema. */
export function parseReviewsSummary(raw: unknown): ReviewsSummary {
  const {
    schemaVersion,
    generatedAt,
    newestEventAt,
    repositories,
    agentToolVersionCoverage,
    totals,
    groups,
    daily,
    failuresByReason,
    blockingByRound,
    recentPrs,
  } = expectExactObject(raw, ROOT_KEYS, "root");
  if (schemaVersion !== REVIEWS_SUMMARY_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported reviews summary schemaVersion '${String(schemaVersion)}'`,
    );
  }
  if (
    !Array.isArray(repositories) ||
    !repositories.every(
      (repo) => typeof repo === "string" && REPO_PATTERN.test(repo),
    )
  ) {
    throw new Error("Expected array of owner/name slugs in repositories");
  }
  if (!Array.isArray(groups)) throw new Error("Expected array for groups");
  if (!Array.isArray(daily)) throw new Error("Expected array for daily");
  if (!Array.isArray(blockingByRound)) {
    throw new Error("Expected array for blockingByRound");
  }
  if (!Array.isArray(recentPrs)) {
    throw new Error("Expected array for recentPrs");
  }

  return {
    schemaVersion: REVIEWS_SUMMARY_SCHEMA_VERSION,
    generatedAt: expectIso(generatedAt, "generatedAt"),
    newestEventAt: expectNullableIso(newestEventAt, "newestEventAt"),
    repositories: repositories as string[],
    agentToolVersionCoverage: parseCoverage(agentToolVersionCoverage),
    totals: parseTotals(totals),
    groups: groups.map((item, idx) => parseGroup(item, idx)),
    daily: daily.map((item, idx) => parseDay(item, idx)),
    failuresByReason: expectCountMap(
      failuresByReason,
      "failuresByReason",
      KNOWN_FAILURE_REASONS,
    ),
    blockingByRound: blockingByRound.map((item, idx) => parseRound(item, idx)),
    recentPrs: recentPrs.map((item, idx) => parseRecentPr(item, idx)),
  };
}

/** Reject a summary whose `generatedAt` is older than `maxAgeHours`. */
export function assertReviewsSummaryFresh(
  summary: ReviewsSummary,
  maxAgeHours: number,
  nowMs: number = Date.now(),
): void {
  if (!Number.isFinite(maxAgeHours) || maxAgeHours <= 0) {
    throw new Error(
      `REVIEWS_SUMMARY_MAX_AGE_HOURS must be positive (got ${maxAgeHours})`,
    );
  }
  const ageHours = (nowMs - Date.parse(summary.generatedAt)) / 3_600_000;
  if (ageHours < -MAX_FUTURE_SKEW_HOURS) {
    throw new Error(
      `Reviews summary generatedAt is in the future (${summary.generatedAt})`,
    );
  }
  if (ageHours > maxAgeHours) {
    throw new Error(
      `Reviews summary is stale (${ageHours.toFixed(1)}h old, generatedAt=${summary.generatedAt}, max ${maxAgeHours}h)`,
    );
  }
}

export async function loadReviewsSummary(
  filePath: string,
): Promise<ReviewsSummary> {
  const source = await readFile(filePath, "utf8");
  return parseReviewsSummary(JSON.parse(source) as unknown);
}

/**
 * Load `REVIEWS_SUMMARY_PATH` when set; return `undefined` when unset or empty
 * so CI builds remain independent of external review artifacts.
 */
export async function loadOptionalReviewsSummary(
  summaryPath: string | undefined,
  maxAgeHoursRaw?: string,
  nowMs?: number,
): Promise<ReviewsSummary | undefined> {
  const trimmed = summaryPath?.trim();
  if (!trimmed) return undefined;
  const summary = await loadReviewsSummary(trimmed);
  const maxTrimmed = maxAgeHoursRaw?.trim();
  if (maxTrimmed) {
    const parsedMax = Number(maxTrimmed);
    assertReviewsSummaryFresh(summary, parsedMax, nowMs);
  }
  return summary;
}
