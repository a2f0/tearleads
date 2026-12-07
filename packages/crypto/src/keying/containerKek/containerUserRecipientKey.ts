import {
  deriveUserRecipientKeyEpochId,
  userDeviceChainMatchesReference,
} from "../userDeviceState/userDeviceHead";
import type {
  ReferencedUserDeviceHead,
  UserDeviceChainProgress,
} from "../userDeviceState/userDeviceStateTypes";
import type { ContainerUserRecipientKey } from "./containerKekTypes";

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
