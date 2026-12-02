import { isPlainObject } from "@tearleads/validators/isPlainObject";
import type { BackupSqlValue } from "./backupTypes";

export function readRecord(
  value: unknown,
  label: string,
): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new Error(`${label} must be an object.`);
  }
  return value;
}

export function readProperty(
  record: Record<string, unknown>,
  key: string,
): unknown {
  return record[key];
}

export function readArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array.`);
  }
  return value;
}

export function readString(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new Error(`${label} must be a string.`);
  }
  return value;
}

export function readNullableString(
  value: unknown,
  label: string,
): string | null {
  if (value === null) {
    return null;
  }
  return readString(value, label);
}

function readNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number.`);
  }
  return value;
}

export function readNonNegativeSafeInteger(
  value: unknown,
  label: string,
): number {
  const numeric = readNumber(value, label);
  if (!Number.isSafeInteger(numeric) || numeric < 0) {
    throw new Error(`${label} must be a non-negative integer.`);
  }
  return numeric;
}

export function readBackupSqlValue(
  value: unknown,
  label: string,
): BackupSqlValue {
  if (value === null || typeof value === "string") {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  throw new Error(`${label} must be a string, number, or null.`);
}

export function readStringArray(value: unknown, label: string): string[] {
  return readArray(value, label).map((item, index) =>
    readString(item, `${label}[${index}]`),
  );
}

export function parseBackupJson(text: string, label = "Backup chunk"): unknown {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch (error) {
    throw new Error(`${label} must be valid JSON.`, { cause: error });
  }
}
