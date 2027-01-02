import { MAX_USER_KEY_EPOCH } from "@tearleads/validators/util";
import {
  assertExactKeys,
  compareCanonicalStrings,
  readHashString,
  readPositiveInteger,
  readString,
  throwVerification,
} from "../core/shared";
import type { ReferencedUserDeviceHead } from "./userDeviceStateTypes";

const USER_RECIPIENT_EPOCH_PREFIX = "user:";

export function referencedUserDeviceKey(
  head: Pick<ReferencedUserDeviceHead, "userId">,
): string {
  return head.userId;
}

export function deriveUserRecipientKeyEpochId(
  reference: Pick<
    ReferencedUserDeviceHead,
    "userDeviceStateHash" | "userId" | "userKeyEpoch"
  >,
): string {
  return `${USER_RECIPIENT_EPOCH_PREFIX}${reference.userId}:${reference.userKeyEpoch}:${reference.userDeviceStateHash}`;
}

export function parseUserRecipientKeyEpochId(value: string): {
  readonly userId: string;
  readonly userKeyEpoch: number;
  readonly userDeviceStateHash: string;
} | null {
  if (!value.startsWith(USER_RECIPIENT_EPOCH_PREFIX)) return null;
  const parts = value.split(":");
  if (parts.length !== 4) return null;
  const [, userId, rawEpoch, userDeviceStateHash] = parts;
  if (!userId || !rawEpoch || !userDeviceStateHash) return null;
  if (!/^[1-9]\d*$/.test(rawEpoch)) return null;
  const userKeyEpoch = Number(rawEpoch);
  if (
    !Number.isSafeInteger(userKeyEpoch) ||
    userKeyEpoch < 1 ||
    userKeyEpoch > MAX_USER_KEY_EPOCH
  ) {
    return null;
  }
  if (!/^[0-9a-f]{64}$/.test(userDeviceStateHash)) return null;
  return { userId, userKeyEpoch, userDeviceStateHash };
}

export function normalizeReferencedUserDeviceHead(
  value: unknown,
): ReferencedUserDeviceHead {
  const record = assertExactKeys(
    value,
    ["keyFingerprint", "userDeviceStateHash", "userId", "userKeyEpoch"],
    "referenced user device head",
  );
  const userKeyEpoch = readPositiveInteger(
    record,
    "userKeyEpoch",
    "referenced user device head",
  );
  if (userKeyEpoch > MAX_USER_KEY_EPOCH) {
    throwVerification(
      "invalid_shape",
      "referenced user device head.userKeyEpoch exceeds maximum",
    );
  }
  return {
    userId: readString(record, "userId", "referenced user device head"),
    userDeviceStateHash: readHashString(
      record,
      "userDeviceStateHash",
      "referenced user device head",
    ),
    userKeyEpoch,
    keyFingerprint: readHashString(
      record,
      "keyFingerprint",
      "referenced user device head",
    ),
  };
}

export function normalizeReferencedUserDeviceHeads(
  values: readonly unknown[],
): ReferencedUserDeviceHead[] {
  const normalizedValues = values
    .map(normalizeReferencedUserDeviceHead)
    .sort((left, right) =>
      compareCanonicalStrings(
        referencedUserDeviceKey(left),
        referencedUserDeviceKey(right),
      ),
    );

  let previousKey: string | null = null;
  for (const userHead of normalizedValues) {
    const userKey = referencedUserDeviceKey(userHead);
    if (previousKey === userKey) {
      throwVerification(
        "duplicate_entry",
        "referencedUserDeviceHeads contains a duplicate user",
      );
    }
    previousKey = userKey;
  }

  return normalizedValues;
}
