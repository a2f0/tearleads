import { expect, test } from "bun:test";
import {
  computeUserIdentityBundleFingerprint,
  encryptGroupMetadata,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  toFingerprint,
  unwrapDek,
  wrapDekForRecipients,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { testGroupMetadataKey } from "../../../../test/helpers/data/groupMetadata";
import { policyBundleFromInitialRequest } from "../../../../test/helpers/data/principalPolicyFixtures";
import { createTestTrustedUserIdentity } from "../../../../test/helpers/data/trustedUserIdentity";
import { createSyntheticUserEncryptionKeyTarget } from "../../../../test/helpers/data/userEncryptionKeyFixtures";
import { toRecipientEntries } from "../../../data/principals/principalPolicyRecipients";
import { signedGroupPolicyRequest } from "../../../data/principals/principalPolicyRequest";
import { attachSecretKeyRefresh } from "../../../data/shared/unwrapSecretKeys";
import { buildAddGroupUserPolicyRequest } from "./groupPolicyRequests";

test("adding a member refreshes a stale cached chain and preserves the secret-key refresh hook", async () => {
  const adminEpoch1Kem = generateKemSeedAndKeyPair();
  const adminEpoch2Kem = generateKemSeedAndKeyPair();
  const memberKem = generateKemSeedAndKeyPair();
  const signingKeyPair = generateSigningSeedAndKeyPair();
  const signingFingerprint = await toFingerprint(
    signingKeyPair.signingPublicKey,
  );
  const groupKem = generateKemSeedAndKeyPair();
  const [epoch2Envelope] = await wrapDekForRecipients(groupKem.secretKey, [
    adminEpoch2Kem.publicKey,
  ]);
  if (!epoch2Envelope) throw new Error("Expected epoch-2 group envelope");

  const admin = createTestTrustedUserIdentity({
    userId: "admin",
    encapsulationPublicKey: adminEpoch1Kem.publicKey,
    encapsulationKeyFingerprint: await toFingerprint(adminEpoch1Kem.publicKey),
    signingPublicKey: signingKeyPair.signingPublicKey,
    signingKeyFingerprint: signingFingerprint,
  });
  const member = createTestTrustedUserIdentity({
    userId: "member",
    encapsulationPublicKey: memberKem.publicKey,
    encapsulationKeyFingerprint: await toFingerprint(memberKem.publicKey),
    signingPublicKey: signingKeyPair.signingPublicKey,
    signingKeyFingerprint: signingFingerprint,
  });
  const adminEpoch1Target = await createSyntheticUserEncryptionKeyTarget({
    publicKey: adminEpoch1Kem.publicKey,
    userDeviceStateHash: "1".repeat(64),
    userId: admin.userId,
    userKeyEpoch: 1,
  });
  const adminEpoch2Target = await createSyntheticUserEncryptionKeyTarget({
    publicKey: adminEpoch2Kem.publicKey,
    userDeviceStateHash: "2".repeat(64),
    userId: admin.userId,
    userKeyEpoch: 2,
  });

  const currentPolicy = await policyBundleFromInitialRequest({
    groupId: "group",
    initialGroupPolicy: await signedGroupPolicyRequest({
      encapsulationPublicKey: bytesToBase64(groupKem.publicKey),
      externalAuthority: null,
      grants: [],
      keyEpoch: 1,
      keyFingerprint: await toFingerprint(groupKem.publicKey),
      memberEnvelopes: [
        {
          userId: admin.userId,
          userDeviceStateHash: adminEpoch2Target.userDeviceStateHash,
          userKeyEpoch: 2,
          memberKeyFingerprint: adminEpoch2Target.keyFingerprint,
          kemCipherText: bytesToBase64(epoch2Envelope.kemCipherText),
          wrappedKey: bytesToBase64(epoch2Envelope.wrappedKey),
        },
      ],
      payloadCiphertext: await encryptGroupMetadata({
        key: testGroupMetadataKey(),
        groupId: "group",
        name: "Operators",
      }),
      principalId: "group",
      projection: [
        {
          userId: admin.userId,
          role: "admin",
          identityBundleFingerprint:
            await computeUserIdentityBundleFingerprint(admin),
        },
      ],
      signedAt: new Date().toISOString(),
      signerUserId: admin.userId,
      signingFingerprint,
      signingKeyPair,
    }),
  });

  let chainRefreshes = 0;
  let secretKeyRefreshes = 0;
  const heldSecretKeys = attachSecretKeyRefresh(
    [adminEpoch1Kem.secretKey],
    async () => {
      secretKeyRefreshes += 1;
      return [adminEpoch2Kem.secretKey, adminEpoch1Kem.secretKey];
    },
  );

  const request = await buildAddGroupUserPolicyRequest({
    currentPolicy,
    currentPolicySignerPublicKeys: [
      {
        userId: admin.userId,
        signingKeyFingerprint: signingFingerprint,
        signingPublicKey: signingKeyPair.signingPublicKey,
      },
    ],
    currentUsers: [admin],
    currentUserEncryptionKeys: [adminEpoch1Target],
    currentUserSecretKey: heldSecretKeys,
    refreshCurrentUserEncryptionKeys: async () => {
      chainRefreshes += 1;
      return [adminEpoch2Target];
    },
    signerUserId: admin.userId,
    signingFingerprint,
    signingKeyPair,
    targetUser: member,
    targetUserEncryptionKey: await createSyntheticUserEncryptionKeyTarget({
      publicKey: memberKem.publicKey,
      userId: member.userId,
    }),
  });

  // Kept group keyEpoch 1 (no downgrade rotation!) and refreshed held secret keys on miss.
  expect(chainRefreshes).toBe(1);
  expect(secretKeyRefreshes).toBe(1);
  expect(request.state.keyEpoch).toBe(1);
  expect(request.state.keyFingerprint).toBe(
    currentPolicy.currentState.keyFingerprint,
  );
  const memberSecret = await unwrapDek(
    toRecipientEntries(request.memberEnvelopes),
    memberKem.secretKey,
  );
  expect(memberSecret).toEqual(groupKem.secretKey);
});
