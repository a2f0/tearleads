import { expect, spyOn, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  containerKeyEpochs,
  documentUpdates,
} from "@tearleads/api-shared/schema";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import type { DocumentSyncRequest } from "@tearleads/validators/request";
import {
  type DocumentSyncResponse,
  isDocumentLinkSetMutationResponse,
  type QueryDocumentPullsResponse,
} from "@tearleads/validators/response";
import { eq, sql } from "drizzle-orm";
import type { Logger } from "drizzle-orm/logger";
import { authenticate } from "../../../test/helpers/authenticate";
import {
  type CreatedDocumentFixture,
  withDocumentMutationArtifacts,
} from "../../../test/helpers/documentAcknowledgementFixture";
import {
  buildDocumentLinkRequest,
  buildDocumentUnlinkRequest,
} from "../../../test/helpers/documentLinkMutation";
import { createSignedDocumentSyncRequest } from "../../../test/helpers/documentUpdateRequests";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  bootstrapRoot,
  createDocument,
  type StoredRootFixture,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { registerUser } from "../../../test/helpers/registerUser";
import { postDocumentSync } from "../../../test/helpers/staleBundleHealKit";
import { routeApp } from "../../routeApp";
import { getDefaultApiServiceRuntime } from "../../services/runtime";
import { runQueryDocumentPullsWorkflow } from "../../workflows/documents/mutations";

interface Fixture {
  readonly created: CreatedDocumentFixture;
  readonly owner: TestUser;
  readonly root: StoredRootFixture;
}

async function commitUpdate(
  fixture: Fixture,
): Promise<{ end: string; id: string }> {
  const { request, updateId } = await createSignedDocumentSyncRequest(fixture);
  const response = await postDocumentSync(
    fixture.owner,
    fixture.created.id,
    request,
  );
  expect(response.status).toBe(200);
  const [update] = request.outgoingUpdates;
  if (!update) throw new Error("Expected one update");
  return { end: update.partialEndVersionVector, id: updateId };
}

async function postJson(owner: TestUser, path: string, body: unknown) {
  const response = await routeApp.request(path, {
    body: JSON.stringify(body),
    headers: {
      Authorization: `Bearer ${owner.token}`,
      "Content-Type": "application/json",
    },
    method: "POST",
  });
  expect(response.status).toBe(200);
  return response.json();
}

test("batch pulls match singular pulls for non-null frontiers, processedThroughUpdateId, baseline redirects, and raw history", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const child = await createChildContainer({ parent: root, signer: owner });
  const created = await createDocument({ owner, root });
  const u1 = await commitUpdate({ created, owner, root });
  const u2 = await commitUpdate({ created, owner, root });

  const linkReq = await buildDocumentLinkRequest({
    child,
    createdDocument: created,
    owner,
    root,
  });
  const linked = withDocumentMutationArtifacts(
    linkReq,
    await postJson(owner, `/documents/${created.id}/link`, linkReq),
  );
  const unlinkReq = await buildDocumentUnlinkRequest({
    child,
    linkedDocument: linked,
    owner,
    root,
  });
  const rotated = await postJson(
    owner,
    `/documents/${created.id}/unlink`,
    unlinkReq,
  );
  expect(isDocumentLinkSetMutationResponse(rotated)).toBe(true);

  const plainDoc = await createDocument({ owner, root });
  const p1 = await commitUpdate({ created: plainDoc, owner, root });
  const p2 = await commitUpdate({ created: plainDoc, owner, root });

  const cases: Array<{
    readonly docId: string;
    readonly req: DocumentSyncRequest;
  }> = [
    {
      docId: plainDoc.id,
      req: {
        contentKeyEpoch: plainDoc.contentKeyEpoch,
        expectedLinkSetManifestHash: plainDoc.manifestHash,
        expectedTargetHash: plainDoc.targetHash,
        localVersionVector: p1.end,
        outgoingUpdates: [],
        processedThroughUpdateId: p1.id,
        supportsPullPagination: true,
      },
    },
    {
      docId: created.id,
      req: {
        contentKeyEpoch: rotated.contentKeyEpoch,
        expectedLinkSetManifestHash: rotated.manifestHash,
        expectedTargetHash: rotated.targetHash,
        localVersionVector: u1.end,
        outgoingUpdates: [],
        processedThroughUpdateId: u1.id,
        supportsPullPagination: true,
      },
    },
  ];

  const batchResp = (await postJson(owner, "/documents/pulls/query", {
    items: cases.map(({ docId, req }) => {
      const { outgoingUpdates: _out, ...item } = req;
      return { ...item, documentId: docId };
    }),
  })) as QueryDocumentPullsResponse;

  for (const [idx, c] of cases.entries()) {
    const single = (await postJson(
      owner,
      `/documents/${c.docId}/sync`,
      c.req,
    )) as DocumentSyncResponse;
    const item = batchResp.results[idx];
    if (!item || !("sync" in item)) throw new Error("Expected sync item");
    expect(item.sync.updates).toEqual(single.updates);
    expect(item.sync.pullPage).toEqual(single.pullPage);
    expect(item.sync.contentKeyBundles).toEqual(single.contentKeyBundles);
  }
  const firstItem = batchResp.results[0];
  if (!firstItem || !("sync" in firstItem)) throw new Error("Expected sync");
  expect(firstItem.sync.updates.map((u) => u.id)).toEqual([p2.id]);
  const secondItem = batchResp.results[1];
  if (!secondItem || !("sync" in secondItem)) throw new Error("Expected sync");
  expect(secondItem.sync.updates.map((u) => u.id)).not.toContain(u2.id);

  // Raw-history pull bypasses baseline redirect identically on batch and singular routes.
  const rawReq: DocumentSyncRequest = {
    contentKeyEpoch: rotated.contentKeyEpoch,
    expectedLinkSetManifestHash: rotated.manifestHash,
    expectedTargetHash: rotated.targetHash,
    historyMode: "raw",
    localVersionVector: null,
    outgoingUpdates: [],
    supportsPullPagination: true,
  };
  const singleRaw = (await postJson(
    owner,
    `/documents/${created.id}/sync`,
    rawReq,
  )) as DocumentSyncResponse;
  const batchRaw = (await postJson(owner, "/documents/pulls/query", {
    items: [
      {
        contentKeyEpoch: rawReq.contentKeyEpoch,
        documentId: created.id,
        expectedLinkSetManifestHash: rawReq.expectedLinkSetManifestHash,
        expectedTargetHash: rawReq.expectedTargetHash,
        historyMode: "raw",
        localVersionVector: null,
        supportsPullPagination: true,
      },
    ],
  })) as QueryDocumentPullsResponse;
  const rawItem = batchRaw.results[0];
  if (!rawItem || !("sync" in rawItem)) throw new Error("Expected raw sync");
  expect(rawItem.sync.updates).toEqual(singleRaw.updates);
  expect(rawItem.sync.contentKeyBundles).toEqual(singleRaw.contentKeyBundles);
  expect(rawItem.sync.updates.map((u) => u.id)).toContain(u2.id);
});

test("shared batch byte budget defers overflow items before loading their payloads, and per-item minLsn defers only lagging items", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const docA = await createDocument({ owner, root });
  const docB = await createDocument({ owner, root });
  const uA = await commitUpdate({ created: docA, owner, root });
  const uB = await commitUpdate({ created: docB, owner, root });

  const session: unknown = Reflect.get(db, "session");
  const logger = Reflect.get(Object(session), "logger") as Logger;
  const logQuery = logger.logQuery.bind(logger);
  const payloadFetchParams: string[] = [];
  const spy = spyOn(logger, "logQuery").mockImplementation(
    (querySql, params) => {
      logQuery(querySql, params);
      if (querySql.includes("document_baseline_segments")) {
        payloadFetchParams.push(JSON.stringify(params));
      }
    },
  );

  try {
    const budgeted = await runQueryDocumentPullsWorkflow(
      db,
      {
        budget: { maxBatchUpdateBytes: 1 },
        fingerprint: owner.fingerprint,
        request: {
          items: [
            {
              contentKeyEpoch: docA.contentKeyEpoch,
              documentId: docA.id,
              expectedLinkSetManifestHash: docA.manifestHash,
              expectedTargetHash: docA.targetHash,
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
          ],
        },
        userId: owner.userId,
      },
      getDefaultApiServiceRuntime().documentSyncCursorHmacKey,
    );
    expect(budgeted.results[0]).toMatchObject({
      documentId: docA.id,
      sync: { updates: [{ id: uA.id }] },
    });
    expect(budgeted.results[1]).toEqual({
      deferred: true,
      documentId: docB.id,
    });
    expect(payloadFetchParams.join(" ")).toContain(uA.id);
    expect(payloadFetchParams.join(" ")).not.toContain(uB.id);
  } finally {
    spy.mockRestore();
  }

  // Per-item unreachable minLsn defers only docB while docA succeeds; all-lagging returns 503.
  const mixedLsn = (await postJson(owner, "/documents/pulls/query", {
    items: [
      {
        contentKeyEpoch: docA.contentKeyEpoch,
        documentId: docA.id,
        expectedLinkSetManifestHash: docA.manifestHash,
        expectedTargetHash: docA.targetHash,
        localVersionVector: null,
        supportsPullPagination: true,
      },
      {
        contentKeyEpoch: docB.contentKeyEpoch,
        documentId: docB.id,
        expectedLinkSetManifestHash: docB.manifestHash,
        expectedTargetHash: docB.targetHash,
        localVersionVector: null,
        minLsn: "FFFFFFFF/FFFFFFFF",
        supportsPullPagination: true,
      },
    ],
  })) as QueryDocumentPullsResponse;
  expect(mixedLsn.results[0]).toMatchObject({
    documentId: docA.id,
    sync: { documentId: docA.id },
  });
  expect(mixedLsn.results[1]).toEqual({ deferred: true, documentId: docB.id });

  const allLagging = await routeApp.request("/documents/pulls/query", {
    body: JSON.stringify({
      items: [
        {
          contentKeyEpoch: docB.contentKeyEpoch,
          documentId: docB.id,
          expectedLinkSetManifestHash: docB.manifestHash,
          expectedTargetHash: docB.targetHash,
          localVersionVector: null,
          minLsn: "FFFFFFFF/FFFFFFFF",
          supportsPullPagination: true,
        },
      ],
    }),
    headers: {
      Authorization: `Bearer ${owner.token}`,
      "Content-Type": "application/json",
    },
    method: "POST",
  });
  expect(allLagging.status).toBe(503);
});

test("corrupt update payload or missing container KEK on one document isolates to 409 without poisoning healthy siblings", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const child = await createChildContainer({ parent: root, signer: owner });
  const healthyDoc = await createDocument({ owner, root });
  const corruptPayloadDoc = await createDocument({ owner, root });
  const brokenBaseDoc = await createDocument({ owner, root });
  const linkBrokenReq = await buildDocumentLinkRequest({
    child,
    createdDocument: brokenBaseDoc,
    owner,
    root,
  });
  const brokenKekDoc = withDocumentMutationArtifacts(
    linkBrokenReq,
    await postJson(owner, `/documents/${brokenBaseDoc.id}/link`, linkBrokenReq),
  );
  const healthyUpdate = await commitUpdate({
    created: healthyDoc,
    owner,
    root,
  });
  const corruptUpdate = await commitUpdate({
    created: corruptPayloadDoc,
    owner,
    root,
  });

  // Simulate a damaged staged baseline row with no payload anywhere (`check` allows null when baseline_id is set).
  await db.execute(
    sql`update ${documentUpdates} set encrypted_data = null, baseline_id = ${corruptUpdate.id}::uuid, baseline_segment_index = 0 where id = ${corruptUpdate.id}::uuid`,
  );
  // Simulate a damaged container KEK epoch on child while keeping its container path manifest intact.
  await db
    .delete(containerKeyEpochs)
    .where(eq(containerKeyEpochs.containerId, child.containerId));

  const resp = (await postJson(owner, "/documents/pulls/query", {
    items: [
      {
        contentKeyEpoch: healthyDoc.contentKeyEpoch,
        documentId: healthyDoc.id,
        expectedLinkSetManifestHash: healthyDoc.manifestHash,
        expectedTargetHash: healthyDoc.targetHash,
        localVersionVector: null,
        supportsPullPagination: true,
      },
      {
        contentKeyEpoch: corruptPayloadDoc.contentKeyEpoch,
        documentId: corruptPayloadDoc.id,
        expectedLinkSetManifestHash: corruptPayloadDoc.manifestHash,
        expectedTargetHash: corruptPayloadDoc.targetHash,
        localVersionVector: null,
        supportsPullPagination: true,
      },
      {
        contentKeyEpoch: brokenKekDoc.contentKeyEpoch,
        documentId: brokenKekDoc.id,
        expectedLinkSetManifestHash: brokenKekDoc.manifestHash,
        expectedTargetHash: brokenKekDoc.targetHash,
        localVersionVector: null,
        supportsPullPagination: true,
      },
    ],
  })) as QueryDocumentPullsResponse;

  expect(resp.results[0]).toMatchObject({
    documentId: healthyDoc.id,
    sync: { updates: [{ id: healthyUpdate.id }] },
  });
  expect(resp.results[1]).toMatchObject({
    documentId: corruptPayloadDoc.id,
    failure: { status: 409 },
  });
  expect(resp.results[2]).toMatchObject({
    documentId: brokenKekDoc.id,
    failure: { status: 409 },
  });
});
