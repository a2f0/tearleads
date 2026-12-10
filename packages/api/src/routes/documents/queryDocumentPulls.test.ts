import { expect, spyOn, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { observeDatabaseStatements } from "@tearleads/api-shared/statement-observer";
import { createTestUser } from "@tearleads/test-utils";
import type {
  DocumentPullQueryItem,
  DocumentSyncRequest,
  QueryDocumentPullsRequest,
} from "@tearleads/validators/request";
import type {
  DocumentSyncResponse,
  QueryDocumentPullsResponse,
} from "@tearleads/validators/response";
import type { Logger } from "drizzle-orm/logger";
import { authenticate } from "../../../test/helpers/authenticate";
import { createSignedDocumentSyncRequest } from "../../../test/helpers/documentUpdateRequests";
import {
  bootstrapRoot,
  createDocument,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { registerUser } from "../../../test/helpers/registerUser";
import { routeApp } from "../../routeApp";

function postSync(
  token: string,
  documentId: string,
  request: DocumentSyncRequest,
  app = routeApp,
) {
  return app.request(`/documents/${documentId}/sync`, {
    body: JSON.stringify(request),
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    method: "POST",
  });
}

function postPullBatch(
  token: string,
  request: QueryDocumentPullsRequest,
  app = routeApp,
) {
  return app.request("/documents/pulls/query", {
    body: JSON.stringify(request),
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    method: "POST",
  });
}

test("POST /documents/pulls/query matches singular pull pages, cursors, and mixed per-item failures", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);

  const docA = await createDocument({ owner, root });
  const docB = await createDocument({ owner, root });
  const docStale = await createDocument({ owner, root });

  const signedA1 = await createSignedDocumentSyncRequest({
    created: docA,
    owner,
    root,
  });
  const signedA2 = await createSignedDocumentSyncRequest({
    created: docA,
    owner,
    root,
  });
  const signedB1 = await createSignedDocumentSyncRequest({
    created: docB,
    owner,
    root,
  });
  expect(
    (
      await postSync(owner.token, docA.id, {
        ...signedA1.request,
        outgoingUpdates: [
          ...signedA1.request.outgoingUpdates,
          ...signedA2.request.outgoingUpdates,
        ],
      })
    ).status,
  ).toBe(200);
  expect((await postSync(owner.token, docB.id, signedB1.request)).status).toBe(
    200,
  );

  const missingId = "00000000-0000-4000-8000-000000000999";
  const items: DocumentPullQueryItem[] = [
    {
      contentKeyEpoch: docA.contentKeyEpoch,
      documentId: docA.id,
      expectedLinkSetManifestHash: docA.manifestHash,
      expectedTargetHash: docA.targetHash,
      localVersionVector: null,
      maxPageUpdates: 1,
      supportsPullPagination: true,
    },
    {
      contentKeyEpoch: 1,
      documentId: "NOT-A-LOWERCASE-UUID",
      expectedLinkSetManifestHash: "h",
      expectedTargetHash: "t",
      localVersionVector: null,
      supportsPullPagination: true,
    },
    {
      contentKeyEpoch: 1,
      documentId: missingId,
      expectedLinkSetManifestHash: "h",
      expectedTargetHash: "t",
      localVersionVector: null,
      supportsPullPagination: true,
    },
    {
      contentKeyEpoch: docStale.contentKeyEpoch,
      documentId: docStale.id,
      expectedLinkSetManifestHash: docStale.manifestHash,
      expectedTargetHash: "stale-target-hash",
      localVersionVector: null,
      supportsPullPagination: true,
    },
    {
      contentKeyEpoch: docB.contentKeyEpoch,
      documentId: docB.id,
      expectedLinkSetManifestHash: docB.manifestHash,
      expectedTargetHash: docB.targetHash,
      localVersionVector: null,
      supportsPullPagination: true,
    },
  ];

  const batchResp = await postPullBatch(owner.token, { items });
  expect(batchResp.status).toBe(200);
  const batchBody = (await batchResp.json()) as QueryDocumentPullsResponse;
  expect(batchBody.results.map((r) => r.documentId)).toEqual(
    items.map((i) => i.documentId),
  );

  const [resA1, resBadId, resMissing, resStale, resB] = batchBody.results;
  expect(resBadId).toEqual({
    documentId: "NOT-A-LOWERCASE-UUID",
    failure: { body: { error: "Invalid documentId" }, status: 400 },
  });
  expect(resMissing).toEqual({
    documentId: missingId,
    failure: {
      body: { code: "document_not_found", error: "Document not found" },
      status: 404,
    },
  });
  expect(resStale).toMatchObject({
    documentId: docStale.id,
    failure: {
      body: { code: "document_sync_state_stale" },
      status: 409,
    },
  });
  if (!resA1 || !("sync" in resA1) || !resB || !("sync" in resB)) {
    throw new Error("Expected sync payloads for docA and docB");
  }
  expect(resA1.sync.updates.map((u) => u.id)).toEqual([signedA1.updateId]);
  expect(resA1.sync.pullPage.hasMore).toBe(true);
  expect(resA1.sync.pullPage.throughUpdateCount).toBe(2);
  expect(resB.sync.updates.map((u) => u.id)).toEqual([signedB1.updateId]);
  expect(resB.sync.pullPage.hasMore).toBe(false);

  // Page 2 continuation for docA via the batch endpoint matches singular sync.
  const page2Resp = await postPullBatch(owner.token, {
    items: [
      {
        contentKeyEpoch: docA.contentKeyEpoch,
        documentId: docA.id,
        expectedLinkSetManifestHash: docA.manifestHash,
        expectedTargetHash: docA.targetHash,
        localVersionVector: null,
        pullCursor: resA1.sync.pullPage.nextCursor ?? undefined,
        supportsPullPagination: true,
      },
    ],
  });
  expect(page2Resp.status).toBe(200);
  const page2Body = (await page2Resp.json()) as QueryDocumentPullsResponse;
  const resA2 = page2Body.results[0];
  if (!resA2 || !("sync" in resA2)) throw new Error("Expected page 2 sync");
  expect(resA2.sync.updates.map((u) => u.id)).toEqual([signedA2.updateId]);
  expect(resA2.sync.pullPage.hasMore).toBe(false);

  const singleBResp = await postSync(owner.token, docB.id, {
    contentKeyEpoch: docB.contentKeyEpoch,
    expectedLinkSetManifestHash: docB.manifestHash,
    expectedTargetHash: docB.targetHash,
    localVersionVector: null,
    outgoingUpdates: [],
    supportsPullPagination: true,
  });
  const singleB = (await singleBResp.json()) as DocumentSyncResponse;
  expect(resB.sync.updates).toEqual(singleB.updates);
  expect(resB.sync.pullPage).toEqual(singleB.pullPage);
});

test("an unauthorized document in a batch returns 403 before taking any FOR SHARE head lock on it", async () => {
  const alice = createTestUser();
  const bob = createTestUser();
  await registerUser(alice);
  await authenticate(alice);
  await registerUser(bob);
  await authenticate(bob);

  const aliceRoot = await bootstrapRoot(alice);
  const bobRoot = await bootstrapRoot(bob);
  const aliceDoc = await createDocument({ owner: alice, root: aliceRoot });
  const bobDoc = await createDocument({ owner: bob, root: bobRoot });

  const session: unknown = Reflect.get(db, "session");
  const logger = Reflect.get(Object(session), "logger") as Logger;
  const logQuery = logger.logQuery.bind(logger);
  const shareLocks: Array<{ params: unknown[]; sql: string }> = [];
  const spy = spyOn(logger, "logQuery").mockImplementation((sql, params) => {
    logQuery(sql, params);
    if (sql.toLowerCase().includes("for share")) {
      shareLocks.push({ params, sql });
    }
  });

  try {
    const resp = await postPullBatch(
      alice.token,
      {
        items: [
          {
            contentKeyEpoch: aliceDoc.contentKeyEpoch,
            documentId: aliceDoc.id,
            expectedLinkSetManifestHash: aliceDoc.manifestHash,
            expectedTargetHash: aliceDoc.targetHash,
            localVersionVector: null,
            supportsPullPagination: true,
          },
          {
            contentKeyEpoch: bobDoc.contentKeyEpoch,
            documentId: bobDoc.id,
            expectedLinkSetManifestHash: "wrong-hash-must-not-409",
            expectedTargetHash: "wrong-target-must-not-409",
            localVersionVector: null,
            supportsPullPagination: true,
          },
        ],
      },
      routeApp,
    );
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as QueryDocumentPullsResponse;
    expect(body.results[0]).toMatchObject({
      documentId: aliceDoc.id,
      sync: { documentId: aliceDoc.id },
    });
    expect(body.results[1]).toEqual({
      documentId: bobDoc.id,
      failure: { body: { error: "Forbidden" }, status: 403 },
    });

    expect(shareLocks).toHaveLength(1);
    const lockParamsText = JSON.stringify(shareLocks[0]?.params ?? []);
    expect(lockParamsText).toContain(aliceDoc.id);
    expect(lockParamsText).not.toContain(bobDoc.id);
  } finally {
    spy.mockRestore();
  }
});

test("a pull batch resolves KEK targets from the heads it locked, without reading them a third time", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const documents = [
    await createDocument({ owner, root }),
    await createDocument({ owner, root }),
  ];
  const headReads: string[] = [];
  const stopObserving = observeDatabaseStatements(({ sql }) => {
    if (sql.includes('"access_manifest_heads"')) headReads.push(sql);
  });
  try {
    const resp = await postPullBatch(owner.token, {
      items: documents.map((document) => ({
        contentKeyEpoch: document.contentKeyEpoch,
        documentId: document.id,
        expectedLinkSetManifestHash: document.manifestHash,
        expectedTargetHash: document.targetHash,
        localVersionVector: null,
        supportsPullPagination: true,
      })),
    });
    const body = (await resp.json()) as QueryDocumentPullsResponse;
    expect(body.results.map((result) => "sync" in result)).toEqual([
      true,
      true,
    ]);
  } finally {
    stopObserving();
  }
  const documentHeadReads = headReads.filter((sql) =>
    sql.includes('"access_manifest_document_link_projection"'),
  );
  const shareLocks = headReads.filter((sql) =>
    sql.toLowerCase().includes("for share"),
  );
  // Before the lock: the documents with their heads and links. Then the
  // lock, whose rows stand in for the read that used to follow it.
  expect(documentHeadReads).toHaveLength(1);
  expect(documentHeadReads[0]).toContain('from "documents"');
  expect(shareLocks).toHaveLength(1);
});
