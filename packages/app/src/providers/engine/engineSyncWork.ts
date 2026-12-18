import type { EngineWasmSyncStatus } from "@tearleads/client-sdk";

/**
 * Counts in-flight HTTP operations owned by background sync passes rather than
 * caller-initiated foreground workflows (`activeForegroundWorkflowIds`).
 *
 * `WasmSyncDriverState` records one entry in `activeHttpRequestIds` for every
 * in-flight HTTP operation and one entry in `activeForegroundWorkflowIds` for
 * every foreground concurrent or exclusive workflow, so their difference is the
 * number of non-foreground HTTP operations currently executing. Falls back to
 * `pendingHttpRequestId` for minimal test fixtures that omit the id arrays.
 */
export function countBackgroundHttpInFlight(
  status: EngineWasmSyncStatus,
): number {
  if (status.activeHttpRequestIds !== undefined) {
    const foregroundCount = status.activeForegroundWorkflowIds?.length ?? 0;
    return Math.max(0, status.activeHttpRequestIds.length - foregroundCount);
  }
  return status.pendingHttpRequestId !== null ? 1 : 0;
}

/** Whether at least one background (non-foreground) sync HTTP request is in flight. */
export function hasBackgroundHttpInFlight(
  status: EngineWasmSyncStatus,
): boolean {
  return countBackgroundHttpInFlight(status) > 0;
}
