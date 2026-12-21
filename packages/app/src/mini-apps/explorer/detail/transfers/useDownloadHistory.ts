import type {
  ContainerDocumentQueries,
  DomainScope,
  PendingDownloadQueueItem,
} from "@tearleads/client-sdk";
import { useCallback, useMemo } from "react";
import { useIdentityEngineClient } from "../../../../providers/engine/useIdentityEngineClient";
import {
  clearEngineDownloadHistory,
  refreshEngineDownloadHistory,
} from "../../../../providers/sdk/domainDownloadHistory";
import { useDomainDownloadHistory } from "../../../../providers/sdk/useDomainDownloadHistory";
import {
  getQueueItems,
  type QueueReadState,
} from "../../../../stores/sync-queues/queueReadMachine";
import { getOrCreatePendingDownloadQueueStore } from "../../../../stores/sync-queues/syncQueueStores";
import { useQueueRead } from "../../../../stores/sync-queues/useQueueRead";
import {
  type DownloadHistoryEntry,
  mergeDownloadHistory,
} from "./downloadHistory";

/**
 * The Downloads rows for a scope: the durable download queue, then the
 * downloads the engine recorded finishing, whether or not this panel was open
 * when they finished. Both stores read at once when the panel opens and follow
 * engine `"sync-queues"` invalidations while mounted; neither reads while the
 * database is closed.
 */
export function useDownloadHistory(params: {
  dbReady: boolean;
  documentQueries: ContainerDocumentQueries;
  domainScope: DomainScope;
}): {
  clearCompleted: () => void;
  entries: ReadonlyArray<DownloadHistoryEntry>;
  readNow: () => void;
  state: QueueReadState<PendingDownloadQueueItem>;
} {
  const { dbReady, documentQueries, domainScope } = params;
  const engineClient = useIdentityEngineClient();
  const store = getOrCreatePendingDownloadQueueStore(domainScope);
  const state = useQueueRead(store, dbReady ? documentQueries : null);
  const { completed } = useDomainDownloadHistory(domainScope, {
    enabled: dbReady,
  });
  const pending = getQueueItems(state);
  // Finished downloads are known before the first queue read settles, so
  // they are listed while the queue still shows as loading.
  const entries = useMemo(
    () => mergeDownloadHistory(pending, completed),
    [completed, pending],
  );
  const readNow = useCallback(() => {
    store.readNow();
    if (dbReady && engineClient) {
      refreshEngineDownloadHistory(engineClient);
    }
  }, [dbReady, engineClient, store]);
  const clearCompleted = useCallback(() => {
    if (dbReady && engineClient) {
      clearEngineDownloadHistory(engineClient);
    }
  }, [dbReady, engineClient]);
  return { clearCompleted, entries, readNow, state };
}
