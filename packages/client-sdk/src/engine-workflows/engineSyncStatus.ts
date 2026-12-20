import type { EngineWasmSyncStatus } from "@tearleads/core/engine-wasm";

/** Whether sync runs for a signed-in user, so that it works on requests. */
export function isEngineSyncReady(
  status: Pick<EngineWasmSyncStatus, "authenticated" | "lifecycle">,
): boolean {
  return status.lifecycle === "active" && status.authenticated;
}

/**
 * Whether sync is failing with nothing for the user to act on: the server could
 * not be reached, returned a transient error, or the session is renewing, and
 * the engine keeps retrying. A refusal sets `primaryAttention` instead.
 */
export function isEngineSyncRetrying(status: EngineWasmSyncStatus): boolean {
  return (
    isEngineSyncReady(status) &&
    status.primaryAttention === null &&
    status.sessionStanding !== "sign_in_required" &&
    (Object.keys(status.lastLaneErrors ?? {}).length > 0 ||
      status.sessionStanding === "renewing")
  );
}

/**
 * Whether the engine has nothing left to send or fetch for a document. A
 * document without a server id (`documentId` null) is still to be created, so
 * it waits for sync as a whole to stop failing.
 */
export function isEngineDocumentSyncSettled(
  status: EngineWasmSyncStatus,
  localId: string,
  documentId: string | null,
): boolean {
  if (!isEngineSyncReady(status)) {
    return true;
  }
  if (
    status.pendingHttpRequestId !== null ||
    status.rootRefreshInProgress === true ||
    status.discoveryHttpInFlight === true
  ) {
    return false;
  }
  if (documentId === null) {
    return (
      status.primaryAttention === null &&
      status.sessionStanding !== "sign_in_required" &&
      Object.keys(status.lastLaneErrors ?? {}).length === 0 &&
      !isEngineSyncRetrying(status)
    );
  }
  const matches = (entry: {
    readonly documentId: string;
    readonly localId: string;
  }) => entry.localId === localId || entry.documentId === documentId;
  return (
    !status.pendingDocumentSyncs.some(matches) &&
    !status.pendingAttachmentSyncs.some(matches)
  );
}
