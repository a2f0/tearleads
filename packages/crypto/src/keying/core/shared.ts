import { isPlainObject } from "@tearleads/validators/isPlainObject";
import {
  isCanonicalSignedAt,
  SIGNED_AT_CONTRACT,
} from "@tearleads/validators/util";
import { compareCanonicalStrings } from "../../primitives/canonicalOrdering";
import type {
  AccessEventType,
  AccessObjectKind,
} from "../access/accessEventTypes";
import type {
  ContainerAccessLevel,
  ContainerGrantSubjectType,
} from "../containerAccess/containerAccessTypes";
import type { KekRecipientKind } from "../containerKek/containerKekTypes";
import type { ManagedPrincipalKind } from "../principalPolicy/principalPolicyTypes";
import {
  CONTENT_RECORD_ENCRYPTION_SUITE,
  type ContentObjectKind,
  type ContentRecordEncryptionSuite,
} from "../writeHeader/writeHeaderTypes";
import {
  type KeyingVerificationCode,
  KeyingVerificationError,
  type KeyingVerificationResult,
} from "./verificationError";

// Keying modules take the comparator from here; the single definition lives in
// canonicalOrdering.ts so principal-state modules share it without a cycle.
export { compareCanonicalStrings } from "../../primitives/canonicalOrdering";

export function ok<T>(value: T): KeyingVerificationResult<T> {
  return { ok: true, value };
}

function fail<T>(
  code: KeyingVerificationCode,
  message: string,
): KeyingVerificationResult<T> {
  return {
    ok: false,
    error: new KeyingVerificationError(code, message),
  };
}

export function throwVerification(
  code: KeyingVerificationCode,
  message: string,
): never {
  throw new KeyingVerificationError(code, message);
}

export function toVerificationResult<T>(
  error: unknown,
): KeyingVerificationResult<T> {
  if (error instanceof KeyingVerificationError) {
    return { ok: false, error };
  }

  return fail(
    "invalid_shape",
    error instanceof Error ? error.message : String(error),
  );
}

export async function runVerifier<T>(
  operation: () => Promise<T>,
): Promise<KeyingVerificationResult<T>> {
  try {
    return ok(await operation());
  } catch (error) {
    return toVerificationResult(error);
  }
}

export function assertExactKeys<const ExpectedKeys extends readonly string[]>(
  value: unknown,
  expectedKeys: ExpectedKeys,
  label: string,
): Record<ExpectedKeys[number], unknown> {
  if (!isPlainObject(value)) {
    throwVerification("invalid_shape", `${label} must be a plain object`);
  }

  const actualKeys = [
    ...Object.getOwnPropertyNames(value),
    ...Object.getOwnPropertySymbols(value).map(String),
  ].sort(compareCanonicalStrings);
  const sortedExpectedKeys = [...expectedKeys].sort(compareCanonicalStrings);

  if (
    actualKeys.length !== sortedExpectedKeys.length ||
    actualKeys.some((key, index) => key !== sortedExpectedKeys[index])
  ) {
    throwVerification(
      "invalid_shape",
      `${label} has unexpected keys: ${actualKeys.join(",")}`,
    );
  }

  return value;
}

export function readString(
  record: Record<string, unknown>,
  key: string,
  label: string,
): string {
  const value = record[key];

  if (typeof value !== "string" || value.length === 0) {
    throwVerification("invalid_shape", `${label}.${key} must be a string`);
  }

  return value;
}

export function readNullableString(
  record: Record<string, unknown>,
  key: string,
  label: string,
): string | null {
  const value = record[key];

  if (value === null) {
    return null;
  }

  if (typeof value !== "string" || value.length === 0) {
    throwVerification(
      "invalid_shape",
      `${label}.${key} must be null or string`,
    );
  }

  return value;
}

export function readHashString(
  record: Record<string, unknown>,
  key: string,
  label: string,
): string {
  const value = readString(record, key, label);

  if (!/^[0-9a-f]{64}$/.test(value)) {
    throwVerification(
      "hash_mismatch",
      `${label}.${key} must be a 64-character lowercase hex hash`,
    );
  }

  return value;
}

export function readContentRecordId(
  record: Record<string, unknown>,
  key: string,
  label: string,
): string {
  const value = readString(record, key, label).toLowerCase();

  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      value,
    )
  ) {
    throwVerification(
      "invalid_shape",
      `${label}.${key} must be a UUIDv4 content record id`,
    );
  }

  return value;
}

export function readNullableHashString(
  record: Record<string, unknown>,
  key: string,
  label: string,
): string | null {
  const value = record[key];

  if (value === null) {
    return null;
  }

  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
    throwVerification(
      "hash_mismatch",
      `${label}.${key} must be null or a 64-character lowercase hex hash`,
    );
  }

  return value;
}

export function readPositiveInteger(
  record: Record<string, unknown>,
  key: string,
  label: string,
): number {
  const value = record[key];

  if (!Number.isInteger(value) || typeof value !== "number" || value <= 0) {
    throwVerification(
      "invalid_shape",
      `${label}.${key} must be a positive integer`,
    );
  }

  return value;
}

export function readNonNegativeInteger(
  record: Record<string, unknown>,
  key: string,
  label: string,
): number {
  const value = record[key];

  if (!Number.isInteger(value) || typeof value !== "number" || value < 0) {
    throwVerification(
      "invalid_shape",
      `${label}.${key} must be a non-negative integer`,
    );
  }

  return value;
}

export function readVersion(
  record: { readonly version: unknown },
  label: string,
): 1 {
  const value = record.version;

  if (value !== 1) {
    throwVerification("invalid_domain", `${label}.version must be 1`);
  }

  return 1;
}

export function readSignedAt(
  record: Record<string, unknown>,
  key: string,
  label: string,
): string {
  const value = readString(record, key, label);
  if (!isCanonicalSignedAt(value)) {
    throwVerification(
      "invalid_shape",
      `${label}.${key} must be ${SIGNED_AT_CONTRACT}`,
    );
  }

  return value;
}

export function readStringArray(
  record: Record<string, unknown>,
  key: string,
  label: string,
): string[] {
  const value = record[key];

  if (!Array.isArray(value)) {
    throwVerification("invalid_shape", `${label}.${key} must be an array`);
  }

  return value.map((item, index) => {
    if (typeof item !== "string" || item.length === 0) {
      throwVerification(
        "invalid_shape",
        `${label}.${key}[${index}] must be a string`,
      );
    }

    return item;
  });
}

export function normalizeUniqueSortedStrings(
  values: readonly string[],
  label: string,
): string[] {
  const sortedValues = [...values].sort(compareCanonicalStrings);

  for (let index = 1; index < sortedValues.length; index += 1) {
    if (sortedValues[index - 1] === sortedValues[index]) {
      throwVerification("duplicate_entry", `${label} contains a duplicate`);
    }
  }

  return sortedValues;
}

export function expectedObjectKindForEventType(
  eventType: AccessEventType,
): AccessObjectKind {
  if (eventType.startsWith("container.")) {
    return "container";
  }

  if (eventType.startsWith("document.")) {
    return "document";
  }

  return "blob";
}

/** Reads a field whose value is one of a closed set of names. */
function nameReader<Name extends string>(
  field: string,
  names: readonly Name[],
): (value: unknown, label: string) => Name {
  return (value, label) =>
    names.find((name) => name === value) ??
    throwVerification("invalid_domain", `${label}.${field} is unsupported`);
}

export const normalizeAccessEventType = nameReader<AccessEventType>(
  "eventType",
  [
    "attachment.bind",
    "attachment.detach",
    "container.create",
    "container.delete",
    "container.grant",
    "container.move",
    "container.recite",
    "container.rekey",
    "container.revoke",
    "document.link",
    "document.purge",
    "document.unlink",
  ],
);

export const normalizeAccessObjectKind = nameReader<AccessObjectKind>(
  "objectKind",
  ["blob", "container", "document"],
);

export const normalizeManagedPrincipalKind = nameReader<ManagedPrincipalKind>(
  "principalType",
  ["group", "organization"],
);

export const normalizeKekRecipientKind = nameReader<KekRecipientKind>(
  "recipientKind",
  ["container", "group", "user"],
);

export const normalizeContentObjectKind = nameReader<ContentObjectKind>(
  "objectKind",
  ["blob", "document"],
);

export const normalizeContentRecordEncryptionSuite =
  nameReader<ContentRecordEncryptionSuite>("encryptionSuite", [
    CONTENT_RECORD_ENCRYPTION_SUITE,
  ]);

export const normalizeContainerAccessLevel = nameReader<ContainerAccessLevel>(
  "accessLevel",
  ["admin", "read", "write"],
);

export const normalizeContainerGrantSubjectType =
  nameReader<ContainerGrantSubjectType>("subjectType", ["group", "user"]);

export function readHashArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) {
    throwVerification("invalid_shape", `${label} must be an array`);
  }

  return value.map((item, index) => {
    if (typeof item !== "string" || !/^[0-9a-f]{64}$/.test(item)) {
      throwVerification(
        "hash_mismatch",
        `${label}[${index}] must be a 64-character lowercase hex hash`,
      );
    }

    return item;
  });
}

export function normalizeSortedUniqueArray<T>(
  values: readonly unknown[],
  normalize: (value: unknown) => T,
  key: (value: T) => string,
  label: string,
): T[] {
  const normalizedValues = values
    .map(normalize)
    .sort((left, right) => compareCanonicalStrings(key(left), key(right)));

  let previousKey: string | null = null;
  for (const normalizedValue of normalizedValues) {
    const normalizedKey = key(normalizedValue);
    if (previousKey === normalizedKey) {
      throwVerification("duplicate_entry", `${label} contains a duplicate`);
    }
    previousKey = normalizedKey;
  }

  return normalizedValues;
}
