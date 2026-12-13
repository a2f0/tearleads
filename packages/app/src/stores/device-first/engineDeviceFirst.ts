import type {
  ContainerContentsStoreRuntime,
  DeviceFirstContainerContents,
  DocumentIndexes,
  DocumentIndexesSnapshot,
  DocumentSummary,
  EngineClient,
  LocalProjectionSnapshot,
  LocalProjectionView,
  ReconciliationService,
} from "@tearleads/client-sdk";
import { listEngineAllDocuments } from "../../providers/engine/engineDocumentQueries";
import { subscribeEngineSliceUpdates } from "../../providers/engine/useEngineSlice";
import { getOrCreateEngineContainerContentsStore } from "../explorer/engineContainerContentsStore";

const deviceFirstByClient = new WeakMap<
  EngineClient,
  DeviceFirstContainerContents
>();

function createEngineDocumentIndexes(client: EngineClient): DocumentIndexes {
  let revision = 1;
  const makeSnapshot = (): DocumentIndexesSnapshot => ({
    calendar: {
      revision,
      state: { indexedCount: 0, status: "ready", totalCount: 0 },
    },
    search: {
      revision,
      state: { indexedCount: 0, status: "ready", totalCount: 0 },
    },
  });
  let snapshot = makeSnapshot();
  const listeners = new Set<() => void>();
  let unsubscribeExplorer: (() => void) | null = null;
  let unsubscribeCalendar: (() => void) | null = null;
  let retainCount = 0;

  const bump = () => {
    revision += 1;
    snapshot = makeSnapshot();
    for (const listener of Array.from(listeners)) {
      listener();
    }
  };

  const syncSubscriptions = () => {
    const needed = retainCount > 0 || listeners.size > 0;
    if (needed && !unsubscribeExplorer) {
      unsubscribeExplorer = subscribeEngineSliceUpdates(
        client,
        "explorer",
        bump,
      );
      unsubscribeCalendar = subscribeEngineSliceUpdates(
        client,
        "calendar",
        bump,
      );
    } else if (!needed && unsubscribeExplorer) {
      unsubscribeExplorer();
      unsubscribeExplorer = null;
      unsubscribeCalendar?.();
      unsubscribeCalendar = null;
    }
  };

  return {
    getSnapshot: () => snapshot,
    requestRefresh() {
      bump();
    },
    retain() {
      retainCount += 1;
      syncSubscriptions();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        retainCount = Math.max(0, retainCount - 1);
        syncSubscriptions();
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      syncSubscriptions();
      return () => {
        listeners.delete(listener);
        syncSubscriptions();
      };
    },
  };
}

function partitionDocumentSummaries(
  allDocuments: ReadonlyArray<DocumentSummary>,
): {
  readonly byContainer: Map<string, DocumentSummary[]>;
  readonly linksByDocId: Map<string, string[]>;
} {
  const byContainer = new Map<string, DocumentSummary[]>();
  const linksByDocId = new Map<string, string[]>();
  for (const summary of allDocuments) {
    const bucket = summary.containerId ?? "";
    const list = byContainer.get(bucket);
    if (list) list.push(summary);
    else byContainer.set(bucket, [summary]);
    if (!summary.documentId || !summary.containerId) continue;
    const existing = linksByDocId.get(summary.documentId);
    if (!existing) linksByDocId.set(summary.documentId, [summary.containerId]);
    else if (!existing.includes(summary.containerId)) {
      existing.push(summary.containerId);
    }
  }
  return { byContainer, linksByDocId };
}

function createEngineLocalProjectionView(
  client: EngineClient,
  containerStore: ReturnType<typeof getOrCreateEngineContainerContentsStore>,
): LocalProjectionView {
  let snapshot: LocalProjectionSnapshot = {
    containers: containerStore.getSnapshot().nodes,
    documentSummariesByContainerId: new Map(),
    linkedContainerIdsByDocumentId: new Map(),
    ready: containerStore.getSnapshot().ready,
  };
  const listeners = new Set<() => void>();
  let unsubscribeStore: (() => void) | null = null;
  let loadGeneration = 0;

  const emit = () => {
    for (const listener of Array.from(listeners)) listener();
  };

  const refreshDocuments = async () => {
    const generation = ++loadGeneration;
    try {
      const allDocuments = await listEngineAllDocuments(client);
      if (generation !== loadGeneration) return;
      const { byContainer, linksByDocId } =
        partitionDocumentSummaries(allDocuments);
      const storeSnap = containerStore.getSnapshot();
      snapshot = {
        containers: storeSnap.nodes,
        documentSummariesByContainerId: byContainer,
        linkedContainerIdsByDocumentId: linksByDocId,
        ready: storeSnap.ready,
      };
      emit();
    } catch {
      // Ignore refresh failures on closed/stub transports.
    }
  };

  const ensureSubscriptions = () => {
    if (unsubscribeStore) return;
    unsubscribeStore = containerStore.subscribe(() => {
      const storeSnap = containerStore.getSnapshot();
      snapshot = {
        ...snapshot,
        containers: storeSnap.nodes,
        ready: storeSnap.ready,
      };
      emit();
      void refreshDocuments();
    });
    void refreshDocuments();
  };

  const releaseIfUnused = () => {
    if (listeners.size === 0 && unsubscribeStore) {
      unsubscribeStore();
      unsubscribeStore = null;
    }
  };

  return {
    getSnapshot: () => snapshot,
    setActiveContainer() {},
    subscribe(listener) {
      listeners.add(listener);
      ensureSubscriptions();
      return () => {
        listeners.delete(listener);
        releaseIfUnused();
      };
    },
    updateRuntime(nextRuntime) {
      containerStore.updateRuntime(nextRuntime);
    },
  };
}

function createEngineReconciliationService(
  client: EngineClient,
  containerStore: ReturnType<typeof getOrCreateEngineContainerContentsStore>,
): ReconciliationService {
  const triggerSyncNow = async (options?: {
    readonly containerId?: string;
    readonly parentId?: string;
  }) => {
    try {
      await client.dispatch({
        ...(options?.containerId ? { containerId: options.containerId } : {}),
        method: "syncNow",
        ...(options?.parentId ? { parentId: options.parentId } : {}),
      });
    } catch {
      // Sync engine may be uninitialized in local-only mode.
    }
    await containerStore.refreshLocalContainers();
  };

  return {
    catchUpNow: async () => {
      await triggerSyncNow();
    },
    enqueueContainer(containerId) {
      void triggerSyncNow({ containerId });
    },
    enqueueIdleBackfill() {},
    reconcileAcknowledgedConnection: async () => {
      await triggerSyncNow();
    },
    reconcileNow: async () => {
      await triggerSyncNow();
    },
    reconcileRootContainersNow: async () => {
      await containerStore.refreshRootLane();
    },
    resetDiscovered() {},
    resumeOwedDiscovery() {},
    setActiveContainer() {},
    start() {},
    stop() {},
  };
}

/**
 * Returns the scoped Rust-engine-backed `DeviceFirstContainerContents` bundle
 * for `client` (sharing its `ContainerContentsStore` singleton). Performs no
 * side-effecting runtime mutations on lookup; callers sync runtime in an effect.
 */
export function getOrCreateEngineDeviceFirst(
  client: EngineClient,
  runtime: ContainerContentsStoreRuntime,
): DeviceFirstContainerContents {
  const existing = deviceFirstByClient.get(client);
  if (existing) {
    return existing;
  }
  const containerStore = getOrCreateEngineContainerContentsStore(
    client,
    runtime,
  );
  const bundle: DeviceFirstContainerContents = {
    containerStore,
    documentIndexes: createEngineDocumentIndexes(client),
    reconciler: createEngineReconciliationService(client, containerStore),
    view: createEngineLocalProjectionView(client, containerStore),
  };
  deviceFirstByClient.set(client, bundle);
  return bundle;
}
