import type { ContainerContentsPersistence } from "../../workflows/container-contents/containerPersistence";
import {
  createContainerContentsProjectionUserKeyResolver,
  didContainerContentsProjectionKeyRuntimeChange,
} from "../../workflows/container-contents/projectionKeys";
import {
  didRegainSyncPrerequisites,
  getOrCreateCreateIntentHoldListings,
} from "../../workflows/container-contents/syncLane";
import { ContainerStateMap } from "./containerState/containerStateMap";
import { observeContainerBackgroundHydration } from "./hydration/backgroundHydration";
import { ConnectAttemptGate } from "./hydration/connectAttemptGate";
import { ReconnectRefresh } from "./hydration/reconnectRefresh";
import { trackContainerHydration } from "./hydration/trackContainerHydration";
import { getOrCreateTreeCatchUp } from "./hydration/treeCatchUp";
import { didContainerWriteRuntimeChange } from "./remoteWrites/writeGeneration";
import type {
  ContainerContentsStoreRuntime,
  ContainerContentsStoreSyncAgent,
  ContainerContentsStoreSyncState,
} from "./syncAgent/syncAgentTypes";
import type {
  ContainerContentsSnapshot,
  ContainerContentsStoreState,
  ContainerNode,
} from "./types";
import { getSnapshotNodes } from "./utils";

function areSyncStatesEqual(
  left: ContainerNode["syncState"],
  right: ContainerNode["syncState"],
): boolean {
  return (
    left.lastError === right.lastError &&
    left.pendingAttachmentBytes === right.pendingAttachmentBytes &&
    left.pendingAttachmentCount === right.pendingAttachmentCount &&
    left.pendingUpdateCount === right.pendingUpdateCount &&
    left.status === right.status
  );
}

function areSnapshotNodesEqual(
  left: ReadonlyArray<ContainerNode>,
  right: ReadonlyArray<ContainerNode>,
): boolean {
  if (left.length !== right.length) {
    return false;
  }

  return left.every((leftNode, index) => {
    const rightNode = right[index];
    return (
      rightNode !== undefined &&
      leftNode.createdAt === rightNode.createdAt &&
      leftNode.effectiveAccessLevel === rightNode.effectiveAccessLevel &&
      leftNode.id === rightNode.id &&
      leftNode.icon === rightNode.icon &&
      leftNode.kind === rightNode.kind &&
      leftNode.metadataDocumentId === rightNode.metadataDocumentId &&
      leftNode.metadataReady === rightNode.metadataReady &&
      leftNode.name === rightNode.name &&
      leftNode.organizationId === rightNode.organizationId &&
      leftNode.parentId === rightNode.parentId &&
      leftNode.primaryDocumentId === rightNode.primaryDocumentId &&
      Boolean(leftNode.rootLaneMember) === Boolean(rightNode.rootLaneMember) &&
      areSyncStatesEqual(leftNode.syncState, rightNode.syncState) &&
      leftNode.systemSlot === rightNode.systemSlot &&
      leftNode.updatedAt === rightNode.updatedAt
    );
  });
}

function didStructuralRuntimeChange(
  previousRuntime: ContainerContentsStoreRuntime,
  nextRuntime: ContainerContentsStoreRuntime,
): boolean {
  // Structural sync also depends on connectivity and event delivery. Local
  // writes use only the identity and storage checks shared below.
  return (
    didContainerWriteRuntimeChange(previousRuntime, nextRuntime) ||
    previousRuntime.state.online !== nextRuntime.state.online ||
    previousRuntime.state.peerScope !== nextRuntime.state.peerScope ||
    previousRuntime.state.serverEventsConnectionGeneration !==
      nextRuntime.state.serverEventsConnectionGeneration ||
    previousRuntime.util.isRemoteSyncBlocked !==
      nextRuntime.util.isRemoteSyncBlocked
  );
}

// Request correlation is scoped to the store instance. A reopened tree can
// issue an identical listing while the retired tree is waiting on the API.
let storeSequence = 0;

export function createContainerContentsStoreState(
  initialRuntime: ContainerContentsStoreRuntime,
  persistence: ContainerContentsPersistence,
  logLabel?: string | undefined,
): ContainerContentsStoreState {
  const treeCatchUp = getOrCreateTreeCatchUp(initialRuntime.state.domainScope);
  const state: ContainerContentsStoreState = {
    connectAttemptGate: new ConnectAttemptGate(
      {
        get reconnectRefresh() {
          return state.reconnectRefresh;
        },
        get runtime() {
          return state.runtime;
        },
      },
      (crawl) => observeContainerBackgroundHydration(state, crawl),
    ),
    parentLaneRequestPrefix: `s${++storeSequence}`,
    containerListingFailures: 0,
    containersById: new ContainerStateMap(),
    containerParentIdsNeedingHydration: new Set(),
    deferredStaleRootRecovery: false,
    documentStoresNeedPriming: true,
    initializeGeneration: null,
    initializePromise: null,
    initialized: false,
    localContainerRefreshPromise: null,
    localContainerRefreshGeneration: null,
    localContainerRefreshStructuralGeneration: null,
    localContainersNeedRefresh: false,
    lifecycleGeneration: 0,
    lastEventCount: 0,
    listeners: new Set(),
    locallyAcceptedMetadataUpdateIds: new Set(),
    logLabel,
    metadataDocumentIdsNeedingSync: new Set(),
    metadataListingDebtSeqById: new Map(),
    metadataSyncSignalSeqById: new Map(),
    owedMetadataReadsRestored: false,
    persistence,
    plannedMetadataDocumentIds: new Set(),
    remoteHydrationPromise: null,
    remoteHydrationGeneration: null,
    remoteHydrationStructuralGeneration: null,
    // A store opened after the socket's interest was acknowledged missed that
    // acknowledgement's re-list, which is how hints lost earlier are recovered.
    reconnectRefresh: new ReconnectRefresh(
      (initialRuntime.state.serverEventsConnectionGeneration ?? 0) > 0,
      {
        crawlOwed: () => treeCatchUp.crawlOwed(),
        // Whoever lists document lanes asks whether this crawl vouches for
        // the lanes whose rows it was not served. A crawl that yielded to it
        // learns whether it is covered or must list after all.
        crawlSettled: (complete) => {
          treeCatchUp.crawlSettled(complete);
          state.connectAttemptGate.observe();
        },
      },
    ),
    resolveProjectionUserKey:
      createContainerContentsProjectionUserKeyResolver(initialRuntime),
    rootLaneHydrated: false,
    runtime: initialRuntime,
    snapshot: {
      nodes: [],
      ready: false,
    },
    syncLane: null,
    structuralGeneration: 0,
    writeGeneration: 0,
    writeChain: Promise.resolve<ContainerNode | null>(null),
  };
  state.trackHydration = trackContainerHydration(state);
  return state;
}

function emitContainerContentsStore(state: ContainerContentsStoreState) {
  for (const listener of state.listeners) {
    listener();
  }
}

function setContainerContentsSnapshot(
  state: ContainerContentsStoreState,
  next: ContainerContentsSnapshot,
) {
  if (
    next.hydrating === state.snapshot.hydrating &&
    next.ready === state.snapshot.ready &&
    areSnapshotNodesEqual(next.nodes, state.snapshot.nodes)
  ) {
    return;
  }

  state.snapshot = next;
  emitContainerContentsStore(state);
}

export function updateContainerContentsSnapshot(
  state: ContainerContentsStoreState,
) {
  setContainerContentsSnapshot(state, {
    ...state.snapshot,
    nodes: getSnapshotNodes(state.containersById),
    ready: true,
  });
}

function resetContainerContentsStore(
  state: ContainerContentsStoreState,
  previousDomainScope?: ContainerContentsStoreRuntime["state"]["domainScope"],
) {
  state.lifecycleGeneration += 1;
  state.connectAttemptGate.reset();
  if (
    previousDomainScope &&
    previousDomainScope !== state.runtime.state.domainScope
  ) {
    getOrCreateCreateIntentHoldListings(previousDomainScope).reset();
  }
  getOrCreateCreateIntentHoldListings(state.runtime.state.domainScope).reset();
  state.containersById = new ContainerStateMap();
  state.containerParentIdsNeedingHydration = new Set();
  state.deferredStaleRootRecovery = false;
  state.documentStoresNeedPriming = true;
  state.initialized = false;
  state.localContainersNeedRefresh = false;
  // Runtime events are snapshots, not a destructive queue. A replacement
  // executor or persistence adapter has not observed any of them, even when
  // their effects were already applied to the previous database. Replay the
  // snapshot after replacement initialization rebuilds metadata identities.
  state.lastEventCount = 0;
  // Accepted-echo suppression state must not survive a reset: after a
  // database loss the tree rehydrates from remote, and a retained id would
  // suppress the next matching remote update signal. Mirrors
  // clearDocumentStoreState in the document store lane.
  state.locallyAcceptedMetadataUpdateIds = new Set();
  state.metadataDocumentIdsNeedingSync = new Set();
  state.metadataListingDebtSeqById = new Map();
  state.metadataSyncSignalSeqById = new Map();
  state.owedMetadataReadsRestored = false;
  state.plannedMetadataDocumentIds = new Set();
  state.rootLaneHydrated = false;
  state.writeChain = Promise.resolve<ContainerNode | null>(null);
  setContainerContentsSnapshot(state, {
    nodes: [],
    ready: false,
  });
}

export function subscribeToContainerContentsStore(
  state: ContainerContentsStoreState,
  listener: () => void,
) {
  state.listeners.add(listener);
  return () => state.listeners.delete(listener);
}

function hasContainerContentsLoadState(
  state: ContainerContentsStoreState,
): boolean {
  return Boolean(
    state.snapshot.ready || state.initialized || state.initializePromise,
  );
}

export function updateContainerContentsStoreRuntime(
  state: ContainerContentsStoreState,
  nextRuntime: ContainerContentsStoreRuntime,
  syncAgent: ContainerContentsStoreSyncAgent,
) {
  const previousRuntime = state.runtime;
  const runtimeReplaced = didStructuralRuntimeChange(
    previousRuntime,
    nextRuntime,
  );
  if (didContainerWriteRuntimeChange(previousRuntime, nextRuntime)) {
    state.writeGeneration += 1;
  }
  const executorReplaced =
    previousRuntime.infra.execSql !== nextRuntime.infra.execSql;
  const serverEventsConnectionChanged =
    previousRuntime.state.serverEventsConnectionGeneration !==
    nextRuntime.state.serverEventsConnectionGeneration;
  if (runtimeReplaced) {
    state.reconnectRefresh.reset("runtimeChanged");
    state.structuralGeneration += 1;
    state.localContainersNeedRefresh = true;
  }
  const contextChanged =
    previousRuntime.auth.organizationId !== nextRuntime.auth.organizationId ||
    previousRuntime.state.containerId !== nextRuntime.state.containerId;
  if (
    didContainerContentsProjectionKeyRuntimeChange(previousRuntime, nextRuntime)
  ) {
    state.resolveProjectionUserKey =
      createContainerContentsProjectionUserKeyResolver(nextRuntime);
  }
  state.runtime = nextRuntime;
  if (serverEventsConnectionChanged) {
    state.reconnectRefresh.reset("acknowledged");
  }
  // A held crawl's attempt may have settled, and an acknowledgement a crawl
  // yielded to may have been lost.
  state.connectAttemptGate.observe();

  if (nextRuntime.infra.dbStatus !== "ready") {
    if (hasContainerContentsLoadState(state)) {
      resetContainerContentsStore(state, previousRuntime.state.domainScope);
    }
    return;
  }

  if (executorReplaced) {
    // The in-memory tree and lane markers belong to the previous executor.
    // Rebuild them from the replacement database before any remote sync can
    // observe or persist the old database's state.
    resetContainerContentsStore(state, previousRuntime.state.domainScope);
    syncAgent.ensureInitialized();
    syncAgent.handleRemoteEvents();
    return;
  }

  // The signing fingerprint owns the locally loaded tree. When this scope
  // gains authentication, keep the tree available while reconciling it.
  if (
    state.snapshot.ready &&
    (contextChanged || didRegainSyncPrerequisites(previousRuntime, nextRuntime))
  ) {
    state.localContainersNeedRefresh = true;
    state.documentStoresNeedPriming = true;
    void syncAgent.refreshLocalContainers();
    // The refresh alone does not run the sync lane; schedule it so newly
    // eligible documents (e.g. this organization's orphans) prime now.
    syncAgent.scheduleSync();
  }

  syncAgent.ensureInitialized();

  syncAgent.handleRemoteEvents();

  if (runtimeReplaced) {
    void syncAgent.refreshLocalContainers();
    syncAgent.scheduleSync();
  }

  consumePendingContainerContentsReconnectRefresh(state, syncAgent.refresh);

  if (
    state.snapshot.ready &&
    didRegainSyncPrerequisites(previousRuntime, nextRuntime)
  ) {
    // A pass blocked by missing prerequisites consumes its lane request before
    // returning early. Re-arm it directly when they return even if hydration
    // finds no remote delta; this also primes unopened document stores. The
    // crawl gives way to a connection being made: its acknowledgement lists
    // the tree anyway, and must do so after the acknowledgement.
    syncAgent.scheduleSync();
    syncAgent.scheduleRemoteHydration({ yieldToReconnectCrawl: true });
  }
}

export function retireContainerStore(
  state: ContainerContentsStoreSyncState,
): void {
  state.lifecycleGeneration++;
  state.reconnectRefresh.reset("disposed");
  state.connectAttemptGate.reset();
  getOrCreateCreateIntentHoldListings(state.runtime.state.domainScope).reset();
}

export function consumePendingContainerContentsReconnectRefresh(
  state: ContainerContentsStoreSyncState,
  refresh: ContainerContentsStoreSyncAgent["refresh"],
): void {
  state.reconnectRefresh.runWhenReady(
    () =>
      state.snapshot.ready &&
      state.initialized &&
      state.runtime.infra.dbStatus === "ready" &&
      state.runtime.auth.isAuthenticated &&
      state.runtime.state.online &&
      (state.runtime.liveHydrationStatus?.() ?? "ready") === "ready" &&
      state.runtime.isAcknowledgementCurrent?.() !== false &&
      !state.syncLane?.isDisposed?.(),
    (options) => {
      const hydration = refresh(options);
      observeContainerBackgroundHydration(state, hydration);
      return hydration;
    },
  );
}

export function updateContainerContentsStorePersistence(
  state: ContainerContentsStoreState,
  nextPersistence: ContainerContentsPersistence,
  syncAgent: ContainerContentsStoreSyncAgent,
): void {
  if (state.persistence === nextPersistence) {
    return;
  }
  state.reconnectRefresh.reset("runtimeChanged");
  state.persistence = nextPersistence;
  state.structuralGeneration += 1;
  state.writeGeneration += 1;
  // Persistence replacement changes the authoritative local data source even
  // when the SQLite executor itself is stable. Clear storage-backed state and
  // let initialization load the replacement before scheduling remote work.
  resetContainerContentsStore(state);
  syncAgent.ensureInitialized();
}
