import { readObject, readString } from "./jsonReaders";

export interface IndexedDbWrappingKeyRecord {
  readonly createdAt: string;
  readonly key: CryptoKey;
  readonly keyId: string;
  readonly provider: string;
}

export function hasErrorName(error: unknown, expectedName: string): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  if (
    "name" in error &&
    typeof error.name === "string" &&
    error.name === expectedName
  ) {
    return true;
  }
  if ("cause" in error) {
    return hasErrorName(error.cause, expectedName);
  }

  return false;
}

function isCryptoKey(value: unknown): value is CryptoKey {
  return typeof CryptoKey !== "undefined" && value instanceof CryptoKey;
}

export function assertAesGcmWrappingCryptoKey(key: CryptoKey): void {
  const algorithm = key.algorithm;
  const algorithmLength =
    "length" in algorithm && typeof algorithm.length === "number"
      ? algorithm.length
      : null;
  if (
    key.type !== "secret" ||
    key.extractable ||
    algorithm.name !== "AES-GCM" ||
    algorithmLength !== 256 ||
    !key.usages.includes("decrypt") ||
    !key.usages.includes("encrypt")
  ) {
    throw new Error(
      "IndexedDB wrapping key must be a non-extractable AES-GCM secret key.",
    );
  }
}

export function readIndexedDbWrappingKeyRecord(input: {
  readonly keyId: string;
  readonly provider: string;
  readonly value: unknown;
}): IndexedDbWrappingKeyRecord {
  const record = readObject(input.value, "IndexedDB wrapping key record");
  const keyId = readString(record, "keyId");
  if (keyId !== input.keyId) {
    throw new Error("IndexedDB wrapping key id does not match.");
  }
  const provider = readString(record, "provider");
  if (provider !== input.provider) {
    throw new Error("IndexedDB wrapping key provider does not match.");
  }
  const createdAt = readString(record, "createdAt");
  const key = record.get("key");
  if (!isCryptoKey(key)) {
    throw new Error("IndexedDB wrapping key record is missing its CryptoKey.");
  }
  assertAesGcmWrappingCryptoKey(key);

  return { createdAt, key, keyId, provider };
}
