import type { VerifiedContainerKekState } from "@tearleads/crypto";
import {
  computeContainerKekKeyringHash,
  computeContainerKekPredecessorBridgeHash,
} from "@tearleads/crypto";
import { containerWrappingPublicKeyForTest } from "@tearleads/crypto/container-wrapping-test-fixtures";
import type { TestUser } from "@tearleads/test-utils";
import type {
  AccessManifestBundleWire,
  ContainerMutationRequest,
} from "@tearleads/validators/request";
import {
  asVerifiedContainerManifest,
  filterRevokedContainerState,
  loadPrincipalPoliciesForContainerPaths,
  type RevokedSubject,
} from "./containers/containerEventWire";
import {
  createTestContainerKekKeyring,
  createTestContainerKekMaterial,
  createTestContainerKekPredecessorBridge,
  createTestFillerKeyringEntries,
} from "./containers/containerKekMaterial";
import {
  createContainerKeyWrapForRecipientTarget,
  userRecipientKeysFromKekTargets,
  userRecipientKeysFromRecipientTargets,
} from "./containers/containerKeying";
import { assembleContainerRotationRequest } from "./containers/containerMutationWire";
import {
  createSignedAccessEvent,
  verifyKekState,
} from "./keyingWriterProjectionKit";

export async function buildRootRevokeRequest(
  input: RevokedSubject & {
    readonly previous: AccessManifestBundleWire;
    readonly previousKekState: VerifiedContainerKekState;
    readonly signer: TestUser;
  },
): Promise<ContainerMutationRequest> {
  const previous = asVerifiedContainerManifest(input.previous);
  const principalPolicies = await loadPrincipalPoliciesForContainerPaths([
    [input.previous],
  ]);
  const nextKeyEpoch = input.previousKekState.containerKeyEpoch + 1;
  const { containerKeyEpochId, plaintextKek } =
    await createTestContainerKekMaterial({
      containerId: previous.state.containerId,
      keyEpoch: nextKeyEpoch,
    });
  const retiringKey = crypto.getRandomValues(new Uint8Array(32));
  const predecessorBridge = await createTestContainerKekPredecessorBridge({
    containerId: previous.state.containerId,
    predecessorContainerKey: retiringKey,
    predecessorContainerKeyEpochId: input.previousKekState.containerKeyEpochId,
    successorContainerKey: plaintextKek,
    successorContainerKeyEpochId: containerKeyEpochId,
  });
  const keyring = await createTestContainerKekKeyring({
    containerId: previous.state.containerId,
    keyEpoch: nextKeyEpoch,
    predecessorEntries: await createTestFillerKeyringEntries({
      containerId: previous.state.containerId,
      count: nextKeyEpoch - 2,
    }),
    retiringContainerKey: retiringKey,
    retiringContainerKeyEpochId: input.previousKekState.containerKeyEpochId,
    successorContainerKey: plaintextKek,
    successorContainerKeyEpochId: containerKeyEpochId,
  });
  const { remainingState, remainingTargets, revokedGrant } =
    filterRevokedContainerState(input);
  const body = {
    containerKeyPublicKey:
      containerWrappingPublicKeyForTest(containerKeyEpochId),
    eventType: "container.revoke" as const,
    parentManifestHash: null,
    containerKeyEpochId,
    keyringHash: await computeContainerKekKeyringHash(keyring),
    predecessorBridgeHash:
      await computeContainerKekPredecessorBridgeHash(predecessorBridge),
    referencedUserDeviceHeads: remainingState.referencedUserDeviceHeads,
    ...revokedGrant,
  };
  const { bundle, keyEpoch, request, wraps } =
    await assembleContainerRotationRequest({
      body,
      buildWraps: (nextBundle) =>
        remainingTargets.map((recipientTarget) =>
          createContainerKeyWrapForRecipientTarget({
            containerKeyEpochId,
            recipientTarget,
            wrapManifestHash: nextBundle.manifestHash,
          }),
        ),
      containerManifestHistory: [input.previous],
      dependencyManifestHashes: [input.previous.manifestHash],
      keyring,
      nextStatePatch: remainingState,
      parentKekState: null,
      predecessorBridge,
      previous: input.previous,
      previousContainerPath: [input.previous],
      previousKekState: input.previousKekState,
      principalPolicies,
      signEvent: (eventInput) =>
        createSignedAccessEvent({ ...eventInput, objectKind: "container" }),
      signer: input.signer,
      userRecipientKeys:
        userRecipientKeysFromRecipientTargets(remainingTargets),
    });
  const kekState = await verifyKekState({
    bundle,
    keyEpoch,
    principalPolicies,
    userRecipientKeys: userRecipientKeysFromRecipientTargets(remainingTargets),
    wraps,
  });

  return {
    ...request,
    wraps: kekState.wraps as unknown as Record<string, unknown>[],
    userRecipientKeys: userRecipientKeysFromKekTargets(
      kekState,
    ) as unknown as Record<string, unknown>[],
  };
}
