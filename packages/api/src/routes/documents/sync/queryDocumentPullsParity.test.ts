import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  containerKeyEpochs,
  documentUpdates,
} from "@tearleads/api-shared/schema";
import type { DocumentSyncRequest } from "@tearleads/validators/request";
import {
  type DocumentSyncResponse,
  isDocumentLinkSetMutationResponse,
  type QueryDocumentPullsResponse,
} from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import { postJson } from "../../../../test/helpers/containers/containerMutationRoutes";
import { withDocumentMutationArtifacts } from "../../../../test/helpers/documents/documentAcknowledgementFixture";
import {
  buildDocumentLinkRequest,
  buildDocumentUnlinkRequest,
  linkDocumentToChild,
  rootDocumentWithChild,
} from "../../../../test/helpers/documents/documentLinkMutation";
import {
  buildDocumentPullQueryItem,
  buildDocumentPullSyncRequest,
  commitDocumentUpdate,
} from "../../../../test/helpers/documents/pullQueryFixtures";
import {
  postDocumentPullsQuery,
  postDocumentRoute,
  spyDrizzleQueries,
} from "../../../../test/helpers/documents/routeFixtures";
import { createChildContainer } from "../../../../test/helpers/keyingWriterProjectionChild";
import {
  createDocument,
  registeredRoot,
} from "../../../../test/helpers/keyingWriterProjectionKit";
import { getDefaultApiServiceRuntime } from "../../../services/runtime";
import { runQueryDocumentPullsWorkflow } from "../../../workflows/documents/mutations";

async function postExpectOkJson<T>(
  token: string,
  path: string,
  request: unknown,
): Promise<T> {
  const response = await postJson({ path, request, token });
  expect(response.status).toBe(200);
  return (await response.json()) as T;
}

test("batch pulls match singular pulls for non-null frontiers, processedThroughUpdateId, and post-rotation multi-epoch history", async () => {
  const {
    child,
    createdDocument: created,
    owner,
    root,
  } = await rootDocumentWithChild();
  const u1 = await commitDocumentUpdate({ created, owner, root });
  const u2 = await commitDocumentUpdate({ created, owner, root });

  const { linkedDocument: linked } = await linkDocumentToChild({
    child,
    createdDocument: created,
    owner,
    root,
  });
  const unlinkReq = await buildDocumentUnlinkRequest({
    child,
    linkedDocument: linked,
    owner,
    root,
  });
  const rotated = await postExpectOkJson<unknown>(
    owner.token,
    `/documents/${created.id}/unlink`,
    unlinkReq,
  );
  expect(isDocumentLinkSetMutationResponse(rotated)).toBe(true);
  if (!isDocumentLinkSetMutationResponse(rotated)) {
    throw new Error("Expected link-set mutation response");
  }

  const plainDoc = await createDocument({ owner, root });
  const p1 = await commitDocumentUpdate({ created: plainDoc, owner, root });
  const p2 = await commitDocumentUpdate({ created: plainDoc, owner, root });

  const cases: Array<{
    readonly docId: string;
    readonly req: DocumentSyncRequest;
  }> = [
    {
      docId: plainDoc.id,
      req: buildDocumentPullSyncRequest(plainDoc, {
        localVersionVector: p1.end,
        processedThroughUpdateId: p1.id,
      }),
    },
    {
      docId: created.id,
      req: buildDocumentPullSyncRequest(
        {
          contentKeyEpoch: rotated.contentKeyEpoch,
          id: created.id,
          manifestHash: rotated.manifestHash,
          targetHash: rotated.targetHash,
        },
        {
          localVersionVector: u1.end,
          processedThroughUpdateId: u1.id,
        },
      ),
    },
  ];

  const batchResp = await postExpectOkJson<QueryDocumentPullsResponse>(
    owner.token,
    "/documents/pulls/query",
    {
      items: cases.map(({ docId, req }) => {
        const { outgoingUpdates: _out, ...item } = req;
        return { ...item, documentId: docId };
      }),
    },
  );

  for (const [idx, c] of cases.entries()) {
    const single = await postExpectOkJson<DocumentSyncResponse>(
      owner.token,
      `/documents/${c.docId}/sync`,
      c.req,
    );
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
  expect(secondItem.sync.updates.map((u) => u.id)).toEqual([u2.id]);
  expect(
    secondItem.sync.contentKeyBundles.map((bundle) => bundle.contentKeyEpoch),
  ).toEqual([1]);
});

test("shared batch byte budget defers overflow items before loading their payloads, and per-item minLsn defers only lagging items", async () => {
  const { owner, root } = await registeredRoot();
  const docA = await createDocument({ owner, root });
  const docB = await createDocument({ owner, root });
  const uA = await commitDocumentUpdate({ created: docA, owner, root });
  const uB = await commitDocumentUpdate({ created: docB, owner, root });

  const payloadFetchParams: string[] = [];
  const querySpy = spyDrizzleQueries((querySql, params) => {
    if (querySql.includes('"encrypted_data"')) {
      payloadFetchParams.push(JSON.stringify(params));
    }
  });

  try {
    const budgeted = await runQueryDocumentPullsWorkflow(
      db,
      {
        budget: { maxBatchUpdateBytes: 1 },
        fingerprint: owner.fingerprint,
        request: {
          items: [
            buildDocumentPullQueryItem(docA),
            buildDocumentPullQueryItem(docB),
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
    querySpy.restore();
  }

  // Per-item unreachable minLsn defers only docB while docA succeeds; all-lagging returns 503.
  const laggingDocBItem = buildDocumentPullQueryItem(docB, {
    minLsn: "FFFFFFFF/FFFFFFFF",
  });
  const mixedLsn = await postExpectOkJson<QueryDocumentPullsResponse>(
    owner.token,
    "/documents/pulls/query",
    {
      items: [buildDocumentPullQueryItem(docA), laggingDocBItem],
    },
  );
  expect(mixedLsn.results[0]).toMatchObject({
    documentId: docA.id,
    sync: { documentId: docA.id },
  });
  expect(mixedLsn.results[1]).toEqual({ deferred: true, documentId: docB.id });

  const allLagging = await postDocumentPullsQuery(owner.token, {
    items: [laggingDocBItem],
  });
  expect(allLagging.status).toBe(503);
});

test("corrupt update payload or missing container KEK on one document isolates to 409 without poisoning healthy siblings", async () => {
  const { owner, root } = await registeredRoot();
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
  const linkRes = await postDocumentRoute(
    owner.token,
    brokenBaseDoc.id,
    "link",
    linkBrokenReq,
  );
  expect(linkRes.status).toBe(200);
  const brokenKekDoc = withDocumentMutationArtifacts(
    linkBrokenReq,
    await linkRes.json(),
  );
  const healthyUpdate = await commitDocumentUpdate({
    created: healthyDoc,
    owner,
    root,
  });
  const corruptUpdate = await commitDocumentUpdate({
    created: corruptPayloadDoc,
    owner,
    root,
  });

  // Simulate a damaged update row whose stored metadata no longer matches its signed write header.
  await db
    .update(documentUpdates)
    .set({ plaintextHash: "corrupted-plaintext-hash" })
    .where(eq(documentUpdates.id, corruptUpdate.id));
  // Simulate a damaged container KEK epoch on child while keeping its container path manifest intact.
  await db
    .delete(containerKeyEpochs)
    .where(eq(containerKeyEpochs.containerId, child.containerId));

  const resp = await postExpectOkJson<QueryDocumentPullsResponse>(
    owner.token,
    "/documents/pulls/query",
    {
      items: [
        buildDocumentPullQueryItem(healthyDoc),
        buildDocumentPullQueryItem(corruptPayloadDoc),
        buildDocumentPullQueryItem(brokenKekDoc),
      ],
    },
  );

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
