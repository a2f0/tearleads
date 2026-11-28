import {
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

interface IncrementalSyncRunnerParams {
  readonly bumpRefresh: () => void;
  readonly dispatchBackfill: Dispatch<SearchBackfillEvent>;
  readonly ensureDocumentSearchIndex: ReturnType<
    typeof useTearleads
  >["containerContents"]["ensureDocumentSearchIndex"];
  readonly logError: (message: string, error: unknown) => void;
  readonly signal: AbortSignal;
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
    void params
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
          params.logError("Search: failed to backfill document index.", error);
          params.dispatchBackfill({
            message: unknownErrorMessage(error),
            type: "fail",
          });
        }
      })
      .finally(() => {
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
    },
    schedule,
  };
}

/**
 * Lazily ensure and incrementally sync the encrypted FTS5 search index for the
 * active database scope, and bump `refreshRevision` whenever initial backfill,
 * live document writes, or cross-tab focus updates commit searchable changes.
 */
export function useSearchIndexBackfill(): {
  readonly backfillState: SearchBackfillState;
  readonly refreshRevision: number;
} {
  const appData = useTearleadsRuntime();
  const tearleads = useTearleads();
  const scopeKey = appData.state.domainScope;
  const [refreshRevision, setRefreshRevision] = useState(0);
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
      bumpRefresh: () => setRefreshRevision((value) => value + 1),
      dispatchBackfill,
      ensureDocumentSearchIndex:
        tearleads.containerContents.ensureDocumentSearchIndex,
      logError: appData.util.logError,
      signal: controller.signal,
    });

    runner.schedule({ forceRefresh: false, reportProgress: true });

    const unsubscribe = subscribeToPersistedDocuments(scopeKey, () => {
      runner.schedule({ forceRefresh: true, reportProgress: false });
    });

    const handleWindowFocus = () => {
      runner.schedule({ forceRefresh: false, reportProgress: false });
    };
    window.addEventListener("focus", handleWindowFocus);

    return () => {
      runner.dispose();
      unsubscribe();
      window.removeEventListener("focus", handleWindowFocus);
      controller.abort();
    };
  }, [appData.infra.dbStatus, appData.util.logError, scopeKey, tearleads]);

  return { backfillState, refreshRevision };
}
