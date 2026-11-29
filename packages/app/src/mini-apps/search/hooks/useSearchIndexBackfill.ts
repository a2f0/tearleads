import {
  type DocumentSearchBackfillProgress,
  type DocumentSearchBackfillStatus,
  subscribeToPersistedDocuments,
} from "@tearleads/client-sdk";
import { type Dispatch, useEffect, useReducer, useState } from "react";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";
import { unknownErrorMessage } from "../../../utils/unknownErrorMessage";
import {
  INITIAL_SEARCH_BACKFILL_STATE,
  type SearchBackfillEvent,
  type SearchBackfillState,
  transitionSearchBackfillState,
} from "../model/searchStateMachine";

const BACKFILL_PROGRESS_REFRESH_INTERVAL_MS = 500;

interface IncrementalSyncRunnerParams {
  readonly bumpProgressRefresh: () => void;
  readonly bumpRefresh: () => void;
  readonly containerContents: ReturnType<
    typeof useTearleads
  >["containerContents"];
  readonly dispatchBackfill: Dispatch<SearchBackfillEvent>;
  readonly logError: (message: string, error: unknown) => void;
  readonly signal: AbortSignal;
}

function createBackfillProgressRefresher(params: {
  readonly bumpProgressRefresh: () => void;
  readonly intervalMs: number;
  readonly isActive: () => boolean;
}): {
  readonly notifyProgress: (progress: DocumentSearchBackfillProgress) => void;
  readonly reset: () => void;
} {
  let lastRefreshedIndexedCount: number | null = null;
  let latestIndexedCount = 0;
  let lastRefreshAtMs: number | null = null;
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;

  const clearPendingTimer = () => {
    if (pendingTimer !== null) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
  };

  const reset = () => {
    clearPendingTimer();
    lastRefreshedIndexedCount = null;
    latestIndexedCount = 0;
    lastRefreshAtMs = null;
  };

  const flush = () => {
    if (!params.isActive()) {
      return;
    }
    if (
      lastRefreshedIndexedCount === null ||
      latestIndexedCount <= lastRefreshedIndexedCount
    ) {
      return;
    }
    lastRefreshedIndexedCount = latestIndexedCount;
    lastRefreshAtMs = Date.now();
    params.bumpProgressRefresh();
  };

  const notifyProgress = (progress: DocumentSearchBackfillProgress) => {
    if (progress.indexedCount >= progress.totalCount) {
      clearPendingTimer();
      lastRefreshedIndexedCount = progress.indexedCount;
      latestIndexedCount = progress.indexedCount;
      return;
    }
    if (lastRefreshedIndexedCount === null) {
      lastRefreshedIndexedCount = progress.indexedCount;
      latestIndexedCount = progress.indexedCount;
      return;
    }
    latestIndexedCount = Math.max(latestIndexedCount, progress.indexedCount);
    if (latestIndexedCount <= lastRefreshedIndexedCount) {
      return;
    }

    const now = Date.now();
    const elapsed =
      lastRefreshAtMs === null ? params.intervalMs : now - lastRefreshAtMs;
    if (elapsed >= params.intervalMs) {
      clearPendingTimer();
      flush();
      return;
    }
    if (pendingTimer === null) {
      pendingTimer = setTimeout(() => {
        pendingTimer = null;
        flush();
      }, params.intervalMs - elapsed);
    }
  };

  return { notifyProgress, reset };
}

function handleSyncResult(params: {
  readonly bumpRefresh: () => void;
  readonly dispatchBackfill: Dispatch<SearchBackfillEvent>;
  readonly forceRefresh: boolean;
  readonly reportProgress: boolean;
  readonly status: DocumentSearchBackfillStatus;
}): void {
  if (params.status.aborted) {
    if (params.reportProgress) {
      params.dispatchBackfill({ type: "reset" });
    }
    return;
  }
  params.dispatchBackfill({
    indexedCount: params.status.indexedCount,
    totalCount: params.status.totalCount,
    type: "complete",
  });
  if (params.forceRefresh || params.status.indexedThisRun > 0) {
    params.bumpRefresh();
  }
}

function createIncrementalSearchSyncRunner(
  params: IncrementalSyncRunnerParams,
): {
  readonly dispose: () => void;
  readonly schedule: (options: {
    readonly forceRefresh: boolean;
    readonly reportProgress: boolean;
  }) => void;
} {
  let active = true;
  let inFlight = false;
  let pendingSync: { forceRefresh: boolean } | null = null;
  const progressRefresher = createBackfillProgressRefresher({
    bumpProgressRefresh: params.bumpProgressRefresh,
    intervalMs: BACKFILL_PROGRESS_REFRESH_INTERVAL_MS,
    isActive: () => active,
  });

  const schedule = (options: {
    readonly forceRefresh: boolean;
    readonly reportProgress: boolean;
  }): void => {
    if (!active) {
      return;
    }
    if (inFlight) {
      pendingSync = {
        forceRefresh:
          (pendingSync?.forceRefresh ?? false) || options.forceRefresh,
      };
      return;
    }
    inFlight = true;
    progressRefresher.reset();
    void params.containerContents
      .ensureDocumentSearchIndex({
        ...(options.reportProgress
          ? {
              onProgress: (progress) => {
                if (active) {
                  params.dispatchBackfill({
                    indexedCount: progress.indexedCount,
                    totalCount: progress.totalCount,
                    type: "progress",
                  });
                  progressRefresher.notifyProgress(progress);
                }
              },
            }
          : {}),
        signal: params.signal,
      })
      .then((status) => {
        if (!active) {
          return;
        }
        progressRefresher.reset();
        handleSyncResult({
          bumpRefresh: params.bumpRefresh,
          dispatchBackfill: params.dispatchBackfill,
          forceRefresh: options.forceRefresh,
          reportProgress: options.reportProgress,
          status,
        });
      })
      .catch((error) => {
        if (active) {
          progressRefresher.reset();
          params.logError("Search: failed to backfill document index.", error);
          params.dispatchBackfill({
            message: unknownErrorMessage(error),
            type: "fail",
          });
        }
      })
      .finally(() => {
        progressRefresher.reset();
        inFlight = false;
        if (!active || !pendingSync) {
          return;
        }
        const next = pendingSync;
        pendingSync = null;
        schedule({ forceRefresh: next.forceRefresh, reportProgress: false });
      });
  };

  return {
    dispose: () => {
      active = false;
      pendingSync = null;
      progressRefresher.reset();
    },
    schedule,
  };
}

/**
 * Lazily ensure and incrementally sync the encrypted FTS5 search index for the
 * active database scope, and bump `refreshRevision` whenever initial backfill,
 * live document writes, or cross-tab focus updates commit searchable changes.
 * Also bumps `progressRefreshRevision` (throttled) as initial backfill indexes
 * batches so active queries show newly indexed matches before backfill ends.
 */
export function useSearchIndexBackfill(): {
  readonly backfillState: SearchBackfillState;
  readonly progressRefreshRevision: number;
  readonly refreshRevision: number;
} {
  const appData = useTearleadsRuntime();
  const tearleads = useTearleads();
  const scopeKey = appData.state.domainScope;
  const [refreshRevision, setRefreshRevision] = useState(0);
  const [progressRefreshRevision, setProgressRefreshRevision] = useState(0);
  const [backfillState, dispatchBackfill] = useReducer(
    transitionSearchBackfillState,
    INITIAL_SEARCH_BACKFILL_STATE,
  );

  useEffect(() => {
    dispatchBackfill({ type: "reset" });
    if (appData.infra.dbStatus !== "ready") {
      return;
    }

    const controller = new AbortController();
    const runner = createIncrementalSearchSyncRunner({
      bumpProgressRefresh: () =>
        setProgressRefreshRevision((value) => value + 1),
      bumpRefresh: () => setRefreshRevision((value) => value + 1),
      containerContents: tearleads.containerContents,
      dispatchBackfill,
      logError: (message, error) => appData.util.logError(message, error),
      signal: controller.signal,
    });

    runner.schedule({ forceRefresh: false, reportProgress: true });

    const unsubscribe = subscribeToPersistedDocuments(scopeKey, () => {
      runner.schedule({ forceRefresh: true, reportProgress: false });
    });

    const handleWindowFocus = () => {
      runner.schedule({ forceRefresh: true, reportProgress: false });
    };
    window.addEventListener("focus", handleWindowFocus);

    return () => {
      runner.dispose();
      unsubscribe();
      window.removeEventListener("focus", handleWindowFocus);
      controller.abort();
    };
  }, [appData.infra.dbStatus, appData.util.logError, scopeKey, tearleads]);

  return { backfillState, progressRefreshRevision, refreshRevision };
}
