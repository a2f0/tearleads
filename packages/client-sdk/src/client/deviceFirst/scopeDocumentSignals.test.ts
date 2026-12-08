import { afterEach, expect, test } from "bun:test";
import { emptyVersionVector } from "@tearleads/loro";
import { createMockApiClient, createTestExecSql } from "@tearleads/test-utils";
import {
  createInternalRuntimeFixture,
  createWorkflowInputFixture,
} from "../../../test/helpers/workflows/internalRuntimeFixtures";
import {
  createProbeRuntime,
  settleCoordinator,
} from "../../../test/helpers/workflows/remoteSyncWait";
import {
  createDomainScope,
  type DomainScope,
} from "../../data/shared/domainScope";
import { disposeDomainSyncCoordinator } from "../../data/sync/syncCoordinator";
import {
  getOrCreateDocumentListingCoverage,
  openDocumentStore,
  requestRemoteSyncsOfStoresAwaitingAttachments,
} from "../../stores/documents";
import { createRemoteHistoryFixture } from "../../stores/documents/documentStore/documentStore.testFixtures";
import { registerDocumentStore } from "../../stores/documents/registry";
import { registerDocumentStoreScopeSignals } from "../../stores/documents/scopeSignals";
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

function createDocumentUpdateEvent(
  documentId: string,
  id: string,
  updateIds?: readonly string[],
) {
  return {
    containerIds: ["container-1"],
    documentId,
    id,
    type: "document_update_created",
    ...(updateIds ? { updateIds } : {}),
  };
}

function createRuntimeHarness(initial: {
  readonly dbStatus?: "ready" | "idle";
  readonly domainScope?: DomainScope;
  readonly events?: unknown[];
  readonly connectionGeneration?: number;
  readonly pendingConnectAttempt?: number | undefined;
}) {
  const domainScope = initial.domainScope ?? createDomainScope();
  const listeners = new Set<() => void>();
  let dbStatus = initial.dbStatus ?? "ready";
  let events = [...(initial.events ?? [])];
  let connectionGeneration = initial.connectionGeneration ?? 0;
  let pendingConnectAttempt = initial.pendingConnectAttempt;
  let activeScope = domainScope;

  const baseFixture = createWorkflowInputFixture({
    apiClient: createMockApiClient({}),
    domainScope,
    execSql: (async () => ({ rows: [] })) as never,
  });
  const runtimeService = createInternalRuntimeFixture(() => ({
    ...baseFixture,
    infra: { ...baseFixture.infra, dbStatus },
    state: {
      ...baseFixture.state,
      domainScope: activeScope,
      events,
      serverEventsConnectionGeneration: connectionGeneration,
      serverEventsPendingConnectAttempt: pendingConnectAttempt,
    },
  }));
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const stop = startScopeDocumentSignals({
    domainScope,
    runtimeService,
    subscribeToRuntime: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  closers.push(stop);

  return {
    domainScope,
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
    setDbStatus(next: "ready" | "idle") {
      dbStatus = next;
      notify();
    },
    setScope(next: DomainScope) {
      activeScope = next;
      notify();
    },
    stop,
  };
}

function registerSpyStore(
  domainScope: DomainScope,
  localId: string,
  documentId: string,
  awaitsAttachmentCopy = false,
) {
  const deliveredBatches: Array<ReadonlyArray<unknown>> = [];
  const connectionTransitions: Array<{
    readonly connectionGeneration: number;
    readonly pendingConnectAttempt: number | undefined;
  }> = [];
  let remoteSyncs = 0;
  const store = {
    requestRemoteSync: () => {
      remoteSyncs += 1;
    },
  } as unknown as DocumentStoreFacade;
  registerDocumentStoreScopeSignals(store, {
    awaitsAttachmentCopy: () => awaitsAttachmentCopy,
    deliverRemoteEvents: (events) => {
      deliveredBatches.push(events);
    },
    syncConnection: (connection) => {
      connectionTransitions.push(connection);
    },
  });
  registerDocumentStore(domainScope, localId, store, documentId);
  return {
    connectionTransitions,
    deliveredBatches,
    remoteSyncs: () => remoteSyncs,
  };
}

test("records hints in listing coverage even without an open store or ready database", () => {
  const harness = createRuntimeHarness({ dbStatus: "idle" });
  const coverage = getOrCreateDocumentListingCoverage(harness.domainScope);
  closers.push(coverage.install({ listsContainer: () => true }));
  const spy = registerSpyStore(harness.domainScope, "local-1", "doc-1");

  harness.pushEvent(createDocumentUpdateEvent("doc-1", "evt-1"));
  harness.pushEvent(createDocumentUpdateEvent("doc-unopened", "evt-2"));

  expect(spy.deliveredBatches).toEqual([]);
  expect(coverage.takeHint("doc-1")).toBe(true);
  expect(coverage.takeHint("doc-unopened")).toBe(true);
});

test("delivers document updates only to the matching store and container hints to all stores", () => {
  const harness = createRuntimeHarness({});
  const target = registerSpyStore(harness.domainScope, "local-a", "doc-a");
  const unrelated = registerSpyStore(harness.domainScope, "local-b", "doc-b");

  harness.pushEvent(createDocumentUpdateEvent("doc-a", "evt-1"));
  expect(target.deliveredBatches).toHaveLength(1);
  expect(unrelated.deliveredBatches).toHaveLength(0);

  harness.pushEvent({
    containerIds: ["container-1"],
    id: "evt-2",
    type: "container_path_changed",
  });
  expect(target.deliveredBatches).toHaveLength(2);
  expect(unrelated.deliveredBatches).toHaveLength(1);

  harness.setScope(createDomainScope());
  harness.pushEvent(createDocumentUpdateEvent("doc-a", "evt-3"));
  expect(target.deliveredBatches).toHaveLength(2);
});

test("forwards connection changes and wakes only stores awaiting attachment bytes", () => {
  const harness = createRuntimeHarness({
    connectionGeneration: 0,
    pendingConnectAttempt: 1,
  });
  const missingAttachment = registerSpyStore(
    harness.domainScope,
    "local-missing",
    "doc-missing",
    true,
  );
  const complete = registerSpyStore(
    harness.domainScope,
    "local-complete",
    "doc-complete",
    false,
  );

  harness.setConnection({
    connectionGeneration: 1,
    pendingConnectAttempt: undefined,
  });
  expect(missingAttachment.connectionTransitions).toEqual([
    { connectionGeneration: 1, pendingConnectAttempt: undefined },
  ]);
  expect(complete.connectionTransitions).toEqual([
    { connectionGeneration: 1, pendingConnectAttempt: undefined },
  ]);

  expect(
    requestRemoteSyncsOfStoresAwaitingAttachments(harness.domainScope),
  ).toBe(1);
  expect(missingAttachment.remoteSyncs()).toBe(1);
  expect(complete.remoteSyncs()).toBe(0);
});

async function createRealStoreFixture(options: {
  readonly connectionGeneration?: number;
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
  ): DocumentsRuntime => ({
    ...baseRuntime,
    state: {
      ...baseRuntime.state,
      serverEventsConnectionGeneration: options.connectionGeneration ?? 0,
      serverEventsPendingConnectAttempt: options.pendingConnectAttempt,
      ...overrides,
    },
  });

  const documentId = fixture.writerProjection.documentId;
  await defaultDocumentsPersistence.saveDocument(database.execSql, {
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
    snapshotEndVersion: emptyVersionVector(),
    text: "Persisted doc",
  });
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
    documentId,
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

  const startupSignals = createRuntimeHarness({
    connectionGeneration: 0,
    domainScope: startupFixture.domainScope,
    pendingConnectAttempt: 7,
  });
  const onDemandSignals = createRuntimeHarness({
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

  const signals = createRuntimeHarness({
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

  // A mounted view later pushing the same acknowledged generation must not
  // trigger a second reconnect probe.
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

  const signals = createRuntimeHarness({
    connectionGeneration: 1,
    domainScope: fixture.domainScope,
  });
  // Scope signals observes the reconnect first, but does not consume the
  // generation for a ready, non-deferred store (uncovered because no listing
  // authority is installed).
  signals.setConnection({ connectionGeneration: 2 });
  await fixture.settle();
  expect(fixture.syncCalls()).toBe(1);

  // The mounted view's runtime update still observes generation 2 and probes.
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

  const signals = createRuntimeHarness({ domainScope: fixture.domainScope });
  const event1 = createDocumentUpdateEvent(fixture.documentId, "evt-1");
  signals.pushEvent(event1);
  await fixture.settle();
  expect(fixture.syncCalls()).toBe(2);

  // A stale view render passes an older runtime (0 events), then catches up
  // to the same 1-event array. Neither call may replay evt-1.
  fixture.store.updateRuntime(fixture.makeRuntime({ events: [] }));
  fixture.store.updateRuntime(fixture.makeRuntime({ events: [event1] }));
  await fixture.settle();
  expect(fixture.syncCalls()).toBe(2);
});
