import {
  type AccessEvent,
  type AttachmentBindAccessEventBody,
  KeyingVerificationError,
  type WriteHeader,
} from "@tearleads/crypto";
import type {
  BlobAttachmentBindRequest,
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
import { assertBlobAttachmentBindResponse } from "../../../data/blobs/attachments/responses";
import type {
  BlobAttachmentApi,
  BlobAttachmentMaterial,
  MultipartStageResolvedListener,
  MultipartUploadProgressListener,
  UploadDocumentAttachmentRequest,
  UploadDocumentAttachmentResult,
} from "../../../data/blobs/attachments/types";
import { createBlobByteSource } from "../../../data/blobs/blobContracts";
import { authorizingContainerPathRefs } from "../../../data/documents/shared/projection";
import type { DocumentCreateAuthor } from "../../../data/documents/shared/types";
import { readCanonicalRecord } from "../../../data/keying/canonicalJson";
import { requireProjectionUserKeyResolver } from "../../../data/keyingProjectionVerification";
import {
  type BlobAttachmentAccessMaterial,
  resolveBlobAttachmentAccessMaterialWithRetry,
} from "./accessMaterial";
import { resolveMultipartUploadOptions } from "./automaticMultipartUpload";
import {
  bindAtVerifiedDocumentVersion,
  type DocumentVersionBindStatus,
  MAX_ACCESS_STATE_REFRESHES,
} from "./bindAtDocumentVersion";
import type { BlobBindTraceEmitter } from "./bindTrace";
import { UploadPausedError } from "./multipartStageResolution";
import { stageMultipartBlobAttachment } from "./multipartUpload";

export type { DocumentVersionBindStatus };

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
  onAccessStateStaleRetry?: (() => void) | undefined;
  onMultipartProgress?: MultipartUploadProgressListener | undefined;
  onStageResolved?: MultipartStageResolvedListener | undefined;
  onBindEnded?: PreparedUploadDocumentAttachmentRequest["onBindEnded"];
  onBindTrace?: BlobBindTraceEmitter | undefined;
  onStageUnavailable?: ((stageId: string) => Promise<void>) | undefined;
  processedCursorFor: BlobAttachmentCollaborators["processedCursorFor"];
  refreshAccessMaterial: (
    expectedOrganizationId: string,
  ) => Promise<BlobAttachmentAccessMaterial | null>;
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

async function signBindMaterial(
  input: StageAndBindInput,
  material: BlobAttachmentMaterial,
  stageId: string,
) {
  const pathRefs = authorizingContainerPathRefs(material.writerProjection);
  const { body, event } = await signBlobAttachmentEvent({
    author: input.author,
    bindingId: input.bindingId,
    blobId: input.blobId,
    documentId: input.documentId,
    eventId: input.eventId,
    expectedBindingId: input.expectedBindingId,
    manifestIdentity: material.manifestIdentity,
    signedAt: input.signedAt,
    slotId: input.slotId,
    authorizingContainerPathRefs: pathRefs,
  });
  const { writeHeader, writeHeaderHash } = await signBlobAttachmentWriteHeader({
    authorizingContainerPathRefs: pathRefs,
    author: input.author,
    blobAccessManifestHash: material.blobAccessManifestHash,
    blobId: input.blobId,
    contentKeyEpoch: input.contentKeyEpoch,
    encrypted: material.encrypted,
    manifestIdentity: material.manifestIdentity,
    signedAt: input.signedAt,
    targetHash: material.targetHash,
  });
  return {
    body,
    event,
    plainRequest: blobAttachmentBindRequest({
      body,
      event,
      material,
      stageId,
      writeHeader,
    }),
    writeHeader,
    writeHeaderHash,
  };
}

async function refreshMaterialForStagedBind(
  input: StageAndBindInput,
  stagedOrganizationId: string,
  encrypted: BlobAttachmentMaterial["encrypted"],
): Promise<BlobAttachmentMaterial | null> {
  input.onAccessStateStaleRetry?.();
  input.apiClient.evictDocumentWriterProjection?.(input.documentId);
  const refreshed = await input.refreshAccessMaterial(stagedOrganizationId);
  if (!refreshed || input.stillCurrent?.() === false) {
    return null;
  }
  if (refreshed.manifestIdentity.organizationId !== stagedOrganizationId) {
    throw new KeyingVerificationError(
      "object_mismatch",
      "Blob attachment upload document organization changed across projection refresh",
    );
  }
  return { ...refreshed, encrypted };
}

async function verifyBoundAttachmentResponse(input: {
  readonly bound: {
    readonly request: BlobAttachmentBindRequest;
    readonly response: BlobAttachmentBindResponse;
  };
  readonly material: BlobAttachmentMaterial;
  readonly signed: Awaited<ReturnType<typeof signBindMaterial>>;
  readonly upload: StageAndBindInput;
}) {
  await assertBlobAttachmentBindResponse({
    body: input.signed.body,
    bindingId: input.upload.bindingId,
    blobAccessManifestHash: input.material.blobAccessManifestHash,
    blobId: input.upload.blobId,
    contentKeyBundle: input.material.contentKeyBundle,
    documentId: input.upload.documentId,
    event: input.signed.event,
    manifestIdentity: input.material.manifestIdentity,
    response: input.bound.response,
    slotId: input.upload.slotId,
    targetHash: input.material.targetHash,
    writeHeaderHash: input.signed.writeHeaderHash,
  });
  return {
    request: input.bound.request,
    response: input.bound.response,
    sha256: input.material.encrypted.sha256,
    byteLength: input.material.encrypted.byteLength,
    writeHeader: input.signed.writeHeader,
    writeHeaderHash: input.signed.writeHeaderHash,
    writerProjection: input.material.writerProjection,
  };
}

function canReplanStagedBind(input: {
  readonly canRetryAccessStateStale: boolean;
  readonly organizationId: string;
  readonly status:
    | "abandoned"
    | "accessStateStale"
    | "documentChanged"
    | "failed";
  readonly upload: StageAndBindInput;
}): boolean {
  return (
    input.status === "accessStateStale" &&
    input.canRetryAccessStateStale &&
    input.upload.stillCurrent?.() !== false &&
    !input.upload.isRemoteSyncBlocked?.(input.organizationId)
  );
}

function runStagedBindAttempt(input: {
  readonly accessRefreshes: number;
  readonly canRetryAccessStateStale: boolean;
  readonly plainRequest: Awaited<
    ReturnType<typeof signBindMaterial>
  >["plainRequest"];
  readonly stagedOrganizationId: string;
  readonly upload: StageAndBindInput;
}) {
  return bindAtVerifiedDocumentVersion({
    apiClient: input.upload.apiClient,
    blobId: input.upload.blobId,
    canRetryAccessStateStale: input.canRetryAccessStateStale,
    documentId: input.upload.documentId,
    // A carried documentSync was signed against the initial access state;
    // drop it after a stale-access replan so the queued row syncs on its own.
    documentSync:
      input.accessRefreshes === 0 ? input.upload.documentSync : undefined,
    onBindTrace: input.upload.onBindTrace,
    organizationId: input.stagedOrganizationId,
    plainRequest: input.plainRequest,
    processedCursorFor: async (version) =>
      input.upload.processedCursorFor?.({
        documentId: input.upload.documentId,
        version,
      }),
    stillCurrent: input.upload.stillCurrent,
    isRemoteSyncBlocked: input.upload.isRemoteSyncBlocked,
    verifiedDocumentVersion: input.upload.verifiedDocumentVersion,
  });
}

async function stageAndBindBlobAttachment(input: StageAndBindInput): Promise<{
  request: BlobAttachmentBindRequest;
  response: BlobAttachmentBindResponse;
  sha256: string;
  byteLength: number;
  writeHeader: WriteHeader;
  writeHeaderHash: string;
  writerProjection: BlobAttachmentMaterial["writerProjection"];
} | null> {
  const stageId = await stageBlobBytes(input);
  if (!stageId) return null;
  const stagedOrganizationId = input.material.manifestIdentity.organizationId;
  let material = input.material;

  for (let accessRefreshes = 0; ; accessRefreshes += 1) {
    const signed = await signBindMaterial(input, material, stageId);
    const canRetryAccessStateStale =
      accessRefreshes < MAX_ACCESS_STATE_REFRESHES;
    const bound = await runStagedBindAttempt({
      accessRefreshes,
      canRetryAccessStateStale,
      plainRequest: signed.plainRequest,
      stagedOrganizationId,
      upload: input,
    });
    if (bound.status === "bound") {
      input.onBindEnded?.("bound");
      if (input.stillCurrent?.() === false) return null;
      return verifyBoundAttachmentResponse({
        bound,
        material,
        signed,
        upload: input,
      });
    }
    if (
      !canReplanStagedBind({
        canRetryAccessStateStale,
        organizationId: stagedOrganizationId,
        status: bound.status,
        upload: input,
      })
    ) {
      input.onBindEnded?.(
        bound.status === "accessStateStale" ? "failed" : bound.status,
      );
      return null;
    }
    const nextMaterial = await refreshMaterialForStagedBind(
      input,
      stagedOrganizationId,
      material.encrypted,
    );
    if (!nextMaterial) {
      input.onBindEnded?.("failed");
      return null;
    }
    material = nextMaterial;
  }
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

function blobBindTraceLogger(
  log: BlobAttachmentCollaborators["log"],
): BlobBindTraceEmitter | undefined {
  return log ? (line) => log(`Documents: ${line}`) : undefined;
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
    onAccessStateStaleRetry,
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

  const resolveAccessMaterial = (
    freshWriterProjection: UploadDocumentAttachmentRequest["writerProjection"],
    expectedOrganizationId?: string,
  ) =>
    resolveBlobAttachmentAccessMaterialWithRetry({
      apiClient,
      bindingId,
      blobId,
      contentKey,
      contentKeyEpoch,
      documentId,
      execSql,
      expectedOrganizationId,
      isRemoteSyncBlocked,
      resolveProjectionUserKey: resolveProjectionUserKeyForUpload,
      stillCurrent,
      targetSecretKey,
      warmReferencedPrincipalPolicies,
      writerProjection: freshWriterProjection,
    });

  const access = await resolveAccessMaterial(writerProjection);
  if (!access) return null;
  const encrypted = await prepareBlobEncryption({
    blobId,
    chunkSize: resolvedMultipart.partSize,
    contentKey,
    contentKeyBundle: access.contentKeyBundle,
    nonceSeed,
    organizationId: access.manifestIdentity.organizationId,
    source,
    sourceSnapshot,
  });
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
    material: { ...access, encrypted },
    stillCurrent,
    isRemoteSyncBlocked,
    multipart: resolvedMultipart,
    onAccessStateStaleRetry,
    onBindEnded,
    onBindTrace: blobBindTraceLogger(blobs.log),
    onMultipartProgress,
    onStageResolved,
    onStageUnavailable,
    processedCursorFor: blobs.processedCursorFor,
    refreshAccessMaterial: (expectedOrganizationId) =>
      resolveAccessMaterial(undefined, expectedOrganizationId),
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
    ...result,
  };
}
