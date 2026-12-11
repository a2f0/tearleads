import { useEffect } from "react";
import { useTearleadsExternalStoreSnapshot } from "../../providers/sdk/useTearleadsSubscription";
import { INITIAL_QUEUE_READ, type QueueReadState } from "./queueReadMachine";
import type { QueueReadStore } from "./queueReadStore";
import { useSyncQueuesEngineSlice } from "./useSyncQueuesEngineSlice";

// Deduplicate engine-driven refreshes per shared store so N mounted views of
// the same queue trigger one `readNow()` per Rust `"sync-queues"` revision.
const lastRefreshedRevisionByStore = new WeakMap<object, number>();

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
): QueueReadState<TItem> {
  const engineSlice = useSyncQueuesEngineSlice();
  const engineRevision =
    engineSlice?.status === "ready" ? engineSlice.revision : null;

  useEffect(
    () => (source === null ? undefined : store.watch(source)),
    [source, store],
  );

  useEffect(() => {
    if (engineRevision === null) {
      if (source !== null) {
        lastRefreshedRevisionByStore.delete(store);
      }
      return;
    }
    if (source === null) {
      return;
    }
    const previous = lastRefreshedRevisionByStore.get(store);
    lastRefreshedRevisionByStore.set(store, engineRevision);
    if (previous !== undefined && previous !== engineRevision) {
      store.readNow();
    }
  }, [engineRevision, source, store]);

  const state = useTearleadsExternalStoreSnapshot(store);
  return source === null ? INITIAL_QUEUE_READ : state;
}
