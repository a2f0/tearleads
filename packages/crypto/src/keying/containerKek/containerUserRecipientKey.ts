import { deriveUserRecipientKeyEpochId } from "../userDeviceState/userDeviceHead";
import type { ReferencedUserDeviceHead } from "../userDeviceState/userDeviceStateTypes";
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
