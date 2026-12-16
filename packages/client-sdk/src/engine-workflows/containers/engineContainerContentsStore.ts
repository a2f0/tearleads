import {
  CONTAINER_TREE_ENGINE_SLICE_ID,
  type EngineWasmContainerSummary,
} from "@tearleads/core/engine-wasm";

import type {
  ContainerContentsStore,
  ContainerContentsStoreRuntime,
  ContainerNode,
} from "../../client";
import type { EngineClient } from "../../engine";
import type { ContainerContentsSnapshot } from "../../stores/container-contents/types";
import {
  createEngineContainerStoreOperations,
  type EngineContainerOpsContext,
} from "./engineContainerContentsOps";
import { mapEngineContainersToExplorerNodes } from "./engineContainerMappers";

const ENGINE_CONTAINER_STORE_CLIENT = Symbol("engineContainerStoreClient");

interface EngineBackedContainerContentsStore extends ContainerContentsStore {
  readonly [ENGINE_CONTAINER_STORE_CLIENT]: EngineClient;
}

const storesByClient = new WeakMap<
  EngineClient,
  EngineBackedContainerContentsStore
>();

function sortContainerNodes(
  nodes: ReadonlyArray<ContainerNode>,
): ReadonlyArray<ContainerNode> {
  return Array.from(nodes).sort((left, right) =>
    left.name.localeCompare(right.name, "en", { sensitivity: "base" }),
  );
}

function containerNodesEqual(
  left: ContainerNode,
  right: ContainerNode,
): boolean {
  return (
    left.id === right.id &&
    left.name === right.name &&
    left.parentId === right.parentId &&
    left.organizationId === right.organizationId &&
    left.icon === right.icon &&
    left.systemSlot === right.systemSlot &&
    left.effectiveAccessLevel === right.effectiveAccessLevel &&
    left.metadataDocumentId === right.metadataDocumentId &&
    left.metadataReady === right.metadataReady &&
    left.primaryDocumentId === right.primaryDocumentId &&
    left.rootLaneMember === right.rootLaneMember &&
    left.createdAt === right.createdAt &&
    left.updatedAt === right.updatedAt &&
    left.syncState.status === right.syncState.status &&
    left.syncState.category === right.syncState.category &&
    left.syncState.lastError === right.syncState.lastError &&
    left.syncState.refusalCode === right.syncState.refusalCode &&
    left.syncState.pendingUpdateCount === right.syncState.pendingUpdateCount &&
    left.syncState.pendingAttachmentCount ===
      right.syncState.pendingAttachmentCount &&
    left.syncState.pendingAttachmentBytes ===
      right.syncState.pendingAttachmentBytes
  );
}

function containerNodeListsEqual(
  left: ReadonlyArray<ContainerNode>,
  right: ReadonlyArray<ContainerNode>,
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i];
    const b = right[i];
    if (!a || !b || !containerNodesEqual(a, b)) return false;
  }
  return true;
}

/**
 * Checks whether `store` is already an engine-backed `ContainerContentsStore`
 * bound to `client`.
 */
export function isEngineContainerContentsStoreForClient(
  store: ContainerContentsStore,
  client: EngineClient,
): boolean {
  return Reflect.get(store, ENGINE_CONTAINER_STORE_CLIENT) === client;
}

interface EngineContainerStoreState {
  apiBaseUrl: string | undefined;
  readonly listeners: Set<() => void>;
  runtime: ContainerContentsStoreRuntime;
  snapshot: ContainerContentsSnapshot;
  summariesById: Map<string, EngineWasmContainerSummary>;
  unsubscribeSlice: (() => void) | null;
}

function createContainerStoreLifecycle(
  client: EngineClient,
  state: EngineContainerStoreState,
) {
  const emit = () => {
    for (const listener of Array.from(state.listeners)) listener();
  };

  const applySummaries = (
    containers: ReadonlyArray<EngineWasmContainerSummary>,
  ) => {
    state.summariesById = new Map(
      containers.map((summary) => [summary.id, summary]),
    );
    const nextNodes = sortContainerNodes(
      mapEngineContainersToExplorerNodes(containers),
    );
    if (
      state.snapshot.ready &&
      containerNodeListsEqual(state.snapshot.nodes, nextNodes)
    ) {
      return;
    }
    state.snapshot = {
      nodes: nextNodes,
      ready: true,
    };
    emit();
  };

  const applyUpsertedNode = (node: ContainerNode) => {
    const nextNodes = state.snapshot.nodes.some((item) => item.id === node.id)
      ? state.snapshot.nodes.map((item) => (item.id === node.id ? node : item))
      : [...state.snapshot.nodes, node];
    state.snapshot = { nodes: sortContainerNodes(nextNodes), ready: true };
    emit();
  };

  const refreshLocalContainers = async (): Promise<void> => {
    try {
      const response = await client.dispatch({ method: "listContainers" });
      if (response.kind === "containers") applySummaries(response.containers);
    } catch {
      // Ignore refresh failures on closed/unready transports.
    }
  };

  const ensureSliceSubscription = () => {
    if (state.unsubscribeSlice) return;
    state.unsubscribeSlice = client.subscribe(
      CONTAINER_TREE_ENGINE_SLICE_ID,
      () => {
        const view = client.getSnapshot(CONTAINER_TREE_ENGINE_SLICE_ID);
        if (view.status === "ready") applySummaries(view.state.containers);
      },
    );
    void refreshLocalContainers();
  };

  const releaseSliceSubscriptionIfUnused = () => {
    if (state.listeners.size === 0 && state.unsubscribeSlice) {
      state.unsubscribeSlice();
      state.unsubscribeSlice = null;
    }
  };

  const findFreshNodeOrFallback = async (
    containerId: string,
    fallback: ContainerNode,
  ): Promise<ContainerNode> => {
    await refreshLocalContainers();
    const found = state.snapshot.nodes.find((node) => node.id === containerId);
    if (found) return found;
    applyUpsertedNode(fallback);
    return fallback;
  };

  return {
    ensureSliceSubscription,
    findFreshNodeOrFallback,
    refreshLocalContainers,
    releaseSliceSubscriptionIfUnused,
  };
}

const apiBaseUrlSettersByClient = new WeakMap<
  EngineClient,
  (nextApiBaseUrl: string | undefined) => void
>();

export function updateEngineContainerStoreApiBaseUrl(
  client: EngineClient,
  apiBaseUrl: string | undefined,
): void {
  apiBaseUrlSettersByClient.get(client)?.(apiBaseUrl);
}

/**
 * Creates (or retrieves the scoped singleton) `ContainerContentsStore` backed
 * directly by the Rust `EngineClient` for all container queries, live slice
 * subscriptions, and mutations. Performs no side-effecting runtime mutations
 * on lookup; callers sync runtime in an effect.
 */
export function getOrCreateEngineContainerContentsStore(
  client: EngineClient,
  initialRuntime: ContainerContentsStoreRuntime,
  initialApiBaseUrl?: string | undefined,
): ContainerContentsStore {
  const existing = storesByClient.get(client);
  if (existing) {
    return existing;
  }

  const state: EngineContainerStoreState = {
    apiBaseUrl: initialApiBaseUrl,
    listeners: new Set(),
    runtime: initialRuntime,
    snapshot: { nodes: [], ready: false },
    summariesById: new Map(),
    unsubscribeSlice: null,
  };
  apiBaseUrlSettersByClient.set(client, (nextApiBaseUrl) => {
    state.apiBaseUrl = nextApiBaseUrl;
  });
  const lifecycle = createContainerStoreLifecycle(client, state);
  const opsCtx: EngineContainerOpsContext = {
    client,
    findFreshNodeOrFallback: lifecycle.findFreshNodeOrFallback,
    getApiBaseUrl: () => state.apiBaseUrl,
    getNodes: () => state.snapshot.nodes,
    getReady: () => state.snapshot.ready,
    getRuntime: () => state.runtime,
    getSummary: (id) => state.summariesById.get(id),
    listSummaries: () => Array.from(state.summariesById.values()),
    logError: (message, error) =>
      state.runtime.util?.logError?.(message, error),
    refreshLocalContainers: lifecycle.refreshLocalContainers,
  };

  const store: EngineBackedContainerContentsStore = {
    [ENGINE_CONTAINER_STORE_CLIENT]: client,
    ...createEngineContainerStoreOperations(opsCtx),
    getCachedContainerWriterProjection: () => null,
    getSnapshot: () => state.snapshot,
    prepareGroupRewrap: async () => null,
    refreshLocalContainers: lifecycle.refreshLocalContainers,
    subscribe(listener) {
      state.listeners.add(listener);
      lifecycle.ensureSliceSubscription();
      return () => {
        state.listeners.delete(listener);
        lifecycle.releaseSliceSubscriptionIfUnused();
      };
    },
    updateRuntime(nextRuntime) {
      const wasReady = state.runtime.infra?.dbStatus === "ready";
      state.runtime = nextRuntime;
      if (
        nextRuntime.infra?.dbStatus === "ready" &&
        (!wasReady || !state.snapshot.ready) &&
        state.listeners.size > 0
      ) {
        void lifecycle.refreshLocalContainers();
      }
    },
  };

  storesByClient.set(client, store);
  return store;
}
