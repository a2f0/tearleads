import { expect, test } from "bun:test";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import type { PutPrincipalPolicyRequest } from "@tearleads/validators/request";
import type { PrincipalPolicyBundleResponse } from "@tearleads/validators/response";
import { currentGroupMutationInput } from "../../../../test/helpers/data/currentGroupMutation";
import {
  buildInitialGroupPolicyRequest,
  readGroupPolicyPayloadName,
} from "../../../../test/helpers/data/groupMetadata";
import {
  policyBundleAfterMutation,
  policyBundleFromInitialRequest,
} from "../../../../test/helpers/data/principalPolicyFixtures";
import { createTestTrustedUserIdentity } from "../../../../test/helpers/data/trustedUserIdentity";
import { createSyntheticUserEncryptionKeyTarget } from "../../../../test/helpers/data/userEncryptionKeyFixtures";
import {
  buildAddGroupUserPolicyRequest,
  buildGroupAccessSetShrinkPolicyRequest,
  buildRemoveGroupUserPolicyRequest,
  buildSetGroupContainerGrantPolicyRequest,
} from "./groupPolicyRequests";

// Every successor state a group signs must carry the predecessor's display
// name forward: a mutation that dropped it would orphan the group, since no
// share could bind a name to it again.
test.each(["full", "current"])(
  "%s successor group policies carry the signed name forward",
  async (mode) => {
    const signingKeyPair = generateSigningSeedAndKeyPair();
    const signerKem = generateKemSeedAndKeyPair();
    const memberKem = generateKemSeedAndKeyPair();
    const memberSigning = generateSigningSeedAndKeyPair();
    const signerUserId = "signer-user";
    const memberUserId = "member-user";
    const signingFingerprint = await toFingerprint(
      signingKeyPair.signingPublicKey,
    );
    // Member envelopes are checked against the identity's real key fingerprint.
    const signerIdentity = createTestTrustedUserIdentity({
      encapsulationKeyFingerprint: await toFingerprint(signerKem.publicKey),
      encapsulationPublicKey: signerKem.publicKey,
      signingKeyFingerprint: signingFingerprint,
      signingPublicKey: signingKeyPair.signingPublicKey,
      userId: signerUserId,
    });
    const memberIdentity = createTestTrustedUserIdentity({
      encapsulationKeyFingerprint: await toFingerprint(memberKem.publicKey),
      encapsulationPublicKey: memberKem.publicKey,
      signingKeyFingerprint: await toFingerprint(
        memberSigning.signingPublicKey,
      ),
      signingPublicKey: memberSigning.signingPublicKey,
      userId: memberUserId,
    });
    const initialPolicy = await policyBundleFromInitialRequest(
      await buildInitialGroupPolicyRequest({
        identityTrustDomain: "https://api.example.test",
        creatorEncapsulationKeyPair: signerKem,
        groupId: "group-1",
        name: "Operators",
        signerUserId,
        signingFingerprint,
        signingKeyPair,
      }),
    );
    const base = async (currentPolicy: PrincipalPolicyBundleResponse) => {
      const input = {
        currentPolicy,
        currentPolicySignerPublicKeys: [
          {
            signingKeyFingerprint: signingFingerprint,
            signingPublicKey: signingKeyPair.signingPublicKey,
            userId: signerUserId,
          },
        ],
        currentUserSecretKey: signerKem.secretKey,
        localPolicyCheckpoint: null,
        signerUserId,
        signingFingerprint,
        signingKeyPair,
      };
      return mode === "current"
        ? {
            ...input,
            ...(await currentGroupMutationInput(
              currentPolicy,
              input.currentPolicySignerPublicKeys,
            )),
          }
        : input;
    };
    const successor = async (
      previous: PrincipalPolicyBundleResponse,
      mutation: PutPrincipalPolicyRequest,
    ): Promise<PrincipalPolicyBundleResponse> => {
      expect(mutation.encryptedPayload.ciphertext).toBe(
        previous.currentPayload.ciphertext,
      );
      const bundle = await policyBundleAfterMutation({ mutation, previous });
      expect(await readGroupPolicyPayloadName(bundle)).toBe("Operators");
      return bundle;
    };

    const signerEncryptionKey = await createSyntheticUserEncryptionKeyTarget({
      publicKey: signerIdentity.encapsulationPublicKey,
      userId: signerIdentity.userId,
    });
    const memberEncryptionKey = await createSyntheticUserEncryptionKeyTarget({
      publicKey: memberIdentity.encapsulationPublicKey,
      userId: memberIdentity.userId,
    });
    const withMember = await successor(
      initialPolicy,
      await buildAddGroupUserPolicyRequest({
        ...(await base(initialPolicy)),
        currentUserEncryptionKeys: [signerEncryptionKey],
        currentUsers: [signerIdentity],
        targetUser: memberIdentity,
        targetUserEncryptionKey: memberEncryptionKey,
      }),
    );
    const withGrant = await successor(
      withMember,
      await buildSetGroupContainerGrantPolicyRequest({
        ...(await base(withMember)),
        accessLevel: "read",
        containerId: "container-1",
      }),
    );
    const shrunk = await successor(
      withGrant,
      await buildGroupAccessSetShrinkPolicyRequest({
        ...(await base(withGrant)),
        currentUserEncryptionKeys: [signerEncryptionKey, memberEncryptionKey],
        currentUsers: [signerIdentity, memberIdentity],
        revokedContainerId: "container-1",
      }),
    );
    await successor(
      shrunk,
      await buildRemoveGroupUserPolicyRequest({
        ...(await base(shrunk)),
        remainingUserEncryptionKeys: [signerEncryptionKey],
        remainingUsers: [signerIdentity],
        removedUserId: memberUserId,
      }),
    );
  },
);
