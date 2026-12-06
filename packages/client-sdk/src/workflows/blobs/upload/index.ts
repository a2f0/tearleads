import type {
  AccessEvent,
  AttachmentBindAccessEventBody,
  WriteHeader,
} from "@tearleads/crypto";
import {
  computeBlobAccessManifestHash,
  computeBlobContentKeyTargetHash,
} from "@tearleads/crypto";
import type {
  BlobAttachmentBindRequest,
  BlobContentKeyBundleRequest,
  DocumentSyncRequest,
} from "@tearleads/validators/request";
import type { BlobAttachmentBindResponse } from "@tearleads/validators/response";
import type { BlobSourceSnapshot } from "../../../data/blobs/attachments/blobSourceSnapshot";
import {
  type BlobAttachmentCollaborators,
  requireEncapsulationSecretKey,
} from "../../../data/blobs/attachments/collaborators";
import { prepareBlobEncryption } from "../../../data/blobs/attachments/crypto";
import {
  signBlobAttachmentEvent,
  signBlobAttachmentWriteHeader,
} from "../../../data/blobs/attachments/events";
import {
  collectBlobContainerKeks,
  verifiedBlobWrapTargetsFromDocumentProjection,
  wrapBlobContentKey,
} from "../../../data/blobs/attachments/projection";
import { assertBlobAttachmentBindResponse } from "../../../data/blobs/attachments/responses";
import type {
  BlobAttachmentApi,
  BlobAttachmentMaterial,
  MultipartStageResolvedListener,
  MultipartUploadProgressListener,
  UploadDocumentAttachmentRequest,
  UploadDocumentAttachmentResult,
} from "../../../data/blobs/attachments/types";
import {
  type BlobByteSource,
  createBlobByteSource,
} from "../../../data/blobs/blobContracts";
import { assertDocumentKekPathsCurrent } from "../../../data/documents/shared/containerKek";
import {
  authorizingContainerPathRefs,
  shouldRetryWithFreshProjection,
} from "../../../data/documents/shared/projection";
import {
  type ProjectionVerificationOptions,
  projectionVerificationOptions,
} from "../../../data/documents/shared/projection/projectionVerificationOptions";
import { uniqueSortedStrings } from "../../../data/documents/shared/readers";
import type { DocumentCreateAuthor } from "../../../data/documents/shared/types";
import { readCanonicalRecord } from "../../../data/keying/canonicalJson";
import { requireProjectionUserKeyResolver } from "../../../data/keyingProjectionVerification";
import type { UnwrapSecretKey } from "../../../data/shared/unwrapSecretKeys";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import { resolveBlobMutationWriterProjection } from "../verification/writerProjection";
import { resolveMultipartUploadOptions } from "./automaticMultipartUpload";
import {
  bindAtVerifiedDocumentVersion,
  type DocumentVersionBindStatus,
} from "./bindAtDocumentVersion";
import type { BlobBindTraceEmitter } from "./bindTrace";

export type { DocumentVersionBindStatus };

import { UploadPausedError } from "./multipartStageResolution";
import { stageMultipartBlobAttachment } from "./multipartUpload";

async function buildBlobAttachmentMaterial(
  input: {
    apiClient: BlobAttachmentApi;
    bindingId: string;
    blobId: string;
    contentKey: Uint8Array;
    contentKeyEpoch: number;
    documentId: string;
    execSql?: ExecSql | undefined;
    isRemoteSyncBlocked?: ((organizationId: string) => boolean) | undefined;
    nonceSeed?: Uint8Array | undefined;
    partSize: number;
    source: BlobByteSource;
    sourceSnapshot?: BlobSourceSnapshot | undefined;
    targetSecretKey: UnwrapSecretKey;
    writerProjection?: UploadDocumentAttachmentRequest["writerProjection"];
  } & ProjectionVerificationOptions,
): Promise<BlobAttachmentMaterial | null> {
  const resolved = await resolveBlobMutationWriterProjection({
    apiClient: input.apiClient,
    documentId: input.documentId,
    errorLabel: "Blob attachment",
    execSql: input.execSql,
    isRemoteSyncBlocked: input.isRemoteSyncBlocked,
    writerProjection: input.writerProjection,
    ...projectionVerificationOptions(input),
  });
  if (!resolved) {
    return null;
  }
  const { manifestIdentity, writerProjection } = resolved;

  const targets = verifiedBlobWrapTargetsFromDocumentProjection({
    bindingId: input.bindingId,
    documentId: input.documentId,
    writerProjection,
  });
  assertDocumentKekPathsCurrent(
    writerProjection,
    new Set(targets.map((target) => target.containerId)),
  );
  const knownContainerKeks = await collectBlobContainerKeks({
    execSql: input.execSql,
    secretKey: input.targetSecretKey,
    writerProjection,
    ...projectionVerificationOptions(input),
  });
  const targetHash = await computeBlobContentKeyTargetHash(targets);
  const contentKeyBundle: BlobContentKeyBundleRequest = {
    contentKeyEpoch: input.contentKeyEpoch,
    targetHash,
    targets: await wrapBlobContentKey({
      blobId: input.blobId,
      contentKey: input.contentKey,
      contentKeyEpoch: input.contentKeyEpoch,
      knownContainerKeks,
      targets,
      writerProjection,
    }),
  };
  const encrypted = await prepareBlobEncryption({
    blobId: input.blobId,
    chunkSize: input.partSize,
    contentKey: input.contentKey,
    contentKeyBundle,
    nonceSeed: input.nonceSeed,
    organizationId: manifestIdentity.organizationId,
    source: input.source,
    sourceSnapshot: input.sourceSnapshot,
  });
  const blobAccessManifestHash = await computeBlobAccessManifestHash({
    version: 1,
    blobId: input.blobId,
    organizationId: manifestIdentity.organizationId,
    activeBindingIds: [input.bindingId],
    documentManifestHashes: [manifestIdentity.manifestHash],
    linkedContainerManifestHashes: uniqueSortedStrings(
      targets.map((target) => target.containerManifestHash),
    ),
    linkedContainerKeyEpochIds: uniqueSortedStrings(
      targets.map((target) => target.containerKeyEpochId),
    ),
    blobKeyTargetHash: targetHash,
  });

  return {
    blobAccessManifestHash,
    contentKeyBundle,
    encrypted,
    manifestIdentity,
    targetHash,
    targets,
    writerProjection,
  };
}

function blobAttachmentBindRequest(input: {
  body: AttachmentBindAccessEventBody;
  event: AccessEvent;
  material: BlobAttachmentMaterial;
  stageId: string;
  writeHeader: WriteHeader;
}): Omit<BlobAttachmentBindRequest, "documentVersionVector"> {
  return {
    event: readCanonicalRecord(input.event, "Blob attachment bind event"),
    body: readCanonicalRecord(input.body, "Blob attachment bind body"),
    authorizingContainerPathRefs: authorizingContainerPathRefs(
      input.material.writerProjection,
    ),
    contentKeyBundle: input.material.contentKeyBundle,
    stagedBlob: {
      stageId: input.stageId,
      writeHeader: readCanonicalRecord(
        input.writeHeader,
        "Blob attachment write header",
      ),
    },
  };
}

interface StageAndBindInput {
  stillCurrent?: (() => boolean) | undefined;
  apiClient: BlobAttachmentApi;
  author: DocumentCreateAuthor;
  bindingId: string;
  blobId: string;
  contentKeyEpoch: number;
  documentId: string;
  documentSync?: DocumentSyncRequest | undefined;
  eventId: string;
  expectedBindingId: string | null;
  isRemoteSyncBlocked?: UploadDocumentAttachmentRequest["isRemoteSyncBlocked"];
  material: BlobAttachmentMaterial;
  multipart: NonNullable<UploadDocumentAttachmentRequest["multipart"]>;
  onMultipartProgress?: MultipartUploadProgressListener | undefined;
  onStageResolved?: MultipartStageResolvedListener | undefined;
  onBindEnded?: PreparedUploadDocumentAttachmentRequest["onBindEnded"];
  onBindTrace?: BlobBindTraceEmitter | undefined;
  onStageUnavailable?: ((stageId: string) => Promise<void>) | undefined;
  processedCursorFor: BlobAttachmentCollaborators["processedCursorFor"];
  signedAt: string;
  slotId: string;
  verifiedDocumentVersion: UploadDocumentAttachmentRequest["verifiedDocumentVersion"];
}

/**
 * Stages the bytes while the caller is current. A sync pause stops staging
 * before its next stage or part request and returns null, as the bind does.
 */
async function stageBlobBytes(input: StageAndBindInput) {
  const organizationId = input.material.manifestIdentity.organizationId;
  const blocked = input.isRemoteSyncBlocked;
  try {
    return await stageMultipartBlobAttachment({
      paused: blocked && (() => blocked(organizationId)),
      stillCurrent: input.stillCurrent,
      organizationId,
      apiClient: input.apiClient,
      encryption: input.material.encrypted,
      multipart: input.multipart,
      onMultipartProgress: input.onMultipartProgress,
      onStageResolved: input.onStageResolved,
      onStageUnavailable: input.onStageUnavailable,
    });
  } catch (error) {
    if (error instanceof UploadPausedError) return null;
    throw error;
  }
}

async function stageAndBindBlobAttachment(input: StageAndBindInput): Promise<{
  request: BlobAttachmentBindRequest;
  response: BlobAttachmentBindResponse;
  sha256: string;
  byteLength: number;
  writeHeader: WriteHeader;
  writeHeaderHash: string;
} | null> {
  const { body, event } = await signBlobAttachmentEvent({
    author: input.author,
    bindingId: input.bindingId,
    blobId: input.blobId,
    documentId: input.documentId,
    eventId: input.eventId,
    expectedBindingId: input.expectedBindingId,
    manifestIdentity: input.material.manifestIdentity,
    signedAt: input.signedAt,
    slotId: input.slotId,
    authorizingContainerPathRefs: authorizingContainerPathRefs(
      input.material.writerProjection,
    ),
  });
  const { writeHeader, writeHeaderHash } = await signBlobAttachmentWriteHeader({
    authorizingContainerPathRefs: authorizingContainerPathRefs(
      input.material.writerProjection,
    ),
    author: input.author,
    blobAccessManifestHash: input.material.blobAccessManifestHash,
    blobId: input.blobId,
    contentKeyEpoch: input.contentKeyEpoch,
    encrypted: input.material.encrypted,
    manifestIdentity: input.material.manifestIdentity,
    signedAt: input.signedAt,
    targetHash: input.material.targetHash,
  });
  const stageId = await stageBlobBytes(input);
  if (!stageId) {
    return null;
  }

  const plainRequest = blobAttachmentBindRequest({
    body,
    event,
    material: input.material,
    stageId,
    writeHeader,
  });
  const bound = await bindAtVerifiedDocumentVersion({
    apiClient: input.apiClient,
    blobId: input.blobId,
    documentId: input.documentId,
    documentSync: input.documentSync,
    onBindTrace: input.onBindTrace,
    organizationId: input.material.manifestIdentity.organizationId,
    plainRequest,
    processedCursorFor: async (version) =>
      input.processedCursorFor?.({ documentId: input.documentId, version }),
    stillCurrent: input.stillCurrent,
    isRemoteSyncBlocked: input.isRemoteSyncBlocked,
    verifiedDocumentVersion: input.verifiedDocumentVersion,
  });
  input.onBindEnded?.(bound.status);
  if (bound.status !== "bound" || input.stillCurrent?.() === false) {
    return null;
  }
  const { request, response } = bound;

  await assertBlobAttachmentBindResponse({
    body,
    bindingId: input.bindingId,
    blobAccessManifestHash: input.material.blobAccessManifestHash,
    blobId: input.blobId,
    contentKeyBundle: input.material.contentKeyBundle,
    documentId: input.documentId,
    event,
    manifestIdentity: input.material.manifestIdentity,
    response,
    slotId: input.slotId,
    targetHash: input.material.targetHash,
    writeHeaderHash,
  });

  return {
    request,
    response,
    sha256: input.material.encrypted.sha256,
    byteLength: input.material.encrypted.byteLength,
    writeHeader,
    writeHeaderHash,
  };
}

/** An upload whose source `inspectBlobSource` already snapshotted. */
export interface PreparedUploadDocumentAttachmentRequest
  extends UploadDocumentAttachmentRequest {
  /** Called once per call that reaches a bind, with how its binds ended. */
  readonly onBindEnded?:
    | ((status: DocumentVersionBindStatus) => void)
    | undefined;
  readonly sourceSnapshot?: BlobSourceSnapshot | undefined;
  readonly onStageUnavailable?:
    | ((stageId: string) => Promise<void>)
    | undefined;
}

function isStaleUploadProjection(error: unknown) {
  return shouldRetryWithFreshProjection(
    error,
    (message) =>
      message.startsWith("Container writer projection KEK") &&
      message.includes("could not be unwrapped"),
  );
}

function blobBindTraceLogger(
  log: BlobAttachmentCollaborators["log"],
): BlobBindTraceEmitter | undefined {
  return log ? (line) => log(`Documents: ${line}`) : undefined;
}

async function buildMaterialWithProjectionRetry(input: {
  readonly apiClient: BlobAttachmentApi;
  readonly buildMaterial: (
    freshWriterProjection: UploadDocumentAttachmentRequest["writerProjection"],
  ) => Promise<BlobAttachmentMaterial | null>;
  readonly documentId: string;
  readonly stillCurrent?: (() => boolean) | undefined;
  readonly writerProjection?: UploadDocumentAttachmentRequest["writerProjection"];
}): Promise<BlobAttachmentMaterial | null> {
  try {
    return await input.buildMaterial(input.writerProjection);
  } catch (error) {
    if (
      input.stillCurrent?.() === false ||
      !input.apiClient.evictDocumentWriterProjection ||
      !isStaleUploadProjection(error)
    ) {
      throw error;
    }

    // The attachment binds to this document; only its projection was stale, so
    // evict just it rather than wiping the whole projection cache.
    input.apiClient.evictDocumentWriterProjection(input.documentId);
    return input.buildMaterial(undefined);
  }
}

export async function uploadPreparedDocumentAttachment(
  blobs: BlobAttachmentCollaborators,
  {
    author,
    blobId = crypto.randomUUID(),
    bindingId = crypto.randomUUID(),
    bytes,
    contentKey = crypto.getRandomValues(new Uint8Array(32)),
    contentKeyEpoch = 1,
    documentId,
    documentSync,
    eventId = crypto.randomUUID(),
    expectedBindingId,
    isRemoteSyncBlocked,
    nonceSeed,
    multipart,
    onBindEnded,
    onMultipartProgress,
    onStageResolved,
    onStageUnavailable,
    resolveProjectionUserKey,
    signedAt = new Date().toISOString(),
    slotId,
    sourceSnapshot,
    stillCurrent,
    verifiedDocumentVersion,
    warmReferencedPrincipalPolicies,
    writerProjection,
  }: PreparedUploadDocumentAttachmentRequest,
): Promise<UploadDocumentAttachmentResult | null> {
  const { api: apiClient, execSql } = blobs;
  const targetSecretKey = requireEncapsulationSecretKey(
    blobs,
    "Document attachment upload",
  );
  if (contentKey.byteLength !== 32) {
    throw new Error("Blob content key must be 32 bytes");
  }
  const resolveProjectionUserKeyForUpload = requireProjectionUserKeyResolver(
    resolveProjectionUserKey,
    "Document attachment upload",
  );
  const resolvedMultipart = resolveMultipartUploadOptions(multipart);
  const source = createBlobByteSource(bytes);

  const buildMaterial = (
    freshWriterProjection: UploadDocumentAttachmentRequest["writerProjection"],
  ) =>
    buildBlobAttachmentMaterial({
      apiClient,
      bindingId,
      blobId,
      contentKey,
      contentKeyEpoch,
      documentId,
      execSql,
      isRemoteSyncBlocked,
      nonceSeed,
      partSize: resolvedMultipart.partSize,
      resolveProjectionUserKey: resolveProjectionUserKeyForUpload,
      source,
      sourceSnapshot,
      stillCurrent,
      targetSecretKey,
      warmReferencedPrincipalPolicies,
      writerProjection: freshWriterProjection,
    });
  const material = await buildMaterialWithProjectionRetry({
    apiClient,
    buildMaterial,
    documentId,
    stillCurrent,
    writerProjection,
  });
  if (!material) return null;
  const result = await stageAndBindBlobAttachment({
    apiClient,
    author,
    bindingId,
    blobId,
    contentKeyEpoch,
    documentId,
    documentSync,
    eventId,
    expectedBindingId,
    material,
    stillCurrent,
    isRemoteSyncBlocked,
    multipart: resolvedMultipart,
    onBindEnded,
    onBindTrace: blobBindTraceLogger(blobs.log),
    onMultipartProgress,
    onStageResolved,
    onStageUnavailable,
    processedCursorFor: blobs.processedCursorFor,
    signedAt,
    slotId,
    verifiedDocumentVersion,
  });
  if (!result || stillCurrent?.() === false) {
    return null;
  }

  return {
    blobId,
    bindingId,
    writerProjection: material.writerProjection,
    ...result,
  };
}
