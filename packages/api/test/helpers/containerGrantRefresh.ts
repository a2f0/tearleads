import type {
  VerifiedContainerKekState,
  VerifiedPrincipalPolicy,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type {
  AccessManifestBundleWire,
  ContainerMutationRequest,
} from "@tearleads/validators/request";
import {
  asVerifiedContainerManifest,
  loadPrincipalPoliciesForContainerPaths,
} from "./containerEventWire";
import { createContainerKeyWrapForRecipientTarget } from "./containerKeying";
import { refreshContainerMutationPrincipal } from "./containerMutationPrincipalRefresh";
import { createSignedContainerEvent } from "./containerMutationRotations";
import { assembleContainerGrantRequest } from "./containerMutationWire";

export async function buildPrincipalGrantRefreshRequest(input: {
  readonly parentKekState: VerifiedContainerKekState | null;
  readonly previous: AccessManifestBundleWire;
  readonly previousContainerPath: readonly AccessManifestBundleWire[];
  readonly previousKekState: VerifiedContainerKekState;
  readonly replacementPrincipalPolicy: VerifiedPrincipalPolicy;
  readonly signer: TestUser;
}): Promise<ContainerMutationRequest> {
  const previous = asVerifiedContainerManifest(input.previous);
  const currentPrincipalPolicies = await loadPrincipalPoliciesForContainerPaths(
    [input.previousContainerPath],
  );
  const refreshed = refreshContainerMutationPrincipal({
    currentPrincipalPolicies,
    currentRecipientTargets: input.previousKekState.recipientTargets,
    currentReferencedPrincipalHeads: previous.state.referencedPrincipalHeads,
    replacementPrincipalPolicy: input.replacementPrincipalPolicy,
  });
  const replacementGrant = previous.state.directGrants.find(
    (grant) =>
      grant.subjectType === input.replacementPrincipalPolicy.principalType &&
      grant.subjectId === input.replacementPrincipalPolicy.principalId,
  );
  const replacementHead = refreshed.referencedPrincipalHeads.find(
    (head) =>
      head.principalType === input.replacementPrincipalPolicy.principalType &&
      head.principalId === input.replacementPrincipalPolicy.principalId,
  );
  if (!replacementGrant || !replacementHead) {
    throw new Error("Expected container grant for replacement principal");
  }

  const { request } = await assembleContainerGrantRequest({
    buildWraps: (wrapManifestHash) =>
      refreshed.recipientTargets.map((recipientTarget) =>
        createContainerKeyWrapForRecipientTarget({
          containerKeyEpochId: input.previousKekState.containerKeyEpochId,
          recipientTarget,
          wrapManifestHash,
        }),
      ),
    dependencyManifestHashes: [input.previous.manifestHash],
    grant: replacementGrant,
    parentKekState: input.parentKekState,
    previous: input.previous,
    previousContainerPath: input.previousContainerPath,
    previousKekState: input.previousKekState,
    principalPolicies: refreshed.principalPolicies,
    referencedPrincipalHead: replacementHead,
    referencedPrincipalHeads: refreshed.referencedPrincipalHeads,
    referencedUserDeviceHead: null,
    signEvent: createSignedContainerEvent,
    signer: input.signer,
    userRecipientKeys: refreshed.userRecipientKeys,
  });
  return request;
}
