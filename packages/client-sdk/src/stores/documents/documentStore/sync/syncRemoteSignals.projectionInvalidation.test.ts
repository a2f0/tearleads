import { expect, test } from "bun:test";
import { createDocument, encodeVersionVector } from "@tearleads/loro";
import { createMockApiClient, createTestExecSql } from "@tearleads/test-utils";
import {
  DOCUMENT_SYNC_ERROR_CODES,
  type DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import { createMaterializedSyncFixture } from "../../../../../test/helpers/workflows/materializedSyncFixture";
import { createMemoryBlobStore } from "../../../../data/blobs/memoryBlobStore";
import { defaultDocumentProjectorRegistry } from "../../../../data/documents/documentKinds";
import { deleteDocumentPlacements } from "../../../../data/persistence/container-contents/documentContainerProjectionPersistence";
import { createDomainScope } from "../../../../data/shared/domainScope";
import {
  createDocumentsWorkflowRuntime,
  type DocumentRecord,
  defaultDocumentsPersistence,
} from "../../../../workflows/documents";
import { createDocumentSyncLoroWindow } from "../../../../workflows/documents/sync/loroPassWindow";
import { createPrincipalPolicyOperation } from "../../../../workflows/principals/principalPolicyService";
import type { DocumentsRuntime } from "../../types";
import { noopDocumentStorePersistenceEffects } from "../documentStore.testFixtures";
import { createDocumentStoreState, type DocumentStoreState } from "../state";
import { installDocumentWriterProjection } from "../writerProjectionGeneration";
import { captureDocumentStoreSyncGeneration } from "./syncGeneration";
import { handleDocumentRemoteEvents } from "./syncRemoteSignals";
import { requestRemoteDocumentSync } from "./syncRequest";

const DOCUMENT_ID = "44444444-4444-4444-8444-444444444444";

/** An open remote document holding a writer projection in memory. */
function createOpenDocument() {
  const events: unknown[] = [];
  const runtime = {
    apiClient: {},
    auth: undefined,
    infra: { blobStore: {}, documentProjectors: {}, execSql: () => undefined },
    resolveTrustedUserIdentity: async () => null,
    state: {
      containerId: "container-1",
      domainScope: "scope-1",
      events,
      peerScope: "peer-1",
    },
  } as unknown as DocumentsRuntime;
  const state = createDocumentStoreState(
    "local-1",
    runtime,
    {} as never,
    noopDocumentStorePersistenceEffects,
    DOCUMENT_ID,
  );
  state.record = { documentId: DOCUMENT_ID } as DocumentStoreState["record"];
  const projection = {
    documentId: DOCUMENT_ID,
  } as unknown as DocumentWriterProjectionResponse;
  state.writerProjection = projection;
  return { events, projection, state };
}

test("a container hint drops the document's in-memory writer projection", () => {
  const { events, state } = createOpenDocument();
  // An ancestor of the document's containers was granted to a peer; the
  // document cannot tell which containers it links into, so it drops the
  // projection whose path may now cite a stale manifest.
  events.push({
    containerId: "ancestor",
    eventType: "container.grant",
    id: "event-1",
    parentId: null,
    type: "container_mutation_created",
  });
  handleDocumentRemoteEvents(state, () => undefined);
  expect(state.writerProjection).toBeNull();
});

test("the gateway's dependent-path hint drops it too", () => {
  const { events, state } = createOpenDocument();
  events.push({
    containerIds: ["granted"],
    id: "event-1",
    type: "container_path_changed",
  });
  handleDocumentRemoteEvents(state, () => undefined);
  expect(state.writerProjection).toBeNull();
});

test("document update hints leave the writer projection in place", () => {
  const { events, projection, state } = createOpenDocument();
  events.push({
    containerIds: ["container-1"],
    documentId: "55555555-5555-4555-8555-555555555555",
    id: "event-1",
    type: "document_update_created",
  });
  handleDocumentRemoteEvents(state, () => undefined);
  expect(state.writerProjection).toBe(projection);
});

test("a hint during an in-flight create is consumed as an invalidation even before the document has an id", () => {
  const { events, projection, state } = createOpenDocument();
  // Creation is in flight: no remote identity yet, and the create captured the
  // generation when it started.
  state.record = null;
  state.writerProjection = null;
  const capturedGeneration = state.writerProjectionGeneration;
  events.push({
    containerId: "container-1",
    eventType: "container.grant",
    id: "event-1",
    parentId: null,
    type: "container_mutation_created",
  });
  handleDocumentRemoteEvents(state, () => undefined);
  expect(state.lastEventCount).toBe(1);
  expect(state.writerProjectionGeneration).toBe(capturedGeneration + 1);

  // The create settles with the projection it was handed back.
  installDocumentWriterProjection(state, projection, capturedGeneration);
  expect(state.writerProjection).toBeNull();
});

for (const type of ["container_children_changed", "resync_required"]) {
  test(`${type} invalidates an open document projection`, () => {
    const { events, state } = createOpenDocument();
    events.push({ type, id: "refresh-1", containerIds: ["ancestor"] });
    handleDocumentRemoteEvents(state, () => undefined);
    expect(state.writerProjection).toBeNull();
  });
}

test("requestRemoteDocumentSync clears the store's cached writerProjection when a stale-projection retry fails", async () => {
  const database = await createTestExecSql("stale-projection-eviction");
  await defaultDocumentsPersistence.ensureSchema(database.execSql);
  const fixture = await createMaterializedSyncFixture();
  let syncCalls = 0;
  let projectionFetches = 0;
  const apiClient = createMockApiClient({
    evictDocumentWriterProjection: () => undefined,
    getDocumentWriterProjectionResult: async () => {
      projectionFetches += 1;
      return {
        kind: "network",
        message: "offline after eviction",
        method: "GET",
        ok: false,
        path: `/documents/${fixture.writerProjection.documentId}/writer-projection`,
        report: () => undefined,
        status: null,
        statusText: "",
      };
    },
    syncDocument: async () => {
      throw new Error("Expected syncDocumentResult");
    },
    syncDocumentResult: async (documentId) => {
      syncCalls += 1;
      return {
        code: DOCUMENT_SYNC_ERROR_CODES.stateStale,
        kind: "http",
        message: "Document content-key bundle missing",
        method: "POST",
        ok: false,
        path: `/documents/${documentId}/sync`,
        report: () => undefined,
        status: 409,
        statusText: "Conflict",
      };
    },
  });
  const runtime = createDocumentsWorkflowRuntime({
    apiClient,
    auth: {
      isAuthenticated: true,
      organizationId: fixture.author.organizationId,
      userId: fixture.author.signerUserId,
    },
    crypto: {
      encapsulationKeyPair: {
        publicKey: fixture.publicKey,
        secretKey: fixture.secretKey,
      },
      signingFingerprint: fixture.author.signerKeyFingerprint,
      signingKeyPair: {
        signingPrivateKey: fixture.author.signerPrivateKey,
        signingPublicKey: fixture.signingPublicKey,
      },
    },
    deleteDocumentPlacements,
    infra: {
      blobStore: createMemoryBlobStore(),
      dbStatus: "ready",
      documentProjectors: defaultDocumentProjectorRegistry,
      execSql: database.execSql,
    },
    resolveTrustedUserIdentity: fixture.resolveProjectionUserKey,
    state: {
      containerId: fixture.projection.containerId,
      domainScope: createDomainScope(),
      events: [],
      online: true,
    },
    util: {
      log: () => undefined,
      reportSecurityIncident: async () => undefined,
    },
  });
  const document = await createDocument("stale-projection-eviction");
  const record: DocumentRecord = {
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
    id: "stale-projection-eviction-local",
    lastCommitLsn: "0/1",
    snapshotEndVersion: encodeVersionVector(document),
    text: "",
  };
  await defaultDocumentsPersistence.saveDocument(database.execSql, record);
  const state = createDocumentStoreState(
    record.id,
    runtime,
    defaultDocumentsPersistence,
    noopDocumentStorePersistenceEffects,
    record.documentId,
  );
  state.doc = document;
  state.initialized = true;
  state.record = record;
  state.writerProjection = fixture.writerProjection;
  const generation = captureDocumentStoreSyncGeneration(state, document);
  if (!generation) throw new Error("Expected a live sync generation");

  try {
    const attempt = await requestRemoteDocumentSync({
      currentDoc: document,
      currentRecord: record,
      encapsulationKeyPair: {
        publicKey: fixture.publicKey,
        secretKey: fixture.secretKey,
      },
      generation,
      loroWindow: createDocumentSyncLoroWindow(),
      pendingUpdates: [],
      policyOperation: createPrincipalPolicyOperation(),
      state,
      unavailableWriterLogMessage: "unexpected unavailable writer",
    });

    expect(attempt).toBeNull();
    expect(syncCalls).toBe(1);
    expect(projectionFetches).toBe(1);
    expect(state.writerProjection).toBeNull();
  } finally {
    database.close();
  }
});
