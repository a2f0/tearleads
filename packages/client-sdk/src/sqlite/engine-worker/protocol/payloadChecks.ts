/**
 * The parts that the checks of worker messages are made of. Each takes values
 * as they arrived and never throws.
 */

/** Whether one value of a message is what its command takes. */
export type ValueCheck = (value: unknown) => boolean;

/** Whether the fields of a message, or of an object in it, are. */
export type FieldsCheck = (fields: Record<string, unknown>) => boolean;

export function isPlainRecord(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function prop(obj: Record<string, unknown>, key: string): unknown {
  return obj[key];
}

export function isString(value: unknown): value is string {
  return typeof value === "string";
}

export function isNonEmptyString(value: unknown): value is string {
  return isString(value) && value.length > 0;
}

export function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

export function isPositiveInt(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

export function isSafeIntFrom(
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): ValueCheck {
  return (value) =>
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max;
}

export function isOptional(check: ValueCheck): ValueCheck {
  return (value) => value === undefined || check(value);
}

export function isNullable(check: ValueCheck): ValueCheck {
  return (value) => value === null || check(value);
}

export function isAbsent(value: unknown): boolean {
  return value === undefined;
}

export const isOptionalNonEmptyString = isOptional(isNonEmptyString);
export const isNullableNonEmptyString = isNullable(isNonEmptyString);
export const isOptionalNullableNonEmptyString = isOptional(
  isNullableNonEmptyString,
);
export const isOptionalBoolean = isOptional(isBoolean);
export const isOptionalPositiveInt = isOptional(isPositiveInt);

export function isOneOf(...values: ReadonlyArray<string>): ValueCheck {
  const allowed = new Set<unknown>(values);
  return (value) => allowed.has(value);
}

export function isListOf(check: ValueCheck, maxLength = Infinity): ValueCheck {
  return (value) =>
    Array.isArray(value) &&
    value.length <= maxLength &&
    value.every((entry) => check(entry));
}

/** An object whose every value passes `check`, whatever its keys are. */
export function isMapOf(check: ValueCheck): ValueCheck {
  return (value) => isPlainRecord(value) && Object.values(value).every(check);
}

/** An object that passes each of `checks`. Fields they do not name may be there. */
export function isRecord(...checks: ReadonlyArray<FieldsCheck>): ValueCheck {
  return (value) =>
    isPlainRecord(value) && checks.every((check) => check(value));
}

/** Each of `keys` passes `check`. */
export function each(
  check: ValueCheck,
  ...keys: ReadonlyArray<string>
): FieldsCheck {
  return (fields) => keys.every((key) => check(prop(fields, key)));
}

/** The object under `key` passes each of `checks`. */
export function within(
  key: string,
  ...checks: ReadonlyArray<FieldsCheck>
): FieldsCheck {
  return each(isRecord(...checks), key);
}

/** As {@link within}, when there is anything under `key`. */
export function withinOptional(
  key: string,
  ...checks: ReadonlyArray<FieldsCheck>
): FieldsCheck {
  return each(isOptional(isRecord(...checks)), key);
}

/** The checks of every command in `Method`, by method. */
export function payloadChecks<Method extends string>(
  checks: Readonly<Record<Method, ReadonlyArray<FieldsCheck>>>,
): ReadonlyMap<string, ReadonlyArray<FieldsCheck>> {
  return new Map(Object.entries(checks));
}

/** Whether `method` is in `checks` and `fields` is what it takes. */
export function passesPayloadChecks(
  checks: ReadonlyMap<string, ReadonlyArray<FieldsCheck>>,
  fields: Record<string, unknown>,
  method: string,
): boolean {
  return checks.get(method)?.every((check) => check(fields)) ?? false;
}
