import { expect, test } from "bun:test";
import type { AnySchema } from "ajv";
import Ajv2020 from "ajv/dist/2020";
import {
  ErrorResponseSchema,
  PaymentRequiredErrorResponseSchema,
  SessionFailureResponseSchema,
  UploadMultipartBlobPartResponseSchema,
} from "../response";
import { MAX_MULTIPART_BLOB_PART_BYTES } from "../util";
import {
  BinaryBodySchema,
  BlobBytesResponseHeadersSchema,
  blobWireHeaderKeys,
  getBlobBytesOperation,
  MultipartBlobPartHeadersSchema,
  uploadMultipartBlobPartBytesOperation,
} from "./blobBytes";
import { operationRequestPath, operationRoutePath } from "./definition";
import { openApiDocument } from "./openApi";

const blobId = "11111111-1111-4111-8111-111111111111";
const stageId = "123E4567-E89B-12D3-A456-426614174000";
const sha256 = "a".repeat(64);

test("blob byte operations own their HTTP contracts", () => {
  expect(getBlobBytesOperation).toMatchObject({
    auth: "session",
    failureStatuses: [400, 401, 403, 404, 409, 500, 503],
    id: "blobs.bytes.get",
    method: "GET",
    responseMediaTypes: { 200: "application/octet-stream" },
  });
  expect(uploadMultipartBlobPartBytesOperation).toMatchObject({
    auth: "session",
    failureStatuses: [400, 401, 402, 403, 404, 409, 500, 503],
    id: "blobs.multipartStages.parts.upload",
    method: "PUT",
    requestMediaType: "application/octet-stream",
    responses: { 200: UploadMultipartBlobPartResponseSchema },
  });
  expect(getBlobBytesOperation.failureResponses).toEqual({
    400: ErrorResponseSchema,
    401: SessionFailureResponseSchema,
    403: ErrorResponseSchema,
    404: ErrorResponseSchema,
    409: ErrorResponseSchema,
    500: ErrorResponseSchema,
    503: ErrorResponseSchema,
  });
  expect(uploadMultipartBlobPartBytesOperation.failureResponses).toEqual({
    400: ErrorResponseSchema,
    401: SessionFailureResponseSchema,
    402: PaymentRequiredErrorResponseSchema,
    403: ErrorResponseSchema,
    404: ErrorResponseSchema,
    409: ErrorResponseSchema,
    500: ErrorResponseSchema,
    503: ErrorResponseSchema,
  });
});

test("binary body validation accepts transport-native sources", () => {
  expect(BinaryBodySchema.safeParse(new Uint8Array([1])).success).toBe(true);
  expect(BinaryBodySchema.safeParse(new ArrayBuffer(1)).success).toBe(true);
  expect(BinaryBodySchema.safeParse(new Blob(["bytes"])).success).toBe(true);
  expect(BinaryBodySchema.safeParse("bytes").success).toBe(false);
});

test("blob byte paths derive from shared parameter schemas", () => {
  expect(operationRoutePath(getBlobBytesOperation)).toBe(
    "/blobs/:blobId/bytes",
  );
  expect(operationRequestPath(getBlobBytesOperation, { blobId })).toBe(
    `/blobs/${blobId}/bytes`,
  );
  expect(operationRoutePath(uploadMultipartBlobPartBytesOperation)).toBe(
    "/blobs/stages/multipart/:stageId/parts/:partNumber/bytes",
  );
  expect(
    operationRequestPath(uploadMultipartBlobPartBytesOperation, {
      partNumber: 2,
      stageId,
    }),
  ).toBe(`/blobs/stages/multipart/${stageId}/parts/2/bytes`);
  expect(() =>
    operationRequestPath(uploadMultipartBlobPartBytesOperation, {
      partNumber: Number.MAX_SAFE_INTEGER + 1,
      stageId,
    }),
  ).toThrow("Invalid path parameters for blobs.multipartStages.parts.upload");
});

test("blob byte header schemas preserve boundary validation", () => {
  expect(
    MultipartBlobPartHeadersSchema.safeParse({
      "content-type": "application/octet-stream",
      [blobWireHeaderKeys.partByteLength]: String(
        MAX_MULTIPART_BLOB_PART_BYTES,
      ),
      [blobWireHeaderKeys.partSha256]: sha256,
      [blobWireHeaderKeys.partUploadId]: "upload-1",
    }).success,
  ).toBe(true);
  expect(
    MultipartBlobPartHeadersSchema.safeParse({
      [blobWireHeaderKeys.partByteLength]: String(
        MAX_MULTIPART_BLOB_PART_BYTES + 1,
      ),
      [blobWireHeaderKeys.partSha256]: sha256,
      [blobWireHeaderKeys.partUploadId]: "upload-1",
    }).success,
  ).toBe(false);
  expect(
    BlobBytesResponseHeadersSchema.safeParse({
      [blobWireHeaderKeys.blobId]: blobId,
      [blobWireHeaderKeys.blobSha256]: sha256,
      [blobWireHeaderKeys.contentLength]: "12",
    }).success,
  ).toBe(false);
  expect(
    BlobBytesResponseHeadersSchema.safeParse({
      [blobWireHeaderKeys.blobByteLength]: "12",
      [blobWireHeaderKeys.blobId]: blobId,
      [blobWireHeaderKeys.blobSha256]: sha256,
      [blobWireHeaderKeys.contentLength]: "unusable",
    }).success,
  ).toBe(true);
  expect(
    BlobBytesResponseHeadersSchema.safeParse({
      [blobWireHeaderKeys.blobId]: blobId,
      [blobWireHeaderKeys.blobSha256]: sha256,
      [blobWireHeaderKeys.contentLength]: "unusable",
    }).success,
  ).toBe(false);
  expect(
    BlobBytesResponseHeadersSchema.safeParse({
      [blobWireHeaderKeys.blobId]: blobId,
      [blobWireHeaderKeys.blobSha256]: sha256,
    }).success,
  ).toBe(false);
});

test("OpenAPI requires the canonical blob byte-length header", () => {
  const get = openApiDocument.paths["/blobs/{blobId}/bytes"]?.get;
  const contentLength =
    get?.responses["200"]?.headers?.[blobWireHeaderKeys.blobByteLength];
  if (contentLength === undefined || !("schema" in contentLength)) {
    throw new Error("Canonical blob byte-length OpenAPI header is missing");
  }
  expect(Reflect.get(contentLength, "required")).toBe(true);
  const validate = new Ajv2020({ strict: true }).compile(
    contentLength.schema as AnySchema,
  );

  expect(validate("12")).toBe(true);
  expect(validate("unusable")).toBe(false);
  expect(
    BlobBytesResponseHeadersSchema.safeParse({
      [blobWireHeaderKeys.blobId]: blobId,
      [blobWireHeaderKeys.blobSha256]: sha256,
      [blobWireHeaderKeys.contentLength]: "unusable",
    }).success,
  ).toBe(false);
});

test("blob byte OpenAPI documents binary media, headers, and errors", () => {
  const get = openApiDocument.paths["/blobs/{blobId}/bytes"]?.get;
  const upload =
    openApiDocument.paths[
      "/blobs/stages/multipart/{stageId}/parts/{partNumber}/bytes"
    ]?.put;
  if (get === undefined || upload?.requestBody === undefined) {
    throw new Error("Blob byte OpenAPI operations are missing");
  }

  expect(
    get.responses["200"]?.content?.["application/octet-stream"]?.schema,
  ).toEqual({ format: "binary", type: "string" });
  expect(Object.keys(get.responses["200"]?.headers ?? {})).toEqual([
    blobWireHeaderKeys.blobByteLength,
    blobWireHeaderKeys.blobId,
    blobWireHeaderKeys.blobSha256,
    blobWireHeaderKeys.contentLength,
  ]);
  expect(
    upload.requestBody.content["application/octet-stream"]?.schema,
  ).toEqual({ format: "binary", type: "string" });
  expect(
    upload.parameters.filter(
      (parameter) => Reflect.get(parameter, "in") === "header",
    ),
  ).toHaveLength(3);
  expect(Object.keys(get.responses)).toEqual([
    "200",
    "400",
    "401",
    "403",
    "404",
    "409",
    "500",
    "503",
  ]);
  expect(Object.keys(upload.responses)).toEqual([
    "200",
    "400",
    "401",
    "402",
    "403",
    "404",
    "409",
    "500",
    "503",
  ]);
});
