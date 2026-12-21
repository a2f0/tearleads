/**
 * Field-level validators shared by the reviews, CI timings, and delivery
 * summary parsers.
 */

import { readFile } from "node:fs/promises";
import type { ReviewEffort, ReviewerName } from "./reviewsTypes";

export const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Accept only `allowed` values, naming `field` and `label` on failure. */
export function expectEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  field: string,
  label: string,
): T {
  const match = allowed.find((item) => item === value);
  if (match === undefined) throw new Error(`Invalid ${field} in ${label}`);
  return match;
}

const REVIEWERS: readonly ReviewerName[] = [
  "agy",
  "claude",
  "codex",
  "opencode",
];
const EFFORTS: readonly ReviewEffort[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export function parseReviewer(value: unknown, label: string): ReviewerName {
  return expectEnum(value, REVIEWERS, "reviewer", label);
}

export function parseEffort(value: unknown, label: string): ReviewEffort {
  return expectEnum(value, EFFORTS, "effort", label);
}

const MAX_FUTURE_SKEW_HOURS = 5 / 60;

export function expectExactObject(
  value: unknown,
  allowed: ReadonlySet<string>,
  label: string,
  subject = "reviews summary",
): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`${subject} ${label} must be an object`);
  }
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new Error(`Unexpected field '${label}.${key}' in ${subject}`);
    }
  }
  for (const key of allowed) {
    if (!Object.hasOwn(value, key)) {
      throw new Error(`Missing field '${label}.${key}' in ${subject}`);
    }
  }
  return value;
}

export function expectArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`Expected array for ${label}`);
  return value;
}

export function expectNonNegInt(value: unknown, label: string): number {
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

export function expectNullableNonNegInt(
  value: unknown,
  label: string,
): number | null {
  return value === null ? null : expectNonNegInt(value, label);
}

export function expectNullableNonNegNumber(
  value: unknown,
  label: string,
): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`Expected non-negative number or null for ${label}`);
  }
  return value;
}

export function expectIso(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    !ISO_UTC_PATTERN.test(value) ||
    !Number.isFinite(Date.parse(value))
  ) {
    throw new Error(`Expected UTC ISO-8601 timestamp for ${label}`);
  }
  return value;
}

export function expectNullableIso(
  value: unknown,
  label: string,
): string | null {
  return value === null ? null : expectIso(value, label);
}

export function expectCountMap(
  value: unknown,
  label: string,
  allowedKeys?: ReadonlySet<string>,
): Readonly<Record<string, number>> {
  if (!isRecord(value)) {
    throw new Error(`Expected object map for ${label}`);
  }
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(value)) {
    if (!k.trim()) throw new Error(`Empty key in ${label}`);
    if (allowedKeys && !allowedKeys.has(k)) {
      throw new Error(`Unexpected key '${k}' in ${label}`);
    }
    out[k] = expectNonNegInt(v, `${label}.${k}`);
  }
  return out;
}

export function isRealCalendarDate(date: unknown): date is string {
  if (typeof date !== "string" || !DATE_PATTERN.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00Z`);
  return (
    Number.isFinite(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === date
  );
}

function expectCalendarDate(value: unknown, label: string): string {
  if (!isRealCalendarDate(value)) {
    throw new Error(`Invalid YYYY-MM-DD date in ${label}`);
  }
  return value;
}

export function expectNullableCalendarDate(
  value: unknown,
  label: string,
): string | null {
  return value === null ? null : expectCalendarDate(value, label);
}

export function expectUnitRate(value: unknown, label: string): number {
  const valid =
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1;
  if (!valid) throw new Error(`Expected number within [0, 1] for ${label}`);
  return value;
}

export function expectNullableUnitRate(
  value: unknown,
  label: string,
): number | null {
  return value === null ? null : expectUnitRate(value, label);
}

/** Parse a strictly ascending, unique date-keyed bucket array (`date` or `week`). */
export function parseAscendingSeries<T>(
  raw: unknown,
  keyName: "date" | "week",
  allowedKeys: ReadonlySet<string>,
  label: string,
  subject: string,
  build: (keyVal: string, obj: Record<string, unknown>, itemLabel: string) => T,
): T[] {
  const items = expectArray(raw, label);
  const out: T[] = [];
  let prev = "";
  for (let i = 0; i < items.length; i += 1) {
    const itemLabel = `${label}[${i}]`;
    const obj = expectExactObject(items[i], allowedKeys, itemLabel, subject);
    const keyVal = expectCalendarDate(obj[keyName], `${itemLabel}.${keyName}`);
    if (i > 0 && keyVal <= prev) {
      throw new Error(
        `${label} dates must be strictly ascending and unique (${prev} -> ${keyVal})`,
      );
    }
    prev = keyVal;
    out.push(build(keyVal, obj, itemLabel));
  }
  return out;
}

/** Build matched `{ assertFresh, load, loadOptional }` helpers for a closed-schema external feed. */
export function createExternalJsonLoader<
  T extends { readonly generatedAt: string },
>(
  parse: (raw: unknown) => T,
  freshOptions: { readonly label: string; readonly envName: string },
): {
  readonly assertFresh: (
    summary: T,
    maxAgeHours: number,
    nowMs?: number,
  ) => void;
  readonly load: (filePath: string) => Promise<T>;
  readonly loadOptional: (
    filePath: string | undefined,
    maxAgeHoursRaw?: string,
    nowMs?: number,
  ) => Promise<T | undefined>;
} {
  const assertFresh = (
    summary: T,
    maxAgeHours: number,
    nowMs: number = Date.now(),
  ): void => {
    assertGeneratedAtFresh(
      summary.generatedAt,
      maxAgeHours,
      freshOptions,
      nowMs,
    );
  };
  const load = async (filePath: string): Promise<T> =>
    parse(JSON.parse(await readFile(filePath, "utf8")));
  const loadOptional = async (
    filePath: string | undefined,
    maxAgeHoursRaw?: string,
    nowMs?: number,
  ): Promise<T | undefined> => {
    const trimmed = filePath?.trim();
    if (!trimmed) return undefined;
    const summary = await load(trimmed);
    const maxTrimmed = maxAgeHoursRaw?.trim();
    if (maxTrimmed) assertFresh(summary, Number(maxTrimmed), nowMs);
    return summary;
  };
  return { assertFresh, load, loadOptional };
}

/** Reject an external summary whose `generatedAt` is in the future or older than `maxAgeHours`. */
export function assertGeneratedAtFresh(
  generatedAt: string,
  maxAgeHours: number,
  options: { readonly label: string; readonly envName: string },
  nowMs: number = Date.now(),
): void {
  if (!Number.isFinite(maxAgeHours) || maxAgeHours <= 0) {
    throw new Error(`${options.envName} must be positive (got ${maxAgeHours})`);
  }
  const ageHours = (nowMs - Date.parse(generatedAt)) / 3_600_000;
  if (ageHours < -MAX_FUTURE_SKEW_HOURS) {
    throw new Error(
      `${options.label} generatedAt is in the future (${generatedAt})`,
    );
  }
  if (ageHours > maxAgeHours) {
    throw new Error(
      `${options.label} is stale (${ageHours.toFixed(1)}h old, generatedAt=${generatedAt}, max ${maxAgeHours}h)`,
    );
  }
}

export function parseRunCounts(obj: Record<string, unknown>, label: string) {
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
