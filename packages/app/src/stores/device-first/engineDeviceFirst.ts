import type {
  ContainerContentsStoreRuntime,
  DeviceFirstContainerContents,
  DocumentIndexes,
  DocumentIndexesSnapshot,
  EngineClient,
  ReconciliationService,
} from "@tearleads/client-sdk";
import {
  getOrCreateEngineContainerContentsStore,
  listEngineAllDocuments,
  runEngineRefreshRootLane,
} from "@tearleads/client-sdk/engine-workflows";
import { subscribeEngineSliceUpdates } from "../../providers/engine/useEngineSlice";
import { createEngineLocalProjectionView } from "./engineLocalProjectionView";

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
    readonly clearPrincipalPolicyCaches?: boolean | undefined;
    readonly confirmRootChildListing?: boolean | undefined;
    readonly crawlDocuments?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<void> {
  const confirmed = await runEngineRefreshRootLane(client, {
    ...(options?.clearPrincipalPolicyCaches !== undefined
      ? { clearPrincipalPolicyCaches: options.clearPrincipalPolicyCaches }
      : {}),
    ...(options?.confirmRootChildListing !== undefined
      ? { confirmRootChildListing: options.confirmRootChildListing }
      : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
  }).catch((error: unknown) => {
    if (options?.clearPrincipalPolicyCaches) {
      throw error;
    }
    return false;
  });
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

/**
 * What Rebuild Sync State adds to Refresh: clears derived principal policy and
 * history caches (preserving checkpoints) before listing the root lane, then
 * asks to sync every document this device lists so it also finds an update that
 * no listing reported. That leaves out organization profiles and the documents
 * that name folders, which only a listing has read. Like Refresh, it does not
 * wait for the answers.
 */
async function revalidateEngineHeldDocuments(
  client: EngineClient,
  signal?: AbortSignal | undefined,
): Promise<void> {
  const documents = await listEngineAllDocuments(client, {}, signal).catch(
    (error: unknown) => {
      if (signal?.aborted) return [];
      throw error;
    },
  );
  for (const { documentId, id: localId } of documents) {
    if (!documentId) continue;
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
        clearPrincipalPolicyCaches: true,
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
