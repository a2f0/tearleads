import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import type { DocumentSyncRequest } from "@tearleads/validators/request";
import type { DocumentSyncResponse } from "@tearleads/validators/response";
import {
  MAX_DOCUMENT_SYNC_RESPONSE_PAGE_UPDATES,
  parseWalLsn,
} from "@tearleads/validators/util";
import {
  buildDocumentPullSyncRequest,
  createDocumentWithUpdates,
} from "../../../../test/helpers/documents/pullQueryFixtures";
import { postDocumentRoute } from "../../../../test/helpers/documents/routeFixtures";
import { createSignedDocumentSyncRequest } from "../../../../test/helpers/documentUpdateRequests";
import {
  commitLsnEvents,
  traceSyncQueries,
  updateUpperBoundIndex,
} from "../../../../test/helpers/syncQueryTrace";
import { readCurrentCommitLsn } from "../../../documents/commitLsn";
import { createRouteApp } from "../../../routeApp";
import { getDefaultApiServiceRuntime } from "../../../services/runtime";

function createPaginatedDocumentHistory() {
  return createDocumentWithUpdates(MAX_DOCUMENT_SYNC_RESPONSE_PAGE_UPDATES + 1);
}

test("the sync route traverses more than 64 updates exactly once", async () => {
  const { created, owner, signed } = await createPaginatedDocumentHistory();

  const receivedIds: string[] = [];
  const counts: number[] = [];
  let pullCursor: string | undefined;
  let pageCount = 0;
  do {
    const response = await postDocumentRoute(
      owner.token,
      created.id,
      "sync",
      buildDocumentPullSyncRequest(
        created,
        pullCursor === undefined ? {} : { pullCursor },
      ),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as DocumentSyncResponse;
    receivedIds.push(...body.updates.map(({ id }) => id));
    counts.push(body.pullPage.throughUpdateCount);
    pullCursor = body.pullPage.nextCursor ?? undefined;
    pageCount += 1;
  } while (pullCursor !== undefined);

  expect(pageCount).toBe(2);
  // Every page counts the whole document through the pull's bound.
  expect(counts).toEqual([signed.length, signed.length]);
  expect(receivedIds).toHaveLength(signed.length);
  expect(new Set(receivedIds)).toEqual(
    new Set(signed.map(({ updateId }) => updateId)),
  );
});

test("a lost continuation response retries without skipped or duplicated updates", async () => {
  const { created, owner, signed } = await createPaginatedDocumentHistory();

  const initialRequest: DocumentSyncRequest =
    buildDocumentPullSyncRequest(created);
  const firstPageResponse = await postDocumentRoute(
    owner.token,
    created.id,
    "sync",
    initialRequest,
  );
  expect(firstPageResponse.status).toBe(200);
  const firstPage = (await firstPageResponse.json()) as DocumentSyncResponse;
  expect(firstPage.pullPage.hasMore).toBe(true);
  if (!firstPage.pullPage.nextCursor) {
    throw new Error("Expected a continuation cursor");
  }

  const continuationRequest: DocumentSyncRequest = {
    ...initialRequest,
    pullCursor: firstPage.pullPage.nextCursor,
  };
  const lostResponse = await postDocumentRoute(
    owner.token,
    created.id,
    "sync",
    continuationRequest,
  );
  expect(lostResponse.status).toBe(200);
  const lostPage = (await lostResponse.json()) as DocumentSyncResponse;

  const retryResponse = await postDocumentRoute(
    owner.token,
    created.id,
    "sync",
    continuationRequest,
  );
  expect(retryResponse.status).toBe(200);
  const retriedPage = (await retryResponse.json()) as DocumentSyncResponse;
  expect(retriedPage.pullPage).toEqual({
    hasMore: false,
    nextCursor: null,
    throughUpdateCount: signed.length,
    throughUpdateId: lostPage.pullPage?.throughUpdateId ?? null,
  });
  expect(retriedPage.updates.map(({ id }) => id)).toEqual(
    lostPage.updates.map(({ id }) => id),
  );

  // The lost page is observed only by the test. Convergence includes its retry.
  const convergedIds = [...firstPage.updates, ...retriedPage.updates].map(
    ({ id }) => id,
  );
  expect(convergedIds).toHaveLength(signed.length);
  expect(new Set(convergedIds).size).toBe(convergedIds.length);
  expect(new Set(convergedIds)).toEqual(
    new Set(signed.map(({ updateId }) => updateId)),
  );
});

test("a write between pages leaves the pull's count at its bound, and the next pull counts it", async () => {
  const { created, owner, root, signed } =
    await createPaginatedDocumentHistory();
  const pull = async (pullCursor?: string) => {
    const response = await postDocumentRoute(
      owner.token,
      created.id,
      "sync",
      buildDocumentPullSyncRequest(
        created,
        pullCursor === undefined ? {} : { pullCursor },
      ),
    );
    expect(response.status).toBe(200);
    return ((await response.json()) as DocumentSyncResponse).pullPage;
  };
  const firstPage = await pull();
  expect(firstPage.throughUpdateCount).toBe(signed.length);
  // A peer commits after the pull froze its bound.
  const later = await createSignedDocumentSyncRequest({ created, owner, root });
  expect(
    (await postDocumentRoute(owner.token, created.id, "sync", later.request))
      .status,
  ).toBe(200);
  const lastPage = await pull(firstPage.nextCursor ?? undefined);
  expect(lastPage).toMatchObject({
    hasMore: false,
    throughUpdateCount: signed.length,
  });
  // The next pull's bound includes the write, and its count does too.
  expect((await pull()).throughUpdateCount).toBe(signed.length + 1);
});

test("each paginated sync checks supplied minLsn once before its snapshot", async () => {
  const { created, owner, signed } = await createPaginatedDocumentHistory();
  const minLsn = await readCurrentCommitLsn(db);
  let pullCursor: string | undefined;
  const receivedIds: string[] = [];
  do {
    const { events, result: response } = await traceSyncQueries(
      db,
      async (database) =>
        postDocumentRoute(
          owner.token,
          created.id,
          "sync",
          buildDocumentPullSyncRequest(created, {
            minLsn,
            ...(pullCursor === undefined ? {} : { pullCursor }),
          }),
          createRouteApp({
            runtime: { ...getDefaultApiServiceRuntime(), db: database },
          }),
        ),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as DocumentSyncResponse;
    expect(body.commitLsnMode).toBe("tracked");
    if (body.commitLsn === null)
      throw new Error("Expected a tracked commit LSN");
    expect(parseWalLsn(body.commitLsn)).toBeGreaterThanOrEqual(
      parseWalLsn(minLsn),
    );
    const lsnQueries = commitLsnEvents(events);
    const inTransaction = lsnQueries.filter(
      (event) => event.scope === "transaction",
    );
    const afterTransaction = lsnQueries.filter(
      (event) => event.scope === "root",
    );
    console.info(
      "sync-min-lsn-budget",
      JSON.stringify({
        page: pullCursor === undefined ? "first" : "continuation",
        inTransaction: inTransaction.length,
        afterTransaction: afterTransaction.length,
      }),
    );
    expect(
      inTransaction,
      "one in-transaction minimum-LSN query per paged sync",
    ).toHaveLength(1);
    expect(afterTransaction).toHaveLength(1);
    const guardIndex = inTransaction[0] ? events.indexOf(inTransaction[0]) : -1;
    const upperBoundIndex = updateUpperBoundIndex(events);
    const committedIndex = events.findIndex(
      (event) => event.kind === "committed",
    );
    expect(guardIndex).toBeGreaterThanOrEqual(0);
    expect(upperBoundIndex).toBeGreaterThan(guardIndex);
    expect(committedIndex).toBeGreaterThan(upperBoundIndex);
    expect(
      afterTransaction[0] ? events.indexOf(afterTransaction[0]) : -1,
    ).toBeGreaterThan(committedIndex);
    receivedIds.push(...body.updates.map(({ id }) => id));
    pullCursor = body.pullPage.nextCursor ?? undefined;
  } while (pullCursor !== undefined);
  expect(receivedIds).toHaveLength(signed.length);
  expect(new Set(receivedIds)).toEqual(
    new Set(signed.map(({ updateId }) => updateId)),
  );
});

test("committedVersionVector is omitted normally and returned for missing cursors or explicit frontier requests", async () => {
  const { created, owner, signed } = await createDocumentWithUpdates(2);
  const lastUpdateId = signed.at(-1)?.updateId;
  if (!lastUpdateId) throw new Error("Expected at least one update");

  const pull = async (overrides: Partial<DocumentSyncRequest> = {}) => {
    const response = await postDocumentRoute(
      owner.token,
      created.id,
      "sync",
      buildDocumentPullSyncRequest(created, overrides),
    );
    expect(response.status).toBe(200);
    return (await response.json()) as DocumentSyncResponse;
  };

  // Normal caught-up pull omits `committedVersionVector`.
  const normal = await pull({
    localVersionVector: "",
    processedThroughUpdateId: lastUpdateId,
  });
  expect(normal.updates).toHaveLength(0);
  expect(normal.pullPage.processedCursorMissing).toBeUndefined();
  expect(normal.pullPage.committedVersionVector).toBeUndefined();

  // Explicit `includeCommittedFrontier` returns the O(peers) frontier even on an empty page.
  const explicit = await pull({
    includeCommittedFrontier: true,
    localVersionVector: "",
    processedThroughUpdateId: lastUpdateId,
  });
  expect(explicit.updates).toHaveLength(0);
  expect(explicit.pullPage.committedVersionVector).toEqual(expect.any(String));

  // Missing `processedThroughUpdateId` (e.g. post-restore) includes both flags inline.
  const missing = await pull({
    localVersionVector: "",
    processedThroughUpdateId: crypto.randomUUID(),
  });
  expect(missing.pullPage.processedCursorMissing).toBe(true);
  expect(missing.pullPage.committedVersionVector).toBe(
    explicit.pullPage.committedVersionVector,
  );
});
