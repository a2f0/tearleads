import { expect } from "bun:test";
import type { ApiClient } from "@tearleads/api-client";
import type {
  AttachmentBindAccessEventBody,
  AttachmentDetachAccessEventBody,
  KeyingCanonicalJson,
  VerifiedAttachmentBinding,
  VerifiedBlobKekTargets,
  VerifiedContainerKekState,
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
import type { DocumentWriterProjectionResponse } from "@tearleads/validators/response";
import { sha256Hex } from "../../../src/utils/sha256";
import {
  asVerifiedContainerManifest,
  loadPrincipalPoliciesForContainerPaths,
} from "../containers/containerMutationRotations";
import { contentKeyEnvelopeFixture } from "../contentKeyEnvelope";
import { committedDocumentVersionVector } from "../documents/committedDocumentVersion";
import { createSignedAccessEvent } from "../keyingWriterProjectionCore";
import {
  createBlobEnvelopeFixture,
  fixtureBlobMetadataHash,
} from "./blobEnvelope";
import { firstPartOf } from "./blobStageParts";

export interface StagedRouteBlob {
  readonly blobId: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly sha256: string;
  readonly stageId: string;
}

export async function stageRouteBlob(input: {
  readonly apiClient: ApiClient;
  readonly blobId?: string;
  readonly contentKeyEpoch?: number;
  readonly organizationId: string;
}): Promise<StagedRouteBlob> {
  const blobId = input.blobId ?? crypto.randomUUID();
  const { bytes } = await createBlobEnvelopeFixture({
    blobId,
    contentKeyEpoch: input.contentKeyEpoch ?? 1,
    organizationId: input.organizationId,
  });
  const sha256 = sha256Hex(bytes);
  const initiated = await input.apiClient.initiateMultipartBlobStage({
    byteLength: bytes.byteLength,
    firstParts: firstPartOf(bytes),
    organizationId: input.organizationId,
    sha256,
  });
  if (!initiated) throw new Error("Expected multipart blob stage initiation");
  const [firstPart] = initiated.partUploads;
  if (!firstPart) throw new Error("Expected first multipart upload part");
  const uploaded = await input.apiClient.uploadMultipartBlobPartBytes(
    initiated.stageId,
    firstPart.partNumber,
    {
      byteLength: bytes.byteLength,
      encryptedBytes: bytes,
      sha256,
      source: firstPart.source,
      uploadId: initiated.uploadId,
    },
  );
  if (!uploaded) throw new Error("Expected multipart blob part upload");
  return { blobId, bytes, sha256, stageId: initiated.stageId };
}

export async function buildBindFromProjection(input: {
  readonly blobId: string;
  readonly contentKeyEpoch?: number;
  readonly owner: TestUser;
  readonly projection: DocumentWriterProjectionResponse;
  readonly slotId: string;
  readonly stagedBlob?: { readonly sha256: string; readonly stageId: string };
}): Promise<{
  readonly binding: VerifiedAttachmentBinding;
  readonly request: BlobAttachmentBindRequest;
}> {
  const docManifest = input.projection
    .documentManifest as unknown as VerifiedDocumentLinkSetManifest;
  const authPaths = input.projection.authorizingContainerPaths.map((entry) =>
    entry.path.map((bundle) =>
      asVerifiedContainerManifest(
        bundle as unknown as AccessManifestBundleWire,
      ),
    ),
  );
  const rawPaths = input.projection.authorizingContainerPaths.map(
    (entry) => entry.path as unknown as readonly AccessManifestBundleWire[],
  );
  const principalPolicies =
    await loadPrincipalPoliciesForContainerPaths(rawPaths);
  const body: AttachmentBindAccessEventBody = {
    bindingId: crypto.randomUUID(),
    blobId: input.blobId,
    documentId: docManifest.state.documentId,
    documentManifestHash: docManifest.manifestHash,
    eventType: "attachment.bind",
    expectedBindingId: null,
    slotId: input.slotId,
  };
  const depHashes = [
    ...new Set([
      docManifest.manifestHash,
      ...authPaths.flatMap((path) => path.map((head) => head.manifestHash)),
    ]),
  ];
  const event = await createSignedAccessEvent({
    body,
    dependencyManifestHashes: depHashes,
    objectId: input.blobId,
    objectKind: "blob",
    organizationId: docManifest.state.organizationId,
    previousManifestHash: null,
    signer: input.owner,
  });
  const bindingResult = await verifyAttachmentBindingEvent({
    authorizingContainerPaths: authPaths,
    body: body as unknown as KeyingCanonicalJson,
    documentManifest: docManifest,
    event: event.event,
    expectedPreviousBindingId: null,
    principalPolicies,
    signerPublicKey: input.owner.signing.signingPublicKey,
  });
  expect(bindingResult.ok).toBe(true);
  if (!bindingResult.ok) throw bindingResult.error;

  const linkedManifests = authPaths.map((path) => {
    const tail = path.at(-1);
    if (!tail) throw new Error("Expected tail container manifest");
    return tail;
  });
  const containerKekStates = input.projection.authorizingContainerPaths.map(
    (entry) => {
      const tail = entry.containerKeks.at(-1);
      if (!tail) throw new Error("Expected tail container KEK");
      return tail as unknown as VerifiedContainerKekState;
    },
  );
  const targetsResult = await deriveBlobKekTargets({
    activeBindings: [bindingResult.value],
    blobId: input.blobId,
    containerKekStates,
    documentManifests: [docManifest],
    linkedContainerManifests: linkedManifests,
  });
  expect(targetsResult.ok).toBe(true);
  if (!targetsResult.ok) throw targetsResult.error;

  const contentKeyEpoch = input.contentKeyEpoch ?? 1;
  const targets: VerifiedBlobKekTargets = targetsResult.value;
  const request: BlobAttachmentBindRequest = {
    authorizingContainerPathRefs: authPaths.map((path) =>
      path.map((head) => ({
        containerId: head.state.containerId,
        manifestHash: head.manifestHash,
      })),
    ),
    body,
    contentKeyBundle: {
      contentKeyEpoch,
      targetHash: targets.blobKeyTargetHash,
      targets: targets.targets.map((target) => ({
        ...target,
        ...contentKeyEnvelopeFixture(
          "Blob",
          `wrapped:${target.bindingId}:${target.containerId}`,
        ),
      })),
    },
    documentVersionVector: await committedDocumentVersionVector(
      docManifest.state.documentId,
    ),
    event: event.event as unknown as Record<string, unknown>,
  };
  if (input.stagedBlob) {
    const writeHeader = await signWriteHeader(
      {
        version: 1,
        dependencyManifestHashes: [
          ...new Set(
            authPaths.flatMap((path) => path.map((head) => head.manifestHash)),
          ),
        ].sort(),
        organizationId: targets.organizationId,
        objectKind: "blob",
        objectId: input.blobId,
        accessManifestHash: targets.blobAccessManifestHash,
        contentKeyEpoch,
        targetHash: targets.blobKeyTargetHash,
        encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
        contentRecordId: input.blobId,
        nonceDomainHash: await computeContentRecordNonceDomainHash({
          version: 1,
          organizationId: targets.organizationId,
          objectKind: "blob",
          objectId: input.blobId,
          contentKeyEpoch,
          encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
          contentRecordId: input.blobId,
        }),
        metadataHash: await fixtureBlobMetadataHash(
          input.blobId,
          32,
          contentKeyEpoch,
        ),
        ciphertextHash: input.stagedBlob.sha256,
        writerUserId: input.owner.userId,
        writerDeviceId: "pure-api-blob-test",
        writerKeyFingerprint: input.owner.fingerprint,
        signedAt: "2026-08-22T12:00:00.000Z",
      },
      input.owner.signing.signingPrivateKey,
    );
    request.stagedBlob = {
      stageId: input.stagedBlob.stageId,
      writeHeader: writeHeader as unknown as Record<string, unknown>,
    };
  }
  return { binding: bindingResult.value, request };
}

export async function buildDetachFromProjection(input: {
  readonly binding: VerifiedAttachmentBinding;
  readonly owner: TestUser;
  readonly projection: DocumentWriterProjectionResponse;
}): Promise<BlobAttachmentDetachRequest> {
  const docManifest = input.projection
    .documentManifest as unknown as VerifiedDocumentLinkSetManifest;
  const authPaths = input.projection.authorizingContainerPaths.map((entry) =>
    entry.path.map((bundle) =>
      asVerifiedContainerManifest(
        bundle as unknown as AccessManifestBundleWire,
      ),
    ),
  );
  const body: AttachmentDetachAccessEventBody = {
    bindingId: input.binding.bindingId,
    blobId: input.binding.blobId,
    documentId: input.binding.documentId,
    documentManifestHash: docManifest.manifestHash,
    eventType: "attachment.detach",
    slotId: input.binding.slotId,
  };
  const event = await createSignedAccessEvent({
    body,
    dependencyManifestHashes: [
      ...new Set([
        docManifest.manifestHash,
        ...authPaths.flatMap((path) => path.map((head) => head.manifestHash)),
      ]),
    ],
    objectId: input.binding.blobId,
    objectKind: "blob",
    organizationId: docManifest.state.organizationId,
    previousManifestHash: null,
    signer: input.owner,
  });
  return {
    authorizingContainerPathRefs: authPaths.map((path) =>
      path.map((head) => ({
        containerId: head.state.containerId,
        manifestHash: head.manifestHash,
      })),
    ),
    body,
    documentVersionVector: await committedDocumentVersionVector(
      docManifest.state.documentId,
    ),
    event: event.event as unknown as Record<string, unknown>,
  };
}
