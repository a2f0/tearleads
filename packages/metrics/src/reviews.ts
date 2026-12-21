/**
 * Closed-schema loader and validator for the pre-aggregated public agent-review
 * summary (`REVIEWS_SUMMARY_PATH`, built outside Git by `matrix`'s nightly
 * `reviews:report` job). Schema versions 1 and 2 are both accepted, each
 * against its own exact key set.
 */

import { readFile } from "node:fs/promises";
import {
  expectArray,
  expectCountMap,
  expectExactObject,
  expectIso,
  expectNonNegInt,
  expectNullableIso,
  expectNullableNonNegNumber,
  isRealCalendarDate,
  isRecord,
  parseEffort,
  parseReviewer,
  parseRunCounts,
  REPO_PATTERN,
} from "./reviewsFields";
import {
  type AgentToolVersionCoverage,
  COVERAGE_KEYS,
  DAY_KEYS,
  GROUP_KEYS,
  GROUP_KEYS_V2,
  PR_KEYS,
  type PrState,
  type ReviewDaySummary,
  type ReviewedPrSummary,
  type ReviewGroupSummary,
  type ReviewRoundBucket,
  type ReviewsSummary,
  type ReviewTotals,
  type ReviewVerdict,
  ROOT_KEYS,
  ROOT_KEYS_V2,
  ROUND_KEYS,
  TOTALS_KEYS,
  TOTALS_KEYS_V2,
} from "./reviewsTypes";
import { parseReviewsV2Sections, parseUsage } from "./reviewsV2";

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
const MAX_FUTURE_SKEW_HOURS = 5 / 60;

function parsePrState(value: unknown, label: string): PrState {
  if (value === "OPEN" || value === "MERGED" || value === "CLOSED") {
    return value;
  }
  throw new Error(`Invalid PR state in ${label}`);
}

function parseVerdict(value: unknown, label: string): ReviewVerdict {
  if (
    value === "CLEAN" ||
    value === "SUGGESTION" ||
    value === "MINOR" ||
    value === "MAJOR" ||
    value === "BLOCKER"
  ) {
    return value;
  }
  throw new Error(`Invalid finalVerdict in ${label}`);
}

function parseGroupObject(
  obj: Record<string, unknown>,
  label: string,
): ReviewGroupSummary {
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
  if (model !== null && typeof model !== "string") {
    throw new Error(`Invalid model in ${label}`);
  }
  return {
    reviewer: parseReviewer(reviewer, label),
    model,
    effort: parseEffort(effort, label),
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
  if (!isRealCalendarDate(date)) {
    throw new Error(`Invalid YYYY-MM-DD date in ${label}`);
  }
  return { date, ...parseRunCounts(obj, label) };
}

function parseDailySeries(raw: unknown): ReviewDaySummary[] {
  const parsed = expectArray(raw, "daily").map((item, idx) =>
    parseDay(item, idx),
  );
  for (let i = 1; i < parsed.length; i += 1) {
    const prev = parsed[i - 1]?.date ?? "";
    const curr = parsed[i]?.date ?? "";
    if (curr <= prev) {
      throw new Error(
        `daily dates must be strictly ascending and unique (${prev} -> ${curr})`,
      );
    }
  }
  return parsed;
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

function parseRecentPr(
  raw: unknown,
  index: number,
  allowedRepos: ReadonlySet<string>,
): ReviewedPrSummary {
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
  if (!allowedRepos.has(repo)) {
    throw new Error(`Repo '${repo}' in ${label} is not listed in repositories`);
  }
  const number = expectNonNegInt(rawNumber, `${label}.number`);
  if (number < 1) throw new Error(`Invalid PR number in ${label}`);
  if (url !== `https://github.com/${repo}/pull/${number}`) {
    throw new Error(`Invalid GitHub PR URL in ${label}`);
  }
  if (!Array.isArray(reviewers)) {
    throw new Error(`Invalid reviewers list in ${label}`);
  }
  const parsedReviewers = reviewers.map((item) => parseReviewer(item, label));
  if (typeof hasBackfill !== "boolean") {
    throw new Error(`Expected boolean for ${label}.hasBackfill`);
  }
  return {
    repo,
    number,
    url,
    state: parsePrState(state, label),
    createdAt: expectIso(createdAt, `${label}.createdAt`),
    mergedAt: expectNullableIso(mergedAt, `${label}.mergedAt`),
    rounds: expectNonNegInt(rounds, `${label}.rounds`),
    runs: expectNonNegInt(runs, `${label}.runs`),
    carried: expectNonNegInt(carried, `${label}.carried`),
    finalVerdict:
      finalVerdict === null ? null : parseVerdict(finalVerdict, label),
    reviewers: parsedReviewers,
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

function parseTotalsObject(obj: Record<string, unknown>): ReviewTotals {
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

function parseRepositories(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    throw new Error("Expected array of owner/name slugs in repositories");
  }
  const parsedRepos: string[] = [];
  for (const repo of raw) {
    if (typeof repo !== "string" || !REPO_PATTERN.test(repo)) {
      throw new Error("Expected array of owner/name slugs in repositories");
    }
    parsedRepos.push(repo);
  }
  return parsedRepos;
}

/** The root fields every schema version shares, with v1 meanings. */
function parseSharedRoot(root: Record<string, unknown>) {
  const {
    generatedAt,
    newestEventAt,
    repositories,
    agentToolVersionCoverage,
    daily,
    failuresByReason,
    blockingByRound,
    recentPrs,
  } = root;
  const parsedRepos = parseRepositories(repositories);
  const allowedRepos = new Set(parsedRepos);
  const rounds = expectArray(blockingByRound, "blockingByRound");
  const prs = expectArray(recentPrs, "recentPrs");
  return {
    generatedAt: expectIso(generatedAt, "generatedAt"),
    newestEventAt: expectNullableIso(newestEventAt, "newestEventAt"),
    repositories: parsedRepos,
    agentToolVersionCoverage: parseCoverage(agentToolVersionCoverage),
    daily: parseDailySeries(daily),
    failuresByReason: expectCountMap(
      failuresByReason,
      "failuresByReason",
      KNOWN_FAILURE_REASONS,
    ),
    blockingByRound: rounds.map((item, idx) => parseRound(item, idx)),
    recentPrs: prs.map((item, idx) => parseRecentPr(item, idx, allowedRepos)),
  };
}

function parseV1(root: Record<string, unknown>): ReviewsSummary {
  const { totals, groups } = expectExactObject(root, ROOT_KEYS, "root");
  const shared = parseSharedRoot(root);
  return {
    schemaVersion: 1,
    generatedAt: shared.generatedAt,
    newestEventAt: shared.newestEventAt,
    repositories: shared.repositories,
    agentToolVersionCoverage: shared.agentToolVersionCoverage,
    totals: parseTotalsObject(expectExactObject(totals, TOTALS_KEYS, "totals")),
    groups: expectArray(groups, "groups").map((item, idx) =>
      parseGroupObject(
        expectExactObject(item, GROUP_KEYS, `groups[${idx}]`),
        `groups[${idx}]`,
      ),
    ),
    daily: shared.daily,
    failuresByReason: shared.failuresByReason,
    blockingByRound: shared.blockingByRound,
    recentPrs: shared.recentPrs,
  };
}

function parseV2(root: Record<string, unknown>): ReviewsSummary {
  const { totals, groups } = expectExactObject(root, ROOT_KEYS_V2, "root");
  const shared = parseSharedRoot(root);
  const totalsObj = expectExactObject(totals, TOTALS_KEYS_V2, "totals");
  const { usage: totalsUsage } = totalsObj;
  const sections = parseReviewsV2Sections(root, shared.repositories);
  const parsedTotals = parseTotalsObject(totalsObj);
  if (sections.runRows.length !== parsedTotals.runs) {
    throw new Error(
      `runRows has ${sections.runRows.length} rows but totals.runs is ${parsedTotals.runs}`,
    );
  }
  return {
    schemaVersion: 2,
    generatedAt: shared.generatedAt,
    newestEventAt: shared.newestEventAt,
    repositories: shared.repositories,
    agentToolVersionCoverage: shared.agentToolVersionCoverage,
    totals: {
      ...parsedTotals,
      usage: parseUsage(totalsUsage, "totals.usage"),
    },
    groups: expectArray(groups, "groups").map((item, idx) => {
      const label = `groups[${idx}]`;
      const obj = expectExactObject(item, GROUP_KEYS_V2, label);
      const { usage } = obj;
      return {
        ...parseGroupObject(obj, label),
        usage: parseUsage(usage, `${label}.usage`),
      };
    }),
    daily: shared.daily,
    failuresByReason: shared.failuresByReason,
    blockingByRound: shared.blockingByRound,
    recentPrs: shared.recentPrs,
    ...sections,
  };
}

/**
 * Validate parsed JSON against the closed public `ReviewsSummary` schema:
 * version 1 and version 2 each accept exactly their own key sets.
 */
export function parseReviewsSummary(raw: unknown): ReviewsSummary {
  if (!isRecord(raw)) {
    throw new Error("Reviews summary root must be an object");
  }
  const { schemaVersion } = raw;
  if (schemaVersion === 1) return parseV1(raw);
  if (schemaVersion === 2) return parseV2(raw);
  throw new Error(
    `Unsupported reviews summary schemaVersion '${String(schemaVersion)}'`,
  );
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
  const parsed: unknown = JSON.parse(source);
  return parseReviewsSummary(parsed);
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
