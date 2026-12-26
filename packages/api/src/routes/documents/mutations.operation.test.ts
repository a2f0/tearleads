import { expect, test } from "bun:test";
import {
  createDocumentOperation,
  documentSyncOperation,
  getDocumentPurgeProofOperation,
  linkDocumentOperation,
  purgeDocumentOperation,
  unlinkDocumentOperation,
} from "@tearleads/validators/operation";
import { MAX_DOCUMENT_SYNC_REQUEST_BYTES } from "@tearleads/validators/util";
import type { MiddlewareHandler } from "hono";
import {
  assertRouteJsonResponses,
  assertRouteOperationsRegistered,
} from "../../../test/helpers/documents/routeFixtures";
import type { SessionEnv } from "../../middleware/session";
import type { ApiServiceRuntime } from "../../services/runtime";
import { createDocumentMutationsRoute } from "./mutations";

const JSON_HEADERS = { "Content-Type": "application/json" };

function createTestRoute(requireAuth: MiddlewareHandler<SessionEnv>) {
  return createDocumentMutationsRoute({
    publish: async () => undefined,
    requireAuth,
    runtime: {} as ApiServiceRuntime,
  });
}

const documentOperations = [
  createDocumentOperation,
  documentSyncOperation,
  getDocumentPurgeProofOperation,
  linkDocumentOperation,
  purgeDocumentOperation,
  unlinkDocumentOperation,
] as const;

test("document mutation routes register from shared operations", () => {
  const route = createTestRoute((_c, next) => next());
  assertRouteOperationsRegistered(route, documentOperations);
});

test("document mutations authenticate before boundary parsing", async () => {
  const route = createTestRoute(async (c) =>
    c.json({ error: "Unauthorized" }, 401),
  );
  await assertRouteJsonResponses(route, [
    {
      body: "{}",
      expectedBody: { error: "Unauthorized" },
      expectedStatus: 401,
      headers: JSON_HEADERS,
      method: linkDocumentOperation.method,
      path: "/documents/document-1/link",
    },
  ]);
});

test("document mutations reject invalid bodies at the HTTP boundary", async () => {
  const route = createTestRoute((_c, next) => next());
  const cases = [
    { method: createDocumentOperation.method, path: "/documents" },
    {
      method: linkDocumentOperation.method,
      path: "/documents/document-1/link",
    },
    {
      method: unlinkDocumentOperation.method,
      path: "/documents/document-1/unlink",
    },
    {
      method: purgeDocumentOperation.method,
      path: "/documents/document-1/purge",
    },
  ];
  await assertRouteJsonResponses(
    route,
    cases.map((entry) => ({
      ...entry,
      body: "{}",
      expectedBody: { error: "Invalid request" },
      expectedStatus: 400,
      headers: JSON_HEADERS,
    })),
  );
});

test("document sync preserves the invalid-request response", async () => {
  const route = createTestRoute((_c, next) => next());
  await assertRouteJsonResponses(route, [
    {
      body: "{}",
      expectedBody: { error: "Invalid request" },
      expectedStatus: 400,
      headers: { ...JSON_HEADERS, "Content-Length": "2" },
      method: documentSyncOperation.method,
      path: "/documents/document-1/sync",
    },
  ]);
});

test("document sync rejects oversized headerless bodies after reading", async () => {
  const route = createTestRoute((_c, next) => next());
  const chunk = new Uint8Array(1024 * 1024);
  let remainingBytes = MAX_DOCUMENT_SYNC_REQUEST_BYTES + 1;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (remainingBytes === 0) {
        controller.close();
        return;
      }

      const byteLength = Math.min(remainingBytes, chunk.byteLength);
      controller.enqueue(chunk.subarray(0, byteLength));
      remainingBytes -= byteLength;
    },
  });
  const request = new Request("http://localhost/documents/document-1/sync", {
    body,
    headers: JSON_HEADERS,
    method: documentSyncOperation.method,
  });
  expect(request.headers.has("Content-Length")).toBe(false);

  const response = await route.request(request);

  expect(response.status).toBe(413);
  expect(await response.json()).toEqual({ error: "Request body too large" });
});

test("document sync rejects oversized declared bodies before parsing", async () => {
  const route = createTestRoute((_c, next) => next());
  await assertRouteJsonResponses(route, [
    {
      body: "{}",
      expectedBody: { error: "Request body too large" },
      expectedStatus: 413,
      headers: {
        ...JSON_HEADERS,
        "Content-Length": String(MAX_DOCUMENT_SYNC_REQUEST_BYTES + 1),
      },
      method: documentSyncOperation.method,
      path: "/documents/document-1/sync",
    },
  ]);
});

test("document mutations return JSON for malformed request bodies", async () => {
  const route = createTestRoute((_c, next) => next());
  await assertRouteJsonResponses(route, [
    {
      body: "{",
      expectedBody: { error: "Invalid request" },
      expectedStatus: 400,
      headers: JSON_HEADERS,
      method: createDocumentOperation.method,
      path: "/documents",
    },
  ]);
});
