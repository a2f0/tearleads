import type {
  EngineDocumentSessionSnapshot,
  EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import type { EngineClient } from "../../engine";
import { subscribeEngineSliceUpdates } from "../engineSliceUpdates";
import { isEngineSyncReady } from "../engineSyncStatus";
import { buildOpenSessionParams } from "./engineDocumentOpen";
import type { EngineDocumentStoreState } from "./engineDocumentStoreState";

export function attachEngineDocumentSubscriptions(
  client: EngineClient,
  localId: string,
  state: EngineDocumentStoreState,
  on: {
    readonly applySessionSnapshot: (
      session: EngineDocumentSessionSnapshot,
    ) => void;
    readonly emit: () => void;
    readonly onSynced: () => void;
    readonly onSyncReady: () => void;
  },
): void {
  const { applySessionSnapshot, emit, onSynced, onSyncReady } = on;
  if (!state.unsubscribeSyncStatus) {
    let active = true;
    const applySyncStatus = (status: {
      readonly authenticated: boolean;
      readonly lifecycle: EngineWasmSyncStatus["lifecycle"];
      readonly pendingAttachmentSyncs: ReadonlyArray<{
        readonly documentId: string;
        readonly localId: string;
      }>;
      readonly pendingDocumentSyncs: ReadonlyArray<{
        readonly documentId: string;
        readonly localId: string;
      }>;
    }) => {
      if (!active) return;
      const docId = state.config.documentId ?? state.snapshot.documentId;
      const matchesDoc = (p: {
        readonly documentId: string;
        readonly localId: string;
      }) => p.localId === localId || (docId !== null && p.documentId === docId);
      const nextSyncing =
        status.pendingDocumentSyncs.some(matchesDoc) ||
        status.pendingAttachmentSyncs.some(matchesDoc);
      if (nextSyncing !== state.syncing) {
        state.syncing = nextSyncing;
        state.snapshot = { ...state.snapshot, syncing: nextSyncing };
        emit();
        if (!nextSyncing) onSynced();
      }
      if (isEngineSyncReady(status)) onSyncReady();
    };
    const unsubscribe = client.onSyncStatus(applySyncStatus);
    state.unsubscribeSyncStatus = () => {
      active = false;
      unsubscribe();
    };
    const scope = state.runtime.state.domainScope;
    void client
      .dispatch({ method: "syncStatus" })
      .then((res) => {
        // An answer from before another sign-in says nothing about its sync.
        const isCurrent = state.runtime.state.domainScope === scope;
        if (res.kind === "syncStatus" && isCurrent) {
          applySyncStatus(res.status);
        }
      })
      .catch(() => undefined);
  }
  if (!state.unsubscribeSlice) {
    state.unsubscribeSlice = subscribeEngineSliceUpdates(
      client,
      "document-session",
      (sliceState) => {
        if (state.sessionState.status !== "open") return;
        if (sliceState.document === null) return;
        const activeSessionId = state.sessionState.sessionId;
        const refreshSeq = ++state.sliceRefreshSeq;
        void client
          .dispatch({
            method: "openDocumentSession",
            params: buildOpenSessionParams(localId, state, false),
          })
          .then((res) => {
            if (
              res.kind === "documentSessionSnapshot" &&
              refreshSeq === state.sliceRefreshSeq &&
              state.sessionState.status === "open" &&
              state.sessionState.sessionId === activeSessionId
            ) {
              applySessionSnapshot(res.snapshot);
            }
          })
          .catch(() => undefined);
      },
      { localId },
    );
  }
}
