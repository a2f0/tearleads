import { z } from "zod";

/**
 * Coded 409 refusal returned when a committed blob row exists in Postgres but
 * its encrypted bytes are missing from object storage (`GET /blobs/{blobId}/bytes`
 * and `GET /documents/{documentId}/attachments/recoverable/{blobId}/bytes`).
 */
export const BLOB_BYTES_ERROR_CODES = {
  blobBytesMissing: "blob_bytes_missing",
} as const;

export type BlobBytesErrorCode =
  (typeof BLOB_BYTES_ERROR_CODES)[keyof typeof BLOB_BYTES_ERROR_CODES];

export const BlobBytesConflictErrorResponseSchema = z.looseObject({
  code: z.literal(BLOB_BYTES_ERROR_CODES.blobBytesMissing).optional(),
  error: z.string(),
});

export type BlobBytesConflictErrorResponse = z.infer<
  typeof BlobBytesConflictErrorResponseSchema
>;
