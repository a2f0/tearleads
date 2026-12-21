/**
 * Closed-schema loader and validator for the external Delivery summary
 * (`DELIVERY_SUMMARY_PATH`) and placeholder preflight check for
 * `NIGHTLY_PROBES_PATH`, plus named re-exports of the CI timings loaders.
 */

import { readFile } from "node:fs/promises";
import {
  DELIVERY_DAY_KEYS,
  DELIVERY_ROOT_KEYS,
  DELIVERY_SCHEMA_VERSION,
  DELIVERY_SIZE_BUCKET_DEF_KEYS,
  DELIVERY_SIZE_BUCKETS,
  DELIVERY_SIZE_KEYS,
  DELIVERY_STATS_KEYS,
  DELIVERY_TRAFFIC_DAY_KEYS,
  DELIVERY_TRAFFIC_KEYS,
  DELIVERY_TRAFFIC_WEEK_KEYS,
  DELIVERY_TYPE_KEYS,
  DELIVERY_WEEK_KEYS,
  type DeliverySizeBucketDef,
  type DeliveryStats,
  type DeliverySummary,
  type DeliveryTraffic,
} from "./ciDeliveryTypes";
import {
  assertCiDeliveryDateRange,
  assertCiTimingsFresh,
  expectAllowedCiDeliveryRepo,
  loadCiTimingsSummary,
  loadOptionalCiTimingsSummary,
  parseCiTimingsSummary,
} from "./ciTimings";
import {
  assertGeneratedAtFresh,
  createExternalJsonLoader,
  expectArray,
  expectExactObject,
  expectIso,
  expectNonNegInt,
  expectNullableCalendarDate,
  expectNullableNonNegInt,
  isRecord,
  parseAscendingSeries,
} from "./reviewsFields";

const SUBJECT = "delivery summary";

function parseDeliverySizeBuckets(raw: unknown): DeliverySizeBucketDef[] {
  const items = expectArray(raw, "sizeBuckets");
  if (items.length !== DELIVERY_SIZE_BUCKETS.length) {
    throw new Error(
      `Expected ${DELIVERY_SIZE_BUCKETS.length} size buckets (${DELIVERY_SIZE_BUCKETS.join(", ")})`,
    );
  }
  return items.map((item, index) => {
    const label = `sizeBuckets[${index}]`;
    const {
      bucket,
      minLines: rawMinLines,
      maxLines: rawMaxLines,
    } = expectExactObject(item, DELIVERY_SIZE_BUCKET_DEF_KEYS, label, SUBJECT);
    const expected = DELIVERY_SIZE_BUCKETS[index];
    if (expected === undefined || bucket !== expected) {
      throw new Error(`Expected bucket '${String(expected)}' in ${label}`);
    }
    const minLines = expectNonNegInt(rawMinLines, `${label}.minLines`);
    const maxLines = expectNullableNonNegInt(rawMaxLines, `${label}.maxLines`);
    if (maxLines !== null && maxLines < minLines) {
      throw new Error(`maxLines < minLines in ${label}`);
    }
    return { bucket: expected, minLines, maxLines };
  });
}

function parseDeliveryStatsFields(
  obj: Record<string, unknown>,
  label: string,
): DeliveryStats {
  const { mergedPrs, sizes, types } = obj;
  const sizeObj = expectExactObject(
    sizes,
    DELIVERY_SIZE_KEYS,
    `${label}.sizes`,
    SUBJECT,
  );
  const typeObj = expectExactObject(
    types,
    DELIVERY_TYPE_KEYS,
    `${label}.types`,
    SUBJECT,
  );
  const optInt = (key: string) =>
    expectNullableNonNegInt(obj[key], `${label}.${key}`);
  const count = (map: Record<string, unknown>, key: string, sub: string) =>
    expectNonNegInt(map[key], `${label}.${sub}.${key}`);
  return {
    mergedPrs: expectNonNegInt(mergedPrs, `${label}.mergedPrs`),
    medianLeadTimeMs: optInt("medianLeadTimeMs"),
    p90LeadTimeMs: optInt("p90LeadTimeMs"),
    medianLinesChanged: optInt("medianLinesChanged"),
    sizes: {
      xs: count(sizeObj, "xs", "sizes"),
      s: count(sizeObj, "s", "sizes"),
      m: count(sizeObj, "m", "sizes"),
      l: count(sizeObj, "l", "sizes"),
      xl: count(sizeObj, "xl", "sizes"),
    },
    types: {
      feat: count(typeObj, "feat", "types"),
      fix: count(typeObj, "fix", "types"),
      perf: count(typeObj, "perf", "types"),
      refactor: count(typeObj, "refactor", "types"),
      test: count(typeObj, "test", "types"),
      chore: count(typeObj, "chore", "types"),
      other: count(typeObj, "other", "types"),
    },
  };
}

function parseTrafficCounts(obj: Record<string, unknown>, label: string) {
  const { views, uniques } = obj;
  return {
    views: expectNonNegInt(views, `${label}.views`),
    uniques: expectNonNegInt(uniques, `${label}.uniques`),
  };
}

function parseDeliveryTraffic(raw: unknown): DeliveryTraffic | null {
  if (raw === null) return null;
  const {
    asOf,
    firstDate: rawFirstDate,
    lastDate: rawLastDate,
    daily,
    weekly,
  } = expectExactObject(raw, DELIVERY_TRAFFIC_KEYS, "traffic", SUBJECT);
  const firstDate = expectNullableCalendarDate(
    rawFirstDate,
    "traffic.firstDate",
  );
  const lastDate = expectNullableCalendarDate(rawLastDate, "traffic.lastDate");
  assertCiDeliveryDateRange(firstDate, lastDate, "traffic");
  return {
    asOf: expectIso(asOf, "traffic.asOf"),
    firstDate,
    lastDate,
    daily: parseAscendingSeries(
      daily,
      "date",
      DELIVERY_TRAFFIC_DAY_KEYS,
      "traffic.daily",
      SUBJECT,
      (date, itemObj, itemLabel) => ({
        date,
        ...parseTrafficCounts(itemObj, itemLabel),
      }),
    ),
    weekly: parseAscendingSeries(
      weekly,
      "week",
      DELIVERY_TRAFFIC_WEEK_KEYS,
      "traffic.weekly",
      SUBJECT,
      (week, weekObj, itemLabel) => {
        const { days } = weekObj;
        return {
          week,
          days: expectNonNegInt(days, `${itemLabel}.days`),
          ...parseTrafficCounts(weekObj, itemLabel),
        };
      },
    ),
  };
}

/** Validate parsed JSON against the closed `DeliverySummary` schema v1. */
export function parseDeliverySummary(raw: unknown): DeliverySummary {
  const {
    schemaVersion,
    generatedAt,
    repo,
    since,
    firstMergedDate: rawFirstMergedDate,
    lastMergedDate: rawLastMergedDate,
    sizeBuckets,
    totals,
    daily,
    weekly,
    traffic,
  } = expectExactObject(raw, DELIVERY_ROOT_KEYS, "root", SUBJECT);
  if (schemaVersion !== DELIVERY_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported delivery schemaVersion '${String(schemaVersion)}'`,
    );
  }
  const firstMergedDate = expectNullableCalendarDate(
    rawFirstMergedDate,
    "firstMergedDate",
  );
  const lastMergedDate = expectNullableCalendarDate(
    rawLastMergedDate,
    "lastMergedDate",
  );
  assertCiDeliveryDateRange(firstMergedDate, lastMergedDate, "root");
  return {
    schemaVersion: DELIVERY_SCHEMA_VERSION,
    generatedAt: expectIso(generatedAt, "generatedAt"),
    repo: expectAllowedCiDeliveryRepo(repo, "repo"),
    since: expectNullableCalendarDate(since, "since"),
    firstMergedDate,
    lastMergedDate,
    sizeBuckets: parseDeliverySizeBuckets(sizeBuckets),
    totals: parseDeliveryStatsFields(
      expectExactObject(totals, DELIVERY_STATS_KEYS, "totals", SUBJECT),
      "totals",
    ),
    daily: parseAscendingSeries(
      daily,
      "date",
      DELIVERY_DAY_KEYS,
      "daily",
      SUBJECT,
      (date, itemObj, itemLabel) => ({
        date,
        ...parseDeliveryStatsFields(itemObj, itemLabel),
      }),
    ),
    weekly: parseAscendingSeries(
      weekly,
      "week",
      DELIVERY_WEEK_KEYS,
      "weekly",
      SUBJECT,
      (week, itemObj, itemLabel) => ({
        week,
        ...parseDeliveryStatsFields(itemObj, itemLabel),
      }),
    ),
    traffic: parseDeliveryTraffic(traffic),
  };
}

const deliveryLoader = createExternalJsonLoader(parseDeliverySummary, {
  label: "Delivery summary",
  envName: "DELIVERY_SUMMARY_MAX_AGE_HOURS",
});

export const assertDeliverySummaryFresh = deliveryLoader.assertFresh;
export const loadDeliverySummary = deliveryLoader.load;
export const loadOptionalDeliverySummary = deliveryLoader.loadOptional;

/**
 * Placeholder preflight validator for `NIGHTLY_PROBES_PATH` until Wave 3.2
 * ships its closed schema: verifies valid JSON object and checks `generatedAt`
 * ISO format and freshness when present.
 */
export async function loadOptionalNightlyProbesPlaceholder(
  filePath: string | undefined,
  maxAgeHoursRaw?: string,
  nowMs?: number,
): Promise<Record<string, unknown> | undefined> {
  const trimmed = filePath?.trim();
  if (!trimmed) return undefined;
  const parsed: unknown = JSON.parse(await readFile(trimmed, "utf8"));
  if (!isRecord(parsed)) {
    throw new Error("Nightly probes summary root must be an object");
  }
  if (Object.hasOwn(parsed, "generatedAt")) {
    const { generatedAt: rawGeneratedAt } = parsed;
    const generatedAt = expectIso(rawGeneratedAt, "nightly-probes.generatedAt");
    const maxTrimmed = maxAgeHoursRaw?.trim();
    if (maxTrimmed) {
      assertGeneratedAtFresh(
        generatedAt,
        Number(maxTrimmed),
        {
          label: "Nightly probes summary",
          envName: "NIGHTLY_PROBES_MAX_AGE_HOURS",
        },
        nowMs,
      );
    }
  }
  return parsed;
}

export {
  assertCiTimingsFresh,
  loadCiTimingsSummary,
  loadOptionalCiTimingsSummary,
  parseCiTimingsSummary,
};
