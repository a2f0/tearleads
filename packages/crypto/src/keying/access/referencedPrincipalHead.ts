import {
  assertExactKeys,
  compareCanonicalStrings,
  normalizeManagedPrincipalKind,
  readHashString,
  readPositiveInteger,
  readString,
  throwVerification,
} from "../core/shared";
import type { ReferencedPrincipalHead } from "../principalPolicy/principalPolicyTypes";

export function normalizeReferencedPrincipalHead(
  value: unknown,
): ReferencedPrincipalHead {
  const label = "referenced principal head";
  const record = assertExactKeys(
    value,
    [
      "keyEpoch",
      "keyFingerprint",
      "principalId",
      "principalType",
      "stateHash",
      "version",
    ],
    label,
  );

  const version = readPositiveInteger(record, "version", label);
  const keyEpoch = readPositiveInteger(record, "keyEpoch", label);
  if (![version, keyEpoch].every(Number.isSafeInteger))
    throwVerification(
      "invalid_shape",
      "referenced principal head counters must be safe integers",
    );
  return {
    principalType: normalizeManagedPrincipalKind(record.principalType, label),
    principalId: readString(record, "principalId", label),
    version,
    keyEpoch,
    stateHash: readHashString(record, "stateHash", label),
    keyFingerprint: readHashString(record, "keyFingerprint", label),
  };
}

export function referencedPrincipalKey(
  principal: ReferencedPrincipalHead,
): string {
  return `${principal.principalType}:${principal.principalId}`;
}

export function normalizeReferencedPrincipalHeads(
  values: readonly unknown[],
): ReferencedPrincipalHead[] {
  const normalizedValues = values
    .map(normalizeReferencedPrincipalHead)
    .sort((left, right) =>
      compareCanonicalStrings(
        referencedPrincipalKey(left),
        referencedPrincipalKey(right),
      ),
    );

  let previousKey: string | null = null;
  for (const principalHead of normalizedValues) {
    const principalKey = referencedPrincipalKey(principalHead);
    if (previousKey === principalKey) {
      throwVerification(
        "duplicate_entry",
        "access manifest referencedPrincipalHeads contains a duplicate",
      );
    }
    previousKey = principalKey;
  }

  return normalizedValues;
}
