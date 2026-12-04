import {
  createUserKeyEpochSecret,
  deriveUserEncryptionKeyPair,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  generateUserDeviceKeys,
  type UserDeviceKeys,
} from "@tearleads/crypto";

export type TestUser = {
  signing: ReturnType<typeof generateSigningSeedAndKeyPair>;
  kem: ReturnType<typeof generateKemSeedAndKeyPair>;
  device: UserDeviceKeys;
  userKeyEpochSecret: Uint8Array;
  userEncryptionKem: ReturnType<typeof deriveUserEncryptionKeyPair>;
  userDeviceStateHash: string;
  userKeyEpoch: number;
  fingerprint: string;
  rootContainerId: string;
  userId: string;
  token: string;
};

export function createTestUser(): TestUser {
  const userKeyEpochSecret = createUserKeyEpochSecret();
  return {
    signing: generateSigningSeedAndKeyPair(),
    kem: generateKemSeedAndKeyPair(),
    device: generateUserDeviceKeys(),
    userKeyEpochSecret,
    userEncryptionKem: deriveUserEncryptionKeyPair(userKeyEpochSecret),
    userDeviceStateHash: "",
    userKeyEpoch: 1,
    fingerprint: "",
    rootContainerId: "",
    userId: "",
    token: "",
  };
}
