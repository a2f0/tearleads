import { expect, test } from "bun:test";
import { observeDatabaseStatements } from "@tearleads/api-shared/statement-observer";
import type { DocumentPullQueryItem } from "@tearleads/validators/request";
import type {
  DocumentSyncResponse,
  QueryDocumentPullsResponse,
} from "@tearleads/validators/response";
import {
  buildDocumentPullQueryItem,
  buildDocumentPullSyncRequest,
} from "../../../../test/helpers/documents/pullQueryFixtures";
import {
  postDocumentPullsQuery,
  postDocumentRoute,
  spyDrizzleQueries,
} from "../../../../test/helpers/documents/routeFixtures";
import { createSignedDocumentSyncRequest } from "../../../../test/helpers/documentUpdateRequests";
import {
  createDocument,
  registeredRoot,
  registeredRootDocument,
} from "../../../../test/helpers/keyingWriterProjectionKit";
import { routeApp } from "../../../routeApp";

test("POST /documents/pulls/query matches singular pull pages, cursors, and mixed per-item failures", async () => {
  const { owner, root } = await registeredRoot();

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
      await postDocumentRoute(owner.token, docA.id, "sync", {
        ...signedA1.request,
        outgoingUpdates: [
          ...signedA1.request.outgoingUpdates,
          ...signedA2.request.outgoingUpdates,
        ],
      })
    ).status,
  ).toBe(200);
  expect(
    (await postDocumentRoute(owner.token, docB.id, "sync", signedB1.request))
      .status,
  ).toBe(200);

  const missingId = "00000000-0000-4000-8000-000000000999";
  const items: DocumentPullQueryItem[] = [
    buildDocumentPullQueryItem(docA, { maxPageUpdates: 1 }),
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
    buildDocumentPullQueryItem(docStale, {
      expectedTargetHash: "stale-target-hash",
    }),
    buildDocumentPullQueryItem(docB),
  ];

  const batchResp = await postDocumentPullsQuery(owner.token, { items });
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
  const page2Resp = await postDocumentPullsQuery(owner.token, {
    items: [
      buildDocumentPullQueryItem(docA, {
        ...(resA1.sync.pullPage.nextCursor
          ? { pullCursor: resA1.sync.pullPage.nextCursor }
          : {}),
      }),
    ],
  });
  expect(page2Resp.status).toBe(200);
  const page2Body = (await page2Resp.json()) as QueryDocumentPullsResponse;
  const resA2 = page2Body.results[0];
  if (!resA2 || !("sync" in resA2)) throw new Error("Expected page 2 sync");
  expect(resA2.sync.updates.map((u) => u.id)).toEqual([signedA2.updateId]);
  expect(resA2.sync.pullPage.hasMore).toBe(false);

  const singleBResp = await postDocumentRoute(
    owner.token,
    docB.id,
    "sync",
    buildDocumentPullSyncRequest(docB),
  );
  const singleB = (await singleBResp.json()) as DocumentSyncResponse;
  expect(resB.sync.updates).toEqual(singleB.updates);
  expect(resB.sync.pullPage).toEqual(singleB.pullPage);
});

test("an unauthorized document in a batch returns 403 before taking any FOR SHARE head lock on it", async () => {
  const { created: aliceDoc, owner: alice } = await registeredRootDocument();
  const { created: bobDoc } = await registeredRootDocument();

  const shareLocks: Array<{ params: unknown[]; sql: string }> = [];
  const querySpy = spyDrizzleQueries((sql, params) => {
    if (sql.toLowerCase().includes("for share")) {
      shareLocks.push({ params, sql });
    }
  });

  try {
    const resp = await postDocumentPullsQuery(
      alice.token,
      {
        items: [
          buildDocumentPullQueryItem(aliceDoc),
          buildDocumentPullQueryItem(bobDoc, {
            expectedLinkSetManifestHash: "wrong-hash-must-not-409",
            expectedTargetHash: "wrong-target-must-not-409",
          }),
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
    querySpy.restore();
  }
});

test("a pull batch resolves KEK targets from the heads it locked, without reading them a third time", async () => {
  const { owner, root } = await registeredRoot();
  const documents = [
    await createDocument({ owner, root }),
    await createDocument({ owner, root }),
  ];
  const headReads: string[] = [];
  const stopObserving = observeDatabaseStatements(({ sql }) => {
    if (sql.includes('"access_manifest_heads"')) headReads.push(sql);
  });
  try {
    const resp = await postDocumentPullsQuery(owner.token, {
      items: documents.map((document) => buildDocumentPullQueryItem(document)),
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
