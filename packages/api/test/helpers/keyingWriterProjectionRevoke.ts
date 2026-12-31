import type {
  ContainerGrantSubjectType,
  VerifiedContainerKekState,
} from "@tearleads/crypto";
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

export async function buildRootRevokeRequest(input: {
  readonly previous: AccessManifestBundleWire;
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
  const revokedGrant = input.revokedGrant ?? {
    subjectId: input.revokedUser?.userId,
    subjectType: "user" as const,
  };
  if (!revokedGrant.subjectId) {
    throw new Error("buildRootRevokeRequest requires a revoked grant");
  }
  const filtered = filterRevokedContainerState(
    previous.state,
    input.previousKekState.recipientTargets,
    {
      subjectId: revokedGrant.subjectId,
      subjectType: revokedGrant.subjectType,
    },
  );
  const body = {
    containerKeyPublicKey:
      containerWrappingPublicKeyForTest(containerKeyEpochId),
    eventType: "container.revoke" as const,
    parentManifestHash: null,
    containerKeyEpochId,
    keyringHash: await computeContainerKekKeyringHash(keyring),
    predecessorBridgeHash:
      await computeContainerKekPredecessorBridgeHash(predecessorBridge),
    referencedUserDeviceHeads: filtered.referencedUserDeviceHeads,
    subjectType: revokedGrant.subjectType,
    subjectId: revokedGrant.subjectId,
  };
  const { bundle, keyEpoch, request, wraps } =
    await assembleContainerRotationRequest({
      body,
      buildWraps: (nextBundle) =>
        filtered.remainingTargets.map((recipientTarget) =>
          createContainerKeyWrapForRecipientTarget({
            containerKeyEpochId,
            recipientTarget,
            wrapManifestHash: nextBundle.manifestHash,
          }),
        ),
      containerManifestHistory: [input.previous],
      dependencyManifestHashes: [input.previous.manifestHash],
      keyring,
      nextStatePatch: {
        directGrants: filtered.directGrants,
        referencedPrincipalHeads: filtered.referencedPrincipalHeads,
        referencedUserDeviceHeads: filtered.referencedUserDeviceHeads,
      },
      parentKekState: null,
      predecessorBridge,
      previous: input.previous,
      previousContainerPath: [input.previous],
      previousKekState: input.previousKekState,
      principalPolicies,
      signEvent: (eventInput) =>
        createSignedAccessEvent({ ...eventInput, objectKind: "container" }),
      signer: input.signer,
      userRecipientKeys: userRecipientKeysFromRecipientTargets(
        filtered.remainingTargets,
      ),
    });
  const kekState = await verifyKekState({
    bundle,
    keyEpoch,
    principalPolicies,
    userRecipientKeys: userRecipientKeysFromRecipientTargets(
      filtered.remainingTargets,
    ),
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
