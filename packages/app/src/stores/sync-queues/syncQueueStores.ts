import type {
  ContainerDocumentQueries,
  DomainScope,
  PendingDownloadQueueItem,
  PendingWriteQueueItem,
} from "@tearleads/client-sdk";
import { subscribeToAppDomainDownloadHistory } from "../../providers/sdk/domainDownloadHistory";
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

/** The durable write queue (unflushed local changes) for one domain scope. */
export function getOrCreatePendingWriteQueueStore(
  domainScope: DomainScope,
): PendingWriteQueueStore {
  const existing = writeStoresByScope.get(domainScope);
  if (existing) return existing;
  const created = createQueueReadStore({
    coalesceMs: WRITE_QUEUE_COALESCE_MS,
    read: (queries: ContainerDocumentQueries) => queries.listPendingWrites(),
    subscribeToChanges: () => NOOP_UNSUBSCRIBE,
  });
  writeStoresByScope.set(domainScope, created);
  return created;
}

/**
 * The durable download queue (discovered content not yet pulled) for one
 * domain scope. A recorded completion also re-reads it, so a finished row
 * leaves the pending list.
 */
export function getOrCreatePendingDownloadQueueStore(
  domainScope: DomainScope,
): PendingDownloadQueueStore {
  const existing = downloadStoresByScope.get(domainScope);
  if (existing) return existing;
  const created = createQueueReadStore({
    coalesceMs: DOWNLOAD_QUEUE_COALESCE_MS,
    read: (queries: ContainerDocumentQueries) => queries.listPendingDownloads(),
    subscribeToChanges: (onChange) =>
      subscribeToAppDomainDownloadHistory(domainScope, onChange),
  });
  downloadStoresByScope.set(domainScope, created);
  return created;
}
