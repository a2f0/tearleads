import { expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createDocument,
  encodeVersionVector,
  exportAllUpdates,
  getTextValue,
} from "@tearleads/loro";
import { createTestExecSql } from "@tearleads/test-utils";
import type { DocumentSyncRequest } from "@tearleads/validators/request";
import {
  captureLiveSyncGeneration,
  createLiveDocumentStoreState,
  createMaterializedDocumentRecord,
  createOfflineRetryApiClient,
  openMaterializedSyncStore,
  requestMaterializedDocumentSync,
} from "../../../../../test/helpers/stores/materializedSyncStore";
import { defaultDocumentProjectorRegistry } from "../../../../data/documents/documentKinds";
import { createDomainScope } from "../../../../data/shared/domainScope";
import type { ExecSql } from "../../../../data/sqlite/sqlSchema";
import {
  type DocumentRecord,
  type DocumentsPersistence,
  defaultDocumentsPersistence,
} from "../../../../workflows/documents";
import type { DocumentsRuntime } from "../../types";
import { chainIdentityWrite } from "../identityWriteChain";
import type { DocumentState } from "../state";
import { invalidateDocumentStorePullContinuation } from "./pullContinuationInvalidation";
import { deleteUpstreamDeletedDocument } from "./syncRequest";

/**
 * A signed-out store holding document `n` at a rejected pull continuation,
 * with `invalidate` reporting that continuation refused.
 */
function createInvalidationStore(input: {
  readonly document: DocumentState;
  readonly execSql: ExecSql;
  readonly n: number;
  readonly persistence: DocumentsPersistence;
  readonly rejectedContinuation: NonNullable<
    DocumentRecord["pullContinuation"]
  >;
}) {
  const { document, n, rejectedContinuation } = input;
  const record: DocumentRecord = {
    accessEpoch: n,
    accessStateHash: `access-${n}`,
    containerId: `container-${n}`,
    contentKeyBundle: `content-key-${n}`,
    documentId: `document-${n}`,
    documentKekTargets: `targets-${n}`,
    documentManifestBundle: `manifest-${n}`,
    id: `local-${n}`,
    lastCommitLsn: "0/2",
    pendingBaseVersion: encodeVersionVector(document),
    pullContinuation: rejectedContinuation,
    snapshotEndVersion: encodeVersionVector(document),
    text: "",
  };
  const runtime = {
    auth: { isAuthenticated: false, organizationId: null, userId: null },
    infra: {
      documentProjectors: defaultDocumentProjectorRegistry,
      execSql: input.execSql,
    },
    resolveTrustedUserIdentity: async () => null,
    state: { containerId: `container-${n}`, domainScope: createDomainScope() },
    util: { log: () => undefined },
  } as unknown as DocumentsRuntime;
  const state = createLiveDocumentStoreState({
    document,
    persistence: input.persistence,
    record,
    runtime,
  });
  state.pendingBaseVersion = record.pendingBaseVersion ?? null;
  state.pullContinuation = rejectedContinuation;
  const invalidate = () =>
    invalidateDocumentStorePullContinuation({
      continuation: rejectedContinuation,
      currentRecord: record,
      generation: captureLiveSyncGeneration(state, document),
      state,
    });
  return { invalidate, record, state };
}

test("a deletion response waits behind relink and cannot delete the new identity", async () => {
  const currentDoc = await createDocument("deletion-relink-document");
  const requestRecord = {
    accessEpoch: 1,
    containerId: "container-a",
    documentId: "document-a",
    id: "local-document",
  } as DocumentRecord;
  const deletedLocalIds: string[] = [];
  let purgeProofCommits = 0;
  const persistence = {
    deleteDocument: async (_execSql: ExecSql, localId: string) => {
      deletedLocalIds.push(localId);
    },
  } as unknown as DocumentsPersistence;
  const runtime = {
    infra: {
      documentProjectors: defaultDocumentProjectorRegistry,
      execSql: (async () => []) as ExecSql,
    },
    resolveTrustedUserIdentity: async () => null,
    state: { domainScope: createDomainScope() },
    util: { log: () => undefined },
  } as unknown as DocumentsRuntime;
  const state = createLiveDocumentStoreState({
    document: currentDoc,
    persistence,
    record: requestRecord,
    runtime,
  });
  const generation = captureLiveSyncGeneration(state, currentDoc);

  const relinkBlocked = Promise.withResolvers<void>();
  const relinkStarted = Promise.withResolvers<void>();
  const relink = chainIdentityWrite(state, async () => {
    relinkStarted.resolve();
    await relinkBlocked.promise;
    state.record = {
      ...requestRecord,
      containerId: "container-b",
      documentId: "document-b",
    };
  });
  await relinkStarted.promise;

  const deletion = deleteUpstreamDeletedDocument(
    state,
    generation,
    requestRecord,
    requestRecord.documentId ?? "",
    async () => {
      purgeProofCommits += 1;
    },
  );
  relinkBlocked.resolve();
  await Promise.all([relink, deletion]);

  expect(deletedLocalIds).toEqual([]);
  expect(purgeProofCommits).toBe(0);
  expect(state.doc).toBe(currentDoc);
  expect(state.record?.documentId).toBe("document-b");
  expect(state.initialized).toBe(true);
});

test("a store durably invalidates a regressed cursor before a failed fresh retry", async () => {
  const requests: DocumentSyncRequest[] = [];
  const { database, document, fixture, runtime } =
    await openMaterializedSyncStore("pull-mode-restart", (fixture, execSql) =>
      createOfflineRetryApiClient(fixture, execSql, requests),
    );
  const record = createMaterializedDocumentRecord(
    fixture,
    "pull-mode-restart-local",
    encodeVersionVector(document),
  );
  const rejectedContinuation = {
    commitLsn: "0/2",
    commitLsnMode: "tracked" as const,
    cursor: "tracked-snapshot-page-2",
  };
  await defaultDocumentsPersistence.saveDocument(database.execSql, {
    ...record,
    pullContinuation: rejectedContinuation,
  });
  const state = createLiveDocumentStoreState({
    document,
    record,
    runtime,
    writerProjection: fixture.writerProjection,
  });
  state.pullContinuation = rejectedContinuation;

  try {
    const attempt = await requestMaterializedDocumentSync({
      document,
      fixture,
      record,
      state,
    });

    expect(requests.map(({ pullCursor }) => pullCursor)).toEqual([
      "tracked-snapshot-page-2",
      undefined,
    ]);
    expect(requests.map(({ minLsn }) => minLsn)).toEqual(["0/2", "0/1"]);
    expect(state.pullContinuation).toBeNull();
    expect(attempt).toBeNull();
    const restarted = await defaultDocumentsPersistence.loadDocument(
      database.execSql,
      record.id,
    );
    expect(restarted?.pullContinuation).toBeUndefined();
    expect(restarted?.pullContinuationRecoveryRequired).toBe(true);
    expect(state.record?.pullContinuationRecoveryRequired).toBe(true);
  } finally {
    database.close();
  }
});

test("cursor invalidation reloads progress advanced by another pane", async () => {
  const database = await createTestExecSql("pull-invalidation-reload");
  await defaultDocumentsPersistence.ensureSchema(database.execSql);
  const document = await createDocument("pull-invalidation-reload");
  const advancedContinuation = {
    commitLsn: "0/3",
    commitLsnMode: "tracked" as const,
    cursor: "page-3",
  };
  const { invalidate, record, state } = createInvalidationStore({
    document,
    execSql: database.execSql,
    n: 1,
    persistence: defaultDocumentsPersistence,
    rejectedContinuation: {
      commitLsn: "0/2",
      commitLsnMode: "tracked",
      cursor: "page-2",
    },
  });
  await defaultDocumentsPersistence.saveDocument(database.execSql, {
    ...record,
    lastCommitLsn: "0/3",
    pullContinuation: advancedContinuation,
  });
  const advancedDocument = await createDocument(
    "pull-invalidation-advanced-pane",
  );
  advancedDocument.getText("text").update("content from advanced page");
  await defaultDocumentsPersistence.appendHistoryUpdates(database.execSql, {
    localId: record.id,
    origin: "remote",
    updates: [bytesToBase64(exportAllUpdates(advancedDocument))],
  });

  try {
    await invalidate();

    expect(state.pullContinuation).toEqual(advancedContinuation);
    expect(state.record).toMatchObject({
      lastCommitLsn: "0/3",
      pullContinuation: advancedContinuation,
    });
    expect(getTextValue(document)).toBe("content from advanced page");
  } finally {
    database.close();
  }
});

test("cursor invalidation uses a non-SQL persistence adapter", async () => {
  const document = await createDocument("custom-pull-invalidation");
  const rejectedContinuation = {
    commitLsn: "0/2",
    commitLsnMode: "tracked" as const,
    cursor: "custom-page-2",
  };
  let directSqlCallCount = 0;
  const invalidationInputs: unknown[] = [];
  const persistence = {
    async invalidatePullContinuation(_execSql: ExecSql, input: unknown) {
      invalidationInputs.push(input);
      const { pullContinuation: _rejected, ...current } = record;
      return {
        historyRestoreState: null,
        record: {
          ...current,
          pullContinuationRecoveryRequired: true as const,
        },
      };
    },
    async loadHistoryRestoreState() {
      return null;
    },
  } as unknown as DocumentsPersistence;
  const { invalidate, record, state } = createInvalidationStore({
    document,
    execSql: (async () => {
      directSqlCallCount += 1;
      throw new Error("Custom persistence must not execute SDK-owned SQL");
    }) as ExecSql,
    n: 3,
    persistence,
    rejectedContinuation,
  });

  await invalidate();

  expect(directSqlCallCount).toBe(0);
  expect(invalidationInputs).toEqual([
    {
      accessEpoch: 3,
      accessStateHash: "access-3",
      continuation: rejectedContinuation,
      contentKeyBundle: "content-key-3",
      documentId: "document-3",
      documentKekTargets: "targets-3",
      documentManifestBundle: "manifest-3",
      lastCommitLsn: "0/2",
      localId: "local-3",
    },
  ]);
  expect(state.pullContinuation).toBeNull();
  expect(state.record?.pullContinuationRecoveryRequired).toBe(true);
});
