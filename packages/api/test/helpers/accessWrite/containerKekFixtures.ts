import type {
  ContainerUserRecipientKey,
  VerifiedContainerAccessManifest,
  VerifiedContainerKekState,
} from "@tearleads/crypto";
import {
  createContainerKekPredecessorBridge,
  verifyContainerKekState,
} from "@tearleads/crypto";
import { createTestContainerKekKeyring } from "../containers/containerKekMaterial";
import {
  createContainerKekStoreKeyEpoch,
  createContainerKekStoreKeyWrap,
} from "../containers/containerKekStoreFixtures";

export async function verifyUserContainerKekState(input: {
  readonly manifest: VerifiedContainerAccessManifest;
  readonly createdByManifest?: VerifiedContainerAccessManifest;
  readonly containerManifestHistory?: readonly VerifiedContainerAccessManifest[];
  readonly keyEpoch: number;
  readonly userWraps: readonly {
    readonly userKey: ContainerUserRecipientKey;
    readonly wrapManifestHash?: string;
  }[];
}): Promise<VerifiedContainerKekState> {
  const keyEpoch = await createContainerKekStoreKeyEpoch({
    manifest: input.manifest,
    keyEpoch: input.keyEpoch,
    ...(input.createdByManifest !== undefined
      ? { createdByManifest: input.createdByManifest }
      : {}),
  });
  const wraps = await Promise.all(
    input.userWraps.map(({ userKey, wrapManifestHash }) =>
      createContainerKekStoreKeyWrap({
        containerKeyEpochId: keyEpoch.id,
        recipientId: userKey.userId,
        recipientKeyEpochId: userKey.recipientKeyEpochId,
        recipientKeyFingerprint: userKey.recipientKeyFingerprint,
        wrapManifestHash: wrapManifestHash ?? input.manifest.manifestHash,
      }),
    ),
  );
  const verified = await verifyContainerKekState({
    containerManifest: input.manifest,
    keyEpoch,
    userRecipientKeys: input.userWraps.map(({ userKey }) => userKey),
    wraps,
    ...(input.containerManifestHistory !== undefined
      ? { containerManifestHistory: [...input.containerManifestHistory] }
      : {}),
  });
  if (!verified.ok) {
    throw verified.error;
  }
  return verified.value;
}

export async function createContainerRotationArtifacts(input: {
  readonly containerId: string;
  readonly keyEpoch: number;
  readonly oldKey: Uint8Array;
  readonly oldKeyEpochId: string;
  readonly newKey: Uint8Array;
  readonly newKeyEpochId: string;
}) {
  const predecessorBridge = await createContainerKekPredecessorBridge({
    containerId: input.containerId,
    predecessorContainerKey: input.oldKey,
    predecessorContainerKeyEpochId: input.oldKeyEpochId,
    successorContainerKey: input.newKey,
    successorContainerKeyEpochId: input.newKeyEpochId,
  });
  const keyring = await createTestContainerKekKeyring({
    containerId: input.containerId,
    keyEpoch: input.keyEpoch,
    retiringContainerKey: input.oldKey,
    retiringContainerKeyEpochId: input.oldKeyEpochId,
    successorContainerKey: input.newKey,
    successorContainerKeyEpochId: input.newKeyEpochId,
  });
  return { predecessorBridge, keyring };
}
