import type { PrincipalPolicyExternalAuthority } from "@tearleads/crypto";
import type {
  PrincipalContainerGrantRequest,
  PutPrincipalPolicyRequest,
} from "@tearleads/validators/request";
import { signedGroupPolicyRequest } from "../../../data/principals/principalPolicyRequest";
import { isDirectGroupAdmin } from "./groupMutationAuthorization";
import {
  type BuildGroupMembershipMutationInput,
  withVerifiedGroupMutation,
} from "./groupPolicyMutationEvidence";

function requireExternalAuthority(
  authority: PrincipalPolicyExternalAuthority | undefined,
): PrincipalPolicyExternalAuthority {
  if (!authority) {
    throw new Error("External principal authority could not be verified");
  }
  return authority;
}

/** Signs a complete successor grant projection without rotating group key material. */
export async function buildSetGroupContainerGrantPolicyRequest(
  input: BuildGroupMembershipMutationInput & {
    readonly accessLevel: PrincipalContainerGrantRequest["accessLevel"];
    readonly containerId: string;
  },
): Promise<PutPrincipalPolicyRequest> {
  return withVerifiedGroupMutation(input, async (input) => {
    const grants = [
      ...input.currentPolicy.currentGrants.filter(
        (grant) => grant.containerId !== input.containerId,
      ),
      { accessLevel: input.accessLevel, containerId: input.containerId },
    ];
    return signedGroupPolicyRequest({
      currentPolicy: input.currentPolicy,
      encapsulationPublicKey:
        input.currentPolicy.currentState.encapsulationPublicKey,
      externalAuthority: isDirectGroupAdmin(
        input.currentPolicy,
        input.signerUserId,
      )
        ? null
        : requireExternalAuthority(input.externalAuthority).currentHead,
      keyEpoch: input.currentPolicy.currentState.keyEpoch,
      keyFingerprint: input.currentPolicy.currentState.keyFingerprint,
      grants,
      memberEnvelopes: input.currentPolicy.currentMemberEnvelopes.envelopes,
      payloadCiphertext: input.currentPolicy.currentPayload.ciphertext,
      principalId: input.currentPolicy.currentState.principalId,
      projection: input.currentPolicy.currentProjection,
      signedAt: new Date().toISOString(),
      signerDeviceId: input.signerDeviceId,
      signerUserId: input.signerUserId,
      signingFingerprint: input.signingFingerprint,
      signingKeyPair: input.signingKeyPair,
    });
  });
}
