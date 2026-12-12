import { createDocument } from "@tearleads/loro";
import {
  createMockApiClient,
  createMockRequestFailure,
  createTestExecSql,
} from "@tearleads/test-utils";
import type { DocumentSyncRequest } from "@tearleads/validators/request";
import type { DocumentWriterProjectionResponse } from "@tearleads/validators/response";
import type { ExecSql } from "../../../src/data/sqlite/sqlSchema";
import { noopDocumentStorePersistenceEffects } from "../../../src/stores/documents/documentStore/documentStore.testFixtures";
import {
  createDocumentStoreState,
  type DocumentState,
} from "../../../src/stores/documents/documentStore/state";
import { captureDocumentStoreSyncGeneration } from "../../../src/stores/documents/documentStore/sync/syncGeneration";
import { requestRemoteDocumentSync } from "../../../src/stores/documents/documentStore/sync/syncRequest";
import type { DocumentsRuntime } from "../../../src/stores/documents/types";
import {
  createDocumentSyncLoroWindow,
  type DocumentRecord,
  type DocumentsPersistence,
  defaultDocumentsPersistence,
} from "../../../src/workflows/documents";
import { buildMaterializedDocumentSyncPlan } from "../../../src/workflows/documents/syncPlan/syncPlanMaterial";
import { createPrincipalPolicyOperation } from "../../../src/workflows/principals/principalPolicyService";
import { createSyncResponse } from "../data/documentFixtures";
import { createMaterializedSyncFixture } from "../workflows/materializedSyncFixture";
import { createOnlineDocumentsRuntime } from "../workflows/onlineDocumentStoreFixtures";

type MaterializedSyncFixture = Awaited<
  ReturnType<typeof createMaterializedSyncFixture>
>;

/** A store that has loaded `record` and holds `document` open. */
export function createLiveDocumentStoreState(input: {
  readonly document: DocumentState;
  readonly persistence?: DocumentsPersistence;
  readonly record: DocumentRecord;
  readonly runtime: DocumentsRuntime;
  readonly writerProjection?: DocumentWriterProjectionResponse;
}) {
  const state = createDocumentStoreState(
    input.record.id,
    input.runtime,
    input.persistence ?? defaultDocumentsPersistence,
    noopDocumentStorePersistenceEffects,
    input.record.documentId,
  );
  state.doc = input.document;
  state.initialized = true;
  state.record = input.record;
  state.writerProjection = input.writerProjection ?? null;
  return state;
}

/** The generation a sync pass captures, refusing a document the store dropped. */
export function captureLiveSyncGeneration(
  state: ReturnType<typeof createLiveDocumentStoreState>,
  document: DocumentState,
) {
  const generation = captureDocumentStoreSyncGeneration(state, document);
  if (!generation) throw new Error("Expected a live sync generation");
  return generation;
}

/** The fixture's document as stored after the commit at `0/1`. */
export function createMaterializedDocumentRecord(
  fixture: MaterializedSyncFixture,
  id: string,
  snapshotEndVersion: string,
): DocumentRecord {
  return {
    accessEpoch: 1,
    containerId: fixture.projection.containerId,
    contentKeyBundle: JSON.stringify(fixture.writerProjection.contentKeyBundle),
    documentId: fixture.writerProjection.documentId,
    documentKekTargets: JSON.stringify(
      fixture.writerProjection.documentKekTargets,
    ),
    documentManifestBundle: JSON.stringify(
      fixture.writerProjection.documentManifest,
    ),
    id,
    lastCommitLsn: "0/1",
    snapshotEndVersion,
    text: "",
  };
}

/** A sync response serving the fixture's materialized plan at `0/1`. */
async function createMaterializedSyncResult(
  fixture: MaterializedSyncFixture,
  execSql: ExecSql,
  documentId: string,
  request: DocumentSyncRequest,
) {
  const materialized = await buildMaterializedDocumentSyncPlan({
    author: fixture.author,
    execSql,
    localVersionVector: null,
    pendingUpdates: [],
    resolveProjectionUserKey: fixture.resolveProjectionUserKey,
    targetSecretKey: fixture.secretKey,
    writerProjection: fixture.writerProjection,
  });
  return {
    data: await createSyncResponse(
      { ...materialized.plan, documentId, request },
      { commitLsn: "0/1", commitLsnMode: "tracked" },
    ),
    ok: true as const,
  };
}

/**
 * A server that records each sync request, serves the first one after
 * `beforeServing`, and is offline for every retry.
 */
export function createOfflineRetryApiClient(
  fixture: MaterializedSyncFixture,
  execSql: ExecSql,
  requests: DocumentSyncRequest[],
  beforeServing?: () => Promise<void>,
) {
  return createMockApiClient({
    getDocumentWriterProjection: async () => fixture.writerProjection,
    syncDocument: async () => {
      throw new Error("Expected result-aware document sync");
    },
    syncDocumentResult: async (documentId, request) => {
      requests.push(request);
      if (requests.length > 1) {
        return createMockRequestFailure({
          message: "fresh retry offline",
          path: `/documents/${documentId}/sync`,
        });
      }
      if (beforeServing) await beforeServing();
      return createMaterializedSyncResult(
        fixture,
        execSql,
        documentId,
        request,
      );
    },
  });
}

/**
 * An online store over a fresh database, its runtime signed in as the
 * fixture's author. `name` labels the database and seeds the document.
 */
export async function openMaterializedSyncStore(
  name: string,
  createApiClient: (
    fixture: MaterializedSyncFixture,
    execSql: ExecSql,
  ) => DocumentsRuntime["apiClient"],
) {
  const fixture = await createMaterializedSyncFixture();
  const database = await createTestExecSql(name);
  try {
    await defaultDocumentsPersistence.ensureSchema(database.execSql);
    const runtime = createOnlineDocumentsRuntime({
      apiClient: createApiClient(fixture, database.execSql),
      execSql: database.execSql,
      fixture,
    });
    const document = await createDocument(name);
    return { database, document, fixture, runtime };
  } catch (error) {
    database.close();
    throw error;
  }
}

/** One remote sync pass of `state`, with nothing pending to send. */
export function requestMaterializedDocumentSync(input: {
  readonly document: DocumentState;
  readonly fixture: MaterializedSyncFixture;
  readonly record: DocumentRecord;
  readonly state: ReturnType<typeof createLiveDocumentStoreState>;
}) {
  return requestRemoteDocumentSync({
    currentDoc: input.document,
    currentRecord: input.record,
    encapsulationKeyPair: {
      publicKey: input.fixture.publicKey,
      secretKey: input.fixture.secretKey,
    },
    generation: captureLiveSyncGeneration(input.state, input.document),
    loroWindow: createDocumentSyncLoroWindow(),
    pendingUpdates: [],
    policyOperation: createPrincipalPolicyOperation(),
    state: input.state,
    unavailableWriterLogMessage: "unexpected unavailable writer",
  });
}
