import {
  type DocumentSearchBackfillProgress,
  subscribeToPersistedDocuments,
} from "@tearleads/client-sdk";
import { useEffect, useReducer, useState } from "react";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";
import { createIncrementalIndexSyncRunner } from "./createIncrementalIndexSyncRunner";
import {
  INITIAL_SEARCH_BACKFILL_PROGRESS_THROTTLE_STATE,
  type SearchBackfillProgressThrottleEffect,
  type SearchBackfillProgressThrottleEvent,
  type SearchBackfillProgressThrottleState,
  transitionSearchBackfillProgressThrottle,
} from "./searchBackfillThrottleMachine";
import {
  INITIAL_SEARCH_BACKFILL_STATE,
  type SearchBackfillState,
  transitionSearchBackfillState,
} from "./searchQueryMachine";

const BACKFILL_PROGRESS_REFRESH_INTERVAL_MS = 500;

function createBackfillProgressRefresher(params: {
  readonly bumpProgressRefresh: () => void;
  readonly intervalMs: number;
  readonly isActive: () => boolean;
}): {
  readonly notifyProgress: (progress: DocumentSearchBackfillProgress) => void;
  readonly reset: () => void;
} {
  let state: SearchBackfillProgressThrottleState =
    INITIAL_SEARCH_BACKFILL_PROGRESS_THROTTLE_STATE;
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;

  const clearPendingTimer = () => {
    if (pendingTimer !== null) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
  };

  const applyEffect = (effect: SearchBackfillProgressThrottleEffect) => {
    switch (effect.type) {
      case "none":
        return;
      case "cancel-timer":
        clearPendingTimer();
        return;
      case "flush":
        clearPendingTimer();
        if (params.isActive()) {
          params.bumpProgressRefresh();
        }
        return;
      case "schedule":
        clearPendingTimer();
        pendingTimer = setTimeout(() => {
          pendingTimer = null;
          dispatch({ nowMs: Date.now(), type: "timer-fired" });
        }, effect.delayMs);
        return;
    }
  };

  const dispatch = (event: SearchBackfillProgressThrottleEvent) => {
    const next = transitionSearchBackfillProgressThrottle(state, event);
    state = next.state;
    applyEffect(next.effect);
  };

  return {
    notifyProgress: (progress) => {
      dispatch({
        intervalMs: params.intervalMs,
        nowMs: Date.now(),
        progress,
        type: "progress",
      });
    },
    reset: () => {
      dispatch({ type: "reset" });
    },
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

    let active = true;
    const controller = new AbortController();
    const progressRefresher = createBackfillProgressRefresher({
      bumpProgressRefresh: () =>
        setProgressRefreshRevision((value) => value + 1),
      intervalMs: BACKFILL_PROGRESS_REFRESH_INTERVAL_MS,
      isActive: () => active,
    });
    const runner =
      createIncrementalIndexSyncRunner<DocumentSearchBackfillProgress>({
        bumpRefresh: () => setRefreshRevision((value) => value + 1),
        dispatchBackfill,
        ensureIndex: (options) =>
          tearleads.containerContents.ensureDocumentSearchIndex(options),
        errorLogMessage: "Search: failed to backfill document index.",
        logError: (message, error) => appData.util.logError(message, error),
        onBeforeRun: () => progressRefresher.reset(),
        onDispose: () => progressRefresher.reset(),
        onProgress: (progress) => progressRefresher.notifyProgress(progress),
        onRunSettled: () => progressRefresher.reset(),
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
      active = false;
      runner.dispose();
      unsubscribe();
      window.removeEventListener("focus", handleWindowFocus);
      controller.abort();
    };
  }, [appData.infra.dbStatus, appData.util.logError, scopeKey, tearleads]);

  return { backfillState, progressRefreshRevision, refreshRevision };
}
