function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function readField<T>(
  record: Record<string, unknown>,
  field: string,
  path: string,
  predicate: (value: unknown) => value is T,
  failure: string,
): T {
  const value = Reflect.get(record, field);
  if (!predicate(value)) {
    throw new Error(`${path} ${failure} '${field}'.`);
  }
  return value;
}

function readTypedArray<T>(
  record: Record<string, unknown>,
  field: string,
  path: string,
  predicate: (item: unknown) => item is T,
  expectedType: string,
): readonly T[] {
  return requireArray(record, field, path).map((item, idx) => {
    if (!predicate(item)) {
      throw new Error(`${path} ${field}[${idx}] must be a ${expectedType}.`);
    }
    return item;
  });
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function requireObject(
  value: unknown,
  label: string,
): Record<string, unknown> {
  if (!isObject(value)) throw new Error(`Expected object for ${label}.`);
  return value;
}

export function requireArray(
  record: Record<string, unknown>,
  field: string,
  path: string,
): readonly unknown[] {
  return readField(
    record,
    field,
    path,
    Array.isArray,
    "is missing array field",
  );
}

export function requireFiniteNumber(
  record: Record<string, unknown>,
  field: string,
  path: string,
): number {
  return readField(
    record,
    field,
    path,
    isFiniteNumber,
    "is missing finite numeric field",
  );
}

export function requireNullableFiniteNumber(
  record: Record<string, unknown>,
  field: string,
  path: string,
): number | null {
  return readField(
    record,
    field,
    path,
    (value): value is number | null => value === null || isFiniteNumber(value),
    "has invalid nullable numeric field",
  );
}

export function requireOptionalPositiveInt(
  record: Record<string, unknown>,
  field: string,
  path: string,
): number | undefined {
  return readField(
    record,
    field,
    path,
    (value): value is number | undefined =>
      value === undefined ||
      (typeof value === "number" && Number.isInteger(value) && value > 0),
    "has invalid positive integer field",
  );
}

export function requireString(
  record: Record<string, unknown>,
  field: string,
  path: string,
): string {
  return readField(
    record,
    field,
    path,
    (value): value is string => typeof value === "string",
    "is missing string field",
  );
}

export function requireOptionalString(
  record: Record<string, unknown>,
  field: string,
  path: string,
): string | undefined {
  return readField(
    record,
    field,
    path,
    (value): value is string | undefined =>
      value === undefined || typeof value === "string",
    "has invalid optional string field",
  );
}

export function requireNullableString(
  record: Record<string, unknown>,
  field: string,
  path: string,
): string | null {
  return readField(
    record,
    field,
    path,
    (value): value is string | null =>
      value === null || typeof value === "string",
    "has invalid nullable string field",
  );
}

export function requireBoolean(
  record: Record<string, unknown>,
  field: string,
  path: string,
): boolean {
  return readField(
    record,
    field,
    path,
    (value): value is boolean => typeof value === "boolean",
    "is missing boolean field",
  );
}

export function requireStringArray(
  record: Record<string, unknown>,
  field: string,
  path: string,
): readonly string[] {
  return readTypedArray(
    record,
    field,
    path,
    (item): item is string => typeof item === "string",
    "string",
  );
}

export function requireNumberArray(
  record: Record<string, unknown>,
  field: string,
  path: string,
): readonly number[] {
  return readTypedArray(record, field, path, isFiniteNumber, "finite number");
}

export function requireRealtimePass(
  record: Record<string, unknown>,
  path: string,
): "declaration" | "revalidation" {
  const pass = requireString(record, "pass", path);
  if (pass !== "declaration" && pass !== "revalidation") {
    throw new Error(`${path} has invalid realtime pass '${pass}'.`);
  }
  return pass;
}

/** A number a report or snapshot may lack; anything else there is refused. */
function optionalFiniteNumber(
  record: Record<string, unknown>,
  field: string,
  path: string,
): number | undefined {
  return readField(
    record,
    field,
    path,
    (value): value is number | undefined =>
      value === undefined || isFiniteNumber(value),
    "has invalid numeric field",
  );
}

/**
 * A reload row's byte counts, when its report or snapshot has them:
 * `perf:reload` did not count response bytes before epoch 3, and the ledger
 * did not keep the bytes PostgreSQL returned before its third checkpoint.
 */
export function optionalReloadBytes(
  record: Record<string, unknown>,
  path: string,
): {
  readonly medianResponseBytes?: number;
  readonly medianPgBytesReturned?: number;
} {
  const response = optionalFiniteNumber(record, "medianResponseBytes", path);
  const returned = optionalFiniteNumber(record, "medianPgBytesReturned", path);
  return {
    ...(response !== undefined ? { medianResponseBytes: response } : {}),
    ...(returned !== undefined ? { medianPgBytesReturned: returned } : {}),
  };
}

/** A rotation row's PostgreSQL bytes, when its report or snapshot has them. */
export function optionalPgBytesReturned(
  record: Record<string, unknown>,
  path: string,
): { readonly medianPgBytesReturned?: number } {
  const returned = optionalFiniteNumber(record, "medianPgBytesReturned", path);
  return returned !== undefined ? { medianPgBytesReturned: returned } : {};
}
