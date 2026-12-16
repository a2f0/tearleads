import {
  type ContainerAccessEventBody,
  type ContainerAccessManifestState,
  type ContainerKeyWrap,
  compareCanonicalStrings,
  computeAccessManifestHash,
  computeContainerKekMaterialId,
  computeContainerKekRecipientTargetHash,
  computeContainerKeyEpochHash,
  computeDocumentContentKeyBundleHash,
  computeDocumentContentKeyTargetHash,
  DOCUMENT_CONTENT_KEY_KEM_WRAP_SUITE,
  deriveContainerAccessManifest,
  deriveContainerKekWrappingPublicKey,
  deriveDocumentContentKeyCommitment,
  deriveDocumentLinkSetManifest,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  type ReferencedPrincipalHead,
  type ReferencedUserDeviceHead,
  signDocumentContentKeyBundle,
  toFingerprint,
  upsertReferencedUserDeviceHead,
  type VerifiedContainerAccessManifest,
  type VerifiedDocumentLinkSetManifest,
} from "@tearleads/crypto";
import {
  createVerifiedContainerAccessEvent,
  createVerifiedDocumentAccessEvent,
} from "@tearleads/crypto/access-event-test-fixtures";
import { fixtureHash } from "@tearleads/crypto/canonical-test-fixtures";
import { createContainerManifestFixture } from "@tearleads/crypto/container-access-test-fixtures";
import {
  createContainerKeyEpochFixture,
  createContainerKeyWrap,
} from "@tearleads/crypto/container-kek-test-fixtures";
import { containerWrappingPublicKeyForTest } from "@tearleads/crypto/container-wrapping-test-fixtures";
import { createDocumentLinkSetManifestFixture } from "@tearleads/crypto/document-link-set-manifest-test-fixtures";
import {
  createPolicySigner,
  type signPolicyState,
} from "@tearleads/crypto/principal-policy-test-fixtures";

export const NO_BRICK_ORG_ID = "11111111-1111-4111-8111-111111111111";
export const NO_BRICK_LOCAL_DOC_ID = "local-nobrick-doc-1";
const NO_BRICK_DOC_ID = "22222222-2222-4222-8222-222222222222";

export interface NoBrickSigner {
  readonly userId: string;
  readonly keyPair: ReturnType<typeof generateSigningSeedAndKeyPair>;
  readonly kemKeyPair: ReturnType<typeof generateKemSeedAndKeyPair>;
  readonly signingFingerprint: string;
  readonly kemFingerprint: string;
  readonly referencedUserDeviceHead: ReferencedUserDeviceHead;
}

export async function createNoBrickSigner(
  userId: string,
): Promise<NoBrickSigner> {
  const keyPair = generateSigningSeedAndKeyPair();
  const kemKeyPair = generateKemSeedAndKeyPair();
  const signingFingerprint = await toFingerprint(keyPair.signingPublicKey);
  const kemFingerprint = await toFingerprint(kemKeyPair.publicKey);
  const stateHash = await fixtureHash(`user-device-state:${userId}`);
  return {
    kemFingerprint,
    kemKeyPair,
    keyPair,
    referencedUserDeviceHead: {
      keyFingerprint: kemFingerprint,
      userDeviceStateHash: stateHash,
      userId,
      userKeyEpoch: 1,
    },
    signingFingerprint,
    userId,
  };
}

export async function createContainerMaterialId(
  containerId: string,
  keyEpoch: number,
): Promise<string> {
  const keyMaterial = crypto.getRandomValues(new Uint8Array(32));
  const id = await computeContainerKekMaterialId({
    containerId,
    keyEpoch,
    keyMaterial,
  });
  containerWrappingPublicKeyForTest(
    id,
    await deriveContainerKekWrappingPublicKey({ containerId, keyMaterial }),
  );
  return id;
}

export function bundleJson(
  value: VerifiedContainerAccessManifest | VerifiedDocumentLinkSetManifest,
): Readonly<Record<string, unknown>> {
  return {
    event: {
      body: value.event.body,
      event: value.event.event,
      eventHash: value.event.eventHash,
    },
    manifest: value.manifest,
    manifestHash: value.manifestHash,
    state: value.state,
  };
}

export async function createContainerSuccessor(input: {
  readonly body: ContainerAccessEventBody;
  readonly cited: readonly string[];
  readonly previous: VerifiedContainerAccessManifest;
  readonly signer: NoBrickSigner;
  readonly state: (
    previous: ContainerAccessManifestState,
  ) => Partial<ContainerAccessManifestState>;
}): Promise<VerifiedContainerAccessManifest> {
  const event = await createVerifiedContainerAccessEvent({
    body: input.body,
    dependencyManifestHashes: input.cited,
    objectId: input.previous.state.containerId,
    organizationId: input.previous.state.organizationId,
    previousManifestHash: input.previous.manifestHash,
    signer: input.signer.keyPair,
    signerUserId: input.signer.userId,
  });
  const overrides = input.state(input.previous.state);
  const directGrants =
    overrides.directGrants ?? input.previous.state.directGrants;
  const directUserIds = new Set(
    directGrants
      .filter((grant) => grant.subjectType === "user")
      .map((grant) => grant.subjectId),
  );
  const referencedUserDeviceHeads =
    overrides.referencedUserDeviceHeads ??
    input.previous.state.referencedUserDeviceHeads.filter((head) =>
      directUserIds.has(head.userId),
    );
  const state: ContainerAccessManifestState = {
    ...input.previous.state,
    containerKeyPublicKey: input.body.containerKeyPublicKey,
    ...overrides,
    directGrants,
    epoch: input.previous.state.epoch + 1,
    eventHash: event.eventHash,
    previousManifestHash: input.previous.manifestHash,
    referencedUserDeviceHeads,
  };
  const manifest = await deriveContainerAccessManifest(state);
  const manifestHash = await computeAccessManifestHash(manifest);
  return { ...input.previous, event, manifest, manifestHash, state };
}

export async function grantUserOnContainer(input: {
  readonly cited: readonly string[];
  readonly previous: VerifiedContainerAccessManifest;
  readonly signer: NoBrickSigner;
  readonly subject: NoBrickSigner;
  readonly accessLevel?: "admin" | "write" | "read";
}): Promise<VerifiedContainerAccessManifest> {
  const keyEpochId = input.previous.state.containerKeyEpochId;
  if (!keyEpochId) {
    throw new Error("container predecessor missing containerKeyEpochId");
  }
  const grant = {
    accessLevel: input.accessLevel ?? "read",
    subjectId: input.subject.userId,
    subjectType: "user" as const,
  };
  const referencedUserDeviceHead = input.subject.referencedUserDeviceHead;
  return createContainerSuccessor({
    body: {
      containerKeyEpochId: keyEpochId,
      containerKeyPublicKey: input.previous.state.containerKeyPublicKey,
      eventType: "container.grant",
      grant,
      referencedPrincipalHead: null,
      referencedUserDeviceHead,
    },
    cited: input.cited,
    previous: input.previous,
    signer: input.signer,
    state: (previous) => ({
      directGrants: [...previous.directGrants, grant].sort((a, b) =>
        compareCanonicalStrings(
          `${a.subjectType}:${a.subjectId}`,
          `${b.subjectType}:${b.subjectId}`,
        ),
      ),
      referencedUserDeviceHeads: upsertReferencedUserDeviceHead(
        previous.referencedUserDeviceHeads,
        referencedUserDeviceHead,
      ),
    }),
  });
}

export interface ContainerLevelMeta {
  readonly createdBy: VerifiedContainerAccessManifest;
  readonly head: VerifiedContainerAccessManifest;
  readonly history: readonly VerifiedContainerAccessManifest[];
  readonly keyEpoch: number;
  readonly parentKeyEpochId: string | null;
}

export async function buildContainerKekJson(
  level: ContainerLevelMeta,
  signersById: ReadonlyMap<string, NoBrickSigner>,
  groupHeadsById: ReadonlyMap<string, ReferencedPrincipalHead>,
): Promise<Readonly<Record<string, unknown>>> {
  const keyEpoch = await createContainerKeyEpochFixture({
    createdByManifest: level.createdBy,
    keyEpoch: level.keyEpoch,
    manifest: level.head,
    parentContainerKeyEpochId: level.parentKeyEpochId,
  });
  const keyEpochHash = await computeContainerKeyEpochHash(keyEpoch);
  const wraps: ContainerKeyWrap[] = [];
  for (const grant of level.head.state.directGrants) {
    if (grant.subjectType === "user") {
      const user = signersById.get(grant.subjectId);
      const userHead =
        level.head.state.referencedUserDeviceHeads.find(
          (entry) => entry.userId === grant.subjectId,
        ) ?? user?.referencedUserDeviceHead;
      const fp =
        userHead?.keyFingerprint ??
        (await fixtureHash(`user-fp:${grant.subjectId}`));
      wraps.push(
        await createContainerKeyWrap({
          containerKeyEpochId: keyEpoch.id,
          recipientId: grant.subjectId,
          recipientKeyEpochId: `tearleads.user-key.v1.${grant.subjectId}.${userHead?.userKeyEpoch ?? 1}`,
          recipientKeyFingerprint: fp,
          recipientKind: "user",
          wrapManifestHash: level.head.manifestHash,
        }),
      );
    } else {
      const groupHead =
        level.head.state.referencedPrincipalHeads.find(
          (entry) => entry.principalId === grant.subjectId,
        ) ?? groupHeadsById.get(grant.subjectId);
      const fp =
        groupHead?.keyFingerprint ??
        (await fixtureHash(`group-fp:${grant.subjectId}`));
      wraps.push(
        await createContainerKeyWrap({
          containerKeyEpochId: keyEpoch.id,
          recipientId: grant.subjectId,
          recipientKeyEpochId: `tearleads.group-key.v1.${grant.subjectId}.${groupHead?.keyEpoch ?? 1}`,
          recipientKeyFingerprint: fp,
          recipientKind: "group",
          wrapManifestHash: level.head.manifestHash,
        }),
      );
    }
  }
  if (level.head.state.parentContainerId !== null) {
    if (!level.parentKeyEpochId) {
      throw new Error("child container KEK level requires parentKeyEpochId");
    }
    wraps.push(
      await createContainerKeyWrap({
        containerKeyEpochId: keyEpoch.id,
        recipientId: level.head.state.parentContainerId,
        recipientKeyEpochId: level.parentKeyEpochId,
        recipientKeyFingerprint: await fixtureHash(
          `parent-fp:${level.parentKeyEpochId}`,
        ),
        recipientKind: "container",
        wrapManifestHash: level.head.manifestHash,
      }),
    );
  }
  const targets = wraps.map((w) => ({
    recipientId: w.recipientId,
    recipientKeyEpochId: w.recipientKeyEpochId,
    recipientKeyFingerprint: w.recipientKeyFingerprint,
    recipientKind: w.recipientKind,
  }));
  const keyTargetHash = await computeContainerKekRecipientTargetHash(targets);
  return {
    accessManifestHash: level.head.manifestHash,
    containerId: level.head.state.containerId,
    containerKeyEpoch: level.keyEpoch,
    containerKeyEpochId: keyEpoch.id,
    containerManifestHistory: level.history.map((entry) => entry.manifestHash),
    keyEpoch,
    keyEpochHash,
    keyTargetHash,
    keyring: null,
    parentContainerKeyEpochId: level.parentKeyEpochId,
    predecessorBridge: null,
    recipientTargets: null,
    wraps,
  };
}

export interface DocumentAnchor {
  readonly documentId: string;
  readonly organizationId: string;
  readonly docManifest: VerifiedDocumentLinkSetManifest;
  readonly docContainerPathHashes: readonly string[];
  readonly contentKeyBundle: Readonly<Record<string, unknown>>;
}

export async function createDocumentAnchor(input: {
  readonly organizationId: string;
  readonly documentId?: string;
  readonly openingPath: readonly VerifiedContainerAccessManifest[];
  readonly signer: NoBrickSigner;
}): Promise<DocumentAnchor> {
  const documentId = input.documentId ?? NO_BRICK_DOC_ID;
  const leaf = input.openingPath.at(-1);
  if (!leaf?.state.containerKeyEpochId) {
    throw new Error("openingPath must end at a container with a key epoch id");
  }
  const pathHashes = input.openingPath.map((entry) => entry.manifestHash);
  const event = await createVerifiedDocumentAccessEvent({
    body: {
      blobRewraps: [],
      containerId: leaf.state.containerId,
      containerManifestHash: leaf.manifestHash,
      eventType: "document.link",
    },
    dependencyManifestHashes: pathHashes,
    objectId: documentId,
    organizationId: input.organizationId,
    previousManifestHash: null,
    signer: input.signer.keyPair,
    signerUserId: input.signer.userId,
  });
  const state = {
    documentId,
    epoch: 1,
    eventHash: event.eventHash,
    linkedContainerIds: [leaf.state.containerId],
    organizationId: input.organizationId,
    previousManifestHash: null,
    version: 1 as const,
  };
  const manifest = await deriveDocumentLinkSetManifest(state);
  const docManifest = await createDocumentLinkSetManifestFixture({
    documentId,
    epoch: 1,
    event,
    linkedContainerIds: [leaf.state.containerId],
    organizationId: input.organizationId,
    previousManifestHash: null,
  });
  if (
    docManifest.manifestHash !== (await computeAccessManifestHash(manifest))
  ) {
    throw new Error("document fixture hash mismatch");
  }
  const contentKeyCommitment = await deriveDocumentContentKeyCommitment({
    contentKey: new Uint8Array(32).fill(0x21),
    contentKeyEpoch: 1,
    documentId,
  });
  const openingTarget = {
    containerId: leaf.state.containerId,
    containerKeyEpoch: 1,
    containerKeyEpochId: leaf.state.containerKeyEpochId,
    containerManifestHash: leaf.manifestHash,
  };
  const targetHash = await computeDocumentContentKeyTargetHash([openingTarget]);
  const signedBundle = await signDocumentContentKeyBundle(
    {
      authorizingManifestHashes: [...pathHashes].sort(),
      contentKeyCommitment,
      contentKeyEpoch: 1,
      documentId,
      linkSetManifestHash: docManifest.manifestHash,
      openingContainerManifestHashes: [leaf.manifestHash],
      organizationId: input.organizationId,
      predecessorBridgeHash: null,
      sealedKeyringHash: null,
      signedAt: "2026-04-25T12:00:00.000Z",
      signerDeviceId: "device-1",
      signerKeyFingerprint: input.signer.signingFingerprint,
      signerUserId: input.signer.userId,
      version: 1,
    },
    input.signer.keyPair.signingPrivateKey,
  );
  const bundleHash = await computeDocumentContentKeyBundleHash(signedBundle);
  return {
    contentKeyBundle: {
      bundleHash,
      contentKeyCommitment,
      contentKeyEpoch: 1,
      documentId,
      linkSetManifestHash: docManifest.manifestHash,
      predecessorBridge: null,
      sealedKeyring: null,
      signedBundle,
      targetHash,
      targets: [
        {
          ...openingTarget,
          wrappedKey: "A".repeat(64),
          wrappingMetadata: {
            kemCipherText: `${"A".repeat(2091)}=`,
            suite: DOCUMENT_CONTENT_KEY_KEM_WRAP_SUITE,
          },
        },
      ],
    },
    docContainerPathHashes: pathHashes,
    docManifest,
    documentId,
    organizationId: input.organizationId,
  };
}

export async function createChildContainerFixture(input: {
  readonly childId: string;
  readonly keyEpochId: string;
  readonly organizationId: string;
  readonly parent: VerifiedContainerAccessManifest;
  readonly signer: NoBrickSigner;
}): Promise<VerifiedContainerAccessManifest> {
  return createContainerManifestFixture({
    containerId: input.childId,
    containerKeyEpochId: input.keyEpochId,
    directGrants: [],
    event: await createVerifiedContainerAccessEvent({
      body: {
        containerKeyEpochId: input.keyEpochId,
        containerKeyPublicKey: containerWrappingPublicKeyForTest(
          input.keyEpochId,
        ),
        directGrants: [],
        eventType: "container.create",
        metadataDocumentId: `${input.childId}-metadata-document`,
        parentContainerId: input.parent.state.containerId,
        parentManifestHash: input.parent.manifestHash,
        referencedPrincipalHeads: [],
        referencedUserDeviceHeads: [],
        systemSlot: null,
      },
      dependencyManifestHashes: [input.parent.manifestHash],
      objectId: input.childId,
      organizationId: input.organizationId,
      previousManifestHash: null,
      signer: input.signer.keyPair,
      signerUserId: input.signer.userId,
    }),
    organizationId: input.organizationId,
    parentContainerId: input.parent.state.containerId,
    parentManifestHash: input.parent.manifestHash,
    signer: input.signer.keyPair,
    signerUserId: input.signer.userId,
  });
}

export async function createAlignedPolicySigner(signer: NoBrickSigner) {
  const base = await createPolicySigner(signer.userId, {
    kemKeyPair: signer.kemKeyPair,
  });
  return {
    ...base,
    signingKeyFingerprint: signer.signingFingerprint,
    signingPrivateKey: signer.keyPair.signingPrivateKey,
    signingPublicKey: signer.keyPair.signingPublicKey,
  };
}

export function referencedGroupHead(
  state: Awaited<ReturnType<typeof signPolicyState>>["state"],
): ReferencedPrincipalHead & { readonly principalType: "group" } {
  return {
    keyEpoch: state.keyEpoch,
    keyFingerprint: state.keyFingerprint,
    principalId: state.principalId,
    principalType: "group",
    stateHash: state.stateHash,
    version: state.version,
  };
}

export { createContainerManifestFixture };
