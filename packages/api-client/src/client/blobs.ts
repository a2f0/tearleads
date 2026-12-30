import { isPlainObject } from "@tearleads/validators/isPlainObject";
import {
  bindBlobAttachmentOperation,
  detachBlobAttachmentOperation,
  getMultipartBlobStageOperation,
  initiateMultipartBlobStageOperation,
  type ListRecoverableDocumentAttachmentsQuery,
  listDocumentAttachmentsOperation,
  listRecoverableDocumentAttachmentsOperation,
} from "@tearleads/validators/operation";
import type {
  BlobAttachmentBindRequest,
  BlobAttachmentDetachRequest,
  InitiateMultipartBlobStageRequest,
} from "@tearleads/validators/request";
import type {
  BlobAttachmentBindResponse,
  BlobAttachmentDetachResponse,
  ListDocumentAttachmentsResponse,
} from "@tearleads/validators/response";
import { blobAttachmentSummaryFromStagedBind } from "@tearleads/validators/response";
import { boundedMetadata } from "../boundedMetadataResponse";
import { bindPrototypeMethods, cachedRequest } from "../requestInternals";
import {
  bindBlobAttachment as blobAttachmentBind,
  detachBlobAttachment as blobAttachmentDetach,
} from "../routes/blobs/attachments";
import {
  type BlobDownloadOptions,
  getBlobBytes,
  getRecoverableDocumentAttachmentBytes,
  type UploadMultipartBlobPartBytesRequest,
} from "../routes/blobs/get";
import {
  getMultipartBlobStage as multipartGet,
  initiateMultipartBlobStage as multipartInitiate,
} from "../routes/blobs/multipart";
import { uploadMultipartBlobPartBytes } from "../routes/blobs/multipartUpload";
import {
  listDocumentAttachments as documentAttachmentsList,
  listRecoverableDocumentAttachments as recoverableDocumentAttachmentsList,
} from "../routes/documents/attachments";
import { verificationRequestOptions } from "../sessionRequestInit";
import type { RequestResultOptions } from "../types";
import { privateRead } from "../types";
import type { ApiClientContext } from "./apiClientContext";

type AttachmentList = ListDocumentAttachmentsResponse;

/**
 * Multipart blob staging, blob bytes, and document attachment bindings, with
 * the per-document attachment listing cache they keep current.
 */
export class BlobArea {
  private readonly attachmentLists: ApiClientContext["documentAttachmentListRequestsByDocumentId"];

  constructor(private readonly context: ApiClientContext) {
    bindPrototypeMethods(this, BlobArea.prototype);
    this.attachmentLists = context.documentAttachmentListRequestsByDocumentId;
  }

  private updateCachedDocumentAttachmentList(
    documentId: string,
    update: (attachments: AttachmentList) => AttachmentList,
  ): void {
    const cached = this.attachmentLists.get(documentId);
    if (!cached) {
      return;
    }

    let next: Promise<AttachmentList | null>;
    next = cached
      .then((attachments) => {
        if (!attachments) {
          if (this.attachmentLists.get(documentId) === next) {
            this.attachmentLists.delete(documentId);
          }
          return attachments;
        }

        return update(attachments);
      })
      .catch(() => {
        // The underlying list fetch failed. Drop this derived cache entry so the
        // next read refetches, and resolve to null (the cache's miss semantics)
        // rather than rethrowing: nothing awaits this derived promise directly,
        // so a rethrow would surface as an unhandled rejection. Callers already
        // awaiting the original request still observe its rejection.
        if (this.attachmentLists.get(documentId) === next) {
          this.attachmentLists.delete(documentId);
        }
        return null;
      });
    this.attachmentLists.set(documentId, next);
  }

  /**
   * The bind acknowledges by hash, so the cached listing entry is rebuilt
   * from the request it acknowledged: a staged upload's bind creates the blob,
   * so its one binding's KEK targets are the ones its content-key bundle wraps
   * to, and it stores exactly the signed event, bundle, and write header it
   * carried. Any other bind (no staged blob, or a target set other than the
   * one the bundle names) keeps material the response does not carry, so it
   * drops the cached listing instead.
   */
  private cacheBlobAttachmentBindResponse(
    request: BlobAttachmentBindRequest,
    response: BlobAttachmentBindResponse,
  ): void {
    const { stagedBlob } = request;
    if (
      !stagedBlob ||
      response.blobKeyTargetHash !== request.contentKeyBundle.targetHash
    ) {
      this.attachmentLists.delete(response.documentId);
      return;
    }
    const binding = blobAttachmentSummaryFromStagedBind(
      { ...request, stagedBlob },
      response,
    );
    this.updateCachedDocumentAttachmentList(response.documentId, (list) => ({
      ...list,
      attachments: [
        ...list.attachments.filter(
          (cachedBinding) => cachedBinding.slotId !== response.slotId,
        ),
        binding,
      ],
    }));
  }

  private cacheBlobAttachmentDetachResponse(
    response: BlobAttachmentDetachResponse,
  ): void {
    this.updateCachedDocumentAttachmentList(response.documentId, (list) => ({
      ...list,
      attachments: list.attachments.filter(
        (binding) => binding.bindingId !== response.bindingId,
      ),
    }));
  }

  // An attachment write updates the cached listing from its response; a
  // refused or failed write leaves every listing unknown, so all are dropped.
  private attachmentWrite<R>(
    write: Promise<R | null>,
    cacheResponse: (response: R) => void,
    body: unknown,
    stillCurrent: RequestResultOptions["stillCurrent"],
  ): Promise<R | null> {
    const session = this.context.runtime.responseRequest.sessionSignal?.();
    const { documentId } = isPlainObject(body) ? body : {};

    const current = () => {
      if (session?.aborted) return false;
      if (stillCurrent?.() !== false) return true;
      // Even a fresh listing from this session may have arrived before the write committed.
      if (typeof documentId === "string")
        this.attachmentLists.delete(documentId);
      return false;
    };
    return write
      .then((response) => {
        if (!current()) return null;
        if (response) {
          cacheResponse(response);
        } else {
          this.attachmentLists.clear();
        }
        return response;
      })
      .catch((error: unknown) => {
        if (current()) this.attachmentLists.clear();
        throw error;
      });
  }

  initiateMultipartBlobStage(
    input: InitiateMultipartBlobStageRequest,
    options?: RequestResultOptions,
  ) {
    return this.context.send(
      multipartInitiate,
      multipartInitiate.path,
      initiateMultipartBlobStageOperation,
      input,
      options,
    );
  }

  getMultipartBlobStage(stageId: string, options?: RequestResultOptions) {
    return this.context.send(
      multipartGet,
      multipartGet.path(stageId),
      getMultipartBlobStageOperation,
      undefined,
      options,
    );
  }

  uploadMultipartBlobPartBytes(
    stageId: string,
    partNumber: number,
    input: UploadMultipartBlobPartBytesRequest,
    options: RequestResultOptions = {},
  ) {
    return this.transfer(options, (scoped) =>
      uploadMultipartBlobPartBytes(
        this.context.transport,
        stageId,
        partNumber,
        input,
        undefined,
        scoped,
      ),
    );
  }

  getBlobBytes(blobId: string, options: BlobDownloadOptions = {}) {
    if (
      options.maxEncryptedByteLength !== undefined &&
      !this.context.streamingDownloads
    )
      return Promise.resolve(null);
    return this.transfer(options, (scoped) =>
      getBlobBytes(this.context.transport, blobId, undefined, {
        ...scoped,
        [privateRead]:
          options.maxEncryptedByteLength !== undefined &&
          Boolean(options.signal),
        maxEncryptedByteLength: options.maxEncryptedByteLength,
      }),
    );
  }

  getRecoverableDocumentAttachmentBytes(
    documentId: string,
    blobId: string,
    options: BlobDownloadOptions = {},
  ) {
    if (
      options.maxEncryptedByteLength !== undefined &&
      !this.context.streamingDownloads
    )
      return Promise.resolve(null);
    return this.transfer(options, (scoped) =>
      getRecoverableDocumentAttachmentBytes(
        this.context.transport,
        documentId,
        blobId,
        undefined,
        {
          ...scoped,
          [privateRead]:
            options.maxEncryptedByteLength !== undefined &&
            Boolean(options.signal),
          maxEncryptedByteLength: options.maxEncryptedByteLength,
        },
      ),
    );
  }

  private async transfer<T>(
    options: RequestResultOptions,
    run: (scoped: RequestResultOptions) => Promise<T | null>,
  ): Promise<T | null> {
    const scoped = this.context.runtime.withSessionSignal(
      verificationRequestOptions(
        options,
        undefined,
        this.context.requestPolicy,
      ),
    );
    const result = await run(scoped);
    return scoped.signal?.aborted ? null : result;
  }

  bindBlobAttachment(
    blobId: string,
    input: BlobAttachmentBindRequest,
    options: RequestResultOptions = {},
  ) {
    return this.attachmentWrite(
      this.context.send(
        blobAttachmentBind,
        blobAttachmentBind.path(blobId),
        bindBlobAttachmentOperation,
        input,
        options,
      ),
      (response) => this.cacheBlobAttachmentBindResponse(input, response),
      input.body,
      options.stillCurrent,
    );
  }

  detachBlobAttachment(
    blobId: string,
    bindingId: string,
    input: BlobAttachmentDetachRequest,
    options: RequestResultOptions = {},
  ) {
    return this.attachmentWrite(
      this.context.send(
        blobAttachmentDetach,
        blobAttachmentDetach.path(blobId, bindingId),
        detachBlobAttachmentOperation,
        input,
        options,
      ),
      this.cacheBlobAttachmentDetachResponse,
      input.body,
      options.stillCurrent,
    );
  }

  listDocumentAttachments(
    documentId: string,
    options: {
      refresh?: boolean;
      boundedListing?: boolean;
      signal?: AbortSignal | undefined;
    } = {},
  ) {
    if (options.refresh) {
      this.attachmentLists.delete(documentId);
    }
    if (options.boundedListing || options.signal) {
      // A bounded reader must not join a listing with different cancellation or buffering rules.
      if (options.boundedListing && !this.context.streamingDownloads)
        return Promise.resolve(null);
      return this.context.send(
        documentAttachmentsList,
        documentAttachmentsList.path(documentId),
        listDocumentAttachmentsOperation,
        undefined,
        {
          [privateRead]: Boolean(options.signal),
          [boundedMetadata]: options.boundedListing
            ? "attachment-list"
            : undefined,
          signal: options.signal,
          stillCurrent: () => !options.signal?.aborted,
        },
      );
    }
    return cachedRequest(this.attachmentLists, documentId, () =>
      this.context.send(
        documentAttachmentsList,
        documentAttachmentsList.path(documentId),
        listDocumentAttachmentsOperation,
      ),
    );
  }

  listRecoverableDocumentAttachments(
    documentId: string,
    options: RequestResultOptions &
      ListRecoverableDocumentAttachmentsQuery = {},
  ) {
    const { afterBindingId, beforeDetachedAt, limit, slotId, ...requestOpts } =
      options;
    const query: ListRecoverableDocumentAttachmentsQuery = {
      ...(afterBindingId !== undefined ? { afterBindingId } : {}),
      ...(beforeDetachedAt !== undefined ? { beforeDetachedAt } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(slotId !== undefined ? { slotId } : {}),
    };
    return this.context.send(
      recoverableDocumentAttachmentsList,
      recoverableDocumentAttachmentsList.path(documentId, query),
      listRecoverableDocumentAttachmentsOperation,
      undefined,
      {
        ...requestOpts,
        [boundedMetadata]: this.context.streamingDownloads
          ? "attachment-list"
          : undefined,
        [privateRead]: true,
      },
    );
  }
}
