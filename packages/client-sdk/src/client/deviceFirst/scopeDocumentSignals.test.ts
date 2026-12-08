import { afterEach, expect, test } from "bun:test";
import { createMockApiClient } from "@tearleads/test-utils";
import {
  createInternalRuntimeFixture,
  createWorkflowInputFixture,
} from "../../../test/helpers/workflows/internalRuntimeFixtures";
import {
  createDomainScope,
  type DomainScope,
} from "../../data/shared/domainScope";
import {
  getOrCreateDocumentListingCoverage,
  requestRemoteSyncsOfStoresAwaitingAttachments,
} from "../../stores/documents";
import { registerDocumentStore } from "../../stores/documents/registry";
import { registerDocumentStoreScopeSignals } from "../../stores/documents/scopeSignals";
import type { DocumentStoreFacade } from "../../stores/documents/types";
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
  readonly logError?: (message: string | Error, cause?: unknown) => void;
  readonly pendingConnectAttempt?: number | undefined;
}) {
  const domainScope = initial.domainScope ?? createDomainScope();
  const listeners = new Set<() => void>();
  const dbStatus = initial.dbStatus ?? "ready";
  let events = [...(initial.events ?? [])];
  let connectionGeneration = initial.connectionGeneration ?? 0;
  let pendingConnectAttempt = initial.pendingConnectAttempt;
  let activeScope = domainScope;

  const baseFixture = createWorkflowInputFixture({
    apiClient: createMockApiClient({}),
    domainScope,
    execSql: (async () => ({ rows: [] })) as never,
    ...(initial.logError ? { logError: initial.logError } : {}),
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
    setScope(next: DomainScope) {
      activeScope = next;
      notify();
    },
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

test("forwards connection changes and isolates a throwing store hook from sibling stores", () => {
  const loggedErrors: string[] = [];
  const harness = createRuntimeHarness({
    connectionGeneration: 0,
    logError: (message) => {
      loggedErrors.push(String(message));
    },
    pendingConnectAttempt: 1,
  });

  const throwingStore = {
    requestRemoteSync: () => undefined,
  } as unknown as DocumentStoreFacade;
  registerDocumentStoreScopeSignals(throwingStore, {
    awaitsAttachmentCopy: () => {
      throw new Error("boom-attach");
    },
    deliverRemoteEvents: () => {
      throw new Error("boom-events");
    },
    syncConnection: () => {
      throw new Error("boom-connection");
    },
  });
  registerDocumentStore(
    harness.domainScope,
    "local-throwing",
    throwingStore,
    "doc-t",
  );

  const healthy = registerSpyStore(
    harness.domainScope,
    "local-healthy",
    "doc-h",
    true,
  );

  harness.setConnection({
    connectionGeneration: 1,
    pendingConnectAttempt: undefined,
  });
  expect(healthy.connectionTransitions).toEqual([
    { connectionGeneration: 1, pendingConnectAttempt: undefined },
  ]);

  harness.pushEvent({
    containerIds: ["container-1"],
    id: "evt-container",
    type: "container_path_changed",
  });
  expect(healthy.deliveredBatches).toHaveLength(1);

  expect(
    requestRemoteSyncsOfStoresAwaitingAttachments(harness.domainScope, {
      onError: (message) => loggedErrors.push(message),
    }),
  ).toBe(1);
  expect(healthy.remoteSyncs()).toBe(1);
  expect(loggedErrors).toHaveLength(3);
});
