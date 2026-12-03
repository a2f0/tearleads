import {
  generateSigningSeedAndKeyPair,
  signPrincipalState,
} from "@tearleads/crypto";
import type { PutPrincipalPolicyRequest } from "@tearleads/validators/request";
import { parseOrganizationAuthorityDescriptor } from "../../../src/data/principalContracts/organizationAuthorityDescriptor";
import { principalPolicyReferenceFromBundle } from "../../../src/data/principalContracts/principalPolicyAdminSigners";
import {
  buildOrganizationGroupDirectoryPolicyRequest,
  replaceOrganizationGroupHead,
} from "../../../src/data/principals/organizationGroupDirectoryRequest";
import type { AcknowledgedPrincipalCurrentInput } from "../../../src/workflows/organizations/principalMutations/retainAcknowledgedPrincipalCurrents";
import { captureAcknowledgedPrincipalPredecessor } from "../../../src/workflows/principals/acknowledgements/acknowledgedPrincipalPredecessor";
import type { signedAuthorityRecoveryHistory } from "../data/principalAuthorityRecovery";
import {
  policyBundleAfterMutation,
  policyReceiptFromBundle,
  principalPolicyBundleFromState,
} from "../data/principalPolicyFixtures";
import { createSyntheticUserEncryptionKeyTarget } from "../data/userEncryptionKeyFixtures";
import { currentPolicyPublicationFixture } from "./currentPolicyPublication";

export async function initialCurrentPublicationFixture(
  history: Awaited<ReturnType<typeof signedAuthorityRecoveryHistory>>,
  wrongSigner = false,
) {
  const f = await currentPolicyPublicationFixture(history);
  try {
    let initial = await history.createGroup(
      "New current group",
      false,
      history.admin,
    );
    const {
      createdAt: _createdAt,
      stateHash: _stateHash,
      ...state
    } = initial.currentState;
    const request: PutPrincipalPolicyRequest = {
      state,
      encryptedPayload: { ciphertext: initial.currentPayload.ciphertext },
      projection: initial.currentProjection,
      grants: initial.currentGrants,
      memberEnvelopes: initial.currentMemberEnvelopes.envelopes,
    };
    if (wrongSigner) {
      request.state = await signPrincipalState(
        state,
        generateSigningSeedAndKeyPair().signingPrivateKey,
      );
      initial = await principalPolicyBundleFromState({
        ...request,
        createdAt: initial.currentState.createdAt,
      });
    }
    const head = principalPolicyReferenceFromBundle(initial);
    const identity = await history.resolveTrustedUserIdentity(
      history.signerUserId,
    );
    if (!identity) throw new Error("Missing signer");
    const descriptor = parseOrganizationAuthorityDescriptor(
      history.directory.currentPayload.ciphertext,
    );
    const directoryRequest = await buildOrganizationGroupDirectoryPolicyRequest(
      {
        currentPolicy: history.directory,
        currentUserSecretKey: null,
        descriptor,
        groupHeads: replaceOrganizationGroupHead({
          descriptor,
          nextHead: head,
        }),
        adminProjection: history.admin.currentProjection,
        adminUserEncryptionKeys: [
          await createSyntheticUserEncryptionKeyTarget({
            publicKey: identity.encapsulationPublicKey,
            userId: identity.userId,
          }),
        ],
        adminUsers: [identity],
        signerUserId: history.signerUserId,
        signingFingerprint: identity.signingKeyFingerprint,
        signingKeyPair: history.signingKeyPair,
      },
    );
    const entries: AcknowledgedPrincipalCurrentInput[] = [
      {
        initialGroup: true,
        predecessor: null,
        recovery: { ...f.groupRecovery, expectedHead: head },
        request,
        response: policyReceiptFromBundle({
          ...initial,
          containerMutations: [],
        }),
      },
      {
        recovery: f.organizationRecovery,
        predecessor: await captureAcknowledgedPrincipalPredecessor(
          f.organizationRecovery,
        ),
        request: directoryRequest,
        response: policyReceiptFromBundle(
          await policyBundleAfterMutation({
            previous: history.directory,
            mutation: directoryRequest,
          }),
        ),
      },
    ];
    return { ...f, initial, publication: { ...f.publication, entries } };
  } catch (error) {
    f.close();
    throw error;
  }
}
