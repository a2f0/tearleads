import type { DocumentSummary } from "@tearleads/client-sdk";
import { useCallback } from "react";
import { useTearleadsExternalValue } from "../../../providers/sdk/useTearleadsSubscription";
import { explorerDocumentQueryContainerId } from "../../../stores/explorer/orphanedDocuments";
import {
  cancelExplorerRefresh,
  explorerRefreshState,
  runExplorerRefresh,
  subscribeExplorerRefresh,
} from "../model/explorerRefreshRuns";
import type { ExplorerModelExplorer } from "./explorerModelTypes";
import { useExplorerViewProjectionSync } from "./useExplorerViewProjectionSync";

/**
 * Device-first interaction state for the explorer.
 *
 * Document summaries come from the local projection view (Layer A) and are kept
 * fresh by the background reconciler (Layer B). This hook no longer drives any
 * network from a render effect — it only tells the view which container is
 * active and merges the cached/reconciled summaries into the view model.
 */
export function useExplorerInteractionState(params: {
  activeContainerId: string | null;
  explorer: ExplorerModelExplorer;
  logError: (message: string | Error, cause?: unknown) => void;
  mergeDocumentSummaries: (
    nextDocuments: ReadonlyArray<DocumentSummary>,
  ) => void;
  onDocumentLinksChanged: (changedContainerIds: Iterable<string>) => void;
}) {
  const {
    activeContainerId,
    explorer,
    logError,
    mergeDocumentSummaries,
    onDocumentLinksChanged,
  } = params;
  const { reconciler, view } = explorer;

  useExplorerViewProjectionSync({
    activeContainerId: explorerDocumentQueryContainerId(activeContainerId),
    mergeDocumentSummaries,
    onDocumentLinksChanged,
    view,
  });

  return useExplorerRefreshActions(reconciler, logError);
}

/**
 * Refresh, Rebuild and the open catch-up drive the reconciler's sweeps,
 * which run one at a time at the service layer. Route them through one run
 * here too, shared by every Explorer window of this scope
 * (`explorerRefreshRuns.ts`), so Refresh and Rebuild are disabled (via
 * isRefreshing) for the whole sweep in every window.
 *
 * Refresh is the catch-up a reconnect runs (`catchUpNow`): it recovers a
 * change whose realtime hint was lost, and reads no document on a quiet
 * tree. Rebuild (`reconcileNow`) then syncs every listed document too, at a
 * cost that grows with the account, so it is offered only as a repair in
 * Sync Lanes.
 *
 * Cancelling withdraws Explorer from the sweep at once. The reconciler stops
 * the sweep at its next safe boundary only if no other caller, such as the
 * reconnect catch-up, still waits on it.
 */
export function useExplorerRefreshActions(
  reconciler: ExplorerModelExplorer["reconciler"],
  logError: (message: string | Error, cause?: unknown) => void,
) {
  const subscribe = useCallback(
    (listener: () => void) => subscribeExplorerRefresh(reconciler, listener),
    [reconciler],
  );
  const state = useTearleadsExternalValue(subscribe, () =>
    explorerRefreshState(reconciler),
  );

  const handleRefresh = useCallback(
    (): Promise<boolean> =>
      runExplorerRefresh({
        key: reconciler,
        logError,
        scope: "catch-up",
        sweep: (signal) => reconciler.catchUpNow({ signal }),
      }),
    [logError, reconciler],
  );

  const handleRebuild = useCallback(
    (): Promise<boolean> =>
      runExplorerRefresh({
        key: reconciler,
        logError,
        scope: "full",
        sweep: (signal) => reconciler.reconcileNow({ signal }),
      }),
    [logError, reconciler],
  );

  const handleOpenCatchup = useCallback(
    (): Promise<boolean> =>
      runExplorerRefresh({
        key: reconciler,
        logError,
        scope: "root",
        sweep: (signal) => reconciler.reconcileRootContainersNow({ signal }),
      }),
    [logError, reconciler],
  );

  const handleCancelRefresh = useCallback(() => {
    cancelExplorerRefresh(reconciler);
  }, [reconciler]);

  return {
    handleCancelRefresh,
    handleOpenCatchup,
    handleRebuild,
    handleRefresh,
    isRefreshing: state.status === "refreshing",
    refreshError: state.status === "failed" ? state.message : null,
  };
}
