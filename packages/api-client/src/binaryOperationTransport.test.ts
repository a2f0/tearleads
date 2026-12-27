import { expect, test } from "bun:test";
import {
  blobWireHeaderKeys,
  getBlobBytesOperation,
} from "@tearleads/validators/operation";
import {
  createBinaryTransportWithResponse,
  createStubResponseRequest,
} from "../test/helpers/client/operationTransportTestHelpers";
import type { BinaryOperationResponseEnvelope } from "./binaryResponseOperationTransport";
import { createOperationTransport } from "./operationTransportFactory";
import type { ResponseRequestValidationFailureInput } from "./types";

const blobId = "22222222-2222-4222-8222-222222222222";

type BlobResponseEnvelope = BinaryOperationResponseEnvelope<
  typeof getBlobBytesOperation
>;

function assertType<Condition extends true>(_condition?: Condition): void {}

assertType<BlobResponseEnvelope["status"] extends 200 ? true : false>();
assertType<
  BlobResponseEnvelope["headers"][typeof blobWireHeaderKeys.blobId] extends string
    ? true
    : false
>();

function requestBlobBytesResult(
  response: Response,
  onReportFailure?: (input: ResponseRequestValidationFailureInput) => void,
) {
  return createBinaryTransportWithResponse(
    response,
    onReportFailure,
  ).requestBinaryResponseResult(getBlobBytesOperation, { params: { blobId } });
}

test("derives binary response requests and preserves live streams", async () => {
  const calls: unknown[][] = [];
  const bytes = new TextEncoder().encode("encrypted-blob-bytes");
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    {
      headers: {
        "X-Tearleads-Blob-Byte-Length": String(bytes.byteLength),
        "X-Tearleads-Blob-Id": blobId,
        "X-Tearleads-Blob-Sha256": "sha256-1",
      },
    },
  );
  const transport = createOperationTransport(
    createStubResponseRequest(async (...args) => {
      calls.push(args);
      return { data: response, ok: true as const };
    }),
  );

  const result = await transport.requestBinaryResponse(getBlobBytesOperation, {
    params: { blobId },
  });

  expect(result).toEqual({
    headers: {
      [blobWireHeaderKeys.blobId]: blobId,
      [blobWireHeaderKeys.blobSha256]: "sha256-1",
      [blobWireHeaderKeys.blobByteLength]: String(bytes.byteLength),
    },
    response,
    status: 200,
  });
  expect(calls).toEqual([
    [`/blobs/${blobId}/bytes`, "GET", undefined, {}, [], getBlobBytesOperation],
  ]);
  await expect(new Response(result?.response.body).text()).resolves.toBe(
    "encrypted-blob-bytes",
  );
});

test("reports malformed binary response headers through policy", async () => {
  const reported: ResponseRequestValidationFailureInput[] = [];

  await expect(
    requestBlobBytesResult(new Response("encrypted-blob-bytes"), (input) => {
      reported.push(input);
    }),
  ).resolves.toMatchObject({
    kind: "shape",
    message: `Invalid response headers for /blobs/${blobId}/bytes`,
    ok: false,
    status: 200,
  });
  expect(reported).toHaveLength(1);
});

test("rejects undeclared binary success statuses", async () => {
  await expect(
    requestBlobBytesResult(
      new Response("encrypted-blob-bytes", {
        headers: {
          "Content-Length": "20",
          "X-Tearleads-Blob-Id": blobId,
          "X-Tearleads-Blob-Sha256": "sha256-1",
        },
        status: 201,
      }),
    ),
  ).resolves.toMatchObject({
    kind: "shape",
    message: `Invalid binary response status 201 for /blobs/${blobId}/bytes`,
    ok: false,
    status: 201,
  });
});
