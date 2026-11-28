import { subscribeToPersistedDocuments } from "@tearleads/client-sdk";
import { useEffect, useReducer, useState } from "react";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";
import { unknownErrorMessage } from "../../../utils/unknownErrorMessage";
import {
  INITIAL_SEARCH_BACKFILL_STATE,
  type SearchBackfillState,
  transitionSearchBackfillState,
} from "../model/searchStateMachine";

/**
 * Lazily ensure and backfill the encrypted FTS5 search index for the active
 * database scope, and bump `refreshRevision` whenever backfill or live
 * document writes commit new searchable content.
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
    let active = true;

    void tearleads.containerContents
      .ensureDocumentSearchIndex({
        onProgress: (progress) => {
          if (active) {
            dispatchBackfill({
              indexedCount: progress.indexedCount,
              totalCount: progress.totalCount,
              type: "progress",
            });
          }
        },
        signal: controller.signal,
      })
      .then((status) => {
        if (!active) {
          return;
        }
        if (status.aborted) {
          dispatchBackfill({ type: "reset" });
          return;
        }
        dispatchBackfill({
          indexedCount: status.indexedCount,
          totalCount: status.totalCount,
          type: "complete",
        });
        if (status.indexedThisRun > 0) {
          setRefreshRevision((value) => value + 1);
        }
      })
      .catch((error) => {
        if (active) {
          appData.util.logError(
            "Search: failed to backfill document index.",
            error,
          );
          dispatchBackfill({
            message: unknownErrorMessage(error),
            type: "fail",
          });
        }
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [appData.infra.dbStatus, appData.util.logError, scopeKey, tearleads]);

  useEffect(() => {
    return subscribeToPersistedDocuments(scopeKey, () => {
      setRefreshRevision((value) => value + 1);
    });
  }, [scopeKey]);

  return { backfillState, refreshRevision };
}
