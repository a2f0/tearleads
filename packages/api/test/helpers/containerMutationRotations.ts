import {
  type ContainerGrantSubjectType,
  computeContainerKekPredecessorBridgeHash,
  type VerifiedAccessEvent,
  type VerifiedContainerKekState,
  type VerifiedPrincipalPolicy,
} from "@tearleads/crypto";
import { containerWrappingPublicKeyForTest } from "@tearleads/crypto/container-wrapping-test-fixtures";
import type { TestUser } from "@tearleads/test-utils";
import type {
  AccessManifestBundleWire,
  ContainerMutationRequest,
} from "@tearleads/validators/request";
import {
  asVerifiedContainerManifest,
  type ContainerEventSigner,
  type ContainerEventSignInput,
  createManifestBundle,
  filterRevokedContainerState,
  loadPrincipalPoliciesForContainerPaths,
  signAccessEventForTest,
} from "./containerEventWire";
import {
  createTestContainerKekId,
  createTestContainerKekPredecessorBridge,
  createTestRotationKeyring,
} from "./containerKekMaterial";
import { buildTargetWraps } from "./containerKeying";
import { refreshContainerMutationPrincipal } from "./containerMutationPrincipalRefresh";
import { assembleContainerRotationRequest } from "./containerMutationWire";

export {
  asVerifiedContainerManifest,
  createManifestBundle,
  loadPrincipalPoliciesForContainerPaths,
};

export async function createSignedContainerEvent(
  input: ContainerEventSignInput,
): Promise<VerifiedAccessEvent> {
  const verifiedEvent = await signAccessEventForTest({
    ...input,
    objectKind: "container",
    signedAt: "2026-04-26T12:00:00.000Z",
  });

  if (!verifiedEvent.ok) {
    throw verifiedEvent.error;
  }

  return verifiedEvent.value;
}

async function createRotationArtifacts(
  containerId: string,
  previousKekState: VerifiedContainerKekState,
) {
  const containerKeyEpochId = await createTestContainerKekId(
    containerId,
    previousKekState.containerKeyEpoch + 1,
  );
  const predecessorBridge = await createTestContainerKekPredecessorBridge({
    containerId,
    predecessorContainerKeyEpochId: previousKekState.containerKeyEpochId,
    successorContainerKeyEpochId: containerKeyEpochId,
  });
  const { keyring, keyringHash } = await createTestRotationKeyring({
    containerId,
    retiringKeyEpoch: previousKekState.containerKeyEpoch,
    retiringContainerKeyEpochId: previousKekState.containerKeyEpochId,
    successorContainerKeyEpochId: containerKeyEpochId,
  });
  return {
    containerKeyEpochId,
    keyring,
    keyringHash,
    predecessorBridge,
    predecessorBridgeHash:
      await computeContainerKekPredecessorBridgeHash(predecessorBridge),
  };
}

export async function buildRevokeRequest(input: {
  readonly parentKekState: VerifiedContainerKekState | null;
  readonly previous: AccessManifestBundleWire;
  readonly previousContainerPath: readonly AccessManifestBundleWire[];
  readonly previousKekState: VerifiedContainerKekState;
  readonly revokedGrant?: {
    readonly subjectId: string;
    readonly subjectType: ContainerGrantSubjectType;
  };
  readonly revokedUser?: TestUser;
  readonly signer: TestUser;
}): Promise<ContainerMutationRequest> {
  const previous = asVerifiedContainerManifest(input.previous);
  const principalPolicies = await loadPrincipalPoliciesForContainerPaths([
    input.previousContainerPath,
  ]);
  const artifacts = await createRotationArtifacts(
    previous.state.containerId,
    input.previousKekState,
  );
  const revokedGrant = input.revokedGrant ?? {
    subjectType: "user" as const,
    subjectId: input.revokedUser?.userId,
  };
  if (!revokedGrant.subjectId) {
    throw new Error("buildRevokeRequest requires a revoked grant");
  }
  const filtered = filterRevokedContainerState(
    previous.state,
    input.previousKekState.recipientTargets,
    {
      subjectId: revokedGrant.subjectId,
      subjectType: revokedGrant.subjectType,
    },
  );
  const parentManifestHash =
    input.previousContainerPath.at(-2)?.manifestHash ?? null;
  const body = {
    containerKeyPublicKey: containerWrappingPublicKeyForTest(
      artifacts.containerKeyEpochId,
    ),
    eventType: "container.revoke" as const,
    parentManifestHash,
    containerKeyEpochId: artifacts.containerKeyEpochId,
    keyringHash: artifacts.keyringHash,
    predecessorBridgeHash: artifacts.predecessorBridgeHash,
    referencedUserDeviceHeads: filtered.referencedUserDeviceHeads,
    subjectType: revokedGrant.subjectType,
    subjectId: revokedGrant.subjectId,
  };
  const { userRecipientKeys } = refreshContainerMutationPrincipal({
    currentPrincipalPolicies: principalPolicies,
    currentRecipientTargets: filtered.remainingTargets,
    currentReferencedPrincipalHeads: previous.state.referencedPrincipalHeads,
  });

  const { request } = await assembleContainerRotationRequest({
    body,
    buildWraps: (bundle) =>
      buildTargetWraps(
        artifacts.containerKeyEpochId,
        input.parentKekState,
        filtered.remainingTargets,
        bundle.manifestHash,
      ),
    keyring: artifacts.keyring,
    nextStatePatch: {
      parentManifestHash,
      directGrants: filtered.directGrants,
      referencedPrincipalHeads: filtered.referencedPrincipalHeads,
      referencedUserDeviceHeads: filtered.referencedUserDeviceHeads,
    },
    parentKekState: input.parentKekState,
    predecessorBridge: artifacts.predecessorBridge,
    previous: input.previous,
    previousContainerPath: input.previousContainerPath,
    previousKekState: input.previousKekState,
    principalPolicies,
    signEvent: createSignedContainerEvent,
    signer: input.signer,
    userRecipientKeys,
  });
  return request;
}

export async function buildRekeyRequest(input: {
  readonly parentKekState: VerifiedContainerKekState;
  readonly previous: AccessManifestBundleWire;
  readonly previousContainerPath: readonly AccessManifestBundleWire[];
  readonly previousKekState: VerifiedContainerKekState;
  readonly replacementPrincipalPolicy?: VerifiedPrincipalPolicy | undefined;
  readonly signer: TestUser;
}): Promise<ContainerMutationRequest> {
  const previous = asVerifiedContainerManifest(input.previous);
  const currentPrincipalPolicies = await loadPrincipalPoliciesForContainerPaths(
    [input.previousContainerPath],
  );
  const {
    principalPolicies,
    recipientTargets,
    referencedPrincipalHeads,
    userRecipientKeys,
  } = refreshContainerMutationPrincipal({
    currentPrincipalPolicies,
    currentRecipientTargets: input.previousKekState.recipientTargets,
    currentReferencedPrincipalHeads: previous.state.referencedPrincipalHeads,
    replacementPrincipalPolicy: input.replacementPrincipalPolicy,
  });
  const artifacts = await createRotationArtifacts(
    previous.state.containerId,
    input.previousKekState,
  );
  const parentManifestHash =
    input.previousContainerPath.at(-2)?.manifestHash ?? null;
  const body = {
    containerKeyPublicKey: containerWrappingPublicKeyForTest(
      artifacts.containerKeyEpochId,
    ),
    eventType: "container.rekey" as const,
    parentManifestHash,
    containerKeyEpochId: artifacts.containerKeyEpochId,
    keyringHash: artifacts.keyringHash,
    predecessorBridgeHash: artifacts.predecessorBridgeHash,
    referencedPrincipalHeads,
    referencedUserDeviceHeads: previous.state.referencedUserDeviceHeads,
  };

  const { request } = await assembleContainerRotationRequest({
    body,
    buildWraps: (bundle) =>
      buildTargetWraps(
        artifacts.containerKeyEpochId,
        input.parentKekState,
        recipientTargets,
        bundle.manifestHash,
      ),
    keyring: artifacts.keyring,
    nextStatePatch: {
      parentManifestHash,
      referencedPrincipalHeads,
    },
    parentKekState: input.parentKekState,
    predecessorBridge: artifacts.predecessorBridge,
    previous: input.previous,
    previousContainerPath: input.previousContainerPath,
    previousKekState: input.previousKekState,
    principalPolicies,
    signEvent: createSignedContainerEvent,
    signer: input.signer,
    userRecipientKeys,
  });
  return request;
}

export interface ContainerMoveRequestInput {
  readonly destinationParent: AccessManifestBundleWire;
  readonly destinationParentKekState: VerifiedContainerKekState;
  readonly destinationParentPath: readonly AccessManifestBundleWire[];
  readonly previous: AccessManifestBundleWire;
  readonly previousContainerPath: readonly AccessManifestBundleWire[];
  readonly previousKekState: VerifiedContainerKekState;
  readonly signer: TestUser;
}

export async function assembleContainerMoveMutation(
  input: ContainerMoveRequestInput & {
    readonly buildWraps: (
      containerKeyEpochId: string,
      wrapManifestHash: string,
    ) => ReturnType<typeof buildTargetWraps>;
    readonly signEvent: ContainerEventSigner;
    readonly userRecipientKeys: ReturnType<
      typeof refreshContainerMutationPrincipal
    >["userRecipientKeys"];
  },
): Promise<ContainerMutationRequest> {
  const previous = asVerifiedContainerManifest(input.previous);
  const destinationParent = asVerifiedContainerManifest(
    input.destinationParent,
  );
  const principalPolicies = await loadPrincipalPoliciesForContainerPaths([
    input.previousContainerPath,
    input.destinationParentPath,
  ]);
  const artifacts = await createRotationArtifacts(
    previous.state.containerId,
    input.previousKekState,
  );
  const body = {
    containerKeyPublicKey: containerWrappingPublicKeyForTest(
      artifacts.containerKeyEpochId,
    ),
    eventType: "container.move" as const,
    parentContainerId: destinationParent.state.containerId,
    parentManifestHash: input.destinationParent.manifestHash,
    containerKeyEpochId: artifacts.containerKeyEpochId,
    keyringHash: artifacts.keyringHash,
    predecessorBridgeHash: artifacts.predecessorBridgeHash,
    referencedUserDeviceHeads: previous.state.referencedUserDeviceHeads,
  };

  const { request } = await assembleContainerRotationRequest({
    body,
    buildWraps: (bundle) =>
      input.buildWraps(artifacts.containerKeyEpochId, bundle.manifestHash),
    destinationParentPath: input.destinationParentPath,
    keyring: artifacts.keyring,
    nextStatePatch: {
      parentContainerId: destinationParent.state.containerId,
      parentManifestHash: input.destinationParent.manifestHash,
    },
    parentKekState: input.destinationParentKekState,
    predecessorBridge: artifacts.predecessorBridge,
    previous: input.previous,
    previousContainerPath: input.previousContainerPath,
    previousKekState: input.previousKekState,
    principalPolicies,
    signEvent: input.signEvent,
    signer: input.signer,
    userRecipientKeys: input.userRecipientKeys,
  });
  return request;
}

export async function buildMoveRequest(
  input: ContainerMoveRequestInput,
): Promise<ContainerMutationRequest> {
  const previous = asVerifiedContainerManifest(input.previous);
  const { userRecipientKeys } = refreshContainerMutationPrincipal({
    currentPrincipalPolicies: [],
    currentRecipientTargets: input.previousKekState.recipientTargets,
    currentReferencedPrincipalHeads: previous.state.referencedPrincipalHeads,
  });
  return assembleContainerMoveMutation({
    ...input,
    buildWraps: (containerKeyEpochId, wrapManifestHash) =>
      buildTargetWraps(
        containerKeyEpochId,
        input.destinationParentKekState,
        input.previousKekState.recipientTargets,
        wrapManifestHash,
      ),
    signEvent: createSignedContainerEvent,
    userRecipientKeys,
  });
}
