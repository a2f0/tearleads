import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  base64Length,
  isCanonicalBase64OfLength,
  isUuidV4String,
} from "@tearleads/validators/util";
import {
  isMlKem1024PublicKey,
  ML_KEM1024_PUBLIC_KEY_BYTES,
} from "../../encapsulation/generateKeyPair";
import { toFingerprint } from "../../primitives/fingerprint";
import { ML_DSA87_PUBLIC_KEY_BYTES } from "../../signing/generateKeyPair";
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

const PUBLIC_KEY_BYTES = {
  "ML-DSA-87": ML_DSA87_PUBLIC_KEY_BYTES,
  "ML-KEM-1024": ML_KEM1024_PUBLIC_KEY_BYTES,
} as const;

/**
 * Reads a canonical base64 public key and proves `fingerprint` names it. An
 * ML-KEM key must also be one encapsulation accepts: a signed fingerprint
 * says which key a device published, not that the key is well formed.
 */
export async function readFingerprintedKey(input: {
  readonly suite: keyof typeof PUBLIC_KEY_BYTES;
  readonly fingerprint: string;
  readonly label: string;
  readonly value: unknown;
}): Promise<string> {
  const bytes = PUBLIC_KEY_BYTES[input.suite];
  if (!isCanonicalBase64OfLength(input.value, bytes)) {
    throwVerification(
      "invalid_shape",
      `${input.label} must be canonical base64 of ${bytes} bytes`,
    );
  }
  const key = base64ToBytes(input.value);
  if (input.suite === "ML-KEM-1024" && !isMlKem1024PublicKey(key)) {
    throwVerification(
      "invalid_shape",
      `${input.label} has invalid ML-KEM coefficients`,
    );
  }
  if ((await toFingerprint(key)) !== input.fingerprint) {
    throwVerification(
      "hash_mismatch",
      `${input.label} does not match its signed fingerprint`,
    );
  }
  return input.value;
}
