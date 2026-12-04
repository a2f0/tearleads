import { expect, test } from "bun:test";
import {
  computeUserIdentityBundleFingerprint,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  KeyingVerificationError,
  toFingerprint,
} from "@tearleads/crypto";
import { createTestTrustedUserIdentity } from "../../../../test/helpers/data/trustedUserIdentity";
import { createSyntheticUserEncryptionKeyTarget } from "../../../../test/helpers/data/userEncryptionKeyFixtures";
import { rewrapProjectionMemberEnvelopes } from "../../../data/principals/principalPolicyRecipients";

test("rotations refuse recipient identities that do not match the continuing member commitment", async () => {
  const signing = generateSigningSeedAndKeyPair();
  const kem = generateKemSeedAndKeyPair();
  const user = createTestTrustedUserIdentity({
    userId: "member",
    signingPublicKey: signing.signingPublicKey,
    signingKeyFingerprint: await toFingerprint(signing.signingPublicKey),
    encapsulationPublicKey: kem.publicKey,
    encapsulationKeyFingerprint: await toFingerprint(kem.publicKey),
  });
  const fingerprint = await computeUserIdentityBundleFingerprint(user);
  const replacement = createTestTrustedUserIdentity({
    ...user,
    signingPublicKey: generateSigningSeedAndKeyPair().signingPublicKey,
  });
  const input = {
    projection: [
      {
        userId: user.userId,
        role: "member" as const,
        identityBundleFingerprint: fingerprint,
      },
    ],
    secretKey: generateKemSeedAndKeyPair().secretKey,
  };
  const userEncryptionKey = await createSyntheticUserEncryptionKeyTarget({
    publicKey: kem.publicKey,
    userId: user.userId,
  });
  await expect(
    rewrapProjectionMemberEnvelopes({
      ...input,
      userEncryptionKeys: [userEncryptionKey],
      users: [replacement],
    }),
  ).rejects.toBeInstanceOf(KeyingVerificationError);
  await expect(
    rewrapProjectionMemberEnvelopes({
      ...input,
      userEncryptionKeys: [userEncryptionKey],
      users: [user],
    }),
  ).resolves.toHaveLength(1);
});
