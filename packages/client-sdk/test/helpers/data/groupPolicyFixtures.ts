import {
  computeUserIdentityBundleFingerprint,
  encryptGroupMetadata,
  type generateKemSeedAndKeyPair,
  toFingerprint,
  wrapDekForRecipients,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import type { PrincipalPolicyBundleResponse } from "@tearleads/validators/response";
import type { ContainerMutationAuthor } from "../../../src/data/containers/shared/types";
import { testGroupMetadataKey } from "./groupMetadata";

import { signedPrincipalPolicyBundle } from "./principalPolicyFixtures";
import { TEST_SYNTHETIC_USER_DEVICE_STATE_HASH } from "./userEncryptionKeyFixtures";

export async function createSuccessorGroupPolicyBundle(input: {
  readonly author: ContainerMutationAuthor;
  readonly groupId: string;
  readonly groupKem: ReturnType<typeof generateKemSeedAndKeyPair>;
  readonly keyEpoch?: number | undefined;
  readonly memberPublicKey: Uint8Array;
  readonly memberSigningPublicKey?: Uint8Array;
  readonly previousBundle: PrincipalPolicyBundleResponse;
  readonly signedAt: string;
  readonly signerUserId?: string | undefined;
  readonly name?: string | undefined;
  readonly userId: string;
}): Promise<PrincipalPolicyBundleResponse> {
  const previousMember = input.previousBundle.currentProjection.find(
    (member) => member.userId === input.userId,
  );
  let identityBundleFingerprint = previousMember?.identityBundleFingerprint;
  if (!identityBundleFingerprint) {
    if (!input.memberSigningPublicKey)
      throw new Error("New fixture member needs its signing public key");
    identityBundleFingerprint = await computeUserIdentityBundleFingerprint({
      identityTrustDomain: "https://api.example.test",
      userId: input.userId,
      signingPublicKey: input.memberSigningPublicKey,
      encapsulationPublicKey: input.memberPublicKey,
    });
  }
  const previousState = input.previousBundle.currentState;
  const version = previousState.version + 1;
  const keyEpoch = input.keyEpoch ?? previousState.keyEpoch + 1;
  const [wrappedMember] = await wrapDekForRecipients(input.groupKem.secretKey, [
    input.memberPublicKey,
  ]);
  if (!wrappedMember) {
    throw new Error("Expected group member envelope");
  }

  return signedPrincipalPolicyBundle({
    memberEnvelopes: [
      {
        userId: input.userId,
        userDeviceStateHash: TEST_SYNTHETIC_USER_DEVICE_STATE_HASH,
        userKeyEpoch: 1,
        memberKeyFingerprint: wrappedMember.keyFingerprint,
        kemCipherText: bytesToBase64(wrappedMember.kemCipherText),
        wrappedKey: bytesToBase64(wrappedMember.wrappedKey),
      },
    ],
    payloadCiphertext:
      input.name === undefined
        ? input.previousBundle.currentPayload.ciphertext
        : await encryptGroupMetadata({
            key: testGroupMetadataKey(input.author.organizationId),
            groupId: input.groupId,
            name: input.name,
          }),
    previousStates: [
      ...input.previousBundle.previousStates,
      {
        state: input.previousBundle.currentState,
        projection: input.previousBundle.currentProjection,
        grants: input.previousBundle.currentGrants,
      },
    ],
    projection: [
      {
        identityBundleFingerprint,
        userId: input.userId,
        role: "admin" as const,
      },
    ],
    signing: {
      principalType: "group",
      principalId: input.groupId,
      version,
      prevStateHash: previousState.stateHash,
      keyEpoch,
      encapsulationPublicKey: bytesToBase64(input.groupKem.publicKey),
      keyFingerprint: await toFingerprint(input.groupKem.publicKey),
      externalAuthority: null,
      signedAt: input.signedAt,
      signerDeviceId: "root",
      signerUserId: input.signerUserId ?? input.userId,
      signerUserKeyFingerprint: input.author.signerKeyFingerprint,
      grants: input.previousBundle.currentGrants,
    },
    signingPrivateKey: input.author.signerPrivateKey,
  });
}
