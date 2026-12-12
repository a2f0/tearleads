import type { DocumentSummary } from "../../data/documents/documentSummary";
import type { DomainScope } from "../../data/shared/domainScope";
import type { SyncLane, SyncLaneConfig } from "../../data/sync/syncLaneConfig";
import type { LocalProjectionReconciledDelta } from "../../stores/local-projection";
import type { InitialDocumentProbeHost } from "./initialDocumentProbe";
import type { ReconcilePriority } from "./queue";

/** One container a reconciliation pass lists, with its per-lane callbacks. */
export interface ContainerDiscoveryRequest {
  readonly containerId: string;
  readonly onFullListing?:
    | ((documentIds: ReadonlyArray<string>) => void)
    | undefined;
  readonly onPendingDiscovery?: ((delayMs: number) => void) | undefined;
}

/** A discovered lane: `null` means it was not fully listed or applied nothing. */
export type ContainerDiscoveryOutcome =
  | {
      readonly containerId: string;
      readonly status: "fulfilled";
      /** The lane was refused or never sent, so its watermark did not move. */
      readonly unlisted?: true | undefined;
      readonly value: ReadonlyArray<DocumentSummary> | null;
    }
  | {
      readonly containerId: string;
      readonly reason: unknown;
      readonly status: "rejected";
    };

export interface ReconciliationRuntimeStatus {
  dbStatus: string;
  isAuthenticated: boolean;
  online: boolean;
  /** Whether a server-events connection currently holds acknowledged interest. */
  serverEventsConnected?: boolean | undefined;
  /** In-flight connect attempt awaiting interest acknowledgement, if any. */
  serverEventsPendingConnectAttempt?: number | undefined;
}

/**
 * Host contract injected by the device-first facade. Keeps the reconciler
 * React-free and decoupled from runtime/persistence construction — it only
 * orchestrates *when* these run and routes their results into Layer A. The
 * host also supplies the coordinator lane and the clock, so the reconciler
 * imports no runtime code from the client, store, workflow, or coordinator
 * layers; `lint:architecture` enforces this.
 */
export interface ReconciliationHost extends InitialDocumentProbeHost {
  domainScope: DomainScope;
  /**
   * Register the reconciler's lane on the scope's sync coordinator. The host
   * owns the coordinator; the reconciler only schedules work on its lane.
   */
  registerLane: (key: string, config: SyncLaneConfig) => SyncLane;
  getRuntimeStatus: () => ReconciliationRuntimeStatus;
  /** True when this container has enough remote state to list documents. */
  canDiscoverContainerDocuments: (containerId: string) => boolean;
  /** Known container ids eligible for idle document reconciliation. */
  listKnownContainerIds: () => ReadonlyArray<string>;
  /** Known ids eligible after an automatic root-lane discovery hint. */
  listAutomaticRootCatchupContainerIds: () => ReadonlyArray<string>;
  /**
   * The given containers whose document lane still owes a listing: one never
   * settled by an applied listing, one holding staged candidates, or one a
   * tree listing requested. The caller names the containers, so what it
   * learns is about exactly the set it read.
   */
  listOwedDocumentDiscoveryContainerIds: (
    containerIds: ReadonlyArray<string>,
  ) => Promise<ReadonlyArray<string>>;
  /**
   * Discover + persist documents for every requested container through one
   * batched listing. Each lane's outcome is handed to `onOutcome` (awaited)
   * as soon as it applies, before later lanes apply; every outcome is also
   * returned.
   */
  discoverContainerDocuments: (
    requests: ReadonlyArray<ContainerDiscoveryRequest>,
    onOutcome: (outcome: ContainerDiscoveryOutcome) => Promise<void>,
  ) => Promise<ReadonlyArray<ContainerDiscoveryOutcome>>;
  /** Read a container's freshly-persisted summaries+links from SQLite. */
  loadContainerDelta: (
    containerId: string,
  ) => Promise<LocalProjectionReconciledDelta>;
  /** Push a reconciled delta into the local projection store. */
  applyReconciled: (delta: LocalProjectionReconciledDelta) => void;
  /**
   * Sync document bodies for a reconciled container. `force` (an explicit
   * refresh) revalidates registered ordinary documents and retries system
   * documents; otherwise only unopened system documents are synced, so a
   * background pass can materialize projection-owned content without eagerly
   * opening every ordinary document. A documentIds set limits forced pulls to
   * hint-named documents while still discovering new system content.
   */
  requestDocumentContentPull: (
    containerId: string,
    documents: ReadonlyArray<DocumentSummary>,
    force: boolean,
    documentIds?: ReadonlySet<string>,
  ) => void;
  /**
   * Told after every listing attempt whether the container's document lane
   * was listed. A lane that was not listed cannot vouch for its documents,
   * so their stores probe on their own until it is.
   */
  reportDocumentLaneListed?:
    | ((containerId: string, listed: boolean) => void)
    | undefined;
  /**
   * Asks the registered store of every document a listing still owes a read
   * to probe. The catch-up after an acknowledged connection ends with it, so
   * a debt this process did not record itself (another tab sharing the
   * database listed the row) still reaches this process's open stores. A
   * debt that tab already settled is gone, so the host also asks each open
   * store that lacks content its record has on disk.
   */
  requestOwedDocumentReads?: (() => Promise<void>) | undefined;
  /**
   * Resolves once the tree crawl the last acknowledged connection owes has
   * settled, with whether it completed. A complete crawl owed a listing to
   * the document lane of every container whose row it was served, so the
   * catch-up lists those lanes alone. Absent, or false, nothing vouches for
   * the other lanes and the catch-up lists every known one.
   */
  whenTreeCrawlSettles?: (() => Promise<boolean>) | undefined;
  /**
   * Crawls the container tree from each lane's watermark for an unacknowledged
   * or on-demand catch-up. Returns `true` when every queued lane completed
   * cleanly, so settled lanes whose container row was not served did not
   * move; `false` when it stopped short, refused a row, or could not run,
   * leaving the catch-up to list every known lane. `onListingUnavailable`
   * runs when a container listing request failed or timed out meanwhile.
   */
  crawlTreeForCatchUp?:
    | ((options?: {
        readonly onListingUnavailable?: (() => void) | undefined;
      }) => Promise<boolean>)
    | undefined;
  /**
   * Notifies the reconciler when connectivity, auth, database readiness, or
   * server-events connection status changes so periodic unacknowledged
   * catch-up timers can arm or cancel promptly.
   */
  subscribeConnectionStatus?:
    | ((listener: () => void) => () => void)
    | undefined;
  /** Interval between periodic unacknowledged catch-up sweeps (default 60s). */
  unacknowledgedCatchUpIntervalMs?: number | undefined;
  /** Re-list the whole container tree from no watermark (full refresh). */
  refreshTree: () => Promise<void>;
  /** Refresh only the top-level root lane from the server. */
  refreshRootTree: () => Promise<void>;
  /** True if the SQLite worker refused the statement as busy behind another tab. */
  isBusyError?: ((error: unknown) => boolean) | undefined;
  /** True if the destroyed-db error should be swallowed rather than surfaced. */
  isIgnorableError: (error: unknown) => boolean;
  /** Host diagnostics sink; bare runtimes do not structure errors. */
  logError?: ((message: string, error: unknown) => void) | undefined;
}

export interface RefreshRequestOptions {
  readonly freshListing?: boolean;
  /**
   * Withdraws this caller from the refresh it joined: the returned promise
   * rejects with the signal's reason at once. The refresh, which other
   * callers may share, stops only once every caller has withdrawn, and then
   * at a safe boundary: before its document sweep or between sweep batches.
   * The batch in flight finishes, the store's tree crawl runs on, and the
   * containers it never reached keep their queued and forced work. A caller
   * without a signal never withdraws, so it keeps the refresh running.
   */
  readonly signal?: AbortSignal | undefined;
}

export interface ReconciliationService {
  start: () => void;
  setActiveContainer: (containerId: string | null) => void;
  /** Force a listing; documentId limits content revalidation to that hint. */
  enqueueContainer: (
    containerId: string,
    priority: ReconcilePriority,
    force?: boolean,
    documentId?: string,
  ) => void;
  /** Queue known containers at idle priority. */
  enqueueIdleBackfill: () => void;
  /**
   * Catch up after a start whose connection is not acknowledged. Crawls the
   * container tree from each lane's watermark (when supported by the host) so
   * settled folders whose server row moved since the last session owe a
   * listing, then lists every owed lane — falling back to every known lane if
   * the crawl cannot vouch for the rest — and wakes open stores with owed
   * document reads. A start whose connection is acknowledged leaves this to
   * {@link reconcileAcknowledgedConnection}.
   */
  resumeOwedDiscovery: () => void;
  /**
   * Forget which containers were reconciled this session so the next enqueue of
   * each re-validates against the server exactly once. Call on the
   * cannot-reconcile → can-reconcile edge (relogin/reconnect): the discovered
   * set is a per-session suppression cache, a previously-visited container may
   * have changed remotely, and initial-probe listings that exhausted their
   * retries need a fresh opportunity once the server is reachable again.
   */
  resetDiscovered: () => void;
  /**
   * Re-list root containers and reconcile the root catch-up set. By default a
   * request joins a sweep already in flight. With `freshListing`, the returned
   * sweep starts after this call: a discovery event (a root shared with or
   * created for this user) must not be satisfied by a sweep that may have
   * listed roots before the event committed. See {@link RefreshRequestOptions}
   * for `signal`.
   */
  reconcileRootContainersNow: (
    options?: RefreshRequestOptions,
  ) => Promise<void>;
  /**
   * Rebuild: refresh the whole tree from scratch, list every known
   * container's document lane, and revalidate every registered document.
   * Its cost grows with the tree and the document count, not with what
   * changed, so it is a repair action, not a routine refresh; see
   * {@link catchUpNow}. With `freshListing`, never join a sweep that already
   * started listing: one queues behind it instead, so the listing reflects a
   * change made after. See {@link RefreshRequestOptions} for `signal`.
   */
  reconcileNow: (options?: RefreshRequestOptions) => Promise<void>;
  /**
   * Catch up now, as a reconnect does, in a sweep that starts after this
   * call: crawl the container tree from each lane's watermark (the root lane
   * from the start), list the document lanes that crawl found moved or that
   * owe a listing (every known lane when the crawl did not complete), and
   * read each listed document this device's processed cursor does not cover.
   * A lane that cannot be listed has its registered documents probed. Nothing
   * else is revalidated, so a quiet tree costs one crawl. This recovers a
   * change whose realtime hint was lost while the connection stayed up.
   * Rejects when a listing it depends on was unavailable, after sweeping what
   * it could. Without a tree-crawl hook it falls back to {@link reconcileNow}.
   * See {@link RefreshRequestOptions} for `signal`.
   */
  catchUpNow: (options?: RefreshRequestOptions) => Promise<void>;
  /**
   * Catch up after the server acknowledged this socket's interest, in a sweep
   * that starts after this call. Hints sent before the acknowledgement are
   * lost, and a document whose lane covers it is not probed on its own, so
   * this is what finds an edit made meanwhile. The sweep waits for the tree
   * crawl the acknowledgement owes, then lists each document lane that is
   * owed a listing from its watermark: one whose container's row that crawl
   * was served, or one that never settled. When the crawl did not complete
   * it lists every known lane. A listed document the device's processed
   * cursor does not cover is owed a read. Nothing else is revalidated. A lane
   * that cannot be listed has its registered documents probed instead.
   */
  reconcileAcknowledgedConnection: () => Promise<void>;
  stop: () => void;
}
