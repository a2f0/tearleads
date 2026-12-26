import { fixtureHash } from "../core/canonical.testFixtures";
import type { ReferencedUserDeviceHead } from "../userDeviceState/userDeviceStateTypes";
import type { ContainerUserRecipientKey } from "./containerKekTypes";
import { containerUserRecipientKeyFromHead } from "./containerUserRecipientKey";

export async function createReferencedUserDeviceHead(
  userId: string,
  userKeyEpoch = 1,
): Promise<ReferencedUserDeviceHead> {
  const keyFingerprint = await fixtureHash(
    `${userId}-key-epoch-${userKeyEpoch}`,
  );
  const userDeviceStateHash = await fixtureHash(
    `${userId}-device-state-epoch-${userKeyEpoch}`,
  );
  return {
    userId,
    userDeviceStateHash,
    userKeyEpoch,
    keyFingerprint,
  };
}

export async function createContainerUserRecipientKey(
  userId: string,
  userKeyEpoch = 1,
): Promise<ContainerUserRecipientKey> {
  const head = await createReferencedUserDeviceHead(userId, userKeyEpoch);
  return containerUserRecipientKeyFromHead(head);
}
