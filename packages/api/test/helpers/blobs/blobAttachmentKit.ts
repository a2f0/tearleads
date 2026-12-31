import { expect } from "bun:test";
import type {
  AttachmentBindAccessEventBody,
  AttachmentDetachAccessEventBody,
  BlobEnvelopeV2Header,
  KeyingCanonicalJson,
  VerifiedAttachmentBinding,
  VerifiedBlobKekTargets,
  VerifiedDocumentLinkSetManifest,
} from "@tearleads/crypto";
import {
  CONTENT_RECORD_ENCRYPTION_SUITE,
  computeContentRecordNonceDomainHash,
  deriveBlobKekTargets,
  signWriteHeader,
  verifyAttachmentBindingEvent,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type {
  AccessManifestBundleWire,
  BlobAttachmentBindRequest,
  BlobAttachmentDetachRequest,
} from "@tearleads/validators/request";
import {
  bindBlobAttachment,
  detachBlobAttachment,
} from "../../../src/services/blobs/blobMutations";
import { contentKeyEnvelopeFixture } from "../contentKeyEnvelope";
import { committedDocumentVersionVector } from "../documents/committedDocumentVersion";
import type { CreatedDocumentFixture } from "../documents/documentAcknowledgementFixture";
import {
  asVerifiedContainerManifest,
  createSignedAccessEvent,
  type StoredRootFixture,
} from "../keyingWriterProjectionKit";
import { createServiceTestRuntime } from "../serviceRuntime";
import { fixtureBlobMetadataHash } from "./blobEnvelope";
import { stageBlobEnvelopeFixture } from "./stagedBlobEnvelope";

/**
 * The runtime every kit helper stages and binds against. Route-level tests
 * that need the staged bytes visible must mount their route on this runtime:
 * its in-memory blob object store is not shared with the default app.
 */
export const blobAttachmentTestRuntime = createServiceTestRuntime();

function documentManifest(
  document: CreatedDocumentFixture,
): VerifiedDocumentLinkSetManifest {
  return document.accessManifest as unknown as VerifiedDocumentLinkSetManifest;
}

export async function stageBlob(
  owner: TestUser,
  blobId: string,
  options: {
    readonly bytes?: Uint8Array<ArrayBuffer>;
    readonly organizationId?: string;
    readonly contentKeyEpoch?: number;
    readonly overrides?: Partial<BlobEnvelopeV2Header>;
  } = {},
) {
  const staged = await stageBlobEnvelopeFixture(blobAttachmentTestRuntime, {
    blobId,
    owner,
    ...options,
  });
  return { sha256: staged.sha256, stageId: staged.stageId };
}

function contentKeyTargets(
  targets: VerifiedBlobKekTargets,
): BlobAttachmentBindRequest["contentKeyBundle"]["targets"] {
  return targets.targets.map((target) => ({
    ...target,
    ...contentKeyEnvelopeFixture(
      "Blob",
      `wrapped:${target.bindingId}:${target.containerId}`,
    ),
  }));
}

async function createWriteHeader(input: {
  readonly dependencyManifestHashes: readonly string[];
  readonly blobId: string;
  readonly contentKeyEpoch: number;
  readonly owner: TestUser;
  readonly sha256: string;
  readonly targets: VerifiedBlobKekTargets;
}) {
  return signWriteHeader(
    {
      version: 1,
      dependencyManifestHashes: [
        ...new Set(input.dependencyManifestHashes),
      ].sort(),
      organizationId: input.targets.organizationId,
      objectKind: "blob",
      objectId: input.blobId,
      accessManifestHash: input.targets.blobAccessManifestHash,
      contentKeyEpoch: input.contentKeyEpoch,
      targetHash: input.targets.blobKeyTargetHash,
      encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
      contentRecordId: input.blobId,
      nonceDomainHash: await computeContentRecordNonceDomainHash({
        version: 1,
        organizationId: input.targets.organizationId,
        objectKind: "blob",
        objectId: input.blobId,
        contentKeyEpoch: input.contentKeyEpoch,
        encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
        contentRecordId: input.blobId,
      }),
      metadataHash: await fixtureBlobMetadataHash(
        input.blobId,
        32,
        input.contentKeyEpoch,
      ),
      ciphertextHash: input.sha256,
      writerUserId: input.owner.userId,
      writerDeviceId: "ownership-regression",
      writerKeyFingerprint: input.owner.fingerprint,
      signedAt: "2026-08-22T12:00:00.000Z",
    },
    input.owner.signing.signingPrivateKey,
  );
}

export async function buildBind(input: {
  readonly activeBindings?: readonly VerifiedAttachmentBinding[];
  readonly blobId: string;
  readonly contentKeyEpoch?: number;
  readonly document: CreatedDocumentFixture;
  readonly documents?: readonly CreatedDocumentFixture[];
  readonly expectedBindingId?: string | null;
  readonly owner: TestUser;
  readonly root: StoredRootFixture;
  readonly containerPath?: readonly AccessManifestBundleWire[];
  readonly slotId?: string;
  readonly stagedBlob?: Awaited<ReturnType<typeof stageBlob>>;
}): Promise<{
  readonly binding: VerifiedAttachmentBinding;
  readonly request: BlobAttachmentBindRequest;
}> {
  const manifest = documentManifest(input.document);
  const containerManifest = asVerifiedContainerManifest(input.root.bundle);
  const path = (input.containerPath ?? [input.root.bundle]).map(
    asVerifiedContainerManifest,
  );
  const expectedBindingId = input.expectedBindingId ?? null;
  const body: AttachmentBindAccessEventBody = {
    bindingId: crypto.randomUUID(),
    blobId: input.blobId,
    documentId: manifest.state.documentId,
    documentManifestHash: manifest.manifestHash,
    eventType: "attachment.bind",
    expectedBindingId,
    slotId: input.slotId ?? "ownership-regression",
  };
  const event = await createSignedAccessEvent({
    body,
    dependencyManifestHashes: [
      manifest.manifestHash,
      ...path.map((head) => head.manifestHash),
    ],
    objectId: input.blobId,
    objectKind: "blob",
    organizationId: manifest.state.organizationId,
    previousManifestHash: null,
    signer: input.owner,
  });
  const bindingResult = await verifyAttachmentBindingEvent({
    authorizingContainerPaths: [path],
    body: body as unknown as KeyingCanonicalJson,
    documentManifest: manifest,
    event: event.event,
    expectedPreviousBindingId: expectedBindingId,
    principalPolicies: input.root.principalPolicies,
    signerPublicKey: input.owner.signing.signingPublicKey,
  });
  expect(bindingResult.ok).toBe(true);
  if (!bindingResult.ok) {
    throw bindingResult.error;
  }

  const targetsResult = await deriveBlobKekTargets({
    activeBindings: [...(input.activeBindings ?? []), bindingResult.value],
    blobId: input.blobId,
    containerKekStates: [input.root.kekState],
    documentManifests: (input.documents ?? [input.document]).map(
      documentManifest,
    ),
    linkedContainerManifests: [containerManifest],
  });
  expect(targetsResult.ok).toBe(true);
  if (!targetsResult.ok) {
    throw targetsResult.error;
  }

  const contentKeyEpoch = input.contentKeyEpoch ?? 1;
  const request: BlobAttachmentBindRequest = {
    authorizingContainerPathRefs: [
      path.map((head) => ({
        containerId: head.state.containerId,
        manifestHash: head.manifestHash,
      })),
    ],
    body,
    contentKeyBundle: {
      contentKeyEpoch,
      targetHash: targetsResult.value.blobKeyTargetHash,
      targets: contentKeyTargets(targetsResult.value),
    },
    documentVersionVector: await committedDocumentVersionVector(
      manifest.state.documentId,
    ),
    event: event.event as unknown as Record<string, unknown>,
  };
  if (input.stagedBlob) {
    request.stagedBlob = {
      stageId: input.stagedBlob.stageId,
      writeHeader: (await createWriteHeader({
        dependencyManifestHashes: path.map((head) => head.manifestHash),
        blobId: input.blobId,
        contentKeyEpoch,
        owner: input.owner,
        sha256: input.stagedBlob.sha256,
        targets: targetsResult.value,
      })) as unknown as Record<string, unknown>,
    };
  }
  return { binding: bindingResult.value, request };
}

export async function buildDetach(input: {
  readonly binding: VerifiedAttachmentBinding;
  readonly document: CreatedDocumentFixture;
  readonly owner: TestUser;
  readonly root: StoredRootFixture;
  readonly containerPath?: readonly AccessManifestBundleWire[];
}): Promise<BlobAttachmentDetachRequest> {
  const manifest = documentManifest(input.document);
  const path = (input.containerPath ?? [input.root.bundle]).map(
    asVerifiedContainerManifest,
  );
  const body: AttachmentDetachAccessEventBody = {
    bindingId: input.binding.bindingId,
    blobId: input.binding.blobId,
    documentId: input.binding.documentId,
    documentManifestHash: manifest.manifestHash,
    eventType: "attachment.detach",
    slotId: input.binding.slotId,
  };
  const event = await createSignedAccessEvent({
    body,
    dependencyManifestHashes: [
      manifest.manifestHash,
      ...path.map((head) => head.manifestHash),
    ],
    objectId: input.binding.blobId,
    objectKind: "blob",
    organizationId: manifest.state.organizationId,
    previousManifestHash: null,
    signer: input.owner,
  });
  return {
    authorizingContainerPathRefs: [
      path.map((head) => ({
        containerId: head.state.containerId,
        manifestHash: head.manifestHash,
      })),
    ],
    body,
    documentVersionVector: await committedDocumentVersionVector(
      manifest.state.documentId,
    ),
    event: event.event as unknown as Record<string, unknown>,
  };
}

export async function bindForTest(input: {
  readonly blobId: string;
  readonly owner: TestUser;
  readonly request: BlobAttachmentBindRequest;
}): Promise<void> {
  await bindBlobAttachment(blobAttachmentTestRuntime, {
    blobId: input.blobId,
    fingerprint: input.owner.fingerprint,
    request: input.request,
    sessionId: "blob-attachment-test-session",
    userId: input.owner.userId,
  });
}

export async function detachForTest(input: {
  readonly binding: VerifiedAttachmentBinding;
  readonly blobId: string;
  readonly owner: TestUser;
  readonly request: BlobAttachmentDetachRequest;
}): Promise<void> {
  await detachBlobAttachment(blobAttachmentTestRuntime, {
    bindingId: input.binding.bindingId,
    blobId: input.blobId,
    fingerprint: input.owner.fingerprint,
    request: input.request,
    sessionId: "blob-attachment-test-session",
    userId: input.owner.userId,
  });
}
