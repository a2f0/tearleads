import type { PendingWriteQueueItem } from "@tearleads/client-sdk";
import { useCallback, useEffect, useReducer } from "react";
import type { ExplorerRecoveryActions } from "../recovery/useExplorerRecoveryDocumentActions";
import type { WriteQueueActions } from "../sync/useWriteQueueActions";
import {
  type ActiveOutgoingConfirmDialogState,
  INITIAL_OUTGOING_CONFIRM_DIALOG_STATE,
  transitionOutgoingConfirmDialog,
} from "./outgoingConfirmDialogMachine";

/**
 * The open confirmation dialog. One about a move or a changed folder location
 * tracks the live entry and closes if the move ended or the verified path changed.
 */
export function useOutgoingConfirmRequest(
  writes: ReadonlyArray<PendingWriteQueueItem>,
) {
  const [dialog, dispatch] = useReducer(
    transitionOutgoingConfirmDialog,
    INITIAL_OUTGOING_CONFIRM_DIALOG_STATE,
  );
  const effective = transitionOutgoingConfirmDialog(dialog, {
    type: "reconcile",
    writes,
  });
  useEffect(() => {
    dispatch({ type: "reconcile", writes });
  }, [writes]);
  return [effective, dispatch] as const;
}

function useOutgoingCancelMove(
  recoveryActions: ExplorerRecoveryActions | undefined,
) {
  return useCallback(
    (item: PendingWriteQueueItem) => {
      if (!recoveryActions) return;
      if (item.objectKind === "container") {
        void recoveryActions.cancelContainerMove(item.localId);
      } else if (item.objectKind === "document") {
        void recoveryActions.cancelDocumentMove(item.localId);
      }
    },
    [recoveryActions],
  );
}

export function dispatchOutgoingConfirmRequest(
  dialog: ActiveOutgoingConfirmDialogState,
  deps: {
    readonly cancelMove: (item: PendingWriteQueueItem) => void;
    readonly discardPendingWrites: WriteQueueActions["discardPendingWrites"];
    readonly recoveryActions?: ExplorerRecoveryActions | undefined;
  },
): void {
  const { cancelMove, discardPendingWrites, recoveryActions } = deps;
  switch (dialog.status) {
    case "cancel-move":
      cancelMove(dialog.item);
      return;
    case "confirm-place":
      if (recoveryActions) {
        void recoveryActions.confirmHeldPlace({
          heldPath: dialog.heldPath,
          localId: dialog.item.localId,
          objectKind: dialog.item.objectKind,
        });
      }
      return;
    case "discard":
      switch (dialog.mode) {
        case "local-copy":
          void recoveryActions?.discardLocalDocument(
            dialog.item.localId,
            "local-copy",
          );
          return;
        case "blocked-folder":
          void recoveryActions?.discardBlockedContainerCreate(
            dialog.item.localId,
          );
          return;
        default:
          discardPendingWrites(dialog.item);
      }
  }
}

export function useOutgoingConfirmExecution(params: {
  discardPendingWrites: WriteQueueActions["discardPendingWrites"];
  recoveryActions?: ExplorerRecoveryActions | undefined;
}) {
  const { discardPendingWrites, recoveryActions } = params;
  const cancelMove = useOutgoingCancelMove(recoveryActions);
  return useCallback(
    (dialog: ActiveOutgoingConfirmDialogState) =>
      dispatchOutgoingConfirmRequest(dialog, {
        cancelMove,
        discardPendingWrites,
        recoveryActions,
      }),
    [cancelMove, discardPendingWrites, recoveryActions],
  );
}
