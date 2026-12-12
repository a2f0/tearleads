import type { ContainerContentsPersistence } from "../../../workflows/container-contents/containerPersistence";
import type { ContainerContentsProjectionUserKeyResolver } from "../../../workflows/container-contents/projectionKeys";
import type {
  ContainerState,
  ReconnectCrawl,
  RemoteContainer,
} from "../../../workflows/container-contents/remoteHydration";
import type { ContainerContentsStoreWorkflowRuntime } from "../../../workflows/container-contents/runtime";
import type { ContainerContentsSyncLane } from "../../../workflows/container-contents/syncLane";

import type { ConnectAttemptGate } from "../hydration/connectAttemptGate";
import type { ReconnectRefresh } from "../hydration/reconnectRefresh";

export type ContainerContentsStoreRuntime =
  ContainerContentsStoreWorkflowRuntime;

export interface RefreshRootLaneOptions {
  readonly includeActiveRootChildLane?: boolean | undefined;
  /**
   * With `includeActiveRootChildLane`: resolve `true` only once this
   * device recorded, after this call began, that a listing of the account
   * root's child lane reached its end (a crawl in flight that was already
   * listing that lane counts, so its request can predate the call). Without
   * it, `true` says only that a crawl could start. Its request may have
   * failed, the call may have joined a crawl already in flight that lists
   * other lanes, or the account root may not be in the tree yet. A caller
   * that decides what the account lacks from the listing needs this.
   */
  readonly confirmRootChildListing?: boolean | undefined;
  // Extra parent lanes to re-list alongside the root lane. Used by the
  // resync_required handler to re-list affected containers' parent lanes so a
  // tombstone only visible there is still applied without the full crawl.
  readonly parentIds?: ReadonlyArray<string | null> | undefined;
}

export interface ContainerContentsStoreSyncAgent {
  ensureInitialized: () => void;
  handleRemoteEvents: () => void;
  ingestRemoteContainer: (remoteContainer: RemoteContainer) => Promise<void>;
  primeDocumentsForSharedSubtree: (
    rootContainerId: string,
    isCurrent?: (() => boolean) | undefined,
  ) => Promise<void>;
  refreshLocalContainers: () => Promise<void>;
  refresh: (options?: {
    onFullyHydrated?: (() => Promise<void> | void) | undefined;
    reconnect?: ReconnectCrawl | undefined;
    resetAllLaneWatermarks?: boolean | undefined;
    retainOnReset?: boolean | undefined;
    scheduleSyncAfterHydration?: boolean | undefined;
  }) => Promise<boolean>;
  refreshRootLane: (options?: RefreshRootLaneOptions) => Promise<boolean>;
  requestRemoteHydration: (options?: {
    followDiscoveredParentLanes?: boolean | undefined;
    parentIds?: ReadonlyArray<string | null> | undefined;
    resetAllLaneWatermarks?: boolean | undefined;
    /**
     * The crawl lists what the crawl after an acknowledged connection lists,
     * so it gives way to one: see `yieldsToReconnectCrawl` on the request.
     */
    yieldToReconnectCrawl?: boolean | undefined;
  }) => Promise<void>;
  scheduleRemoteHydration: (options?: {
    yieldToReconnectCrawl?: boolean | undefined;
  }) => void;
  scheduleSync: () => void;
}

export interface ContainerContentsStoreSyncState {
  /** Holds the crawl regaining sync prerequisites starts: `connectAttemptGate.ts`. */
  connectAttemptGate: ConnectAttemptGate;
  trackHydration?: (request: Promise<unknown>) => void;
  readonly parentLaneRequestPrefix?: string;
  /** Container listing requests that failed or timed out in a current crawl. */
  containerListingFailures: number;
  containersById: Map<string, ContainerState>;
  documentStoresNeedPriming: boolean;
  initializeGeneration: number | null;
  initializePromise: Promise<void> | null;
  initialized: boolean;
  localContainerRefreshPromise: Promise<void> | null;
  localContainerRefreshGeneration: number | null;
  localContainerRefreshStructuralGeneration: number | null;
  localContainersNeedRefresh: boolean;
  /** Invalidates asynchronous hydration work when this store is reset. */
  lifecycleGeneration: number;
  /** Invalidates structural work when its runtime or persistence is replaced. */
  structuralGeneration: number;
  /** Invalidates writes across write-relevant runtime ABA transitions. */
  writeGeneration: number;
  lastEventCount: number;
  /**
   * Update ids this client sent for container metadata documents, registered
   * before the network await of each metadata sync pass. The author's own
   * `document_update_created` echo consumes its ids here instead of arming a
   * redundant forced read-sync; a genuine peer update always carries unknown
   * ids and still forces one. Shared across all metadata docs in the store —
   * update ids are globally unique.
   */
  locallyAcceptedMetadataUpdateIds: Set<string>;
  logLabel?: string | undefined;
  metadataDocumentIdsNeedingSync: Set<string>;
  /**
   * Per-metadata-document listing-debt sequence. Bumped when
   * `oweContainerMetadataRead` queues or finishes persisting a counted listing
   * debt. Snapshotted right before the post-pull `findOwedContainerMetadataRead`
   * check so an in-flight pull still settles debts owed during its HTTP read,
   * while any debt queued or persisted after that check preserves
   * `metadataDocumentIdsNeedingSync` and requests a follow-up pass.
   */
  metadataListingDebtSeqById: Map<string, number>;
  /**
   * Per-metadata-document enqueue sequence. Bumped for a specific id whenever a
   * remote event re-queues it in {@link metadataDocumentIdsNeedingSync}. A sync
   * pass snapshots the id's sequence before its GET and only clears the id if it
   * is unchanged at pass end, so a mid-pass re-queue of THIS container is not
   * erased. Keyed per id (not a single global counter) so a remote event for an
   * unrelated container does not force a redundant re-sync of this one. See
   * `clearMetadataSyncQueueIfUnchanged`.
   */
  metadataSyncSignalSeqById: Map<string, number>;
  /**
   * Whether this store's first sync pass has requeued the metadata reads a
   * previous run still owed (`container_metadata_revalidations`). Reset with
   * the store, so a replacement database is restored on its own first pass.
   */
  owedMetadataReadsRestored: boolean;
  /**
   * Metadata document ids of folder creates in flight. A remote hint for one
   * queues the folder's first read before the create response installs the id.
   */
  plannedMetadataDocumentIds: Set<string>;
  containerParentIdsNeedingHydration: Set<string | null>;
  deferredStaleRootRecovery?: boolean;
  persistence: ContainerContentsPersistence;
  remoteHydrationPromise: Promise<void> | null;
  remoteHydrationGeneration: number | null;
  remoteHydrationStructuralGeneration: number | null;
  reconnectRefresh: ReconnectRefresh;
  resolveProjectionUserKey: ContainerContentsProjectionUserKeyResolver;
  /** True after this store has fully applied an authoritative root lane. */
  rootLaneHydrated: boolean;
  runtime: ContainerContentsStoreRuntime;
  snapshot: { ready: boolean };
  syncLane: ContainerContentsSyncLane | null;
}
