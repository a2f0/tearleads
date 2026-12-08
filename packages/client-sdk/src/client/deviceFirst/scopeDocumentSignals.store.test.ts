import { afterEach, expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createDocument,
  emptyVersionVector,
  encodeVersionVector,
  exportFullHistorySnapshot,
} from "@tearleads/loro";
import { createMockApiClient, createTestExecSql } from "@tearleads/test-utils";
import {
  createInternalRuntimeFixture,
  createWorkflowInputFixture,
} from "../../../test/helpers/workflows/internalRuntimeFixtures";
import {
  createProbeRuntime,
  settleCoordinator,
} from "../../../test/helpers/workflows/remoteSyncWait";
import { addDocumentAttachments } from "../../data/documents/documentContent";
import type { DomainScope } from "../../data/shared/domainScope";
import { disposeDomainSyncCoordinator } from "../../data/sync/syncCoordinator";
import {
  openDocumentStore,
  requestRemoteSyncsOfStoresAwaitingAttachments,
} from "../../stores/documents";
import { createRemoteHistoryFixture } from "../../stores/documents/documentStore/documentStore.testFixtures";
import {
  registerDocumentStore,
  registerDocumentStoreIdentity,
} from "../../stores/documents/registry";
import type {
  DocumentStoreFacade,
  DocumentsRuntime,
} from "../../stores/documents/types";
import { defaultDocumentsPersistence } from "../../workflows/documents";
import { startScopeDocumentSignals } from "./scopeDocumentSignals";

const closers: Array<() => void> = [];

afterEach(() => {
  while (closers.length > 0) {
    closers.pop()?.();
  }
});

function createDocumentUpdateEvent(documentId: string, id: string) {
  return {
    containerIds: ["container-1"],
    documentId,
    id,
    type: "document_update_created",
  };
}

function attachScopeSignals(initial: {
  readonly connectionGeneration?: number;
  readonly domainScope: DomainScope;
  readonly pendingConnectAttempt?: number | undefined;
}) {
  const listeners = new Set<() => void>();
  let events: unknown[] = [];
  let connectionGeneration = initial.connectionGeneration ?? 0;
  let pendingConnectAttempt = initial.pendingConnectAttempt;
  const baseFixture = createWorkflowInputFixture({
    apiClient: createMockApiClient({}),
    domainScope: initial.domainScope,
    execSql: (async () => ({ rows: [] })) as never,
  });
  const runtimeService = createInternalRuntimeFixture(() => ({
    ...baseFixture,
    state: {
      ...baseFixture.state,
      events,
      serverEventsConnectionGeneration: connectionGeneration,
      serverEventsPendingConnectAttempt: pendingConnectAttempt,
    },
  }));
  const notify = () => {
    for (const listener of listeners) listener();
  };
  closers.push(
    startScopeDocumentSignals({
      domainScope: initial.domainScope,
      runtimeService,
      subscribeToRuntime: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    }),
  );
  return {
    pushEvent(event: unknown) {
      events = [...events, event];
      notify();
    },
    setConnection(next: {
      readonly connectionGeneration?: number;
      readonly pendingConnectAttempt?: number | undefined;
    }) {
      if (next.connectionGeneration !== undefined) {
        connectionGeneration = next.connectionGeneration;
      }
      if ("pendingConnectAttempt" in next) {
        pendingConnectAttempt = next.pendingConnectAttempt;
      }
      notify();
    },
  };
}

async function createRealStoreFixture(options: {
  readonly connectionGeneration?: number;
  readonly documentId?: string | null;
  readonly missingAttachment?: boolean;
  readonly name: string;
  readonly pendingConnectAttempt?: number | undefined;
  readonly remoteSyncMode?: "on-demand" | "startup";
}) {
  const fixture = await createRemoteHistoryFixture();
  const database = await createTestExecSql(
    `${options.name}-${crypto.randomUUID()}`,
  );
  closers.push(database.close);
  await defaultDocumentsPersistence.ensureSchema(database.execSql);

  let syncCalls = 0;
  const baseRuntime = createProbeRuntime({
    execSql: database.execSql,
    fixture,
    syncDocument: async () => {
      syncCalls += 1;
      return fixture.response;
    },
  });
  const domainScope = baseRuntime.state.domainScope;
  closers.push(() => disposeDomainSyncCoordinator(domainScope));

  const makeRuntime = (
    overrides?: Partial<DocumentsRuntime["state"]>,
    infraOverrides?: Partial<DocumentsRuntime["infra"]>,
  ): DocumentsRuntime => ({
    ...baseRuntime,
    infra: { ...baseRuntime.infra, ...infraOverrides },
    state: {
      ...baseRuntime.state,
      serverEventsConnectionGeneration: options.connectionGeneration ?? 0,
      serverEventsPendingConnectAttempt: options.pendingConnectAttempt,
      ...overrides,
    },
  });

  const documentId =
    options.documentId === undefined
      ? fixture.writerProjection.documentId
      : options.documentId;
  let historyCheckpoint:
    | {
        readonly coveredTailIds: readonly string[];
        readonly endVersionVector: string;
        readonly pruneCoveredLocalState: boolean;
        readonly snapshot: string;
      }
    | undefined;
  let snapshotEndVersion = emptyVersionVector();
  if (options.missingAttachment) {
    const doc = await createDocument("missing-attachment");
    addDocumentAttachments(doc, [
      {
        byteLength: 12,
        contentSha256: "a".repeat(64),
        mimeType: "application/pdf",
        name: "missing.pdf",
        slotId: "slot-missing",
      },
    ]);
    snapshotEndVersion = encodeVersionVector(doc);
    historyCheckpoint = {
      coveredTailIds: [],
      endVersionVector: snapshotEndVersion,
      pruneCoveredLocalState: false,
      snapshot: bytesToBase64(exportFullHistorySnapshot(doc)),
    };
    doc.free();
  }
  const record = {
    accessEpoch: 1,
    containerId: fixture.projection.containerId,
    contentKeyBundle: JSON.stringify(fixture.writerProjection.contentKeyBundle),
    documentId,
    documentKekTargets: JSON.stringify(
      fixture.writerProjection.documentKekTargets,
    ),
    documentManifestBundle: JSON.stringify(
      fixture.writerProjection.documentManifest,
    ),
    id: options.name,
    lastCommitLsn: "0/1",
    snapshotEndVersion,
    text: "Persisted doc",
  };
  if (historyCheckpoint) {
    await defaultDocumentsPersistence.createDocumentWithHistoryCheckpoint(
      database.execSql,
      record,
      {
        endVersionVector: historyCheckpoint.endVersionVector,
        snapshot: historyCheckpoint.snapshot,
      },
      {},
      async () => undefined,
    );
  } else {
    await defaultDocumentsPersistence.saveDocument(database.execSql, record);
  }
  const store = openDocumentStore(
    domainScope,
    options.name,
    makeRuntime(),
    documentId,
    "",
    undefined,
    options.remoteSyncMode ? { remoteSyncMode: options.remoteSyncMode } : {},
  );
  expect(await store.ensureInitialized()).toBe(true);

  return {
    documentId: documentId ?? "",
    domainScope,
    makeRuntime,
    settle: async () => {
      await Promise.resolve();
      await settleCoordinator(domainScope);
    },
    store,
    syncCalls: () => syncCalls,
  };
}

test("scope signals settle a background store's deferred startup probe when the connect attempt fails and ignore on-demand stores", async () => {
  const startupFixture = await createRealStoreFixture({
    name: "deferred-startup",
    pendingConnectAttempt: 7,
    remoteSyncMode: "startup",
  });
  const onDemandFixture = await createRealStoreFixture({
    name: "deferred-on-demand",
    pendingConnectAttempt: 7,
    remoteSyncMode: "on-demand",
  });

  await startupFixture.settle();
  await onDemandFixture.settle();
  expect(startupFixture.syncCalls()).toBe(0);
  expect(onDemandFixture.syncCalls()).toBe(0);

  const startupSignals = attachScopeSignals({
    connectionGeneration: 0,
    domainScope: startupFixture.domainScope,
    pendingConnectAttempt: 7,
  });
  const onDemandSignals = attachScopeSignals({
    connectionGeneration: 0,
    domainScope: onDemandFixture.domainScope,
    pendingConnectAttempt: 7,
  });

  startupSignals.setConnection({ pendingConnectAttempt: undefined });
  onDemandSignals.setConnection({ pendingConnectAttempt: undefined });
  onDemandSignals.pushEvent(
    createDocumentUpdateEvent(onDemandFixture.documentId, "evt-1"),
  );

  await startupFixture.settle();
  await onDemandFixture.settle();
  expect(startupFixture.syncCalls()).toBe(1);
  expect(onDemandFixture.syncCalls()).toBe(0);
});

test("settling a deferred startup probe on reconnect does not double-fire when the view updates its runtime", async () => {
  const fixture = await createRealStoreFixture({
    connectionGeneration: 0,
    name: "deferred-reconnect-once",
    pendingConnectAttempt: 3,
    remoteSyncMode: "startup",
  });
  await fixture.settle();
  expect(fixture.syncCalls()).toBe(0);

  const signals = attachScopeSignals({
    connectionGeneration: 0,
    domainScope: fixture.domainScope,
    pendingConnectAttempt: 3,
  });
  signals.setConnection({
    connectionGeneration: 1,
    pendingConnectAttempt: undefined,
  });
  await fixture.settle();
  expect(fixture.syncCalls()).toBe(1);

  fixture.store.updateRuntime(
    fixture.makeRuntime({
      serverEventsConnectionGeneration: 1,
      serverEventsPendingConnectAttempt: undefined,
    }),
  );
  await fixture.settle();
  expect(fixture.syncCalls()).toBe(1);
});

test("ready non-deferred stores keep their mounted view's reconnect probe intact", async () => {
  const fixture = await createRealStoreFixture({
    connectionGeneration: 1,
    name: "mounted-reconnect-preserved",
    remoteSyncMode: "startup",
  });
  await fixture.settle();
  expect(fixture.syncCalls()).toBe(1);

  const signals = attachScopeSignals({
    connectionGeneration: 1,
    domainScope: fixture.domainScope,
  });
  signals.setConnection({ connectionGeneration: 2 });
  await fixture.settle();
  expect(fixture.syncCalls()).toBe(1);

  fixture.store.updateRuntime(
    fixture.makeRuntime({ serverEventsConnectionGeneration: 2 }),
  );
  await fixture.settle();
  expect(fixture.syncCalls()).toBe(2);
});

test("monotonic event count prevents a stale view runtime from replaying an event already delivered by scope signals", async () => {
  const fixture = await createRealStoreFixture({
    name: "monotonic-events",
    remoteSyncMode: "startup",
  });
  await fixture.settle();
  expect(fixture.syncCalls()).toBe(1);

  const signals = attachScopeSignals({ domainScope: fixture.domainScope });
  const event1 = createDocumentUpdateEvent(fixture.documentId, "evt-1");
  signals.pushEvent(event1);
  await fixture.settle();
  expect(fixture.syncCalls()).toBe(2);

  fixture.store.updateRuntime(fixture.makeRuntime({ events: [] }));
  fixture.store.updateRuntime(fixture.makeRuntime({ events: [event1] }));
  await fixture.settle();
  expect(fixture.syncCalls()).toBe(2);
});

test("requestRemoteSyncsOfStoresAwaitingAttachments wakes eligible missing-attachment stores and respects exclusions", async () => {
  const eligible = await createRealStoreFixture({
    missingAttachment: true,
    name: "missing-eligible",
    pendingConnectAttempt: 1,
    remoteSyncMode: "startup",
  });
  expect(
    requestRemoteSyncsOfStoresAwaitingAttachments(eligible.domainScope),
  ).toBe(1);

  eligible.store.updateRuntime(eligible.makeRuntime({}, { dbStatus: "idle" }));
  expect(
    requestRemoteSyncsOfStoresAwaitingAttachments(eligible.domainScope),
  ).toBe(0);

  const onDemand = await createRealStoreFixture({
    missingAttachment: true,
    name: "missing-on-demand",
    remoteSyncMode: "on-demand",
  });
  expect(
    requestRemoteSyncsOfStoresAwaitingAttachments(onDemand.domainScope),
  ).toBe(0);

  const localOnly = await createRealStoreFixture({
    documentId: null,
    missingAttachment: true,
    name: "missing-local-only",
    remoteSyncMode: "startup",
  });
  expect(
    requestRemoteSyncsOfStoresAwaitingAttachments(localOnly.domainScope),
  ).toBe(0);

  const superseded = await createRealStoreFixture({
    missingAttachment: true,
    name: "missing-superseded",
    pendingConnectAttempt: 1,
    remoteSyncMode: "startup",
  });
  const replacement = {
    requestRemoteSync: () => undefined,
  } as unknown as DocumentStoreFacade;
  registerDocumentStore(
    superseded.domainScope,
    "replacement-local",
    replacement,
    null,
  );
  registerDocumentStoreIdentity(
    superseded.domainScope,
    "replacement-local",
    superseded.documentId,
  );
  expect(superseded.store.getSnapshot().relinkedElsewhere).toBe(true);
  expect(
    requestRemoteSyncsOfStoresAwaitingAttachments(superseded.domainScope),
  ).toBe(0);
});
