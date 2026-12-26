import { fixtureHash } from "../core/canonical.testFixtures";
import type {
  ContainerKeyEpoch,
  ContainerKeyWrap,
  VerifiedAttachmentBinding,
  VerifiedBlobKekTargets,
  VerifiedContainerAccessManifest,
  VerifiedContainerKekState,
  VerifiedDocumentKekTargets,
  VerifiedDocumentLinkSetManifest,
} from "../index";
import {
  containerUserRecipientKeyFromHead,
  deriveBlobKekTargets,
  deriveDocumentKekTargets,
  verifyContainerKekState,
} from "../index";
import { createContainerUserRecipientKey } from "./containerUserRecipientKey.testFixtures";

export async function createContainerKeyEpochFixture(input: {
  readonly createdByManifest?: VerifiedContainerAccessManifest;
  readonly keyEpoch?: number;
  readonly manifest: VerifiedContainerAccessManifest;
  readonly parentContainerKeyEpochId?: string | null;
}): Promise<ContainerKeyEpoch> {
  const createdByManifest = input.createdByManifest ?? input.manifest;

  if (!input.manifest.state.containerKeyEpochId) {
    throw new Error("Container manifest fixture is missing a key epoch id");
  }

  return {
    id: input.manifest.state.containerKeyEpochId,
    containerId: input.manifest.state.containerId,
    keyEpoch: input.keyEpoch ?? 1,
    accessManifestHash: createdByManifest.manifestHash,
    parentContainerKeyEpochId: input.parentContainerKeyEpochId ?? null,
    createdByEventHash: createdByManifest.event.eventHash,
    createdByManifestHash: createdByManifest.manifestHash,
  };
}

export async function createContainerKeyWrap(input: {
  readonly containerKeyEpochId: string;
  readonly recipientKind: ContainerKeyWrap["recipientKind"];
  readonly recipientId: string;
  readonly recipientKeyEpochId: string;
  readonly recipientKeyFingerprint: string;
  readonly wrapManifestHash: string;
}): Promise<ContainerKeyWrap> {
  const [kemHash, wrappedHash] = await Promise.all([
    fixtureHash(`${input.recipientId}:kem`),
    fixtureHash(`${input.recipientId}:wrapped`),
  ]);
  const {
    containerKeyEpochId,
    recipientKind,
    recipientId,
    recipientKeyEpochId,
    recipientKeyFingerprint,
    wrapManifestHash,
  } = input;
  return {
    containerKeyEpochId,
    recipientKind,
    recipientId,
    recipientKeyEpochId,
    recipientKeyFingerprint,
    kemCipherText: `kem:${kemHash}`,
    wrappedKey: `wrapped:${wrappedHash}`,
    wrapManifestHash,
  };
}

export async function createVerifiedContainerKekStateFixture(input: {
  readonly manifest: VerifiedContainerAccessManifest;
  readonly recipientUserId: string;
  readonly recipientUserIds?: readonly string[];
}): Promise<VerifiedContainerKekState> {
  const keyEpoch = await createContainerKeyEpochFixture({
    manifest: input.manifest,
  });
  const recipientUserIds = input.recipientUserIds ?? [input.recipientUserId];
  const recipientKeys = await Promise.all(
    recipientUserIds.map(async (userId) => {
      const head = input.manifest.state.referencedUserDeviceHeads.find(
        (entry) => entry.userId === userId,
      );
      return head
        ? containerUserRecipientKeyFromHead(head)
        : createContainerUserRecipientKey(userId);
    }),
  );
  const wrapUser = ({
    userId,
    recipientKeyEpochId,
    recipientKeyFingerprint,
  }: (typeof recipientKeys)[number]) =>
    createContainerKeyWrap({
      containerKeyEpochId: keyEpoch.id,
      recipientKind: "user",
      recipientId: userId,
      recipientKeyEpochId,
      recipientKeyFingerprint,
      wrapManifestHash: input.manifest.manifestHash,
    });
  const result = await verifyContainerKekState({
    containerManifest: input.manifest,
    keyEpoch,
    userRecipientKeys: recipientKeys,
    wraps: await Promise.all(recipientKeys.map(wrapUser)),
  });

  if (!result.ok) {
    throw result.error;
  }

  return result.value;
}

export async function deriveRequiredDocumentKekTargets(input: {
  readonly containerKekStates: readonly VerifiedContainerKekState[];
  readonly documentManifest: VerifiedDocumentLinkSetManifest;
  readonly linkedContainerManifests: readonly VerifiedContainerAccessManifest[];
}): Promise<VerifiedDocumentKekTargets> {
  const result = await deriveDocumentKekTargets(input);
  if (!result.ok) {
    throw result.error;
  }

  return result.value;
}

export async function deriveRequiredBlobKekTargets(input: {
  readonly activeBindings: readonly VerifiedAttachmentBinding[];
  readonly blobId: string;
  readonly containerKekStates: readonly VerifiedContainerKekState[];
  readonly documentManifests: readonly VerifiedDocumentLinkSetManifest[];
  readonly linkedContainerManifests: readonly VerifiedContainerAccessManifest[];
}): Promise<VerifiedBlobKekTargets> {
  const result = await deriveBlobKekTargets(input);
  if (!result.ok) {
    throw result.error;
  }

  return result.value;
}
