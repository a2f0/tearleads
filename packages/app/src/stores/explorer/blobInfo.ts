import {
  type BlobInfoInput,
  type BlobInfoList,
  getDomainSyncCoordinatorSnapshot,
  subscribeToDomainSyncCoordinator,
} from "@tearleads/client-sdk";
import { useCallback, useEffect, useRef, useState } from "react";
import { listEngineBlobInfo } from "../../providers/engine/engineThumbnails";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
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
  readonly debounceMs?: number | undefined;
}): ExplorerBlobInfoLoader {
  const { appData, debounceMs = BLOB_INFO_REFRESH_DEBOUNCE_MS } = input;
  const { containerContents, documents } = useTearleads();
  const engineClient = useIdentityEngineClient();
  const dbReady = appData.infra.dbStatus === "ready";
  const domainScope = appData.state.domainScope;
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
      }, debounceMs);
    };

    if (engineClient) {
      const unsubExplorer = engineClient.subscribe("explorer", scheduleRefresh);
      const unsubSession = engineClient.subscribe(
        "document-session",
        scheduleRefresh,
      );
      const unsubQueues = engineClient.subscribe(
        "sync-queues",
        scheduleRefresh,
      );
      return () => {
        unsubExplorer();
        unsubSession();
        unsubQueues();
        if (timerRef.current !== null) {
          clearTimeout(timerRef.current);
          timerRef.current = null;
        }
      };
    }

    // Persisted document writes and sync-coordinator settlements cover local
    // edits, uploads, and remote hydration. Local document deletions emit an
    // SDK-internal signal that is not yet exposed on `tearleads.documents`, so
    // an open blob browser reflects local deletions on the next save or sync.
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
  }, [dbReady, debounceMs, documents, domainScope, engineClient]);

  // Rotate callback identity only when the database, domain scope, or debounced
  // document/sync refresh revision changes so mounted blob views refresh on
  // real persistence/sync changes without thrashing on unrelated WS events.
  return useCallback(
    (query?: BlobInfoInput | undefined) =>
      engineClient
        ? listEngineBlobInfo(engineClient, query)
        : containerContents.listBlobInfo(query),
    [
      appData.infra,
      containerContents,
      domainScope,
      engineClient,
      refreshRevision,
    ],
  );
}
