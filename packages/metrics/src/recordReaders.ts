/**
 * Readers for the committed JSON ledgers: each returns the value it was asked
 * for, or throws naming the path that holds something else.
 */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function requireRecord(
  value: unknown,
  path: string,
): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`Expected object at ${path}`);
  }
  return value;
}

/** An object holding exactly `keys`, so a field nobody expects is refused. */
export function requireExactKeys(
  value: unknown,
  keys: readonly string[],
  path: string,
): Record<string, unknown> {
  const record = requireRecord(value, path);
  const expected = new Set(keys);
  for (const key of Object.keys(record)) {
    if (!expected.has(key)) throw new Error(`Unexpected key ${path}.${key}`);
  }
  for (const key of keys) {
    if (!(key in record)) throw new Error(`Missing key ${path}.${key}`);
  }
  return record;
}

/** Reads one key of a JSON object; `undefined` for anything else. */
export function field(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

export function requireString(
  record: Record<string, unknown>,
  key: string,
  path: string,
): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Expected non-empty string at ${path}.${key}`);
  }
  return value;
}

/** The record's `date`, as the ledgers that hold one entry per day write it. */
export function requireIsoDate(
  record: Record<string, unknown>,
  path: string,
): string {
  const date = requireString(record, "date", path);
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) {
    throw new Error(`Invalid ISO date at ${path}.date: ${date}`);
  }
  return date;
}

export function requireNumber(
  record: Record<string, unknown>,
  key: string,
  path: string,
): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Expected finite number at ${path}.${key}`);
  }
  return value;
}

export function requireNonNegativeInt(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`Expected non-negative integer at ${path}`);
  }
  return value;
}
