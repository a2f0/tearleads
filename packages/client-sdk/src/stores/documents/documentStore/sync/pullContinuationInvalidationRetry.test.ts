import { expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createDocument,
  encodeVersionVector,
  exportAllUpdates,
  getTextValue,
} from "@tearleads/loro";
import type { DocumentSyncRequest } from "@tearleads/validators/request";
import {
  createLiveDocumentStoreState,
  createMaterializedDocumentRecord,
  createOfflineRetryApiClient,
  openMaterializedSyncStore,
  requestMaterializedDocumentSync,
} from "../../../../../test/helpers/stores/materializedSyncStore";
import type { DocumentRecord } from "../../../../workflows/documents";
import { defaultDocumentsPersistence } from "../../../../workflows/documents";
import { setReadySnapshot } from "../state";

test("an advanced durable winner republishes before a failed fresh retry", async () => {
  const requests: DocumentSyncRequest[] = [];
  let installAdvancedWinner: () => Promise<void> = async () => {
    throw new Error("Advanced winner was not initialized");
  };
  const { database, document, fixture, runtime } =
    await openMaterializedSyncStore(
      "pull-invalidation-winner-retry",
      (fixture, execSql) =>
        createOfflineRetryApiClient(fixture, execSql, requests, () =>
          installAdvancedWinner(),
        ),
    );
  const baseVersion = encodeVersionVector(document);
  const rejectedContinuation = {
    commitLsn: "0/2",
    commitLsnMode: "tracked" as const,
    cursor: "tracked-snapshot-page-2",
  };
  const advancedContinuation = {
    commitLsn: "0/3",
    commitLsnMode: "tracked" as const,
    cursor: "advanced-page-3",
  };
  const record: DocumentRecord = {
    ...createMaterializedDocumentRecord(
      fixture,
      "pull-invalidation-winner-retry-local",
      baseVersion,
    ),
    effectiveAccessLevel: "write",
    pendingBaseVersion: baseVersion,
    pullContinuation: rejectedContinuation,
  };
  await defaultDocumentsPersistence.saveDocument(database.execSql, record);
  const advancedDocument = await createDocument(
    "pull-invalidation-winner-retry-advanced",
  );
  advancedDocument.getText("text").update("content from advanced pane");
  const advancedVersion = encodeVersionVector(advancedDocument);
  installAdvancedWinner = async () => {
    await defaultDocumentsPersistence.appendHistoryUpdates(database.execSql, {
      localId: record.id,
      origin: "remote",
      updates: [bytesToBase64(exportAllUpdates(advancedDocument))],
    });
    await defaultDocumentsPersistence.saveDocument(database.execSql, {
      ...record,
      effectiveAccessLevel: "read",
      lastCommitLsn: "0/3",
      pendingBaseVersion: advancedVersion,
      pullContinuation: advancedContinuation,
      snapshotEndVersion: advancedVersion,
      text: "content from advanced pane",
    });
  };
  const state = createLiveDocumentStoreState({
    document,
    record,
    runtime,
    writerProjection: fixture.writerProjection,
  });
  state.pendingBaseVersion = baseVersion;
  state.pullContinuation = rejectedContinuation;
  setReadySnapshot(state, document, true, "optimistic local draft");
  state.pendingLocalWrites = 1;
  let notificationCount = 0;
  state.listeners.add(() => {
    notificationCount += 1;
  });

  try {
    const attempt = await requestMaterializedDocumentSync({
      document,
      fixture,
      record,
      state,
    });

    expect(requests.map(({ pullCursor }) => pullCursor)).toEqual([
      rejectedContinuation.cursor,
      undefined,
    ]);
    expect(attempt).toBeNull();
    expect(state.pullContinuation).toEqual(advancedContinuation);
    expect(state.record).toMatchObject({
      effectiveAccessLevel: "read",
      lastCommitLsn: "0/3",
      pullContinuation: advancedContinuation,
    });
    expect(getTextValue(document)).toBe("content from advanced pane");
    expect(state.snapshot).toMatchObject({
      canWrite: false,
      effectiveAccessLevel: "read",
      ready: true,
      syncing: true,
      text: "optimistic local draft",
    });
    expect(notificationCount).toBe(1);
  } finally {
    database.close();
  }
});
