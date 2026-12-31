import { z } from "zod";
import {
  registerJsonSchemaFragment,
  registerJsonSchemaRuntimeRefinements,
  registerJsonSchemaView,
} from "../../jsonSchema";
import {
  BlobBytesConflictErrorResponseSchema,
  ReportMissingBlobBytesResponseSchema,
} from "../../response";
import { nonEmptyStringSchema, uuidStringSchema } from "../../schema";
import { defineHttpOperation, operationFailures } from "../definition";

export const blobWireHeaderNames = {
  blobByteLength: "X-Tearleads-Blob-Byte-Length",
  blobId: "X-Tearleads-Blob-Id",
  blobSha256: "X-Tearleads-Blob-Sha256",
  contentLength: "Content-Length",
} as const;

export const blobWireHeaderKeys = {
  blobByteLength: "x-tearleads-blob-byte-length",
  blobId: "x-tearleads-blob-id",
  blobSha256: "x-tearleads-blob-sha256",
  contentLength: "content-length",
} as const;

export const BlobBytesPathParamsSchema = z.strictObject({
  blobId: uuidStringSchema,
});

const multipartPartNumberSchema = registerJsonSchemaFragment(
  z.custom<number | string>((value) => {
    if (typeof value === "number") {
      return Number.isSafeInteger(value) && value > 0;
    }
    if (typeof value !== "string" || !/^\d+$/u.test(value)) {
      return false;
    }
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0;
  }),
  {
    maximum: Number.MAX_SAFE_INTEGER,
    minimum: 1,
    type: "integer",
  },
);

export const MultipartBlobPartPathParamsSchema = z.strictObject({
  partNumber: multipartPartNumberSchema,
  stageId: uuidStringSchema,
});

export type BlobBytesPathParams = z.infer<typeof BlobBytesPathParamsSchema>;
export type MultipartBlobPartPathParams = z.infer<
  typeof MultipartBlobPartPathParamsSchema
>;

export const BinaryBodySchema = registerJsonSchemaFragment(
  z.custom<Blob | BufferSource>(
    (value) =>
      (typeof Blob !== "undefined" && value instanceof Blob) ||
      value instanceof ArrayBuffer ||
      ArrayBuffer.isView(value),
  ),
  { format: "binary", type: "string" },
);

const NonNegativeIntegerHeaderViewSchema = registerJsonSchemaFragment(
  z.custom<string>((value) => {
    return typeof value === "string" && /^\d+$/u.test(value);
  }),
  { maxLength: 16, pattern: "^[0-9]+$", type: "string" },
);

const safeIntegerHeaderRuntimeRefinement = {
  description: "Blob byte length headers decode to JavaScript safe integers",
  id: "blobs.bytes.safeIntegerHeader",
} as const;

const nonNegativeIntegerHeaderSchema = registerJsonSchemaRuntimeRefinements(
  registerJsonSchemaView(
    NonNegativeIntegerHeaderViewSchema.refine((value) =>
      Number.isSafeInteger(Number(value)),
    ),
    NonNegativeIntegerHeaderViewSchema,
  ),
  [safeIntegerHeaderRuntimeRefinement],
);

export const BlobBytesResponseHeadersSchema = z.strictObject({
  [blobWireHeaderKeys.blobByteLength]: nonNegativeIntegerHeaderSchema,
  [blobWireHeaderKeys.blobId]: nonEmptyStringSchema,
  [blobWireHeaderKeys.blobSha256]: nonEmptyStringSchema,
  [blobWireHeaderKeys.contentLength]: z.string().optional(),
});

export type BlobBytesResponseHeaders = z.infer<
  typeof BlobBytesResponseHeadersSchema
>;

export const blobBytesOperationCommon = {
  auth: "session" as const,
  ...operationFailures([400, 401, 403, 404, 409, 500], {
    409: BlobBytesConflictErrorResponseSchema,
  }),
  method: "GET" as const,
  responseHeaders: { 200: BlobBytesResponseHeadersSchema },
  responseMediaTypes: { 200: "application/octet-stream" as const },
  responses: { 200: BinaryBodySchema },
  runtimeRefinements: [safeIntegerHeaderRuntimeRefinement],
};

export const getBlobBytesOperation = defineHttpOperation({
  ...blobBytesOperationCommon,
  id: "blobs.bytes.get",
  summary: "Get committed blob bytes",
  description:
    "Streams a committed blob's encrypted bytes, with its byte length and SHA-256 digest in response headers so the client can verify them. Requires read access through at least one active attachment binding's document; returns `409 blob_bytes_missing` when the committed blob row exists but its object bytes are missing from storage.",
  params: BlobBytesPathParamsSchema,
  path: "/blobs/{blobId}/bytes",
});

export const reportMissingBlobBytesOperation = defineHttpOperation({
  auth: "session",
  description:
    "Reports that a committed blob's object-store bytes appear missing (for example after a signed-URL `404`). The server checks read access through an active binding, verifies object-store absence before marking the blob row, and wakes authorized holders to upload and bind a replacement.",
  id: "blobs.bytes.reportMissing",
  method: "POST",
  ...operationFailures([400, 401, 403, 404, 500]),
  params: BlobBytesPathParamsSchema,
  path: "/blobs/{blobId}/report-missing",
  responses: { 200: ReportMissingBlobBytesResponseSchema },
  summary: "Report missing committed blob bytes",
});
