import {
  type BlobInfoInput,
  type BlobInfoList,
  getDomainSyncCoordinatorSnapshot,
  subscribeToDomainSyncCoordinator,
} from "@tearleads/client-sdk";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type RuntimeSnapshot,
  useTearleads,
} from "../../providers/sdk/TearleadsProvider";

// Trailing debounce for persisted-document bursts so rapid writes trigger one
// blob-list / preview refresh once quiet, while upload/sync lane ticks wait for
// pending sync work to settle instead of re-querying on every upload part.
const BLOB_INFO_REFRESH_DEBOUNCE_MS = 200;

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
        clearTimeout(timerRef.current);
      }
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setRefreshRevision((current) => current + 1);
      }, BLOB_INFO_REFRESH_DEBOUNCE_MS);
    };

    const unsubDocuments = documents.subscribe(scheduleRefresh);
    let wasPendingWork =
      getDomainSyncCoordinatorSnapshot(domainScope).hasPendingWork;
    const unsubSync = subscribeToDomainSyncCoordinator(domainScope, () => {
      const hasPendingWork =
        getDomainSyncCoordinatorSnapshot(domainScope).hasPendingWork;
      if (wasPendingWork && !hasPendingWork) {
        scheduleRefresh();
      }
      wasPendingWork = hasPendingWork;
    });

    return () => {
      unsubDocuments();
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
      // persisted documents or sync work settle, not on unrelated WS frames.
      void refreshRevision;
      return containerContents.listBlobInfo(query);
    },
    [appData.infra, containerContents, domainScope, online, refreshRevision],
  );
}
