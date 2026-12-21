/**
 * Field-level validators shared by the v1 and v2 reviews summary parsers.
 */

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

export function expectExactObject(
  value: unknown,
  allowed: ReadonlySet<string>,
  label: string,
): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`Reviews summary ${label} must be an object`);
  }
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new Error(`Unexpected field '${label}.${key}' in reviews summary`);
    }
  }
  for (const key of allowed) {
    if (!Object.hasOwn(value, key)) {
      throw new Error(`Missing field '${label}.${key}' in reviews summary`);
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
