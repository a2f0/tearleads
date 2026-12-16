import { toFingerprint } from "@tearleads/crypto";
import type { UserEncryptionKeyTarget } from "../../../src/data/trustedUserIdentity";

const TEST_SYNTHETIC_USER_DEVICE_STATE_HASH = "0".repeat(64);

/**
 * Creates a UserEncryptionKeyTarget directly from a userId and KEM public key
 * for unit tests that do not need a signed UserDeviceState chain.
 */
export async function createSyntheticUserEncryptionKeyTarget(input: {
  readonly userId: string;
  readonly publicKey: Uint8Array;
  readonly userDeviceStateHash?: string | undefined;
  readonly userKeyEpoch?: number | undefined;
}): Promise<UserEncryptionKeyTarget> {
  return {
    userId: input.userId,
    userDeviceStateHash:
      input.userDeviceStateHash ?? TEST_SYNTHETIC_USER_DEVICE_STATE_HASH,
    userKeyEpoch: input.userKeyEpoch ?? 1,
    keyFingerprint: await toFingerprint(input.publicKey),
    publicKey: input.publicKey,
  };
}
