import {
  type ContainerAccessEventBody,
  type ContainerAccessManifestState,
  type ContainerKekRecipientTarget,
  type ContainerUserRecipientKey,
  computeContainerKekPredecessorBridgeHash,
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
  createManifestBundle,
  createSignedContainerEvent,
  filterRevokedContainerState,
  loadPrincipalPoliciesForContainerPaths,
  type RevokedSubject,
} from "./containerEventWire";
import {
  createTestContainerKekId,
  createTestContainerKekPredecessorBridge,
  createTestRotationKeyring,
} from "./containerKekMaterial";
import {
  buildTargetWraps,
  userRecipientKeysFromKekTargets,
} from "./containerKeying";
import { refreshContainerMutationPrincipal } from "./containerMutationPrincipalRefresh";
import { assembleContainerRotationRequest } from "./containerMutationWire";

export {
  asVerifiedContainerManifest,
  createManifestBundle,
  createSignedContainerEvent,
  loadPrincipalPoliciesForContainerPaths,
};

/** The head a rotation replaces, and who signs the replacement. */
interface RotatedHead {
  readonly previous: AccessManifestBundleWire;
  readonly previousContainerPath: readonly AccessManifestBundleWire[];
  readonly previousKekState: VerifiedContainerKekState;
  readonly signer: TestUser;
}

/** A successor key for the head, with the event fields that commit to it. */
async function createSuccessorKey({ previous, previousKekState }: RotatedHead) {
  const { containerId } = asVerifiedContainerManifest(previous).state;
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
    commitment: {
      containerKeyEpochId,
      containerKeyPublicKey:
        containerWrappingPublicKeyForTest(containerKeyEpochId),
      keyringHash,
      predecessorBridgeHash:
        await computeContainerKekPredecessorBridgeHash(predecessorBridge),
    },
    keyring,
    predecessorBridge,
  };
}

type SuccessorKey = Awaited<ReturnType<typeof createSuccessorKey>>;
type KeyCommitmentField = keyof SuccessorKey["commitment"];
type WithoutKeyCommitment<Body> = Body extends unknown
  ? Omit<Body, KeyCommitmentField>
  : never;

/** Signs `body` as the event that gives the head a successor key. */
async function rotateContainer(
  head: RotatedHead,
  rotation: {
    readonly body: WithoutKeyCommitment<
      Extract<
        ContainerAccessEventBody,
        {
          eventType: "container.move" | "container.rekey" | "container.revoke";
        }
      >
    >;
    readonly buildWraps: (
      containerKeyEpochId: string,
      wrapManifestHash: string,
    ) => ReturnType<typeof buildTargetWraps>;
    readonly destinationParentPath?: readonly AccessManifestBundleWire[];
    readonly nextStatePatch: Partial<ContainerAccessManifestState>;
    readonly parentKekState: VerifiedContainerKekState | null;
    readonly principalPolicies: readonly VerifiedPrincipalPolicy[];
    readonly signEvent?: ContainerEventSigner;
    readonly userRecipientKeys: readonly ContainerUserRecipientKey[];
  },
): Promise<ContainerMutationRequest> {
  const { commitment, keyring, predecessorBridge } =
    await createSuccessorKey(head);
  const { request } = await assembleContainerRotationRequest({
    signEvent: createSignedContainerEvent,
    ...rotation,
    body: { ...rotation.body, ...commitment },
    buildWraps: (bundle) =>
      rotation.buildWraps(commitment.containerKeyEpochId, bundle.manifestHash),
    keyring,
    predecessorBridge,
    previous: head.previous,
    previousContainerPath: head.previousContainerPath,
    previousKekState: head.previousKekState,
    signer: head.signer,
  });
  return request;
}

/** Wraps the successor key for its parent and for `targets`. */
function wrapsFor(
  parentKekState: VerifiedContainerKekState | null,
  targets: readonly ContainerKekRecipientTarget[],
) {
  return (containerKeyEpochId: string, wrapManifestHash: string) =>
    buildTargetWraps(
      containerKeyEpochId,
      parentKekState,
      targets,
      wrapManifestHash,
    );
}

function parentManifestHashOf(head: RotatedHead): string | null {
  return head.previousContainerPath.at(-2)?.manifestHash ?? null;
}

export async function buildRevokeRequest(
  input: RotatedHead &
    RevokedSubject & {
      readonly parentKekState: VerifiedContainerKekState | null;
    },
): Promise<ContainerMutationRequest> {
  const { state } = asVerifiedContainerManifest(input.previous);
  const principalPolicies = await loadPrincipalPoliciesForContainerPaths([
    input.previousContainerPath,
  ]);
  const { remainingState, remainingTargets, revokedGrant } =
    filterRevokedContainerState(input);
  const { userRecipientKeys } = refreshContainerMutationPrincipal({
    currentPrincipalPolicies: principalPolicies,
    currentRecipientTargets: remainingTargets,
    currentReferencedPrincipalHeads: state.referencedPrincipalHeads,
  });
  const parentManifestHash = parentManifestHashOf(input);
  return rotateContainer(input, {
    body: {
      eventType: "container.revoke",
      parentManifestHash,
      referencedUserDeviceHeads: remainingState.referencedUserDeviceHeads,
      ...revokedGrant,
    },
    buildWraps: wrapsFor(input.parentKekState, remainingTargets),
    nextStatePatch: { parentManifestHash, ...remainingState },
    parentKekState: input.parentKekState,
    principalPolicies,
    userRecipientKeys,
  });
}

export async function buildRekeyRequest(
  input: RotatedHead & {
    readonly parentKekState: VerifiedContainerKekState;
    readonly replacementPrincipalPolicy?: VerifiedPrincipalPolicy | undefined;
  },
): Promise<ContainerMutationRequest> {
  const { state } = asVerifiedContainerManifest(input.previous);
  const {
    principalPolicies,
    recipientTargets,
    referencedPrincipalHeads,
    userRecipientKeys,
  } = refreshContainerMutationPrincipal({
    currentPrincipalPolicies: await loadPrincipalPoliciesForContainerPaths([
      input.previousContainerPath,
    ]),
    currentRecipientTargets: input.previousKekState.recipientTargets,
    currentReferencedPrincipalHeads: state.referencedPrincipalHeads,
    replacementPrincipalPolicy: input.replacementPrincipalPolicy,
  });
  const parentManifestHash = parentManifestHashOf(input);
  return rotateContainer(input, {
    body: {
      eventType: "container.rekey",
      parentManifestHash,
      referencedPrincipalHeads,
      referencedUserDeviceHeads: state.referencedUserDeviceHeads,
    },
    buildWraps: wrapsFor(input.parentKekState, recipientTargets),
    nextStatePatch: { parentManifestHash, referencedPrincipalHeads },
    parentKekState: input.parentKekState,
    principalPolicies,
    userRecipientKeys,
  });
}

export interface ContainerMoveRequestInput extends RotatedHead {
  readonly destinationParent: AccessManifestBundleWire;
  readonly destinationParentKekState: VerifiedContainerKekState;
  readonly destinationParentPath: readonly AccessManifestBundleWire[];
}

export async function assembleContainerMoveMutation(
  input: ContainerMoveRequestInput & {
    readonly buildWraps: ReturnType<typeof wrapsFor>;
    readonly signEvent: ContainerEventSigner;
    readonly userRecipientKeys: readonly ContainerUserRecipientKey[];
  },
): Promise<ContainerMutationRequest> {
  const { state } = asVerifiedContainerManifest(input.previous);
  const destination = {
    parentContainerId: asVerifiedContainerManifest(input.destinationParent)
      .state.containerId,
    parentManifestHash: input.destinationParent.manifestHash,
  };
  return rotateContainer(input, {
    body: {
      eventType: "container.move",
      ...destination,
      referencedUserDeviceHeads: state.referencedUserDeviceHeads,
    },
    buildWraps: input.buildWraps,
    destinationParentPath: input.destinationParentPath,
    nextStatePatch: destination,
    parentKekState: input.destinationParentKekState,
    principalPolicies: await loadPrincipalPoliciesForContainerPaths([
      input.previousContainerPath,
      input.destinationParentPath,
    ]),
    signEvent: input.signEvent,
    userRecipientKeys: input.userRecipientKeys,
  });
}

export async function buildMoveRequest(
  input: ContainerMoveRequestInput,
): Promise<ContainerMutationRequest> {
  return assembleContainerMoveMutation({
    ...input,
    buildWraps: wrapsFor(
      input.destinationParentKekState,
      input.previousKekState.recipientTargets,
    ),
    signEvent: createSignedContainerEvent,
    userRecipientKeys: userRecipientKeysFromKekTargets(input.previousKekState),
  });
}
