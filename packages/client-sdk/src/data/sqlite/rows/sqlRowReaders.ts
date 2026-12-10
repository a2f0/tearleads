/**
 * Lenient readers for SQLite result rows. A missing value or one of another
 * type reads as the fallback: `""` and `0`, or `null` for
 * `readRowNullableString` and for `readRowNonEmptyString`, which also reads an
 * empty string as `null`.
 */

type ReadableRow = Readonly<Record<string, unknown>> | undefined;

export function readRowString(row: ReadableRow, key: string): string {
  const value = row?.[key];
  return typeof value === "string" ? value : "";
}

/** Keeps an empty string apart from SQL `NULL`. */
export function readRowNullableString(
  row: ReadableRow,
  key: string,
): string | null {
  const value = row?.[key];
  return typeof value === "string" ? value : null;
}

export function readRowNonEmptyString(
  row: ReadableRow,
  key: string,
): string | null {
  const value = row?.[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function readRowNumber(row: ReadableRow, key: string): number {
  const value = row?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
