import type {
  ContainerKekKeyringEntry,
  ContainerKeyEpoch,
  VerifiedContainerAccessManifest,
  VerifiedContainerKekState,
  VerifiedPrincipalPolicy,
} from "@tearleads/crypto";
import {
  computeContainerKekKeyringHash,
  computeContainerKekPredecessorBridgeHash,
  deriveContainerKekWrappingPublicKey,
  deriveUserRecipientKeyEpochId,
  verifyContainerKekState,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type {
  AccessManifestBundleWire,
  ContainerMutationRequest,
} from "@tearleads/validators/request";
import {
  asVerifiedContainerManifest,
  type ContainerEventSignInput,
  signAccessEventForTest,
  toContainerManifestBundleWire,
} from "./containerEventWire";
import {
  createTestContainerKekKeyring,
  createTestContainerKekMaterial,
  createTestContainerKekPredecessorBridge,
} from "./containerKekMaterial";
import { createContainerKeyWrapForRecipientTarget } from "./containerKeying";
import { refreshContainerMutationPrincipal } from "./containerMutationPrincipalRefresh";
import { assembleContainerRotationRequest } from "./containerMutationWire";

interface ContainerRekeyFixture {
  readonly bundle: AccessManifestBundleWire | VerifiedContainerAccessManifest;
  readonly kekState: VerifiedContainerKekState;
  readonly keyringEntries?: readonly ContainerKekKeyringEntry[];
  readonly plaintextKek?: Uint8Array | undefined;
  readonly principalPolicies?: readonly VerifiedPrincipalPolicy[];
}

export interface BuiltContainerRekeyMutation {
  readonly bundle: AccessManifestBundleWire;
  readonly container: {
    readonly bundle: VerifiedContainerAccessManifest;
    readonly kekState: VerifiedContainerKekState;
    readonly keyringEntries: readonly ContainerKekKeyringEntry[];
    readonly plaintextKek: Uint8Array;
    readonly principalPolicies?: readonly VerifiedPrincipalPolicy[];
  };
  readonly kekState: VerifiedContainerKekState;
  readonly keyringEntries: readonly ContainerKekKeyringEntry[];
  readonly plaintextKek: Uint8Array;
  readonly request: ContainerMutationRequest;
}

async function signContainerRekeyEvent(input: ContainerEventSignInput) {
  const verified = await signAccessEventForTest({
    ...input,
    objectKind: "container",
    signedAt: "2026-04-27T12:00:00.000Z",
  });

  if (!verified.ok) {
    throw verified.error;
  }

  return verified.value;
}

export function appendUnexpectedUserWrapToRekey(
  request: ContainerMutationRequest,
): void {
  const keyEpoch = request.keyEpoch as unknown as ContainerKeyEpoch;
  const unexpectedUserId = "unexpected-rekey-user";
  const unexpectedFingerprint = "0".repeat(64);
  request.wraps = [
    ...request.wraps,
    {
      containerKeyEpochId: keyEpoch.id,
      recipientKind: "user",
      recipientId: unexpectedUserId,
      recipientKeyEpochId: deriveUserRecipientKeyEpochId({
        userId: unexpectedUserId,
        userDeviceStateHash: unexpectedFingerprint,
        userKeyEpoch: 1,
      }),
      recipientKeyFingerprint: unexpectedFingerprint,
      kemCipherText: `kem:${keyEpoch.id}:${unexpectedUserId}`,
      wrappedKey: `wrapped:${keyEpoch.id}:${unexpectedUserId}`,
      wrapManifestHash: request.expectedManifestHash,
    },
  ];
}

export async function buildRootContainerRekeyMutation(input: {
  readonly previous: ContainerRekeyFixture;
  readonly replacementPrincipalPolicy?: VerifiedPrincipalPolicy | undefined;
  readonly signer: TestUser;
}): Promise<BuiltContainerRekeyMutation> {
  const previous = asVerifiedContainerManifest(input.previous.bundle);
  const previousBundle = toContainerManifestBundleWire(previous);
  const nextKeyEpoch = input.previous.kekState.containerKeyEpoch + 1;
  const { containerKeyEpochId, plaintextKek } =
    await createTestContainerKekMaterial({
      containerId: previous.state.containerId,
      keyEpoch: nextKeyEpoch,
    });
  const retiringKey =
    input.previous.plaintextKek ?? crypto.getRandomValues(new Uint8Array(32));
  const predecessorBridge = await createTestContainerKekPredecessorBridge({
    containerId: previous.state.containerId,
    predecessorContainerKey: retiringKey,
    predecessorContainerKeyEpochId: input.previous.kekState.containerKeyEpochId,
    successorContainerKey: plaintextKek,
    successorContainerKeyEpochId: containerKeyEpochId,
  });
  const keyring = await createTestContainerKekKeyring({
    containerId: previous.state.containerId,
    keyEpoch: nextKeyEpoch,
    predecessorEntries: input.previous.keyringEntries ?? [],
    retiringContainerKey: retiringKey,
    retiringContainerKeyEpochId: input.previous.kekState.containerKeyEpochId,
    successorContainerKey: plaintextKek,
    successorContainerKeyEpochId: containerKeyEpochId,
  });
  const keyringEntries: ContainerKekKeyringEntry[] = [
    ...(input.previous.keyringEntries ?? []),
    {
      containerKeyEpochId: input.previous.kekState.containerKeyEpochId,
      keyMaterial: retiringKey,
    },
  ];
  const refreshed = refreshContainerMutationPrincipal({
    currentPrincipalPolicies: input.previous.principalPolicies ?? [],
    currentRecipientTargets: input.previous.kekState.recipientTargets,
    currentReferencedPrincipalHeads: previous.state.referencedPrincipalHeads,
    replacementPrincipalPolicy: input.replacementPrincipalPolicy,
  });
  const body = {
    containerKeyPublicKey: await deriveContainerKekWrappingPublicKey({
      containerId: previous.state.containerId,
      keyMaterial: plaintextKek,
    }),
    eventType: "container.rekey" as const,
    parentManifestHash: null,
    containerKeyEpochId,
    keyringHash: await computeContainerKekKeyringHash(keyring),
    predecessorBridgeHash:
      await computeContainerKekPredecessorBridgeHash(predecessorBridge),
    referencedPrincipalHeads: refreshed.referencedPrincipalHeads,
    referencedUserDeviceHeads: previous.state.referencedUserDeviceHeads,
  };
  const { bundle, keyEpoch, request, wraps } =
    await assembleContainerRotationRequest({
      body,
      buildWraps: (nextBundle) =>
        refreshed.recipientTargets.map((recipientTarget) =>
          createContainerKeyWrapForRecipientTarget({
            containerKeyEpochId,
            recipientTarget,
            wrapManifestHash: nextBundle.manifestHash,
          }),
        ),
      dependencyManifestHashes: [previous.manifestHash],
      keyring,
      nextStatePatch: {
        referencedPrincipalHeads: refreshed.referencedPrincipalHeads,
      },
      predecessorBridge,
      previous: previousBundle,
      previousContainerPath: [previousBundle],
      previousKekState: input.previous.kekState,
      principalPolicies: refreshed.principalPolicies,
      signEvent: signContainerRekeyEvent,
      signer: input.signer,
      userRecipientKeys: refreshed.userRecipientKeys,
    });
  const verifiedKekState = await verifyContainerKekState({
    containerManifest: asVerifiedContainerManifest(bundle),
    keyEpoch,
    principalPolicies: refreshed.principalPolicies,
    userRecipientKeys: refreshed.userRecipientKeys,
    wraps,
  });

  if (!verifiedKekState.ok) {
    throw verifiedKekState.error;
  }

  const verifiedBundle = bundle as unknown as VerifiedContainerAccessManifest;
  return {
    bundle,
    container: {
      bundle: verifiedBundle,
      kekState: verifiedKekState.value,
      keyringEntries,
      plaintextKek,
      principalPolicies: refreshed.principalPolicies,
    },
    kekState: verifiedKekState.value,
    keyringEntries,
    plaintextKek,
    request,
  };
}
