import type {
  ContainerDocumentQueries,
  PendingWriteQueueItem,
} from "@tearleads/client-sdk";
import { discardEngineDocumentLocalState } from "@tearleads/client-sdk/engine-workflows";
import { useCurrentWindow } from "@tearleads/windowing";
import { useCallback } from "react";
import { useIdentityEngineClient } from "../../../../providers/engine/useIdentityEngineClient";
import { EXPLORER_LABELS } from "../../labels";

/** What a queued entry's row menu runs once the user picks it. */
export interface WriteQueueActions {
  discardPendingWrites: (item: PendingWriteQueueItem) => void;
  retryPendingWrites: (item: PendingWriteQueueItem) => void;
}

export function useWriteQueueActions(
  documentQueries: ContainerDocumentQueries,
): WriteQueueActions {
  const engineClient = useIdentityEngineClient();
  const retryPendingWrites = useCallback(
    (item: PendingWriteQueueItem) => {
      void documentQueries
        .retryPendingWriteItem({
          localId: item.localId,
          namespace: item.namespace,
          objectKind: item.objectKind,
        })
        .catch(() => undefined)
        .finally(() => {
          void engineClient
            ?.dispatch({ method: "syncNow", resetBackoff: true })
            .catch(() => undefined);
        });
    },
    [documentQueries, engineClient],
  );

  const currentWindow = useCurrentWindow();
  const discardPendingWrites = useCallback(
    (item: PendingWriteQueueItem) => {
      if (item.remoteId === null) {
        return;
      }
      void discardEngineDocumentLocalState(
        engineClient,
        item.localId,
        item.remoteId,
      )
        .then(
          (discarded): "discarded" | "refused" =>
            discarded ? "discarded" : "refused",
          (): "failed" => "failed",
        )
        .then((outcome) => {
          if (outcome === "discarded") {
            return;
          }
          currentWindow?.showStatusMessage(
            outcome === "refused"
              ? EXPLORER_LABELS.writeQueueDiscardRefusedStatus
              : EXPLORER_LABELS.writeQueueDiscardFailedStatus,
          );
        })
        .finally(() => {
          void engineClient
            ?.dispatch({ method: "syncNow", resetBackoff: true })
            .catch(() => undefined);
        });
    },
    [currentWindow, engineClient],
  );
  return { discardPendingWrites, retryPendingWrites };
}
