import { useEffect, useRef } from "react";
import { useTearleadsExternalStoreSnapshot } from "../../providers/sdk/useTearleadsSubscription";
import { INITIAL_QUEUE_READ, type QueueReadState } from "./queueReadMachine";
import type { QueueReadStore } from "./queueReadStore";
import { useSyncQueuesEngineSlice } from "./useSyncQueuesEngineSlice";

/**
 * A queue-read store's state, kept current with `source` while this
 * component is mounted. A null source (the database is not ready) watches
 * nothing and shows as loading, so a closed database never shows the rows,
 * or the actions on them, from before it closed. When a live Rust
 * `"sync-queues"` EngineClient slice is open, push invalidations trigger an
 * immediate refresh so views stay in sync with Rust engine activity.
 */
export function useQueueRead<TSource, TItem>(
  store: QueueReadStore<TSource, TItem>,
  source: TSource | null,
): QueueReadState<TItem> {
  const engineSlice = useSyncQueuesEngineSlice();
  const engineRevision =
    engineSlice?.status === "ready" ? engineSlice.revision : null;
  const lastEngineRevisionRef = useRef<number | null>(null);

  useEffect(
    () => (source === null ? undefined : store.watch(source)),
    [source, store],
  );

  useEffect(() => {
    if (engineRevision === null) {
      lastEngineRevisionRef.current = null;
      return;
    }
    const previous = lastEngineRevisionRef.current;
    lastEngineRevisionRef.current = engineRevision;
    if (previous !== null && previous !== engineRevision && source !== null) {
      store.readNow();
    }
  }, [engineRevision, source, store]);

  const state = useTearleadsExternalStoreSnapshot(store);
  return source === null ? INITIAL_QUEUE_READ : state;
}
