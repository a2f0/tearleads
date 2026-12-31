import { expect, test } from "bun:test";
import type { AnySchema } from "ajv";
import Ajv2020 from "ajv/dist/2020";
import {
  BLOB_BYTES_ERROR_CODES,
  BlobBytesConflictErrorResponseSchema,
} from "../../response";
import { operationRequestPath, operationRoutePath } from "../definition";
import { openApiDocument } from "../openapi/openApi";
import {
  expectSessionContract,
  requireOpenApiOperation,
} from "../operationContract.testUtils";
import {
  BinaryBodySchema,
  BlobBytesResponseHeadersSchema,
  blobWireHeaderKeys,
  getBlobBytesOperation,
  reportMissingBlobBytesOperation,
} from "./blobBytes";

const blobId = "11111111-1111-4111-8111-111111111111";
const sha256 = "a".repeat(64);
const blobFailureStatuses = [400, 401, 403, 404, 409, 500, 503];

function blobResponseHeaders(
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    [blobWireHeaderKeys.blobId]: blobId,
    [blobWireHeaderKeys.blobSha256]: sha256,
    ...overrides,
  };
}

test("blob byte operation owns its HTTP contract", () => {
  expectSessionContract(
    getBlobBytesOperation,
    "blobs.bytes.get",
    "GET",
    blobFailureStatuses,
    { responseMediaTypes: { 200: "application/octet-stream" } },
    { 409: BlobBytesConflictErrorResponseSchema },
  );
  expect(
    BlobBytesConflictErrorResponseSchema.parse({
      code: BLOB_BYTES_ERROR_CODES.blobBytesMissing,
      error: "Blob bytes not found",
    }).code,
  ).toBe("blob_bytes_missing");
  expect(
    BlobBytesConflictErrorResponseSchema.safeParse({
      code: "unknown_code",
      error: "Blob bytes not found",
    }).success,
  ).toBe(false);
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
  expect(operationRoutePath(reportMissingBlobBytesOperation)).toBe(
    "/blobs/:blobId/report-missing",
  );
  expect(
    operationRequestPath(reportMissingBlobBytesOperation, { blobId }),
  ).toBe(`/blobs/${blobId}/report-missing`);
});

test("blob byte response header schemas preserve boundary validation", () => {
  expect(
    BlobBytesResponseHeadersSchema.safeParse(
      blobResponseHeaders({
        [blobWireHeaderKeys.blobByteLength]: "12",
        [blobWireHeaderKeys.contentLength]: "unusable",
      }),
    ).success,
  ).toBe(true);
  for (const overrides of [
    { [blobWireHeaderKeys.contentLength]: "12" },
    { [blobWireHeaderKeys.contentLength]: "unusable" },
    {},
  ]) {
    expect(
      BlobBytesResponseHeadersSchema.safeParse(blobResponseHeaders(overrides))
        .success,
    ).toBe(false);
  }
});

test("OpenAPI requires the canonical blob byte-length header", () => {
  const get = requireOpenApiOperation("/blobs/{blobId}/bytes", "get");
  const contentLength =
    get.responses["200"]?.headers?.[blobWireHeaderKeys.blobByteLength];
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
    BlobBytesResponseHeadersSchema.safeParse(
      blobResponseHeaders({ [blobWireHeaderKeys.contentLength]: "unusable" }),
    ).success,
  ).toBe(false);
});

test("blob byte OpenAPI documents binary media, headers, and errors", () => {
  const get = requireOpenApiOperation("/blobs/{blobId}/bytes", "get");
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
