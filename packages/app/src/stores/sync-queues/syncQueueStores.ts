import type {
  ContainerDocumentQueries,
  DomainScope,
  PendingDownloadQueueItem,
  PendingWriteQueueItem,
} from "@tearleads/client-sdk";
import { createQueueReadStore, type QueueReadStore } from "./queueReadStore";

export type PendingWriteQueueStore = QueueReadStore<
  ContainerDocumentQueries,
  PendingWriteQueueItem
>;

export type PendingDownloadQueueStore = QueueReadStore<
  ContainerDocumentQueries,
  PendingDownloadQueueItem
>;

// `listPendingWrites()` is an identity-wide scan, and the always-mounted Sync
// Status tray app keeps it watched, so a burst of changes reads at most once
// per window.
const WRITE_QUEUE_COALESCE_MS = 750;

// Downloads is read only while something shows it, so it can follow faster.
const DOWNLOAD_QUEUE_COALESCE_MS = 300;

const NOOP_UNSUBSCRIBE = () => {};

// Each store lives as long as its domain scope and is driven by engine slice
// revisions via `useQueueRead.ts` (`syncEngineRevision`).
const writeStoresByScope = new WeakMap<DomainScope, PendingWriteQueueStore>();
const downloadStoresByScope = new WeakMap<
  DomainScope,
  PendingDownloadQueueStore
>();

function getOrCreateScopedQueueStore<TItem>(
  stores: WeakMap<DomainScope, QueueReadStore<ContainerDocumentQueries, TItem>>,
  domainScope: DomainScope,
  coalesceMs: number,
  read: (
    queries: ContainerDocumentQueries,
    options: { readonly detailed: boolean },
  ) => Promise<ReadonlyArray<TItem>>,
): QueueReadStore<ContainerDocumentQueries, TItem> {
  const existing = stores.get(domainScope);
  if (existing) return existing;
  const created = createQueueReadStore({
    coalesceMs,
    read,
    subscribeToChanges: () => NOOP_UNSUBSCRIBE,
  });
  stores.set(domainScope, created);
  return created;
}

/** The durable write queue (unflushed local changes) for one domain scope. */
export function getOrCreatePendingWriteQueueStore(
  domainScope: DomainScope,
): PendingWriteQueueStore {
  return getOrCreateScopedQueueStore(
    writeStoresByScope,
    domainScope,
    WRITE_QUEUE_COALESCE_MS,
    (queries, { detailed }) =>
      detailed
        ? queries.listPendingWrites({ withLeavers: true })
        : queries.listPendingWrites(),
  );
}

/**
 * The durable download queue (discovered content not yet pulled) for one
 * domain scope, driven by engine `"sync-queues"` revisions via `useQueueRead`.
 */
export function getOrCreatePendingDownloadQueueStore(
  domainScope: DomainScope,
): PendingDownloadQueueStore {
  return getOrCreateScopedQueueStore(
    downloadStoresByScope,
    domainScope,
    DOWNLOAD_QUEUE_COALESCE_MS,
    (queries) => queries.listPendingDownloads(),
  );
}
