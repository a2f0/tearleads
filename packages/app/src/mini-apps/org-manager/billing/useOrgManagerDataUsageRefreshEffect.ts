import type { EngineWasmSyncStatus } from "@tearleads/client-sdk";
import { useEffect, useRef } from "react";
import { hasBackgroundHttpInFlight } from "../../../providers/engine/sync/engineSyncWork";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import type { DataUsageRefreshOptions } from "../refresh";

interface DataUsageRefreshInput {
  readonly enabled: boolean;
  readonly refreshDataUsage: (
    options?: DataUsageRefreshOptions,
  ) => Promise<void>;
  readonly visible: boolean;
}

const DATA_USAGE_SYNC_SETTLE_QUIET_MS = 100;

type DataUsageQuietScheduler = (
  callback: () => void,
  delayMs: number,
) => () => void;

function scheduleDataUsageQuietWindow(
  callback: () => void,
  delayMs: number,
): () => void {
  const timeout = setTimeout(callback, delayMs);
  return () => clearTimeout(timeout);
}

export function hasPendingEngineSyncWork(
  status: EngineWasmSyncStatus | null,
): boolean {
  if (status?.lifecycle !== "active" || !status.authenticated) {
    return false;
  }
  return (
    hasBackgroundHttpInFlight(status) ||
    status.discoveryHttpInFlight === true ||
    status.pendingDocumentSyncs.length > 0 ||
    status.pendingAttachmentSyncs.length > 0 ||
    status.rootRefreshInProgress === true
  );
}

export async function refreshDataUsageOnEntry(input: {
  readonly cancelled: () => boolean;
  readonly readPending: () => boolean;
  readonly refreshDataUsage: DataUsageRefreshInput["refreshDataUsage"];
}): Promise<void> {
  await input.refreshDataUsage({
    clearError: false,
    localOnly: true,
    manageLoading: false,
  });
  if (input.cancelled() || input.readPending()) {
    return;
  }
  await input.refreshDataUsage({ clearError: true, manageLoading: false });
}

export function createDataUsageSyncSettleController(input: {
  readonly onSettled: () => void;
  readonly readPending: () => boolean;
  readonly schedule?: DataUsageQuietScheduler;
}): {
  readonly dispose: () => void;
  readonly observe: (pending: boolean) => void;
} {
  const schedule = input.schedule ?? scheduleDataUsageQuietWindow;
  let cancelScheduled: (() => void) | null = null;
  let disposed = false;
  let previouslyPending = false;

  const cancelSettle = () => {
    cancelScheduled?.();
    cancelScheduled = null;
  };

  return {
    dispose: () => {
      disposed = true;
      cancelSettle();
    },
    observe: (pending) => {
      const shouldSettle = previouslyPending && !pending;
      previouslyPending = pending;
      if (pending) {
        cancelSettle();
        return;
      }
      if (!shouldSettle) {
        return;
      }
      cancelSettle();
      cancelScheduled = schedule(() => {
        cancelScheduled = null;
        if (!disposed && !input.readPending()) {
          input.onSettled();
        }
      }, DATA_USAGE_SYNC_SETTLE_QUIET_MS);
    },
  };
}

/** Paints local usage on entry, then reconciles after entry or sync settles. */
export function useOrgManagerDataUsageRefreshEffect({
  enabled,
  refreshDataUsage,
  visible,
}: DataUsageRefreshInput): void {
  const engineClient = useIdentityEngineClient();
  const pendingRef = useRef(false);

  useEffect(() => {
    if (!enabled || !visible) {
      return;
    }
    let cancelled = false;
    void refreshDataUsageOnEntry({
      cancelled: () => cancelled,
      readPending: () => pendingRef.current,
      refreshDataUsage,
    });
    return () => {
      cancelled = true;
    };
  }, [enabled, refreshDataUsage, visible]);

  useEffect(() => {
    if (!enabled || !visible || !engineClient) {
      pendingRef.current = false;
      return;
    }

    let cancelled = false;
    const settleController = createDataUsageSyncSettleController({
      onSettled: () => {
        void refreshDataUsage({ clearError: true, manageLoading: false });
      },
      readPending: () => pendingRef.current,
    });
    const applyStatus = (status: EngineWasmSyncStatus | null) => {
      if (cancelled) return;
      const pending = hasPendingEngineSyncWork(status);
      pendingRef.current = pending;
      settleController.observe(pending);
    };
    const unsubscribe = engineClient.onSyncStatus(applyStatus);
    void engineClient
      .dispatch({ method: "syncStatus" })
      .then((res) => {
        if (res.kind === "syncStatus") applyStatus(res.status);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      settleController.dispose();
      unsubscribe();
    };
  }, [enabled, engineClient, refreshDataUsage, visible]);
}
