import type {
  BlobBytesResponse,
  BlobDownloadOptions,
  RequestFailureKind,
  RequestResultOptions,
  UploadMultipartBlobPartBytesRequest,
} from "@tearleads/api-client";
import type {
  BlobContentKeyTarget,
  BlobEnvelopeHeaderRecord,
  BlobEnvelopeRecord,
  WriteHeader,
} from "@tearleads/crypto";
import type { ListRecoverableDocumentAttachmentsQuery } from "@tearleads/validators/operation";
import type {
  BlobAttachmentBindRequest,
  BlobAttachmentDetachRequest,
  BlobContentKeyBundleRequest,
  DocumentSyncRequest,
  InitiateMultipartBlobStageRequest,
} from "@tearleads/validators/request";
import type {
  BlobAttachmentBindResponse,
  BlobAttachmentDetachResponse,
  BlobAttachmentSummary,
  DocumentWriterProjectionResponse,
  InitiateMultipartBlobStageResponse,
  ListDocumentAttachmentsResponse,
  ListRecoverableDocumentAttachmentsResponse,
  MultipartBlobStageStatusResponse,
  UploadMultipartBlobPartResponse,
} from "@tearleads/validators/response";
import type { DocumentCreateAuthor } from "../../documents/shared/types";
import type {
  ProjectionUserKeyResolver,
  ReferencedPrincipalPolicyWarmer,
} from "../../keyingProjectionVerification";
import type { UnwrapSecretKey } from "../../shared/unwrapSecretKeys";
import type { ExecSql } from "../../sqlite/sqlSchema";
import type { BlobByteSourceInput, BlobBytes } from "../blobContracts";

export const BLOB_CONTENT_RECORD_KEY_INFO_DOMAIN =
  "tearleads.blob.content-record-key-info";
export const BLOB_CONTENT_RECORD_AAD_DOMAIN =
  "tearleads.blob.content-record-aad";
export const BLOB_CONTENT_RECORD_NONCE_DOMAIN =
  "tearleads.blob.content-record-nonce";
export const BLOB_CONTENT_RECORD_HKDF_SALT: Uint8Array<ArrayBuffer> =
  new TextEncoder().encode("tearleads.blob.content-record-hkdf-salt");
export const TEXT_ENCODER = new TextEncoder();

export interface BlobAttachmentRequestOptions {
  readonly stillCurrent?: (() => boolean) | undefined;
  readonly expectedPaymentRequiredOrganizationId?: string | undefined;
  /** False defers reporting to the caller, through the failure's `report`. */
  readonly reportErrors?: boolean | undefined;
}

export interface BlobAttachmentApi {
  bindBlobAttachment(
    blobId: string,
    input: BlobAttachmentBindRequest,
    options?: BlobAttachmentRequestOptions,
  ): Promise<BlobAttachmentBindResponse | null>;
  clearWriterProjectionCaches?(): void;
  evictDocumentWriterProjection?(documentId: string): void;
  getRequestFailure?(input: {
    method: "DELETE" | "GET" | "POST" | "PUT";
    path: string;
  }): {
    readonly code?: string | undefined;
    readonly kind: RequestFailureKind;
    readonly message: string;
    readonly report?: (() => void) | undefined;
    readonly status: number | null;
  } | null;
  getDocumentWriterProjection(
    documentId: string,
    options?: { readonly stillCurrent?: (() => boolean) | undefined },
  ): Promise<DocumentWriterProjectionResponse | null>;
  getMultipartBlobStage(
    stageId: string,
    options?: RequestResultOptions,
  ): Promise<MultipartBlobStageStatusResponse | null>;
  initiateMultipartBlobStage(
    input: InitiateMultipartBlobStageRequest,
    options?: RequestResultOptions,
  ): Promise<InitiateMultipartBlobStageResponse | null>;
  uploadMultipartBlobPartBytes(
    stageId: string,
    partNumber: number,
    input: UploadMultipartBlobPartBytesRequest,
    options?: RequestResultOptions,
  ): Promise<UploadMultipartBlobPartResponse | null>;
}

export interface BlobAttachmentDetachApi {
  detachBlobAttachment(
    blobId: string,
    bindingId: string,
    input: BlobAttachmentDetachRequest,
    options?: BlobAttachmentRequestOptions,
  ): Promise<BlobAttachmentDetachResponse | null>;
  getDocumentWriterProjection(
    documentId: string,
    options?: { readonly stillCurrent?: (() => boolean) | undefined },
  ): Promise<DocumentWriterProjectionResponse | null>;
}

export interface DocumentAttachmentHydrationApi {
  /** Enforces per-request metadata and ciphertext limits before buffering. */
  readonly supportsBoundedAttachmentReads?: boolean;
  evictDocumentWriterProjection?(documentId: string): void;
  getBlobBytes(
    blobId: string,
    options?: BlobDownloadOptions,
  ): Promise<BlobBytesResponse | null>;
  getRecoverableDocumentAttachmentBytes?(
    documentId: string,
    blobId: string,
    options?: BlobDownloadOptions,
  ): Promise<BlobBytesResponse | null>;
  getDocumentWriterProjection(
    documentId: string,
    options?: {
      readonly signal?: AbortSignal | undefined;
      readonly stillCurrent?: (() => boolean) | undefined;
    },
  ): Promise<DocumentWriterProjectionResponse | null>;
  listDocumentAttachments(
    documentId: string,
    options?: {
      refresh?: boolean;
      boundedListing?: boolean;
      signal?: AbortSignal | undefined;
    },
  ): Promise<ListDocumentAttachmentsResponse | null>;
  listRecoverableDocumentAttachments?(
    documentId: string,
    options?: RequestResultOptions & ListRecoverableDocumentAttachmentsQuery,
  ): Promise<ListRecoverableDocumentAttachmentsResponse | null>;
}

export type { BlobContentKeyTarget };

/**
 * Aliases of the crypto parser's own types. The parser is shared with the API,
 * so restating these shapes here would let the two drift apart silently.
 */
export type BlobEncryptedBytesRecord = BlobEnvelopeRecord;

/**
 * The envelope as the header establishes it. Streaming readers hold this
 * before any ciphertext is read, so it has no `chunks`: an empty array there
 * would read as an empty object rather than an unread one.
 */
export type BlobEncryptedBytesHeader = BlobEnvelopeHeaderRecord;

export type BlobEncryptedChunk = BlobEnvelopeRecord["chunks"][number];

export interface BlobSourceSnapshot {
  readonly byteLength: number;
  readonly chunkSha256: readonly string[];
  readonly chunkSize: number;
  readonly sha256: string;
}

export interface BlobEncryptionPlan {
  readonly byteLength: number;
  readonly chunkSize: number;
  readonly metadataHash: string;
  readonly partCount: number;
  readonly plaintextByteLength: number;
  readonly plaintextSha256: string;
  readonly sha256: string;
  encryptPart(index: number): Promise<BlobBytes>;
  getPartByteLength(index: number): number;
}

export interface DocumentManifestIdentity {
  documentId: string;
  manifestHash: string;
  organizationId: string;
}

export interface BlobAttachmentMaterial {
  blobAccessManifestHash: string;
  contentKeyBundle: BlobContentKeyBundleRequest;
  encrypted: BlobEncryptionPlan;
  manifestIdentity: DocumentManifestIdentity;
  targetHash: string;
  targets: BlobContentKeyTarget[];
  writerProjection: DocumentWriterProjectionResponse;
}

/**
 * Progress for an in-flight multipart blob upload.
 */
export interface MultipartUploadProgress {
  readonly bytesTotal: number;
  readonly bytesUploaded: number;
  readonly partsCompleted: number;
  readonly partsTotal: number;
}

export type MultipartUploadProgressListener = (
  progress: MultipartUploadProgress,
) => void;

/**
 * Fires once a multipart stage has been opened (or resumed), with its id and
 * plaintext chunk size. Callers persist both so a later attempt can reproduce
 * the same encrypted parts and resume instead of orphaning the partial upload.
 */
export type MultipartStageResolvedListener = (input: {
  readonly partSize: number;
  readonly stageId: string;
}) => void | Promise<void>;

/** One upload; the service supplies the API, executor, and secret key. */
export interface UploadDocumentAttachmentRequest {
  author: DocumentCreateAuthor;
  blobId?: string | undefined;
  bindingId?: string | undefined;
  bytes: BlobByteSourceInput;
  contentKey?: Uint8Array | undefined;
  contentKeyEpoch?: number | undefined;
  documentId: string;
  /**
   * The document's deferred first update for the bind to commit after its
   * binding. A bind refused with it is sent once more without it, and the
   * caller's queued row then syncs on its own.
   */
  documentSync?: DocumentSyncRequest | undefined;
  eventId?: string | undefined;
  expectedBindingId: string | null;
  isRemoteSyncBlocked?: ((organizationId: string) => boolean) | undefined;
  // A persisted nonce seed. The plaintext digest derives the envelope IV from
  // it, then each chunk derives a unique IV. Same-source retries reproduce the
  // encrypted parts; changed bytes cannot reuse their AES-GCM nonces.
  nonceSeed?: Uint8Array | undefined;
  multipart?: MultipartBlobUploadOptions | undefined;
  /**
   * Called before each bounded replan after the API refused a bind with
   * `409 attachment_access_state_stale` (for example, a concurrent container
   * recite or group policy commit). The retry reuses the completed stage.
   */
  onAccessStateStaleRetry?: (() => void) | undefined;
  onMultipartProgress?: MultipartUploadProgressListener | undefined;
  onStageResolved?: MultipartStageResolvedListener | undefined;
  resolveProjectionUserKey: ProjectionUserKeyResolver;
  signedAt?: string | undefined;
  slotId: string;
  stillCurrent?: (() => boolean) | undefined;
  /**
   * Checks that the slot still asks for these bytes and returns the encoded
   * Loro version vector of the document that check read, or null to abandon
   * the bind. Called before each bind. `refresh` is true after the API
   * refused a bind because the document has a committed update that version
   * lacks: the caller pulls before checking again, or returns null to retry
   * later. A refused bind keeps its completed stage for that retry.
   */
  verifiedDocumentVersion: (request: {
    readonly refresh: boolean;
  }) => Promise<string | null>;
  warmReferencedPrincipalPolicies?: ReferencedPrincipalPolicyWarmer | undefined;
  writerProjection?: DocumentWriterProjectionResponse | undefined;
}

export interface MultipartBlobUploadOptions {
  /** Exactly 5 MiB per plaintext encryption chunk; transport parts include envelope overhead. */
  readonly partSize: number;
  // The id of a previously opened stage to resume. When set, the upload refetches
  // that stage and skips parts the server already has instead of opening a new
  // one; if the stage is gone (expired), it falls back to a fresh stage.
  readonly resumeStageId?: string | undefined;
  readonly uploadConcurrency?: number | undefined;
}

export interface UploadDocumentAttachmentResult {
  blobId: string;
  bindingId: string;
  request: BlobAttachmentBindRequest;
  response: BlobAttachmentBindResponse;
  sha256: string;
  byteLength: number;
  writeHeader: WriteHeader;
  writeHeaderHash: string;
  writerProjection: DocumentWriterProjectionResponse;
}

/** One detach; the service supplies the API and executor. */
export interface DetachDocumentAttachmentRequest {
  author: DocumentCreateAuthor;
  bindingId: string;
  blobId: string;
  documentId: string;
  /**
   * The encoded version of the document the caller read the slot removed
   * at, holding none of the caller's unsent ops. The API refuses the detach
   * while the document holds a committed op this version lacks, or while the
   * binding was bound at a version holding an op not yet committed.
   */
  documentVersionVector: string;
  eventId?: string | undefined;
  isRemoteSyncBlocked?: ((organizationId: string) => boolean) | undefined;
  /**
   * Called when the API refused the detach that way, so the caller can pull
   * and check the slot again; the call then returns null.
   */
  onDocumentChanged?: (() => void) | undefined;
  resolveProjectionUserKey: ProjectionUserKeyResolver;
  signedAt?: string | undefined;
  slotId: string;
  stillCurrent?: (() => boolean) | undefined;
  warmReferencedPrincipalPolicies?: ReferencedPrincipalPolicyWarmer | undefined;
  writerProjection?: DocumentWriterProjectionResponse | undefined;
}

export interface DetachDocumentAttachmentResult {
  request: BlobAttachmentDetachRequest;
  response: BlobAttachmentDetachResponse;
  writerProjection: DocumentWriterProjectionResponse;
}

export interface DecryptDocumentAttachmentBlobInput {
  binding: BlobAttachmentSummary;
  encryptedBytes: BlobBytes;
  expectedDocumentId: string;
  expectedSlotId: string;
  execSql: ExecSql;
  resolveProjectionUserKey: ProjectionUserKeyResolver;
  targetSecretKey: UnwrapSecretKey;
  stillCurrent?: (() => boolean) | undefined;
  warmReferencedPrincipalPolicies?: ReferencedPrincipalPolicyWarmer | undefined;
  writerProjection: DocumentWriterProjectionResponse;
}

/** One decrypt; the service supplies the executor and its secret key. */
export type DecryptDocumentAttachmentBlobRequest = Omit<
  DecryptDocumentAttachmentBlobInput,
  "execSql" | "targetSecretKey"
>;
