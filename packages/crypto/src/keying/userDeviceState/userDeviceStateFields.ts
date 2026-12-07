import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  base64Length,
  isCanonicalBase64OfLength,
  isUuidV4String,
} from "@tearleads/validators/util";
import { readString, throwVerification } from "../core/shared";

export function readUuid(
  record: Record<string, unknown>,
  key: string,
  label: string,
): string {
  const value = readString(record, key, label);
  if (!isUuidV4String(value)) {
    throwVerification(
      "invalid_shape",
      `${label}.${key} must be a lowercase UUIDv4`,
    );
  }
  return value;
}

/** Canonical base64 of exactly `bytes` bytes, returned as the string read. */
export function readFixedBase64(
  record: Record<string, unknown>,
  key: string,
  label: string,
  bytes: number,
): string {
  const value = record[key];
  if (!isCanonicalBase64OfLength(value, bytes)) {
    throwVerification(
      "invalid_shape",
      `${label}.${key} must be canonical base64 of ${bytes} bytes`,
    );
  }
  return value;
}

/**
 * As `readFixedBase64`, for a length that varies with the value: it decodes
 * and re-encodes instead of compiling and caching a pattern per length.
 */
export function readSizedBase64(
  record: Record<string, unknown>,
  key: string,
  label: string,
  bytes: number,
): string {
  const value = record[key];
  let decoded: Uint8Array | null = null;
  if (typeof value === "string" && value.length === base64Length(bytes)) {
    try {
      decoded = base64ToBytes(value);
    } catch {
      decoded = null;
    }
  }
  if (
    typeof value !== "string" ||
    decoded?.byteLength !== bytes ||
    bytesToBase64(decoded) !== value
  ) {
    throwVerification(
      "invalid_shape",
      `${label}.${key} must be canonical base64 of ${bytes} bytes`,
    );
  }
  return value;
}
