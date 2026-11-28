import { z } from "zod";
import {
  registerJsonSchemaFragment,
  registerJsonSchemaRuntimeRefinements,
  registerJsonSchemaView,
} from "../jsonSchema";
import {
  ErrorResponseSchema,
  isUploadMultipartBlobPartResponse,
  PaymentRequiredErrorResponseSchema,
  SessionFailureResponseSchema,
  UploadMultipartBlobPartResponseSchema,
} from "../response";
import {
  nonEmptyStringSchema,
  sha256HexStringSchema,
  uuidStringSchema,
} from "../schema";
import { MAX_MULTIPART_BLOB_PART_BYTES } from "../util";
import { defineHttpOperation } from "./definition";

export const blobWireHeaderNames = {
  blobByteLength: "X-Tearleads-Blob-Byte-Length",
  blobId: "X-Tearleads-Blob-Id",
  blobSha256: "X-Tearleads-Blob-Sha256",
  contentLength: "Content-Length",
  partByteLength: "X-Tearleads-Blob-Part-Byte-Length",
  partSha256: "X-Tearleads-Blob-Part-Sha256",
  partUploadId: "X-Tearleads-Blob-Upload-Id",
} as const;

export const blobWireHeaderKeys = {
  blobByteLength: "x-tearleads-blob-byte-length",
  blobId: "x-tearleads-blob-id",
  blobSha256: "x-tearleads-blob-sha256",
  contentLength: "content-length",
  partByteLength: "x-tearleads-blob-part-byte-length",
  partSha256: "x-tearleads-blob-part-sha256",
  partUploadId: "x-tearleads-blob-upload-id",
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

const multipartPartByteLengthRuntimeRefinement = {
  description: `Declared multipart part byte length is at most ${MAX_MULTIPART_BLOB_PART_BYTES}`,
  id: "blobs.multipartPart.declaredByteLengthMax",
} as const;

const MultipartPartByteLengthHeaderViewSchema = registerJsonSchemaFragment(
  z.custom<string>((value) => {
    if (typeof value !== "string" || !/^\d+$/u.test(value)) {
      return false;
    }
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0;
  }),
  { maxLength: 9, minLength: 1, pattern: "^[0-9]+$", type: "string" },
);

const multipartPartByteLengthHeaderSchema =
  registerJsonSchemaRuntimeRefinements(
    registerJsonSchemaView(
      MultipartPartByteLengthHeaderViewSchema.refine(
        (value) => Number(value) <= MAX_MULTIPART_BLOB_PART_BYTES,
      ),
      MultipartPartByteLengthHeaderViewSchema,
    ),
    [multipartPartByteLengthRuntimeRefinement],
  );

export const MultipartBlobPartHeadersSchema = z.looseObject({
  [blobWireHeaderKeys.partByteLength]: multipartPartByteLengthHeaderSchema,
  [blobWireHeaderKeys.partSha256]: sha256HexStringSchema,
  [blobWireHeaderKeys.partUploadId]: nonEmptyStringSchema,
});

export const BlobBytesResponseHeadersSchema = z.strictObject({
  [blobWireHeaderKeys.blobByteLength]: nonNegativeIntegerHeaderSchema,
  [blobWireHeaderKeys.blobId]: nonEmptyStringSchema,
  [blobWireHeaderKeys.blobSha256]: nonEmptyStringSchema,
  [blobWireHeaderKeys.contentLength]: z.string().optional(),
});

export type MultipartBlobPartHeaders = z.infer<
  typeof MultipartBlobPartHeadersSchema
>;
export type BlobBytesResponseHeaders = z.infer<
  typeof BlobBytesResponseHeadersSchema
>;

export const getBlobBytesOperation = defineHttpOperation({
  auth: "session",
  failureResponses: {
    400: ErrorResponseSchema,
    401: SessionFailureResponseSchema,
    403: ErrorResponseSchema,
    404: ErrorResponseSchema,
    409: ErrorResponseSchema,
    500: ErrorResponseSchema,
  },
  failureStatuses: [400, 401, 403, 404, 409, 500],
  id: "blobs.bytes.get",
  summary: "Get committed blob bytes",
  description:
    "Streams a committed blob's encrypted bytes, with its byte length and SHA-256 digest in response headers so the client can verify them. Requires read access through at least one active attachment binding's document.",
  method: "GET",
  params: BlobBytesPathParamsSchema,
  path: "/blobs/{blobId}/bytes",
  responseHeaders: { 200: BlobBytesResponseHeadersSchema },
  responseMediaTypes: { 200: "application/octet-stream" },
  responses: { 200: BinaryBodySchema },
  runtimeRefinements: [safeIntegerHeaderRuntimeRefinement],
});

export const uploadMultipartBlobPartBytesOperation = defineHttpOperation({
  auth: "session",
  body: BinaryBodySchema,
  failureResponses: {
    400: ErrorResponseSchema,
    401: SessionFailureResponseSchema,
    402: PaymentRequiredErrorResponseSchema,
    403: ErrorResponseSchema,
    404: ErrorResponseSchema,
    409: ErrorResponseSchema,
    500: ErrorResponseSchema,
  },
  failureStatuses: [400, 401, 402, 403, 404, 409, 500],
  headers: MultipartBlobPartHeadersSchema,
  id: "blobs.multipartStages.parts.upload",
  summary: "Upload multipart blob part bytes through the API",
  description:
    "Uploads one part's encrypted bytes through the API, for object stores that cannot sign direct upload URLs. Only the stage's owner may call it, and stores that do sign URLs reject this route. The part's declared byte length and SHA-256 headers must match the bytes sent.",
  method: "PUT",
  params: MultipartBlobPartPathParamsSchema,
  path: "/blobs/stages/multipart/{stageId}/parts/{partNumber}/bytes",
  requestMediaType: "application/octet-stream",
  responses: { 200: UploadMultipartBlobPartResponseSchema },
  runtimeRefinements: [multipartPartByteLengthRuntimeRefinement],
});

export const isUploadMultipartBlobPartBytesOperationResponse =
  isUploadMultipartBlobPartResponse;
