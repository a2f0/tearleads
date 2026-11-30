import {
  type DocumentCalendarBackfillStatus,
  subscribeToPersistedDocuments,
} from "@tearleads/client-sdk";
import { type Dispatch, useEffect, useReducer, useState } from "react";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";
import { unknownErrorMessage } from "../../../utils/unknownErrorMessage";
import {
  type CalendarBackfillEvent,
  type CalendarBackfillState,
  INITIAL_CALENDAR_BACKFILL_STATE,
  transitionCalendarBackfillState,
} from "../model/calendarBackfillMachine";

interface CalendarSyncRunnerParams {
  readonly bumpRefresh: () => void;
  readonly containerContents: ReturnType<
    typeof useTearleads
  >["containerContents"];
  readonly dispatchBackfill: Dispatch<CalendarBackfillEvent>;
  readonly logError: (message: string, error: unknown) => void;
  readonly signal: AbortSignal;
}

function handleBackfillResult(params: {
  readonly bumpRefresh: () => void;
  readonly dispatchBackfill: Dispatch<CalendarBackfillEvent>;
  readonly forceRefresh: boolean;
  readonly reportProgress: boolean;
  readonly status: DocumentCalendarBackfillStatus;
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

function createCalendarSyncRunner(params: CalendarSyncRunnerParams): {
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
    if (!active) return;
    if (inFlight) {
      pendingSync = {
        forceRefresh:
          (pendingSync?.forceRefresh ?? false) || options.forceRefresh,
      };
      return;
    }
    inFlight = true;
    void params.containerContents
      .ensureDocumentCalendarIndex({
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
        if (!active) return;
        handleBackfillResult({
          bumpRefresh: params.bumpRefresh,
          dispatchBackfill: params.dispatchBackfill,
          forceRefresh: options.forceRefresh,
          reportProgress: options.reportProgress,
          status,
        });
      })
      .catch((error) => {
        if (!active) return;
        params.logError("Calendar: failed to backfill document index.", error);
        params.dispatchBackfill({
          message: unknownErrorMessage(error),
          type: "fail",
        });
      })
      .finally(() => {
        inFlight = false;
        if (!active || !pendingSync) return;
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
 * Lazily ensures and incrementally syncs the local SQLite calendar index for
 * the active database scope, refreshing when backfill, local writes, or window
 * focus updates land.
 */
export function useCalendarIndexBackfill(): {
  readonly backfillState: CalendarBackfillState;
  readonly refreshRevision: number;
} {
  const appData = useTearleadsRuntime();
  const tearleads = useTearleads();
  const scopeKey = appData.state.domainScope;
  const [refreshRevision, setRefreshRevision] = useState(0);
  const [backfillState, dispatchBackfill] = useReducer(
    transitionCalendarBackfillState,
    INITIAL_CALENDAR_BACKFILL_STATE,
  );

  useEffect(() => {
    dispatchBackfill({ type: "reset" });
    if (appData.infra.dbStatus !== "ready") {
      return;
    }

    const controller = new AbortController();
    const runner = createCalendarSyncRunner({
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

  return { backfillState, refreshRevision };
}
