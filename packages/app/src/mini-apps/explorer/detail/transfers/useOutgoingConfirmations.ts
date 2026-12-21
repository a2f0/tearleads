import type { PendingWriteQueueItem } from "@tearleads/client-sdk";
import { useCallback, useState } from "react";
import { resolveWriteQueueEntryCapabilities } from "../../shared/syncAttentionPresentation";
import type { ExplorerRecoveryActions } from "../recovery/useExplorerRecoveryDocumentActions";
import type { WriteQueueConfirmMode } from "../sync/ExplorerWriteQueueConfirmDialog";
import type { WriteQueueActions } from "../sync/useWriteQueueActions";
import { getWriteQueueItemKey } from "../sync/writeQueueItems";

export interface OutgoingConfirmRequest {
  readonly item: PendingWriteQueueItem;
  readonly mode: WriteQueueConfirmMode;
}

function canCancelMove(item: PendingWriteQueueItem): boolean {
  const caps = resolveWriteQueueEntryCapabilities({
    billingBlocked: false,
    item,
  });
  return caps.canCancelDocumentMove || caps.canCancelContainerMove;
}

/**
 * The open confirmation dialog. One about a move or a changed folder location
 * tracks the live entry and closes if the move ended or the verified path changed.
 */
export function useOutgoingConfirmRequest(
  writes: ReadonlyArray<PendingWriteQueueItem>,
) {
  const [request, setRequest] = useState<OutgoingConfirmRequest | null>(null);
  if (request?.mode !== "cancel-move" && request?.mode !== "confirm-place") {
    return [request, setRequest] as const;
  }
  const key = getWriteQueueItemKey(request.item);
  const item = writes.find((write) => getWriteQueueItemKey(write) === key);
  const valid =
    request.mode === "cancel-move"
      ? Boolean(item && canCancelMove(item))
      : Boolean(
          item?.heldPlace &&
            item.heldPlace.heldPath === request.item.heldPlace?.heldPath,
        );
  if (item && valid) {
    return [{ ...request, item }, setRequest] as const;
  }
  setRequest(null);
  return [null, setRequest] as const;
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

function dispatchOutgoingConfirmRequest(
  request: OutgoingConfirmRequest,
  deps: {
    readonly cancelMove: (item: PendingWriteQueueItem) => void;
    readonly discardPendingWrites: WriteQueueActions["discardPendingWrites"];
    readonly recoveryActions?: ExplorerRecoveryActions | undefined;
  },
): void {
  const { cancelMove, discardPendingWrites, recoveryActions } = deps;
  switch (request.mode) {
    case "cancel-move":
      cancelMove(request.item);
      return;
    case "confirm-place": {
      const heldPath = request.item.heldPlace?.heldPath;
      if (recoveryActions && heldPath) {
        void recoveryActions.confirmHeldPlace({
          heldPath,
          localId: request.item.localId,
          objectKind: request.item.objectKind,
        });
      }
      return;
    }
    case "local-copy":
      void recoveryActions?.discardLocalDocument(
        request.item.localId,
        "local-copy",
      );
      return;
    case "blocked-folder":
      void recoveryActions?.discardBlockedContainerCreate(request.item.localId);
      return;
    default:
      discardPendingWrites(request.item);
  }
}

export function useOutgoingConfirmExecution(params: {
  discardPendingWrites: WriteQueueActions["discardPendingWrites"];
  recoveryActions?: ExplorerRecoveryActions | undefined;
}) {
  const { discardPendingWrites, recoveryActions } = params;
  const cancelMove = useOutgoingCancelMove(recoveryActions);
  return useCallback(
    (request: OutgoingConfirmRequest) =>
      dispatchOutgoingConfirmRequest(request, {
        cancelMove,
        discardPendingWrites,
        recoveryActions,
      }),
    [cancelMove, discardPendingWrites, recoveryActions],
  );
}
