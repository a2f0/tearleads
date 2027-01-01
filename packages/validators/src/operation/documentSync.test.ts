import { expect, test } from "bun:test";
import { z } from "zod";
import {
  DocumentSyncRequestSchema,
  MAX_DOCUMENT_PULL_BATCH_ITEMS,
  QueryDocumentPullsRequestSchema,
} from "../request";
import {
  DocumentSyncBadRequestErrorResponseSchema,
  DocumentSyncErrorResponseSchema,
  DocumentSyncResponseSchema,
  ErrorResponseSchema,
  QueryDocumentPullsResponseSchema,
} from "../response";
import { isDocumentDekLogResponse } from "../response/documents/documentSyncSchema";
import {
  defineJsonOperation,
  operationRequestPath,
  operationRoutePath,
} from "./definition";
import {
  DocumentDekLogQuerySchema,
  DocumentSyncPathParamsSchema,
  documentSyncOperation,
  getDocumentDekLogOperation,
  queryDocumentPullsOperation,
} from "./documentSync";
import { createOpenApiDocument } from "./openapi/openApi";
import { createSignedDocumentContentKeyBundleFixture } from "./openapi/openApiTestFixtures";

test("document sync operation owns its HTTP contract metadata", () => {
  expect(documentSyncOperation.id).toBe("documents.sync");
  expect(documentSyncOperation.method).toBe("POST");
  expect(documentSyncOperation.path).toBe("/documents/{documentId}/sync");
  expect(documentSyncOperation.auth).toBe("session");
  expect(documentSyncOperation.failureStatuses).toEqual([
    400, 401, 402, 403, 404, 409, 413, 500, 503,
  ]);
  expect(documentSyncOperation.params).toBe(DocumentSyncPathParamsSchema);
  expect(documentSyncOperation.body).toBe(DocumentSyncRequestSchema);
  expect(
    Object.keys(documentSyncOperation.failureResponses).map(Number),
  ).toEqual([...documentSyncOperation.failureStatuses]);
  expect(documentSyncOperation.failureResponses?.[400]).toBe(
    DocumentSyncBadRequestErrorResponseSchema,
  );
  expect(documentSyncOperation.failureResponses?.[409]).toBe(
    DocumentSyncErrorResponseSchema,
  );
  expect(documentSyncOperation.failureResponses?.[413]).toBe(
    ErrorResponseSchema,
  );
  for (const status of [403, 500, 503] as const) {
    expect(documentSyncOperation.failureResponses[status]).toBe(
      ErrorResponseSchema,
    );
  }
  expect(documentSyncOperation.responses[200]).toBe(DocumentSyncResponseSchema);
  expect(Object.keys(documentSyncOperation.responses)).toEqual(["200"]);
});

test("document pull batch operation owns its HTTP contract metadata", () => {
  expect(queryDocumentPullsOperation.id).toBe("documents.pulls.query");
  expect(queryDocumentPullsOperation.method).toBe("POST");
  expect(queryDocumentPullsOperation.path).toBe("/documents/pulls/query");
  expect(queryDocumentPullsOperation.auth).toBe("session");
  expect(queryDocumentPullsOperation.failureStatuses).toEqual([
    400, 401, 409, 413, 500, 503,
  ]);
  expect(queryDocumentPullsOperation.body).toBe(
    QueryDocumentPullsRequestSchema,
  );
  expect(queryDocumentPullsOperation.responses[200]).toBe(
    QueryDocumentPullsResponseSchema,
  );
  const sampleItem = {
    contentKeyEpoch: 1,
    documentId: "00000000-0000-4000-8000-000000000001",
    expectedLinkSetManifestHash: "link-hash",
    expectedTargetHash: "target-hash",
    localVersionVector: null,
    supportsPullPagination: true as const,
  };
  expect(
    QueryDocumentPullsRequestSchema.safeParse({
      items: [sampleItem, sampleItem],
    }).success,
  ).toBe(false);
  expect(
    QueryDocumentPullsRequestSchema.safeParse({
      items: Array.from(
        { length: MAX_DOCUMENT_PULL_BATCH_ITEMS + 1 },
        (_, index) => ({
          ...sampleItem,
          documentId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
        }),
      ),
    }).success,
  ).toBe(false);
});

test("operation paths derive server syntax and encoded client URLs", () => {
  expect(operationRoutePath(documentSyncOperation)).toBe(
    "/documents/:documentId/sync",
  );
  expect(
    operationRequestPath(documentSyncOperation, {
      documentId: "document /%雪",
    }),
  ).toBe("/documents/document%20%2F%25%E9%9B%AA/sync");
  expect(() =>
    operationRequestPath(documentSyncOperation, {} as never),
  ).toThrow("Invalid path parameters for documents.sync");
});

test("operation definitions preserve schema identity", () => {
  const schema = z.looseObject({ ok: z.literal(true) });
  const operation = defineJsonOperation({
    auth: "none",
    body: z.unknown(),
    failureStatuses: [],
    id: "test.operation",
    summary: "Test operation",
    description: "A test operation.",
    method: "POST",
    params: z.strictObject({ id: z.string() }),
    path: "/test/{id}",
    responses: { 200: schema },
  });

  expect(operation.responses[200]).toBe(schema);
});

test("document DEK log operation bounds query epochs and enforces at most one sealed keyring per page", () => {
  expect(getDocumentDekLogOperation.id).toBe("documents.dekLog.get");
  expect(getDocumentDekLogOperation.method).toBe("GET");
  expect(getDocumentDekLogOperation.path).toBe(
    "/documents/{documentId}/dek-log",
  );
  expect(
    DocumentDekLogQuerySchema.safeParse({ afterKeyEpoch: "1" }).success,
  ).toBe(true);
  expect(
    DocumentDekLogQuerySchema.safeParse({ afterKeyEpoch: "0" }).success,
  ).toBe(false);
  const keyring = {
    contentKeyCommitment: "c".repeat(64),
    contentKeyEpoch: 2,
    documentId: "doc-1",
    iv: "A".repeat(16),
    sealed: "A".repeat(120),
    sealingSuite:
      "tearleads.document.content-key-keyring.aes-256-gcm-current-dek",
    version: 1 as const,
  };
  const epochEntry = (epoch: number, sealedKeyring: typeof keyring | null) => ({
    contentKeyCommitment: "c".repeat(64),
    contentKeyEpoch: epoch,
    linkSetManifestHash: "a".repeat(64),
    predecessorBridge: null,
    sealedKeyring,
    signedBundle: createSignedDocumentContentKeyBundleFixture({
      contentKeyEpoch: epoch,
      documentId: "doc-1",
    }),
    targetHash: "target-hash",
    targets: [],
  });
  expect(
    isDocumentDekLogResponse({
      documentId: "doc-1",
      epochs: [epochEntry(1, null), epochEntry(2, keyring)],
      hasMore: false,
    }),
  ).toBe(true);
  expect(
    isDocumentDekLogResponse({
      documentId: "doc-1",
      epochs: [epochEntry(2, keyring), epochEntry(3, keyring)],
      hasMore: false,
    }),
  ).toBe(false);
});

test("operation definitions reject bodies for undeclared failure statuses", () => {
  expect(() =>
    createOpenApiDocument([
      defineJsonOperation({
        auth: "none",
        body: z.unknown(),
        failureResponses: { 409: z.object({ error: z.string() }) },
        failureStatuses: [],
        id: "test.invalid-failure",
        summary: "Test operation",
        description: "A test operation.",
        method: "POST",
        params: z.strictObject({ id: z.string() }),
        path: "/test/{id}",
        responses: { 200: z.object({ ok: z.literal(true) }) },
      }),
    ]),
  ).toThrow("body for unregistered failure status 409");
});

test("operation definitions reject descriptions for undeclared statuses", () => {
  expect(() =>
    createOpenApiDocument([
      defineJsonOperation({
        auth: "none",
        body: z.unknown(),
        failureStatuses: [],
        id: "test.invalid-description",
        summary: "Test operation",
        description: "A test operation.",
        method: "POST",
        params: z.strictObject({ id: z.string() }),
        path: "/test/{id}",
        responseDescriptions: { 409: "Conflict" },
        responses: { 200: z.object({ ok: z.literal(true) }) },
      }),
    ]),
  ).toThrow("description for unregistered response status 409");
});
