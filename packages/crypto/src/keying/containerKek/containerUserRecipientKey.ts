import { MAX_USER_KEY_EPOCH } from "@tearleads/validators/util";
import {
  assertExactKeys,
  readHashString,
  readPositiveInteger,
  readString,
  throwVerification,
} from "../core/shared";
import {
  deriveUserRecipientKeyEpochId,
  userDeviceChainMatchesReference,
} from "../userDeviceState/userDeviceHead";
import type {
  ReferencedUserDeviceHead,
  UserDeviceChainProgress,
} from "../userDeviceState/userDeviceStateTypes";
import type { ContainerUserRecipientKey } from "./containerKekTypes";

export function normalizeContainerUserRecipientKey(
  value: unknown,
): ContainerUserRecipientKey {
  const record = assertExactKeys(
    value,
    [
      "recipientKeyEpochId",
      "recipientKeyFingerprint",
      "userDeviceStateHash",
      "userId",
      "userKeyEpoch",
    ],
    "container user recipient key",
  );
  const userKeyEpoch = readPositiveInteger(
    record,
    "userKeyEpoch",
    "container user recipient key",
  );
  if (userKeyEpoch > MAX_USER_KEY_EPOCH) {
    throwVerification(
      "invalid_shape",
      "container user recipient key.userKeyEpoch exceeds maximum",
    );
  }
  const key: ContainerUserRecipientKey = {
    userId: readString(record, "userId", "container user recipient key"),
    userDeviceStateHash: readHashString(
      record,
      "userDeviceStateHash",
      "container user recipient key",
    ),
    userKeyEpoch,
    recipientKeyEpochId: readString(
      record,
      "recipientKeyEpochId",
      "container user recipient key",
    ),
    recipientKeyFingerprint: readHashString(
      record,
      "recipientKeyFingerprint",
      "container user recipient key",
    ),
  };
  if (key.recipientKeyEpochId !== deriveUserRecipientKeyEpochId(key)) {
    throwVerification(
      "invalid_shape",
      "Container user recipient key epoch must match its user, epoch, and device state hash",
    );
  }
  return key;
}

export function containerUserRecipientKeyFromHead(
  head: ReferencedUserDeviceHead,
): ContainerUserRecipientKey {
  return {
    userId: head.userId,
    userDeviceStateHash: head.userDeviceStateHash,
    userKeyEpoch: head.userKeyEpoch,
    recipientKeyEpochId: deriveUserRecipientKeyEpochId(head),
    recipientKeyFingerprint: head.keyFingerprint,
  };
}

/**
 * Verifies a cited user device head against a verified user device chain via
 * `resolveUserEncryptionKey` and returns the matching container recipient key.
 */
export function resolveContainerUserRecipientKey(
  progress: UserDeviceChainProgress,
  reference: ReferencedUserDeviceHead,
): ContainerUserRecipientKey | null {
  if (!userDeviceChainMatchesReference({ progress, reference })) {
    return null;
  }
  return containerUserRecipientKeyFromHead(reference);
}
