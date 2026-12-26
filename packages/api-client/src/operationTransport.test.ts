import { expect, test } from "bun:test";
import {
  challengeOperation,
  documentAttributionWireHeaderKeys,
  getDocumentAttributionOperation,
  getHealthOperation,
  getOrganizationReadModelOperation,
  type listDocumentAttributionRangesOperation,
} from "@tearleads/validators/operation";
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
} from "./operationTransport";
import type { ResponseRequestValidationFailureInput } from "./types";

const organizationId = "11111111-1111-4111-8111-111111111111";
const documentId = "22222222-2222-4222-8222-222222222222";
const attributionBody = {
  attributionRevision: 4,
  documentId,
  segments: [],
};
const attributionHeaders = {
  "Cache-Control": "private, no-cache",
  "Content-Type": "application/json",
  ETag: 'W/"attribution-4"',
  Vary: "Accept-Encoding",
  "X-Unrelated": "ignored",
};

type ChallengeTransportBody = JsonOperationRequestInput<
  typeof challengeOperation
>["body"];
type AcceptsChallengeBody<Value> = Value extends ChallengeTransportBody
  ? true
  : false;
type AttributionRangesTransportQuery = JsonOperationRequestInput<
  typeof listDocumentAttributionRangesOperation
>["query"];
type AcceptsAttributionRangesQuery<Value> =
  Value extends AttributionRangesTransportQuery ? true : false;
type AttributionResponseEnvelope = JsonOperationResponseEnvelope<
  typeof getDocumentAttributionOperation
>;
type NotModifiedAttributionResponse = Extract<
  AttributionResponseEnvelope,
  { readonly status: 304 }
>;

function assertType<Condition extends true>(_condition?: Condition): void {}

assertType<AcceptsChallengeBody<{ fingerprint: string }>>();
assertType<AcceptsChallengeBody<number> extends false ? true : false>();
assertType<AcceptsAttributionRangesQuery<{ limit: "10" }>>();
assertType<
  AttributionResponseEnvelope["status"] extends 200 | 304 ? true : false
>();
assertType<
  NotModifiedAttributionResponse["data"] extends undefined ? true : false
>();

function attributionInput() {
  return { headers: {}, params: { documentId } };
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
    deriveJsonOperationRequest(getDocumentAttributionOperation, {
      headers: {
        [documentAttributionWireHeaderKeys.ifNoneMatch]: '"revision-4"',
      },
      params: { documentId },
    }),
  ).toEqual({
    headers: {
      [documentAttributionWireHeaderKeys.ifNoneMatch]: '"revision-4"',
    },
    method: "GET",
    path: `/documents/${documentId}/attribution`,
  });
  expect(
    deriveJsonOperationRequest(getDocumentAttributionOperation, {
      headers: {},
      params: { documentId: "document/1" },
    }).path,
  ).toBe("/documents/document%2F1/attribution");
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
    Response.json(attributionBody, { headers: attributionHeaders }),
  );

  await expect(
    transport.requestResponse(
      getDocumentAttributionOperation,
      attributionInput(),
    ),
  ).resolves.toEqual({
    data: attributionBody,
    headers: {
      "cache-control": "private, no-cache",
      "content-type": "application/json",
      etag: 'W/"attribution-4"',
      vary: "Accept-Encoding",
    },
    status: 200,
  });
});

test("accepts declared empty statuses without parsing a body", async () => {
  const transport = createJsonTransportWithResponse(
    new Response(null, {
      headers: {
        "Cache-Control": "private, no-cache",
        ETag: 'W/"attribution-4"',
        Vary: "Accept-Encoding",
      },
      status: 304,
    }),
  );

  await expect(
    transport.requestResponse(
      getDocumentAttributionOperation,
      attributionInput(),
    ),
  ).resolves.toEqual({
    data: undefined,
    headers: {
      "cache-control": "private, no-cache",
      etag: 'W/"attribution-4"',
      vary: "Accept-Encoding",
    },
    status: 304,
  });
});

test("reports malformed declared response headers", async () => {
  const transport = createJsonTransportWithResponse(
    Response.json(attributionBody, {
      headers: {
        "Cache-Control": "private, no-cache",
        "Content-Type": "application/json",
        Vary: "Accept-Encoding",
      },
    }),
  );

  await expect(
    transport.requestResponseResult(
      getDocumentAttributionOperation,
      attributionInput(),
    ),
  ).resolves.toMatchObject({
    kind: "shape",
    message: `Invalid response headers for /documents/${documentId}/attribution`,
    ok: false,
    status: 200,
  });
});
