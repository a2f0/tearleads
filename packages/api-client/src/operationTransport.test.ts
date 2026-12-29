import { expect, test } from "bun:test";
import {
  BlobBytesResponseHeadersSchema,
  challengeOperation,
  DocumentAttachmentsPathParamsSchema,
  defineJsonOperation,
  getHealthOperation,
  getOrganizationReadModelOperation,
  StripeWebhookHeadersSchema,
  userIdentityOperation,
} from "@tearleads/validators/operation";
import { KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_KEY } from "@tearleads/validators/request";
import { droppedJsonStream } from "../test/helpers/client/httpTestHelpers";
import {
  createJsonTransportWithResponse,
  createStubResponseRequest,
  makeRequestFailure,
} from "../test/helpers/client/operationTransportTestHelpers";
import type {
  JsonOperationRequestInput,
  JsonOperationResponseEnvelope,
} from "./operationTransport";
import {
  createJsonOperationTransport,
  deriveJsonOperationRequest,
  deriveRuntimeOperationRequest,
} from "./operationTransport";
import type { ResponseRequestValidationFailureInput } from "./types";

const organizationId = "11111111-1111-4111-8111-111111111111";
const documentId = "22222222-2222-4222-8222-222222222222";
const conditionalGetOperation = defineJsonOperation({
  auth: "session",
  description: "Conditional GET test operation with declared headers.",
  emptyResponseStatuses: [304],
  failureStatuses: [401],
  headers: StripeWebhookHeadersSchema,
  id: "test.conditionalGet",
  method: "GET",
  params: DocumentAttachmentsPathParamsSchema,
  path: "/documents/{documentId}/snapshot",
  query: getOrganizationReadModelOperation.query,
  responseHeaders: {
    200: BlobBytesResponseHeadersSchema,
    304: BlobBytesResponseHeadersSchema,
  },
  responses: {
    200: getHealthOperation.responses[200],
  },
  summary: "Conditional GET snapshot",
});
const snapshotBody = {
  message: "ok" as const,
};
const snapshotSha256 = "a".repeat(64);
const snapshotHeaders = {
  "Content-Length": "16",
  "X-Tearleads-Blob-Byte-Length": "16",
  "X-Tearleads-Blob-Id": "blob-4",
  "X-Tearleads-Blob-Sha256": snapshotSha256,
  "X-Unrelated": "ignored",
};
const parsedSnapshotHeaders = {
  "content-length": "16",
  "x-tearleads-blob-byte-length": "16",
  "x-tearleads-blob-id": "blob-4",
  "x-tearleads-blob-sha256": snapshotSha256,
};

type ChallengeTransportBody = JsonOperationRequestInput<
  typeof challengeOperation
>["body"];
type AcceptsChallengeBody<Value> = Value extends ChallengeTransportBody
  ? true
  : false;
type ConditionalGetTransportQuery = JsonOperationRequestInput<
  typeof conditionalGetOperation
>["query"];
type AcceptsConditionalGetQuery<Value> =
  Value extends ConditionalGetTransportQuery ? true : false;
type ConditionalGetResponseEnvelope = JsonOperationResponseEnvelope<
  typeof conditionalGetOperation
>;
type NotModifiedConditionalGetResponse = Extract<
  ConditionalGetResponseEnvelope,
  { readonly status: 304 }
>;

type AllowsOmittedReadModelQuery =
  {
    readonly params: { readonly organizationId: string };
  } extends JsonOperationRequestInput<typeof getOrganizationReadModelOperation>
    ? true
    : false;
type AllowsOmittedUserIdentityHeaders =
  {
    readonly params: { readonly userId: string };
  } extends JsonOperationRequestInput<typeof userIdentityOperation>
    ? true
    : false;

function assertType<Condition extends true>(_condition?: Condition): void {}

assertType<AcceptsChallengeBody<{ fingerprint: string }>>();
assertType<AcceptsChallengeBody<number> extends false ? true : false>();
assertType<AcceptsConditionalGetQuery<{ cursor: "opaque" }>>();
assertType<AllowsOmittedReadModelQuery extends false ? true : false>();
assertType<AllowsOmittedUserIdentityHeaders>();
assertType<
  ConditionalGetResponseEnvelope["status"] extends 200 | 304 ? true : false
>();
assertType<
  NotModifiedConditionalGetResponse["data"] extends undefined ? true : false
>();

function snapshotInput() {
  return { headers: {}, params: { documentId }, query: {} };
}

test("derives JSON body, path, query, and headers from source schemas", () => {
  const fingerprint = "a".repeat(64);
  expect(
    deriveJsonOperationRequest(challengeOperation, {
      body: { fingerprint },
      params: {},
    }),
  ).toEqual({
    body: JSON.stringify({ fingerprint }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
    path: "/auth/challenge",
  });

  expect(
    deriveJsonOperationRequest(getOrganizationReadModelOperation, {
      params: { organizationId },
      query: { cursor: "opaque+/=cursor" },
    }),
  ).toEqual({
    method: "GET",
    path: `/organizations/${organizationId}/read-model?cursor=opaque%2B%2F%3Dcursor`,
  });

  expect(
    deriveJsonOperationRequest(conditionalGetOperation, {
      headers: {
        "stripe-signature": "sig-4",
      },
      params: { documentId },
      query: {},
    }),
  ).toEqual({
    headers: {
      "stripe-signature": "sig-4",
    },
    method: "GET",
    path: `/documents/${documentId}/snapshot`,
  });
  expect(
    deriveJsonOperationRequest(conditionalGetOperation, {
      headers: {},
      params: { documentId: "document/1" },
      query: {},
    }).path,
  ).toBe("/documents/document%2F1/snapshot");
});

test("fails before fetch when request values violate source schemas", () => {
  expect(() =>
    deriveJsonOperationRequest(challengeOperation, {
      body: { fingerprint: "not-a-fingerprint" },
      params: {},
    }),
  ).toThrow("Invalid request body for auth.challenge");
  expect(() =>
    deriveJsonOperationRequest(getOrganizationReadModelOperation, {
      params: { organizationId: "invalid" },
      query: { cursor: undefined },
    }),
  ).toThrow("Invalid path parameters for organizations.readModel.get");
});

test("decodes success bodies with the operation response schema", async () => {
  const calls: unknown[][] = [];
  const transport = createJsonOperationTransport(
    createStubResponseRequest(async (...args) => {
      calls.push(args);
      return {
        data: Response.json({ message: "ok" }),
        ok: true as const,
      };
    }),
  );

  await expect(
    transport.request(getHealthOperation, { params: {} }),
  ).resolves.toEqual({ message: "ok" });
  expect(calls).toEqual([["/", "GET", undefined, {}, [], getHealthOperation]]);
});

test("returns transformed response schema output", async () => {
  const transformedHealthOperation = {
    ...getHealthOperation,
    responses: {
      200: getHealthOperation.responses[200].transform(({ message }) => ({
        message: message.toUpperCase(),
      })),
    },
  };
  const transport = createJsonTransportWithResponse(() =>
    Response.json({ message: "ok" }),
  );

  await expect(
    transport.request(transformedHealthOperation, { params: {} }),
  ).resolves.toEqual({ message: "OK" });
});

test("caller headers override derived headers case-insensitively", async () => {
  const calls: unknown[][] = [];
  const transport = createJsonOperationTransport(
    createStubResponseRequest(async (...args) => {
      calls.push(args);
      return makeRequestFailure({
        kind: "network",
        message: "offline",
        method: "POST",
        operation: challengeOperation,
        path: "/auth/challenge",
        status: null,
        statusText: "",
      });
    }),
  );

  await transport.requestResult(
    challengeOperation,
    { body: { fingerprint: "a".repeat(64) }, params: {} },
    { headers: { "content-type": "application/problem+json" } },
  );

  expect(calls[0]?.[3]).toEqual({
    headers: { "content-type": "application/problem+json" },
  });
});

test("reports malformed JSON and shapes through ApiClient policy", async () => {
  const reported: ResponseRequestValidationFailureInput[] = [];
  const responses = [
    new Response("not-json", { status: 200, statusText: "OK" }),
    Response.json({ unexpected: true }),
  ];
  const transport = createJsonTransportWithResponse(
    () => responses.shift() as Response,
    (input) => {
      reported.push(input);
    },
  );

  expect(
    await transport.requestResult(getHealthOperation, { params: {} }),
  ).toMatchObject({ kind: "json", ok: false, path: "/", status: 200 });
  expect(
    await transport.requestResult(getHealthOperation, { params: {} }),
  ).toMatchObject({ kind: "shape", ok: false, path: "/", status: 200 });
  expect(reported.map((failure) => failure.kind)).toEqual(["json", "shape"]);
});

test("a body dropped mid-stream is a network failure, not malformed JSON", async () => {
  const transport = createJsonTransportWithResponse(
    new Response(droppedJsonStream('{"status":'), {
      status: 200,
      statusText: "OK",
    }),
  );

  expect(
    await transport.requestResult(getHealthOperation, { params: {} }),
  ).toMatchObject({ kind: "network", ok: false, path: "/", status: 200 });
});

test("returns status-specific parsed response bodies and headers", async () => {
  const transport = createJsonTransportWithResponse(
    Response.json(snapshotBody, { headers: snapshotHeaders }),
  );

  await expect(
    transport.requestResponse(conditionalGetOperation, snapshotInput()),
  ).resolves.toEqual({
    data: snapshotBody,
    headers: parsedSnapshotHeaders,
    status: 200,
  });
});

test("accepts declared empty statuses without parsing a body", async () => {
  const transport = createJsonTransportWithResponse(
    new Response(null, {
      headers: snapshotHeaders,
      status: 304,
    }),
  );

  await expect(
    transport.requestResponse(conditionalGetOperation, snapshotInput()),
  ).resolves.toEqual({
    data: undefined,
    headers: parsedSnapshotHeaders,
    status: 304,
  });
});

test("reports malformed declared response headers", async () => {
  const transport = createJsonTransportWithResponse(
    Response.json(snapshotBody, {
      headers: {
        "X-Tearleads-Blob-Byte-Length": "16",
      },
    }),
  );

  await expect(
    transport.requestResponseResult(conditionalGetOperation, snapshotInput()),
  ).resolves.toMatchObject({
    kind: "shape",
    message: `Invalid response headers for /documents/${documentId}/snapshot`,
    ok: false,
    status: 200,
  });
});

test("derives all-optional operation headers when omitted or supplied", () => {
  expect(
    deriveJsonOperationRequest(userIdentityOperation, {
      params: { userId: "user-1" },
    }),
  ).toEqual({
    method: "GET",
    path: "/auth/user-identity/user-1",
  });

  const checkpoints = JSON.stringify({
    "transparency.tearleads.com/v1/prod": {
      seenTreeSize: 4,
      witnessedTreeSize: 4,
    },
  });
  expect(
    deriveJsonOperationRequest(userIdentityOperation, {
      headers: { [KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_KEY]: checkpoints },
      params: { userId: "user-1" },
    }),
  ).toEqual({
    headers: { [KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_KEY]: checkpoints },
    method: "GET",
    path: "/auth/user-identity/user-1",
  });

  // Only all-optional headers may be omitted; query remains required even when
  // every field inside the query schema is optional.
  expect(() =>
    deriveRuntimeOperationRequest(getOrganizationReadModelOperation, {
      params: { organizationId },
    }),
  ).toThrow("Invalid query parameters for organizations.readModel.get");
});
