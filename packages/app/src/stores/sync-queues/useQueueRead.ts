import { useEffect } from "react";
import { useTearleadsExternalStoreSnapshot } from "../../providers/sdk/useTearleadsSubscription";
import { INITIAL_QUEUE_READ, type QueueReadState } from "./queueReadMachine";
import type { QueueReadStore, QueueReadWatchOptions } from "./queueReadStore";
import { useSyncQueuesEngineSlice } from "./useSyncQueuesEngineSlice";

/**
 * A queue-read store's state, kept current with `source` while this
 * component is mounted. A null source (the database is not ready) watches
 * nothing and shows as loading, so a closed database never shows the rows,
 * or the actions on them, from before it closed. When a live Rust
 * `"sync-queues"` EngineClient slice is open, push invalidations trigger one
 * shared refresh per store so views stay in sync with Rust engine activity.
 */
export function useQueueRead<TSource, TItem>(
  store: QueueReadStore<TSource, TItem>,
  source: TSource | null,
  options?: QueueReadWatchOptions,
): QueueReadState<TItem> {
  const detailed = options?.detailed === true;
  const engineSlice = useSyncQueuesEngineSlice();
  const engineRevision =
    engineSlice?.status === "ready" ? engineSlice.revision : null;

  useEffect(
    () =>
      source === null
        ? undefined
        : store.watch(source, detailed ? { detailed: true } : undefined),
    [detailed, source, store],
  );

  useEffect(() => {
    if (source === null) {
      return;
    }
    store.syncEngineRevision(engineRevision);
  }, [engineRevision, source, store]);

  const state = useTearleadsExternalStoreSnapshot(store);
  return source === null ? INITIAL_QUEUE_READ : state;
}
