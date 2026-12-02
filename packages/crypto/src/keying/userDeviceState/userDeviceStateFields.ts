import { base64ToBytes } from "@tearleads/encoding";
import {
  isCanonicalBase64OfLength,
  isUuidV4String,
} from "@tearleads/validators/util";
import { toFingerprint } from "../../primitives/fingerprint";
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

/** Reads a canonical base64 public key and proves `fingerprint` names it. */
export async function readFingerprintedKey(input: {
  readonly bytes: number;
  readonly fingerprint: string;
  readonly label: string;
  readonly value: unknown;
}): Promise<string> {
  if (!isCanonicalBase64OfLength(input.value, input.bytes)) {
    throwVerification(
      "invalid_shape",
      `${input.label} must be canonical base64 of ${input.bytes} bytes`,
    );
  }
  if ((await toFingerprint(base64ToBytes(input.value))) !== input.fingerprint) {
    throwVerification(
      "hash_mismatch",
      `${input.label} does not match its signed fingerprint`,
    );
  }
  return input.value;
}
