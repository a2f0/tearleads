import { expect, test } from "bun:test";
import type { AnySchema } from "ajv";
import Ajv2020 from "ajv/dist/2020";
import { ErrorResponseSchema, SessionFailureResponseSchema } from "../response";
import {
  BinaryBodySchema,
  BlobBytesResponseHeadersSchema,
  blobWireHeaderKeys,
  getBlobBytesOperation,
} from "./blobBytes";
import { operationRequestPath, operationRoutePath } from "./definition";
import { openApiDocument } from "./openApi";

const blobId = "11111111-1111-4111-8111-111111111111";
const sha256 = "a".repeat(64);

test("blob byte operation owns its HTTP contract", () => {
  expect(getBlobBytesOperation).toMatchObject({
    auth: "session",
    failureStatuses: [400, 401, 403, 404, 409, 500, 503],
    id: "blobs.bytes.get",
    method: "GET",
    responseMediaTypes: { 200: "application/octet-stream" },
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
});

test("blob byte response header schemas preserve boundary validation", () => {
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
  if (get === undefined) {
    throw new Error("Blob byte OpenAPI operation is missing");
  }
  expect(
    openApiDocument.paths[
      "/blobs/stages/multipart/{stageId}/parts/{partNumber}/bytes"
    ],
  ).toBeUndefined();

  expect(
    get.responses["200"]?.content?.["application/octet-stream"]?.schema,
  ).toEqual({ format: "binary", type: "string" });
  expect(Object.keys(get.responses["200"]?.headers ?? {})).toEqual([
    blobWireHeaderKeys.blobByteLength,
    blobWireHeaderKeys.blobId,
    blobWireHeaderKeys.blobSha256,
    blobWireHeaderKeys.contentLength,
  ]);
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
});
