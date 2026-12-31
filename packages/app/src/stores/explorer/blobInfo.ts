import type { BlobInfoInput, BlobInfoList } from "@tearleads/client-sdk";
import { useCallback, useEffect, useRef, useState } from "react";
import { listEngineBlobInfo } from "../../providers/engine/thumbnails/engineThumbnails";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
import type { RuntimeSnapshot } from "../../providers/sdk/TearleadsProvider";

const BLOB_INFO_REFRESH_DEBOUNCE_MS = 200;

const EMPTY_BLOB_INFO_LIST: BlobInfoList = {
  rows: [],
  totalCount: 0,
};

// The one shape every consumer of the blob-info loader shares.
export type ExplorerBlobInfoLoader = (
  query?: BlobInfoInput | undefined,
) => Promise<BlobInfoList>;

export function useExplorerBlobInfoLoader(input: {
  readonly appData: Pick<RuntimeSnapshot, "infra" | "state">;
  readonly debounceMs?: number | undefined;
}): ExplorerBlobInfoLoader {
  const { appData, debounceMs = BLOB_INFO_REFRESH_DEBOUNCE_MS } = input;
  const engineClient = useIdentityEngineClient();
  const dbReady = appData.infra.dbStatus === "ready";
  const domainScope = appData.state.domainScope;
  const [refreshRevision, setRefreshRevision] = useState(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!dbReady || !engineClient) {
      return;
    }

    const scheduleRefresh = () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setRefreshRevision((current) => current + 1);
      }, debounceMs);
    };

    const unsubExplorer = engineClient.subscribe("explorer", scheduleRefresh);
    const unsubSession = engineClient.subscribe(
      "document-session",
      scheduleRefresh,
    );
    const unsubQueues = engineClient.subscribe("sync-queues", scheduleRefresh);
    return () => {
      unsubExplorer();
      unsubSession();
      unsubQueues();
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [dbReady, debounceMs, engineClient]);

  // Rotate callback identity only when the database, domain scope, or debounced
  // engine slice refresh revision changes so mounted blob views refresh on real
  // persistence/sync changes without thrashing on unrelated events.
  return useCallback(
    (query?: BlobInfoInput | undefined) =>
      engineClient
        ? listEngineBlobInfo(engineClient, query)
        : Promise.resolve(EMPTY_BLOB_INFO_LIST),
    [appData.infra, domainScope, engineClient, refreshRevision],
  );
}
