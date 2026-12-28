import type {
  ContainerGrantPrincipalHead,
  ContainerKeyWrap,
  ContainerUserRecipientKey,
  VerifiedContainerKekState,
  VerifiedPrincipalPolicy,
} from "@tearleads/crypto";
import { derivePrincipalRecipientKeyEpochId } from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type {
  AccessManifestBundleWire,
  ContainerMutationRequest,
} from "@tearleads/validators/request";
import { signAndCheckContainerEvent } from "./containerCreateRequests";
import {
  asVerifiedContainerManifest,
  loadPrincipalPoliciesForContainerPaths,
  uniquePrincipalPolicies,
} from "./containerEventWire";
import { buildUserContainerGrantRequest } from "./containerGrantMutation";
import { createContainerKeyWrap } from "./containerKeying";
import { assembleContainerGrantRequest } from "./containerMutationWire";

export async function buildGrantRequest(input: {
  readonly parentKekState: VerifiedContainerKekState;
  readonly previous: AccessManifestBundleWire;
  readonly previousContainerPath: readonly AccessManifestBundleWire[];
  readonly previousKekState: VerifiedContainerKekState;
  readonly recipient: TestUser;
  readonly signer: TestUser;
}): Promise<ContainerMutationRequest> {
  return buildUserContainerGrantRequest({
    accessLevel: "read",
    parentKekState: input.parentKekState,
    previous: input.previous,
    previousContainerPath: input.previousContainerPath,
    previousKekState: input.previousKekState,
    recipient: input.recipient,
    signEvent: signAndCheckContainerEvent,
    signer: input.signer,
  });
}

export async function buildGroupGrantRequestWithBundle(input: {
  readonly accessLevel?: "admin" | "read" | "write";
  readonly containerManifestHistory?: readonly AccessManifestBundleWire[];
  readonly parentKekState: VerifiedContainerKekState | null;
  readonly previous: AccessManifestBundleWire;
  readonly previousContainerPath: readonly AccessManifestBundleWire[];
  readonly previousKekState: VerifiedContainerKekState;
  readonly principalPolicies?: readonly VerifiedPrincipalPolicy[];
  readonly principalPolicy: VerifiedPrincipalPolicy;
  readonly principalReference: ContainerGrantPrincipalHead;
  readonly signer: TestUser;
  readonly userRecipientKeys?: readonly ContainerUserRecipientKey[];
}): Promise<{
  readonly bundle: AccessManifestBundleWire;
  readonly request: ContainerMutationRequest;
}> {
  const previous = asVerifiedContainerManifest(input.previous);
  const loadedPolicies = await loadPrincipalPoliciesForContainerPaths([
    input.previousContainerPath,
  ]);
  const principalPolicies = uniquePrincipalPolicies([
    ...loadedPolicies.filter(
      (policy) =>
        policy.principalType !== input.principalPolicy.principalType ||
        policy.principalId !== input.principalPolicy.principalId,
    ),
    ...(input.principalPolicies ?? []),
    input.principalPolicy,
  ]);
  const grant = {
    subjectType: "group" as const,
    subjectId: input.principalReference.principalId,
    accessLevel: input.accessLevel ?? ("read" as const),
  };

  return assembleContainerGrantRequest({
    buildWraps: (wrapManifestHash) => [
      ...(input.previousKekState.wraps as readonly ContainerKeyWrap[]).filter(
        (existingWrap) =>
          existingWrap.recipientKind !== "group" ||
          existingWrap.recipientId !== input.principalReference.principalId,
      ),
      createContainerKeyWrap({
        containerKeyEpochId: input.previousKekState.containerKeyEpochId,
        recipientKind: "group",
        recipientId: input.principalReference.principalId,
        recipientKeyEpochId: derivePrincipalRecipientKeyEpochId(
          input.principalReference,
        ),
        recipientKeyFingerprint: input.principalReference.keyFingerprint,
        wrapManifestHash,
      }),
    ],
    ...(input.containerManifestHistory
      ? { containerManifestHistory: input.containerManifestHistory }
      : {}),
    directGrants: [
      ...previous.state.directGrants.filter(
        (existingGrant) =>
          existingGrant.subjectType !== grant.subjectType ||
          existingGrant.subjectId !== grant.subjectId,
      ),
      grant,
    ],
    grant,
    parentKekState: input.parentKekState ?? null,
    previous: input.previous,
    previousContainerPath: input.previousContainerPath,
    previousKekState: input.previousKekState,
    principalPolicies,
    referencedPrincipalHead: input.principalReference,
    referencedPrincipalHeads: [
      ...previous.state.referencedPrincipalHeads.filter(
        (existingHead) =>
          existingHead.principalType !==
            input.principalReference.principalType ||
          existingHead.principalId !== input.principalReference.principalId,
      ),
      input.principalReference,
    ],
    referencedUserDeviceHead: null,
    signEvent: signAndCheckContainerEvent,
    signer: input.signer,
    userRecipientKeys: input.userRecipientKeys ?? [],
  });
}

export async function buildGroupGrantRequest(
  input: Parameters<typeof buildGroupGrantRequestWithBundle>[0],
): Promise<ContainerMutationRequest> {
  const { request } = await buildGroupGrantRequestWithBundle(input);
  return request;
}
