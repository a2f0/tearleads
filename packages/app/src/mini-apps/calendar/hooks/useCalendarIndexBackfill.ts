import {
  type DocumentCalendarBackfillProgress,
  subscribeToPersistedDocuments,
} from "@tearleads/client-sdk";
import { useEffect, useReducer, useState } from "react";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";
import { createIncrementalIndexSyncRunner } from "../../shared/search/createIncrementalIndexSyncRunner";
import {
  type CalendarBackfillState,
  INITIAL_CALENDAR_BACKFILL_STATE,
  transitionCalendarBackfillState,
} from "../model/calendarBackfillMachine";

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
    const runner =
      createIncrementalIndexSyncRunner<DocumentCalendarBackfillProgress>({
        bumpRefresh: () => setRefreshRevision((value) => value + 1),
        dispatchBackfill,
        ensureIndex: (options) =>
          tearleads.containerContents.ensureDocumentCalendarIndex(options),
        errorLogMessage: "Calendar: failed to backfill document index.",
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
