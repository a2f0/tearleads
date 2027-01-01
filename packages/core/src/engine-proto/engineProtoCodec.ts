import { ErrorCode } from "../generated/tearleads/core/v1/rpc_pb";
import { assertWellFormedString, TearleadsCoreError } from "../rpc";

export function createEnumDecoder<K extends number, V>(
  label: string,
  table: Readonly<Partial<Record<K, V>>>,
): (value: K) => V {
  return (value) => {
    if (Object.hasOwn(table, value)) {
      const mapped = table[value];
      if (mapped !== undefined) return mapped;
    }
    throw new Error(`Invalid ${label}: ${String(value)}`);
  };
}

export function createEnumEncoder<K extends string, V>(
  errorPrefix: string,
  table: Readonly<Record<K, V>>,
): (value: K) => V {
  return (value) => {
    if (Object.hasOwn(table, value)) {
      return table[value];
    }
    throw new TearleadsCoreError(
      ErrorCode.INVALID_ARGUMENT,
      `${errorPrefix} '${String(value)}'`,
    );
  };
}

export function createOptionalEnumEncoder<K extends string, V>(
  errorPrefix: string,
  fallback: V,
  table: Readonly<Record<K, V>>,
): (value?: K) => V {
  const encode = createEnumEncoder(errorPrefix, table);
  return (value) => (value === undefined ? fallback : encode(value));
}

/** An optional 64-bit count as a number, or null without it. */
export function optNum(value: bigint | undefined): number | null {
  return value !== undefined ? Number(value) : null;
}

export function copyOptStringFields<K extends string>(
  target: { [P in K]?: string | undefined },
  source: { readonly [P in K]?: string | null | undefined } | undefined,
  keys: ReadonlyArray<K>,
): void {
  if (!source) return;
  for (const key of keys) {
    const val = source[key];
    if (val != null) {
      target[key] = val;
    }
  }
}

/** The strings that `source` has under `keys`, without the absent ones. */
export function optStrings<K extends string>(
  source: { readonly [P in K]?: string | null | undefined } | undefined,
  keys: ReadonlyArray<K>,
): { [P in K]?: string } {
  const fields: { [P in K]?: string } = {};
  copyOptStringFields(fields, source, keys);
  return fields;
}

/** As {@link optStrings}, and refuses a string with a lone surrogate. */
export function optWfStrings<K extends string>(
  source: { readonly [P in K]?: string | undefined } | undefined,
  keys: ReadonlyArray<K>,
): { [P in K]?: string } {
  const fields: { [P in K]?: string } = {};
  if (!source) return fields;
  for (const key of keys) {
    const val = source[key];
    if (val !== undefined) {
      assertWellFormedString(key, val);
      fields[key] = val;
    }
  }
  return fields;
}
