// Document stores snapshot an attachment's source before queueing its upload.

export { attachmentContentSha256 } from "../../data/blobs/attachmentContentIdentity";
export {
  type BlobSourceSnapshot,
  inspectBlobSource,
} from "../../data/blobs/attachments/blobSourceSnapshot";
export type {
  BlobAttachmentCollaborators,
  BlobAttachmentServiceApi,
} from "../../data/blobs/attachments/collaborators";
export { DEFAULT_BLOB_CHUNK_SIZE_BYTES } from "../../data/blobs/attachments/crypto";
export type {
  DecryptDocumentAttachmentBlobRequest,
  DetachDocumentAttachmentRequest,
  DetachDocumentAttachmentResult,
  MultipartStageResolvedListener,
  MultipartUploadProgress,
  MultipartUploadProgressListener,
  UploadDocumentAttachmentRequest,
  UploadDocumentAttachmentResult,
} from "../../data/blobs/attachments/types";
export type {
  BlobByteSource,
  BlobByteSourceInput,
  BlobBytes,
  BlobStore,
} from "../../data/blobs/blobContracts";
export {
  BlobIntegrityError,
  blobByteSourceInputLength,
  createBlobByteSource,
  readBlobByteSource,
} from "../../data/blobs/blobContracts";
export {
  BLOB_THUMBNAIL_EDGES,
  type BlobThumbnailRefusal,
  type BlobThumbnailRefusalReason,
  type BlobThumbnailRenderer,
  type BlobThumbnailRenderRequest,
  type BlobThumbnailSize,
  blobThumbnailNamespace,
  isBlobThumbnailSourceType,
  type RenderedBlobThumbnails,
  reportedErrorName,
  type ThumbnailDraw,
  type ThumbnailDrawRun,
  type ThumbnailDrawStage,
  type ThumbnailDrawTrigger,
  type ThumbnailNotDrawnReason,
} from "../../data/blobs/blobThumbnails";
export {
  type CoLocatedRustBlobExecutor,
  type CreateCoLocatedRustBlobStoreOptions,
  createCoLocatedRustBlobStore,
} from "../../data/blobs/coLocatedRustBlobStore";
export { createBlobStore } from "../../data/blobs/createBlobStore";
export type {
  BlobChunkAeadCipher,
  EncryptedBlobStoreCipher,
  EncryptedBlobStoreKey,
  EncryptedBlobStoreOptions,
  WrapEncryptedBlobStoreOptions,
} from "../../data/blobs/encryptedBlobStore";
export {
  createEncryptedBlobStore,
  createLazyEncryptedBlobStore,
  wrapEncryptedBlobStore,
} from "../../data/blobs/encryptedBlobStore";
export { createMemoryBlobStore } from "../../data/blobs/memoryBlobStore";
export { purgeOpfsBlobStore } from "../../data/blobs/opfsBlobStore";
export { BlobAttachmentService } from "./blobAttachmentService";
export type {
  HydrateDocumentAttachmentBlobsRequest,
  HydratedDocumentAttachmentBlob,
} from "./hydration/hydrate";
export {
  BLOB_BIND_TRACE_FRAGMENT,
  BLOB_BIND_TRACE_PATTERN,
} from "./upload/bindTrace";
