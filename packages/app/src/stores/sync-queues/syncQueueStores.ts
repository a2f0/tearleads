import type { ContainerDocumentQueries } from "@tearleads/client-sdk";
import { perDomainScope } from "../../utils/perDomainScope";
import { createQueueReadStore, type QueueReadStore } from "./queueReadStore";

// `listPendingWrites()` is an identity-wide scan, and the always-mounted Sync
// Status tray app keeps it watched, so a burst of changes reads at most once
// per window.
const WRITE_QUEUE_COALESCE_MS = 750;

// Downloads is read only while something shows it, so it can follow faster.
const DOWNLOAD_QUEUE_COALESCE_MS = 300;

const NOOP_UNSUBSCRIBE = () => {};

// The stores are driven by engine slice revisions via `useQueueRead.ts`
// (`syncEngineRevision`), so nothing subscribes to the queries.
function queueStorePerScope<TItem>(
  coalesceMs: number,
  read: (
    queries: ContainerDocumentQueries,
    options: { readonly detailed: boolean },
  ) => Promise<ReadonlyArray<TItem>>,
) {
  return perDomainScope(
    (): QueueReadStore<ContainerDocumentQueries, TItem> =>
      createQueueReadStore({
        coalesceMs,
        read,
        subscribeToChanges: () => NOOP_UNSUBSCRIBE,
      }),
  );
}

/** The durable write queue (unflushed local changes) for one domain scope. */
export const getOrCreatePendingWriteQueueStore = queueStorePerScope(
  WRITE_QUEUE_COALESCE_MS,
  (queries, { detailed }) =>
    detailed
      ? queries.listPendingWrites({ withLeavers: true })
      : queries.listPendingWrites(),
);

/**
 * The durable download queue (discovered content not yet pulled) for one
 * domain scope, driven by engine `"sync-queues"` revisions via `useQueueRead`.
 */
export const getOrCreatePendingDownloadQueueStore = queueStorePerScope(
  DOWNLOAD_QUEUE_COALESCE_MS,
  (queries) => queries.listPendingDownloads(),
);
