import {
  type BlobInfoInput,
  type BlobInfoList,
  subscribeToDomainSyncCoordinator,
} from "@tearleads/client-sdk";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type RuntimeSnapshot,
  useTearleads,
} from "../../providers/sdk/TearleadsProvider";

// Coalesce bursts of persisted-document and sync-coordinator notifications so
// rapid sync ticks trigger at most one blob-list / preview refresh per window
// instead of rotating the loader on every incoming WebSocket event.
const BLOB_INFO_REFRESH_COALESCE_MS = 200;

// The one shape every consumer of the blob-info loader shares.
export type ExplorerBlobInfoLoader = (
  query?: BlobInfoInput | undefined,
) => Promise<BlobInfoList>;

export function useExplorerBlobInfoLoader(input: {
  readonly appData: Pick<RuntimeSnapshot, "infra" | "state">;
}): ExplorerBlobInfoLoader {
  const { appData } = input;
  const { containerContents, documents } = useTearleads();
  const dbReady = appData.infra.dbStatus === "ready";
  const domainScope = appData.state.domainScope;
  const online = appData.state.online;
  const [refreshRevision, setRefreshRevision] = useState(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!dbReady) {
      return;
    }

    const scheduleRefresh = () => {
      if (timerRef.current !== null) {
        return;
      }
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setRefreshRevision((current) => current + 1);
      }, BLOB_INFO_REFRESH_COALESCE_MS);
    };

    const unsubDocuments =
      typeof documents?.subscribe === "function"
        ? documents.subscribe(scheduleRefresh)
        : undefined;
    const unsubSync = subscribeToDomainSyncCoordinator(
      domainScope,
      scheduleRefresh,
    );

    return () => {
      unsubDocuments?.();
      unsubSync();
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [dbReady, documents, domainScope]);

  return useCallback(
    (query?: BlobInfoInput | undefined) => {
      // Participate in callback identity so mounted blob views refresh when
      // persisted documents or sync state change, not on unrelated WS frames.
      void refreshRevision;
      return containerContents.listBlobInfo(query);
    },
    [appData.infra, containerContents, domainScope, online, refreshRevision],
  );
}
