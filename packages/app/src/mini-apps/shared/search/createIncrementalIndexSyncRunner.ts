import { unknownErrorMessage } from "../../../utils/unknownErrorMessage";

export interface IncrementalIndexBackfillProgress {
  readonly indexedCount: number;
  readonly totalCount: number;
}

export interface IncrementalIndexBackfillStatus
  extends IncrementalIndexBackfillProgress {
  readonly aborted: boolean;
  readonly indexedThisRun: number;
}

export type IncrementalIndexBackfillEvent =
  | {
      readonly indexedCount: number;
      readonly totalCount: number;
      readonly type: "complete";
    }
  | { readonly message: string; readonly type: "fail" }
  | {
      readonly indexedCount: number;
      readonly totalCount: number;
      readonly type: "progress";
    }
  | { readonly type: "reset" };

export interface IncrementalIndexSyncRunnerParams<
  TProgress extends IncrementalIndexBackfillProgress,
> {
  readonly bumpRefresh: () => void;
  readonly dispatchBackfill: (event: IncrementalIndexBackfillEvent) => void;
  readonly ensureIndex: (options: {
    readonly onProgress?: (progress: TProgress) => void;
    readonly signal: AbortSignal;
  }) => Promise<IncrementalIndexBackfillStatus>;
  readonly errorLogMessage: string;
  readonly logError: (message: string, error: unknown) => void;
  readonly onBeforeRun?: () => void;
  readonly onDispose?: () => void;
  readonly onProgress?: (progress: TProgress) => void;
  readonly onRunSettled?: () => void;
  readonly signal: AbortSignal;
}

function handleIncrementalSyncResult(params: {
  readonly bumpRefresh: () => void;
  readonly dispatchBackfill: (event: IncrementalIndexBackfillEvent) => void;
  readonly forceRefresh: boolean;
  readonly reportProgress: boolean;
  readonly status: IncrementalIndexBackfillStatus;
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

/**
 * Single-flight coalescing runner for incremental local SQLite index syncs
 * (FTS5 search and calendar projections).
 */
export function createIncrementalIndexSyncRunner<
  TProgress extends IncrementalIndexBackfillProgress,
>(
  params: IncrementalIndexSyncRunnerParams<TProgress>,
): {
  readonly dispose: () => void;
  readonly isActive: () => boolean;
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
    params.onBeforeRun?.();
    void params
      .ensureIndex({
        ...(options.reportProgress
          ? {
              onProgress: (progress) => {
                if (!active) return;
                params.dispatchBackfill({
                  indexedCount: progress.indexedCount,
                  totalCount: progress.totalCount,
                  type: "progress",
                });
                params.onProgress?.(progress);
              },
            }
          : {}),
        signal: params.signal,
      })
      .then((status) => {
        if (!active) return;
        handleIncrementalSyncResult({
          bumpRefresh: params.bumpRefresh,
          dispatchBackfill: params.dispatchBackfill,
          forceRefresh: options.forceRefresh,
          reportProgress: options.reportProgress,
          status,
        });
      })
      .catch((error) => {
        if (!active) return;
        params.logError(params.errorLogMessage, error);
        params.dispatchBackfill({
          message: unknownErrorMessage(error),
          type: "fail",
        });
      })
      .finally(() => {
        params.onRunSettled?.();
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
      params.onDispose?.();
    },
    isActive: () => active,
    schedule,
  };
}
