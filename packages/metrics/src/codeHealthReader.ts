/**
 * Closed-schema field reader for the Code Health history: every object must
 * carry exactly its listed keys, so unexpected (possibly private) fields fail
 * the load instead of being published.
 */

import type { Counts, NullableCounts } from "./codeHealthTypes";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/u;
const REVISION = /^[0-9a-f]{40}$/u;
const SAFE_LABEL = /^[A-Za-z0-9@._/-]+$/u;

export type ParseField<T> = (value: unknown, path: string) => T;

export class ClosedRecord {
  private readonly record: Readonly<Record<string, unknown>>;
  private readonly path: string;

  constructor(value: unknown, path: string, keys: readonly string[]) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error(`Expected object at ${path}`);
    }
    const record: Readonly<Record<string, unknown>> = { ...value };
    const allowed = new Set(keys);
    for (const key of Object.keys(record)) {
      if (!allowed.has(key)) throw new Error(`Unexpected key ${path}.${key}`);
    }
    for (const key of keys) {
      if (!(key in record)) throw new Error(`Missing key ${path}.${key}`);
    }
    this.record = record;
    this.path = path;
  }

  at(key: string): string {
    return `${this.path}.${key}`;
  }

  value(key: string): unknown {
    return this.record[key];
  }

  int(key: string): number {
    return readCount(this.value(key), this.at(key));
  }

  string(key: string): string {
    const value = this.value(key);
    if (typeof value !== "string" || value.length === 0) {
      throw new Error(`Expected non-empty string at ${this.at(key)}`);
    }
    return value;
  }

  /** A short identifier (package or directory name), never free text. */
  label(key: string): string {
    const value = this.string(key);
    if (!SAFE_LABEL.test(value) || value.length > 160) {
      throw new Error(`Expected a path-like label at ${this.at(key)}`);
    }
    return value;
  }

  date(key: string): string {
    const value = this.string(key);
    if (!ISO_DATE.test(value)) {
      throw new Error(`Invalid ISO date at ${this.at(key)}: ${value}`);
    }
    return value;
  }

  revision(key: string): string {
    const value = this.string(key);
    if (!REVISION.test(value)) {
      throw new Error(`Expected a 40-character commit at ${this.at(key)}`);
    }
    return value;
  }

  nullable<T>(key: string, parse: ParseField<T>): T | null {
    const value = this.value(key);
    return value === null ? null : parse(value, this.at(key));
  }

  nullableInt(key: string): number | null {
    return this.nullable(key, readCount);
  }

  /** Reads every key in `keys` as a count. */
  counts<K extends string>(keys: readonly K[]): Counts<K> {
    return recordOf(keys, (key) => this.int(key));
  }

  /** Reads every key in `keys` as a count or `null`. */
  nullableCounts<K extends string>(keys: readonly K[]): NullableCounts<K> {
    return recordOf(keys, (key) => this.nullableInt(key));
  }

  list<T>(key: string, parse: ParseField<T>): T[] {
    const value = this.value(key);
    if (!Array.isArray(value))
      throw new Error(`Expected array at ${this.at(key)}`);
    return value.map((entry, index) =>
      parse(entry, `${this.at(key)}[${index}]`),
    );
  }
}

export function readCount(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Expected non-negative integer at ${path}`);
  }
  return value;
}

/** Fails unless `items` are in strictly ascending order by `key`. */
export function requireAscending<T>(
  items: readonly T[],
  key: (item: T) => string,
  path: string,
): void {
  for (let index = 1; index < items.length; index++) {
    const previous = items[index - 1];
    const current = items[index];
    if (previous && current && key(previous) >= key(current)) {
      throw new Error(`Expected ascending unique dates at ${path}[${index}]`);
    }
  }
}

function hasEveryKey<K extends string, V>(
  record: Partial<Record<K, V>>,
  keys: readonly K[],
): record is Record<K, V> {
  return keys.every((key) => key in record);
}

/** Builds `{ [key]: read(key) }` for every key, typed by the key list. */
export function recordOf<K extends string, V>(
  keys: readonly K[],
  read: (key: K) => V,
): Record<K, V> {
  const record: Partial<Record<K, V>> = {};
  for (const key of keys) record[key] = read(key);
  if (!hasEveryKey(record, keys)) throw new Error("Unreachable: missing key");
  return record;
}
