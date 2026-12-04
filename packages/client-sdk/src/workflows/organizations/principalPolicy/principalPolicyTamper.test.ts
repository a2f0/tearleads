import { expect, test } from "bun:test";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import type { PrincipalPolicyBundleResponse } from "@tearleads/validators/response";
import { buildInitialGroupPolicyRequest } from "../../../../test/helpers/data/groupMetadata";
import { policyBundleFromInitialRequest } from "../../../../test/helpers/data/principalPolicyFixtures";
import {
  createFixtureUserIdentity,
  createTestTrustedUserIdentity,
} from "../../../../test/helpers/data/trustedUserIdentity";
import { createSyntheticUserEncryptionKeyTarget } from "../../../../test/helpers/data/userEncryptionKeyFixtures";
import { buildAddGroupUserPolicyRequest } from "../groupPolicy/groupPolicyRequests";

test("group mutation builders reject tampered server policy projections", async () => {
  const signingKeyPair = generateSigningSeedAndKeyPair();
  const creatorKem = generateKemSeedAndKeyPair();
  const targetKem = generateKemSeedAndKeyPair();
  const signerUserId = crypto.randomUUID();
  const targetUserId = crypto.randomUUID();
  const signingFingerprint = await toFingerprint(
    signingKeyPair.signingPublicKey,
  );
  const initialRequest = await buildInitialGroupPolicyRequest({
    identityTrustDomain: "https://api.example.test",
    creatorEncapsulationKeyPair: creatorKem,
    groupId: crypto.randomUUID(),
    name: "Operators",
    signerUserId,
    signingFingerprint,
    signingKeyPair,
  });
  const initialPolicy = await policyBundleFromInitialRequest(initialRequest);
  const injected = await createFixtureUserIdentity({
    userId: "server-injected-user",
  });
  const tamperedPolicy: PrincipalPolicyBundleResponse = {
    ...initialPolicy,
    currentProjection: [
      ...initialPolicy.currentProjection,
      {
        userId: injected.identity.userId,
        identityBundleFingerprint: injected.identityBundleFingerprint,
        role: "admin",
      },
    ],
  };
  const targetUser = createTestTrustedUserIdentity({
    userId: targetUserId,
    encapsulationPublicKey: targetKem.publicKey,
    encapsulationKeyFingerprint: await toFingerprint(targetKem.publicKey),
    signingKeyFingerprint: signingFingerprint,
    signingPublicKey: signingKeyPair.signingPublicKey,
  });
  const targetUserEncryptionKey = await createSyntheticUserEncryptionKeyTarget({
    publicKey: targetKem.publicKey,
    userId: targetUserId,
  });
  await expect(
    buildAddGroupUserPolicyRequest({
      currentPolicy: tamperedPolicy,
      currentPolicySignerPublicKeys: [
        {
          userId: signerUserId,
          signingKeyFingerprint: signingFingerprint,
          signingPublicKey: signingKeyPair.signingPublicKey,
        },
      ],
      currentUsers: [],
      currentUserEncryptionKeys: [],
      currentUserSecretKey: creatorKem.secretKey,
      localPolicyCheckpoint: null,
      signerUserId,
      signingFingerprint,
      signingKeyPair,
      targetUser,
      targetUserEncryptionKey,
    }),
  ).rejects.toMatchObject({
    code: "hash_mismatch",
    name: "KeyingVerificationError",
  });
});
