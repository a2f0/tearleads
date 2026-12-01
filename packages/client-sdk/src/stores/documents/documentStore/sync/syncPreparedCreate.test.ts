import { expect, test } from "bun:test";
import type { ApiClient } from "@tearleads/api-client";
import {
  createDocument,
  emptyVersionVector,
  encodeVersionVector,
  exportAllUpdates,
  exportUpdatesSince,
} from "@tearleads/loro";
import { createMockApiClient, createTestExecSql } from "@tearleads/test-utils";
import type { DocumentCreateRequest } from "@tearleads/validators/request";
import { createResponseFromRequest } from "../../../../../test/helpers/data/documentResponseFixtures";
import { createMaterializedSyncFixture } from "../../../../../test/helpers/workflows/materializedSyncFixture";
import { createProbeRuntime } from "../../../../../test/helpers/workflows/remoteSyncWait";
import { createPendingUpdateFields } from "../../../../data/documents/documentSync";
import {
  createDocumentSyncLoroWindow,
  type DocumentRecord,
  defaultDocumentsPersistence,
  settleDocumentSyncLoroWindow,
} from "../../../../workflows/documents";
import { createPrincipalPolicyOperation } from "../../../../workflows/principals/principalPolicyService";
import { noopDocumentStorePersistenceEffects } from "../documentStore.testFixtures";
import { createDocumentStoreState, resetDocumentStore } from "../state";
import { syncDocumentState } from "./syncDocumentState";
import { captureDocumentStoreSyncGeneration } from "./syncGeneration";

type CreateResult = Awaited<ReturnType<ApiClient["createDocumentResult"]>>;

async function acknowledge(
  request: DocumentCreateRequest,
): Promise<CreateResult> {
  const seedIds =
    request.initialSync?.outgoingUpdates.map((update) => update.id) ?? [];
  return {
    data: {
      ...(await createResponseFromRequest(request)),
      ...(seedIds.length > 0
        ? {
            initialSync: {
              acceptedOutgoingUpdateIds: seedIds,
              commitLsn: "0/10",
              commitLsnMode: "tracked" as const,
            },
          }
        : {}),
    },
    ok: true as const,
  };
}

async function runMultiRowPreCreateSync(
  name: string,
  options?: { tearDownDuringMerge?: boolean },
) {
  const fixture = await createMaterializedSyncFixture();
  const { close, execSql } = await createTestExecSql(name);
  try {
    await defaultDocumentsPersistence.ensureSchema(execSql);
    const document = await createDocument(`${name}-peer`);
    document.getText("text").update("hello");
    document.commit();
    const firstVersion = encodeVersionVector(document);
    const firstFields = createPendingUpdateFields(exportAllUpdates(document));
    if (!firstFields) throw new Error("Expected initial update");

    document.getText("text").insert(5, " world");
    document.commit();
    const secondVersion = encodeVersionVector(document);
    const secondFields = createPendingUpdateFields(
      exportUpdatesSince(document, firstVersion),
    );
    if (!secondFields) throw new Error("Expected second update");

    const record: DocumentRecord = {
      id: `${name}-local`,
      accessEpoch: 1,
      containerId: fixture.projection.containerId,
      documentId: null,
      snapshotEndVersion: secondVersion,
      text: "hello world",
    };
    await defaultDocumentsPersistence.saveDocument(execSql, record);
    await defaultDocumentsPersistence.enqueuePendingUpdate(execSql, {
      localId: record.id,
      ...firstFields,
    });
    await defaultDocumentsPersistence.enqueuePendingUpdate(execSql, {
      localId: record.id,
      ...secondFields,
    });

    const createRequests: DocumentCreateRequest[] = [];
    let syncCalls = 0;
    const persistence = {
      ...defaultDocumentsPersistence,
      replaceQueuedPendingUpdates: async (
        ...args: Parameters<
          typeof defaultDocumentsPersistence.replaceQueuedPendingUpdates
        >
      ) => {
        const replaced =
          await defaultDocumentsPersistence.replaceQueuedPendingUpdates(
            ...args,
          );
        if (options?.tearDownDuringMerge && state) {
          resetDocumentStore(state);
        }
        return replaced;
      },
    };
    const runtime = {
      ...createProbeRuntime({
        execSql,
        fixture,
        syncDocument: async () => {
          syncCalls += 1;
          return null;
        },
      }),
      apiClient: createMockApiClient({
        createDocument: async () => null,
        createDocumentResult: async (request) => {
          createRequests.push(request);
          return acknowledge(request);
        },
        getContainerWriterProjection: async () => fixture.projection,
        primeDocumentWriterProjection: () => undefined,
      }),
    };
    const state = createDocumentStoreState(
      record.id,
      runtime,
      persistence,
      noopDocumentStorePersistenceEffects,
      null,
    );
    state.doc = document;
    state.record = record;
    state.initialized = true;
    state.pendingBaseVersion = emptyVersionVector();
    const generation = captureDocumentStoreSyncGeneration(state, document);
    if (!generation) throw new Error("Expected sync generation");

    const loroWindow = createDocumentSyncLoroWindow();
    const finalRecord = await syncDocumentState(
      state,
      document,
      record,
      { publicKey: fixture.publicKey, secretKey: fixture.secretKey },
      generation,
      createPrincipalPolicyOperation(),
      loroWindow,
    ).finally(() => settleDocumentSyncLoroWindow(loroWindow, null));
    const remaining = await defaultDocumentsPersistence.listPendingUpdates(
      execSql,
      record.id,
    );
    return { createRequests, finalRecord, remaining, syncCalls };
  } finally {
    close();
  }
}

test("merges multiple queued pre-create updates into one seeded initialSync update", async () => {
  const result = await runMultiRowPreCreateSync("prepared-create-merged");
  expect(result.createRequests).toHaveLength(1);
  expect(result.createRequests[0]?.initialSync?.outgoingUpdates).toHaveLength(
    1,
  );
  expect(result.syncCalls).toBe(0);
  expect(result.remaining).toEqual([]);
  expect(result.finalRecord.documentId).toBeTruthy();
});

test("bails out before create if store generation changes during pre-create queue merge", async () => {
  const result = await runMultiRowPreCreateSync("prepared-create-bailout", {
    tearDownDuringMerge: true,
  });
  expect(result.createRequests).toEqual([]);
  expect(result.syncCalls).toBe(0);
  expect(result.remaining).toHaveLength(1);
});
