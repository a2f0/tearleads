import { type SQL, sql } from "drizzle-orm";
import { type CheckBuilder, check, type PgColumn } from "drizzle-orm/pg-core";

/** A table's check constraints: the rule each one enforces, by its SQL name. */
export function checks(rules: Readonly<Record<string, SQL>>): CheckBuilder[] {
  return Object.entries(rules).map(([name, rule]) => check(name, rule));
}

/** An integer from 0 up that JavaScript still keeps exact. */
export function isSafeIndex(column: PgColumn): SQL {
  return sql`${column} >= 0 AND ${column} <= 9007199254740991`;
}

/** An integer from 1 up that JavaScript still keeps exact. */
export function isPositiveSafeInteger(column: PgColumn): SQL {
  return sql`${column} >= 1 AND ${column} <= 9007199254740991`;
}

/** A key epoch: a positive safe integer with no fraction. */
export function isKeyEpoch(column: PgColumn): SQL {
  return sql`${isPositiveSafeInteger(column)} AND ${column} = CAST(${column} AS BIGINT)`;
}

/** An encrypted blob's byte length: from 1 up to the largest the API stores. */
export function isBlobByteLength(column: PgColumn): SQL {
  return sql`${column} >= 1 AND ${column} <= 52429025563`;
}

/** A SHA-256 digest in lowercase hex. */
export function isSha256Hex(column: PgColumn): SQL {
  return sql`${column} ~ '^[0-9a-f]{64}$'`;
}

/** Text with at least `least` characters. */
export function hasMinLength(column: PgColumn, least: 1 | 2): SQL {
  return sql`char_length(${column}) >= ${sql.raw(String(least))}`;
}

/** JSON of one kind. */
export function isJson(column: PgColumn, kind: "array" | "object"): SQL {
  return sql`jsonb_typeof(${column}) = '${sql.raw(kind)}'`;
}
