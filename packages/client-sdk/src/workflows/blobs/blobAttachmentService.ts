import { KeyingVerificationError } from "@tearleads/crypto";
import type { BlobAttachmentDetachRequest } from "@tearleads/validators/request";
import {
  type BlobAttachmentCollaborators,
  requireEncapsulationSecretKey,
} from "../../data/blobs/attachments/collaborators";
import { signBlobAttachmentDetachEvent } from "../../data/blobs/attachments/events";
import {
  assertBlobAttachmentDetachResponse,
  isAttachmentAccessStateStale,
  isAttachmentDocumentChanged,
} from "../../data/blobs/attachments/responses";
import type {
  DecryptDocumentAttachmentBlobRequest,
  DetachDocumentAttachmentRequest,
  DetachDocumentAttachmentResult,
  UploadDocumentAttachmentRequest,
  UploadDocumentAttachmentResult,
} from "../../data/blobs/attachments/types";
import type { BlobBytes } from "../../data/blobs/blobContracts";
import { authorizingContainerPathRefs } from "../../data/documents/shared/projection";
import { readCanonicalRecord } from "../../data/keying/canonicalJson";
import { requireProjectionUserKeyResolver } from "../../data/keyingProjectionVerification";
import { assertProjectionVerificationCurrent } from "../../data/keyingProjectionVerification/types";
import { decryptDocumentAttachmentBlob } from "./hydration/decrypt";
import type { ExpectedDownloadSizes } from "./hydration/expectedDownloadSizes";
import {
  type HydrateDocumentAttachmentBlobsRequest,
  type HydratedDocumentAttachmentBlob,
  hydrateDocumentAttachmentBlobs,
} from "./hydration/hydrate";
import {
  type RecoverDetachedDocumentAttachmentBlobsRequest,
  type RecoveredDetachedDocumentAttachmentBlob,
  recoverDetachedDocumentAttachmentBlobs,
} from "./hydration/recoverDetached";
import {
  type PreparedUploadDocumentAttachmentRequest,
  uploadPreparedDocumentAttachment,
} from "./upload";
import { MAX_ACCESS_STATE_REFRESHES } from "./upload/bindAtDocumentVersion";
import { resolveBlobMutationWriterProjection } from "./verification/writerProjection";

let collaboratorsOf: (
  service: BlobAttachmentService,
) => BlobAttachmentCollaborators;

async function buildSignedDetachRequest(
  blobs: BlobAttachmentCollaborators,
  input: DetachDocumentAttachmentRequest & {
    readonly eventId: string;
    readonly resolveProjectionUserKey: ReturnType<
      typeof requireProjectionUserKeyResolver
    >;
    readonly signedAt: string;
  },
) {
  const resolved = await resolveBlobMutationWriterProjection({
    apiClient: blobs.api,
    documentId: input.documentId,
    errorLabel: "Blob attachment detach",
    execSql: blobs.execSql,
    isRemoteSyncBlocked: input.isRemoteSyncBlocked,
    stillCurrent: input.stillCurrent,
    warmReferencedPrincipalPolicies: input.warmReferencedPrincipalPolicies,
    resolveProjectionUserKey: input.resolveProjectionUserKey,
    writerProjection: input.writerProjection,
  });
  if (!resolved) return null;
  const { manifestIdentity, writerProjection } = resolved;
  const pathRefs = authorizingContainerPathRefs(writerProjection);
  const { body, event } = await signBlobAttachmentDetachEvent({
    author: input.author,
    bindingId: input.bindingId,
    blobId: input.blobId,
    documentId: input.documentId,
    eventId: input.eventId,
    manifestIdentity,
    signedAt: input.signedAt,
    slotId: input.slotId,
    authorizingContainerPathRefs: pathRefs,
  });
  // Updates this device voided would refuse the detach at any version.
  const cursor = await blobs.processedCursorFor?.({
    documentId: input.documentId,
    version: input.documentVersionVector,
  });
  const request: BlobAttachmentDetachRequest = {
    event: readCanonicalRecord(event, "Blob attachment detach event"),
    body: readCanonicalRecord(body, "Blob attachment detach body"),
    authorizingContainerPathRefs: pathRefs,
    documentVersionVector: input.documentVersionVector,
    ...(cursor === undefined ? {} : { processedThroughUpdateId: cursor }),
  };
  return { manifestIdentity, request, writerProjection };
}

function handleDetachFailure(
  blobs: BlobAttachmentCollaborators,
  input: {
    readonly accessRefreshes: number;
    readonly failure: ReturnType<
      NonNullable<BlobAttachmentCollaborators["api"]["getRequestFailure"]>
    >;
    readonly organizationId: string;
    readonly request: DetachDocumentAttachmentRequest;
  },
): "retry" | "stop" {
  if (isAttachmentDocumentChanged(input.failure)) {
    input.request.onDocumentChanged?.();
    return "stop";
  }
  const canRetry =
    isAttachmentAccessStateStale(input.failure) &&
    input.accessRefreshes < MAX_ACCESS_STATE_REFRESHES &&
    input.request.stillCurrent?.() !== false &&
    !input.request.isRemoteSyncBlocked?.(input.organizationId);
  if (canRetry) {
    blobs.api.evictDocumentWriterProjection?.(input.request.documentId);
    return "retry";
  }
  input.failure?.report?.();
  return "stop";
}

/**
 * Client Blob Storage: uploads, detaches, hydrates, and decrypts document
 * attachment blobs. One instance binds the API client, executor, and key
 * material of one documents runtime snapshot; each request carries what varies
 * per call, such as ids, the projection key resolver, and currency checks.
 */
export class BlobAttachmentService {
  private readonly blobs: BlobAttachmentCollaborators;
  private readonly expectedDownloads: ExpectedDownloadSizes | undefined;

  static {
    collaboratorsOf = (service) => service.blobs;
  }

  constructor(
    collaborators: BlobAttachmentCollaborators,
    expectedDownloads?: Omit<ExpectedDownloadSizes, "signal"> & {
      signal?: AbortSignal | undefined;
    },
  ) {
    if (expectedDownloads && !collaborators.api.supportsBoundedAttachmentReads)
      throw new Error(
        "This transport does not support bounded attachment reads.",
      );
    this.blobs = collaborators;
    // A signal selects the bounded reader for every read, so one is always set.
    this.expectedDownloads = expectedDownloads && {
      ...expectedDownloads,
      signal: expectedDownloads.signal ?? new AbortController().signal,
    };
  }

  /** Limit this document's hydration to known slot sizes before reading any body. */
  withExpectedDownloads(
    documentId: string,
    sizesBySlot: ReadonlyMap<string, number>,
    signal?: AbortSignal,
    onVerifiedBinding?: ExpectedDownloadSizes["onVerifiedBinding"],
  ): BlobAttachmentService {
    return new BlobAttachmentService(this.blobs, {
      documentId,
      sizesBySlot: new Map(sizesBySlot),
      onVerifiedBinding,
      signal,
    });
  }

  /** Inspects the source itself; any `sourceSnapshot` a caller attaches is dropped. */
  uploadDocumentAttachment(
    request: UploadDocumentAttachmentRequest,
  ): Promise<UploadDocumentAttachmentResult | null> {
    return uploadPreparedDocumentAttachment(this.blobs, {
      ...request,
      sourceSnapshot: undefined,
    });
  }

  async detachDocumentAttachment(
    input: DetachDocumentAttachmentRequest,
  ): Promise<DetachDocumentAttachmentResult | null> {
    const eventId = input.eventId ?? crypto.randomUUID();
    const signedAt = input.signedAt ?? new Date().toISOString();
    const resolveProjectionUserKey = requireProjectionUserKeyResolver(
      input.resolveProjectionUserKey,
      "Document attachment detach",
    );
    const failurePath = {
      method: "POST" as const,
      path: `/blobs/${encodeURIComponent(input.blobId)}/attachment-bindings/${encodeURIComponent(input.bindingId)}/detach`,
    };
    let currentWriterProjection = input.writerProjection;
    let initialOrganizationId: string | undefined;
    for (let accessRefreshes = 0; ; accessRefreshes += 1) {
      const prepared = await buildSignedDetachRequest(this.blobs, {
        ...input,
        eventId,
        resolveProjectionUserKey,
        signedAt,
        writerProjection: currentWriterProjection,
      });
      if (!prepared) return null;
      const organizationId = prepared.manifestIdentity.organizationId;
      initialOrganizationId ??= organizationId;
      if (organizationId !== initialOrganizationId) {
        throw new KeyingVerificationError(
          "object_mismatch",
          "Blob attachment detach document organization changed across projection refresh",
        );
      }
      assertProjectionVerificationCurrent(input.stillCurrent);
      // The client records each failure as a new object, so an unchanged
      // record means this request recorded none.
      const earlier = this.blobs.api.getRequestFailure?.(failurePath) ?? null;
      const response = await this.blobs.api.detachBlobAttachment(
        input.blobId,
        input.bindingId,
        prepared.request,
        {
          expectedPaymentRequiredOrganizationId: organizationId,
          reportErrors: false,
          stillCurrent: input.stillCurrent,
        },
      );
      if (response) {
        assertProjectionVerificationCurrent(input.stillCurrent);
        assertBlobAttachmentDetachResponse({
          bindingId: input.bindingId,
          blobId: input.blobId,
          documentId: input.documentId,
          response,
          slotId: input.slotId,
        });
        return {
          request: prepared.request,
          response,
          writerProjection: prepared.writerProjection,
        };
      }
      const recorded = this.blobs.api.getRequestFailure?.(failurePath) ?? null;
      const failure = recorded === earlier ? null : recorded;
      const outcome = handleDetachFailure(this.blobs, {
        accessRefreshes,
        failure,
        organizationId,
        request: input,
      });
      if (outcome !== "retry") return null;
      currentWriterProjection = undefined;
    }
  }

  hydrateDocumentAttachmentBlobs(
    request: HydrateDocumentAttachmentBlobsRequest,
  ): Promise<HydratedDocumentAttachmentBlob[] | null> {
    return hydrateDocumentAttachmentBlobs(
      this.blobs,
      request,
      this.expectedDownloads,
    );
  }

  decryptDocumentAttachmentBlob(
    request: DecryptDocumentAttachmentBlobRequest,
  ): Promise<BlobBytes> {
    return decryptDocumentAttachmentBlob({
      ...request,
      execSql: this.blobs.execSql,
      targetSecretKey: requireEncapsulationSecretKey(
        this.blobs,
        "Document attachment blob decrypt",
      ),
    });
  }
}

/**
 * Uploads a source that `inspectBlobSource` snapshotted, through a service's
 * collaborators. Document stores only: the snapshot is trusted to describe the
 * bytes, and pairing it with other bytes could reuse AES-GCM nonces, so this
 * stays off the class and out of the package root.
 */
export function uploadInspectedDocumentAttachment(
  service: BlobAttachmentService,
  request: PreparedUploadDocumentAttachmentRequest,
): Promise<UploadDocumentAttachmentResult | null> {
  return uploadPreparedDocumentAttachment(collaboratorsOf(service), request);
}

/**
 * Recovers detached attachment bytes from the API's retention grace period
 * through a service's collaborators. Kept off the root-exported service class
 * because only `DocumentStore.restoreContent` orchestrates re-attachment.
 */
export function recoverDetachedDocumentAttachmentBlobsFromService(
  service: BlobAttachmentService,
  request: RecoverDetachedDocumentAttachmentBlobsRequest,
): Promise<RecoveredDetachedDocumentAttachmentBlob[]> {
  if (!(service instanceof BlobAttachmentService)) {
    return Promise.resolve([]);
  }
  return recoverDetachedDocumentAttachmentBlobs(
    collaboratorsOf(service),
    request,
  );
}
