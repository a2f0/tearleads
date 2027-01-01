import type {
  ContainerUserRecipientKey,
  VerifiedContainerAccessManifest,
  VerifiedContainerKekState,
} from "@tearleads/crypto";
import {
  createContainerKekPredecessorBridge,
  verifyContainerKekState,
} from "@tearleads/crypto";
import {
  createTestContainerKekKeyring,
  createTestContainerKekMaterial,
} from "../containers/containerKekMaterial";
import {
  createContainerKekStoreKeyEpoch,
  createContainerKekStoreKeyWrap,
  createContainerKekStoreManifestFixture,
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

type DirectGrants = Parameters<
  typeof createContainerKekStoreManifestFixture
>[0]["directGrants"];

/** A container's first manifest and the one that rotates it to key epoch 2. */
export async function createContainerRotationManifests(input: {
  readonly currentGrants: DirectGrants;
  readonly previousGrants: DirectGrants;
  readonly saltPrefix: string;
}) {
  const containerId = crypto.randomUUID();
  const organizationId = crypto.randomUUID();
  const { containerKeyEpochId: oldKeyEpochId, plaintextKek: oldKey } =
    await createTestContainerKekMaterial({ containerId, keyEpoch: 1 });
  const { containerKeyEpochId: newKeyEpochId, plaintextKek: newKey } =
    await createTestContainerKekMaterial({ containerId, keyEpoch: 2 });
  const previousManifest = await createContainerKekStoreManifestFixture({
    containerId,
    containerKeyEpochId: oldKeyEpochId,
    organizationId,
    directGrants: input.previousGrants,
    salt: `${input.saltPrefix}-previous`,
  });
  const currentManifest = await createContainerKekStoreManifestFixture({
    containerId,
    containerKeyEpochId: newKeyEpochId,
    organizationId,
    epoch: 2,
    previousManifestHash: previousManifest.manifestHash,
    directGrants: input.currentGrants,
    salt: `${input.saltPrefix}-current`,
  });
  return {
    containerId,
    currentManifest,
    newKey,
    newKeyEpochId,
    oldKey,
    oldKeyEpochId,
    organizationId,
    previousManifest,
  };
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
