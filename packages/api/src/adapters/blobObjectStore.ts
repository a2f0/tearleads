import { MAX_MULTIPART_BLOB_PART_BYTES } from "@tearleads/validators/util";

export interface BlobObjectPart {
  readonly byteLength: number;
  readonly etag: string;
  readonly partNumber: number;
}

export interface CompleteMultipartUploadPart {
  readonly etag: string;
  readonly partNumber: number;
}

export interface CompletedBlobObject {
  readonly byteLength: number;
  readonly sha256: string;
}

export type BlobObjectReadStream = ReadableStream<Uint8Array>;

export interface BlobObjectUploadPartBody {
  readonly byteLength: number;
  readonly bytes: Uint8Array;
  readonly sha256: string;
}

type BlobObjectStoreErrorCode =
  | "invalid_part"
  | "multipart_upload_not_found"
  | "not_found"
  | "unsupported_body"
  | "upload_conflict";

export class BlobObjectStoreError extends Error {
  constructor(
    message: string,
    readonly code: BlobObjectStoreErrorCode,
  ) {
    super(message);
    this.name = "BlobObjectStoreError";
  }
}

export interface BlobObjectStore {
  abortMultipartUpload(input: {
    readonly key: string;
    readonly uploadId: string;
  }): Promise<void>;
  completeMultipartUpload(input: {
    readonly expected: CompletedBlobObject;
    readonly key: string;
    /**
     * Sees every byte of the assembled object, in order, during the one read
     * that digests it, so a caller needing more than the digest (the blob
     * envelope header) never reads the object a second time.
     */
    readonly observe?: ((chunk: Uint8Array) => void) | undefined;
    readonly parts: readonly CompleteMultipartUploadPart[];
    readonly uploadId: string;
  }): Promise<CompletedBlobObject>;
  createMultipartUpload(input: {
    readonly key: string;
  }): Promise<{ readonly uploadId: string }>;
  deleteObject(key: string): Promise<void>;
  createDownloadUrl?(input: {
    readonly key: string;
    readonly expiresIn: number;
  }): Promise<{ readonly url: string; readonly expiresAt: string }>;
  createUploadPartUrl(input: {
    readonly key: string;
    readonly uploadId: string;
    readonly partNumber: number;
    readonly byteLength: number;
    readonly contentMd5: string;
    readonly expiresIn: number;
  }): Promise<{ readonly url: string; readonly expiresAt: string }>;
  getObjectStream(key: string): Promise<BlobObjectReadStream | null>;
  listParts(input: {
    readonly key: string;
    readonly uploadId: string;
  }): Promise<readonly BlobObjectPart[]>;
}

/** Upper bound on a single multipart blob part and the local dev request ceiling. */
export const MAX_UPLOAD_PART_BYTES = MAX_MULTIPART_BLOB_PART_BYTES;

export function blobObjectChunkToStream(
  bytes: Uint8Array,
): BlobObjectReadStream {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}
