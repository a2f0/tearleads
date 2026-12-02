import type {
  DocumentIndexState,
  DocumentSearchBackfillProgress,
} from "@tearleads/client-sdk";
import { useEffect, useState } from "react";
import { useTearleadsExternalValue } from "../../../providers/sdk/useTearleadsSubscription";
import { useDocumentIndexes } from "../../../stores/device-first/useDocumentIndex";
import {
  INITIAL_SEARCH_BACKFILL_PROGRESS_THROTTLE_STATE,
  type SearchBackfillProgressThrottleEffect,
  type SearchBackfillProgressThrottleEvent,
  type SearchBackfillProgressThrottleState,
  transitionSearchBackfillProgressThrottle,
} from "./searchBackfillThrottleMachine";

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
 * The local search index for the active scope, which the SDK keeps current in
 * the background: its indexing state, `refreshRevision`, which advances when
 * queries should run again, and `progressRefreshRevision`, bumped (throttled)
 * while an initial pass indexes batches so active queries show newly indexed
 * matches before it finishes.
 */
export function useSearchIndexBackfill(): {
  readonly backfillState: DocumentIndexState;
  readonly progressRefreshRevision: number;
  readonly refreshRevision: number;
} {
  const documentIndexes = useDocumentIndexes();
  const { revision: refreshRevision, state: backfillState } =
    useTearleadsExternalValue(
      documentIndexes.subscribe,
      () => documentIndexes.getSnapshot().search,
    );
  const [progressRefreshRevision, setProgressRefreshRevision] = useState(0);

  // Throttle from the index's own notifications, not from rendered state, so
  // every progress report reaches the throttle when it happens.
  useEffect(() => {
    let active = true;
    const progressRefresher = createBackfillProgressRefresher({
      bumpProgressRefresh: () =>
        setProgressRefreshRevision((value) => value + 1),
      intervalMs: BACKFILL_PROGRESS_REFRESH_INTERVAL_MS,
      isActive: () => active,
    });
    let observed: DocumentIndexState | null = null;
    const observe = () => {
      const { state } = documentIndexes.getSnapshot().search;
      if (state === observed) {
        return;
      }
      observed = state;
      if (state.status === "indexing") {
        progressRefresher.notifyProgress(state);
      } else {
        progressRefresher.reset();
      }
    };
    const unsubscribe = documentIndexes.subscribe(observe);
    observe();
    return () => {
      active = false;
      unsubscribe();
      progressRefresher.reset();
    };
  }, [documentIndexes]);

  return { backfillState, progressRefreshRevision, refreshRevision };
}
