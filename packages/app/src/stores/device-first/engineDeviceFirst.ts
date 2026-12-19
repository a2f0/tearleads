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
import {
  getOrCreateEngineContainerContentsStore,
  listEngineAllDocuments,
  runEngineRefreshRootLane,
} from "@tearleads/client-sdk/engine-workflows";
import { subscribeEngineSliceUpdates } from "../../providers/engine/useEngineSlice";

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
  let unsubscribeExplorerSlice: (() => void) | null = null;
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
    unsubscribeExplorerSlice = client.subscribe("explorer", () => {
      void refreshDocuments();
    });
    void refreshDocuments();
  };

  const releaseIfUnused = () => {
    if (listeners.size === 0) {
      unsubscribeStore?.();
      unsubscribeStore = null;
      unsubscribeExplorerSlice?.();
      unsubscribeExplorerSlice = null;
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

type EngineContainerStore = ReturnType<
  typeof getOrCreateEngineContainerContentsStore
>;

async function triggerEngineContainerSyncNow(
  client: EngineClient,
  containerStore: EngineContainerStore,
  options?: {
    readonly containerId?: string;
    readonly parentId?: string;
  },
): Promise<void> {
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
}

function hasUnhydratedContainerMetadata(
  containerStore: EngineContainerStore,
): boolean {
  return containerStore
    .getSnapshot()
    .nodes.some(
      (node) =>
        Boolean(node.metadataDocumentId) &&
        node.systemSlot !== "sys_v1_organization_metadata" &&
        node.metadataReady === false,
    );
}

async function waitForUnhydratedContainerMetadata(
  client: EngineClient,
  containerStore: EngineContainerStore,
  signal?: AbortSignal | undefined,
): Promise<void> {
  if (!hasUnhydratedContainerMetadata(containerStore) || signal?.aborted) {
    return;
  }
  await new Promise<void>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let unsubExplorer: (() => void) | null = null;
    let unsubSync: (() => void) | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      unsubExplorer?.();
      unsubSync?.();
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const check = () => {
      void containerStore.refreshLocalContainers().then(() => {
        if (!hasUnhydratedContainerMetadata(containerStore)) finish();
      });
    };
    unsubExplorer = subscribeEngineSliceUpdates(client, "explorer", check);
    unsubSync = client.onSyncStatus((status) => {
      if (status.pendingHttpRequestId === null) check();
    });
    signal?.addEventListener("abort", finish, { once: true });
    timer = setTimeout(finish, 2_500);
    check();
  });
}

async function crawlEngineSyncedContainerDocuments(
  client: EngineClient,
  containerStore: EngineContainerStore,
): Promise<void> {
  for (const node of containerStore.getSnapshot().nodes) {
    if (
      !node.metadataDocumentId ||
      node.systemSlot === "sys_v1_organization_metadata"
    ) {
      continue;
    }
    await client
      .dispatch({ containerId: node.id, method: "syncNow" })
      .catch(() => undefined);
  }
}

async function runAwaitedEngineRefresh(
  client: EngineClient,
  containerStore: EngineContainerStore,
  options?: {
    readonly confirmRootChildListing?: boolean | undefined;
    readonly crawlDocuments?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<void> {
  const confirmed = await runEngineRefreshRootLane(client, {
    ...(options?.confirmRootChildListing !== undefined
      ? { confirmRootChildListing: options.confirmRootChildListing }
      : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
  }).catch(() => false);
  if (!confirmed && !options?.signal?.aborted) {
    await triggerEngineContainerSyncNow(client, containerStore);
  } else {
    await containerStore.refreshLocalContainers();
  }
  if (!options?.signal?.aborted) {
    await waitForUnhydratedContainerMetadata(
      client,
      containerStore,
      options?.signal,
    );
  }
  if (options?.crawlDocuments && !options.signal?.aborted) {
    await crawlEngineSyncedContainerDocuments(client, containerStore);
  }
}

/** The engine answers at most 2,000 documents at once, and 200 unasked. */
const HELD_DOCUMENT_PAGE_SIZE = 1_000;

/**
 * What Rebuild Sync State adds to Refresh: asks to sync every document this
 * device lists, so it also finds an update that no listing reported. That
 * leaves out organization profiles and the documents that name folders, which
 * only a listing has read. Like Refresh, it does not wait for the answers.
 *
 * The pages are newest first, so a document that changes between two of them
 * can be missed: it was just synced or edited. Oldest first would instead hide
 * an unchanged one.
 */
async function revalidateEngineHeldDocuments(
  client: EngineClient,
  signal?: AbortSignal | undefined,
): Promise<void> {
  const remoteIdByLocalId = new Map<string, string>();
  for (let offset = 0; !signal?.aborted; offset += HELD_DOCUMENT_PAGE_SIZE) {
    const page = await listEngineAllDocuments(client, {
      limit: HELD_DOCUMENT_PAGE_SIZE,
      offset,
    });
    for (const { documentId, id } of page) {
      if (documentId) remoteIdByLocalId.set(id, documentId);
    }
    if (page.length < HELD_DOCUMENT_PAGE_SIZE) break;
  }
  for (const [localId, documentId] of remoteIdByLocalId) {
    if (signal?.aborted) return;
    await client
      .dispatch({ documentId, localId, method: "syncRequestDocumentSync" })
      .catch(() => undefined);
  }
}

function createEngineReconciliationService(
  client: EngineClient,
  containerStore: EngineContainerStore,
): ReconciliationService {
  return {
    catchUpNow: (options) =>
      runAwaitedEngineRefresh(client, containerStore, {
        confirmRootChildListing: true,
        crawlDocuments: true,
        signal: options?.signal,
      }),
    enqueueContainer(containerId) {
      void triggerEngineContainerSyncNow(client, containerStore, {
        containerId,
      });
    },
    enqueueIdleBackfill() {},
    reconcileAcknowledgedConnection: () =>
      runAwaitedEngineRefresh(client, containerStore, {
        confirmRootChildListing: false,
      }),
    reconcileNow: async (options) => {
      await runAwaitedEngineRefresh(client, containerStore, {
        confirmRootChildListing: true,
        crawlDocuments: true,
        signal: options?.signal,
      });
      await revalidateEngineHeldDocuments(client, options?.signal);
    },
    reconcileRootContainersNow: (options) =>
      runAwaitedEngineRefresh(client, containerStore, {
        confirmRootChildListing: false,
        signal: options?.signal,
      }),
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
  apiBaseUrl?: string | undefined,
): DeviceFirstContainerContents {
  const existing = deviceFirstByClient.get(client);
  if (existing) {
    return existing;
  }
  const containerStore = getOrCreateEngineContainerContentsStore(
    client,
    runtime,
    apiBaseUrl,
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
