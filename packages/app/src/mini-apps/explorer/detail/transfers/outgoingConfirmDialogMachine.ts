import type { PendingWriteQueueItem } from "@tearleads/client-sdk";
import { resolveWriteQueueEntryCapabilities } from "../../shared/syncAttentionPresentation";
import type {
  WriteQueueConfirmMode,
  WriteQueueDiscardMode,
} from "../sync/ExplorerWriteQueueConfirmDialog";
import { getWriteQueueItemKey } from "../sync/writeQueueItems";

export type OutgoingConfirmDialogState =
  | { readonly status: "idle" }
  | {
      readonly status: "cancel-move";
      readonly item: PendingWriteQueueItem;
    }
  | {
      readonly status: "confirm-place";
      readonly heldPath: string;
      readonly item: PendingWriteQueueItem;
    }
  | {
      readonly status: "discard";
      readonly item: PendingWriteQueueItem;
      readonly mode: WriteQueueDiscardMode;
    };

export type ActiveOutgoingConfirmDialogState = Exclude<
  OutgoingConfirmDialogState,
  { readonly status: "idle" }
>;

export type OutgoingConfirmDialogEvent =
  | { readonly type: "open-cancel-move"; readonly item: PendingWriteQueueItem }
  | {
      readonly type: "open-confirm-place";
      readonly heldPath: string;
      readonly item: PendingWriteQueueItem;
    }
  | {
      readonly type: "open-discard";
      readonly item: PendingWriteQueueItem;
      readonly mode: WriteQueueDiscardMode;
    }
  | { readonly type: "close" }
  | {
      readonly type: "reconcile";
      readonly writes: ReadonlyArray<PendingWriteQueueItem>;
    };

export const INITIAL_OUTGOING_CONFIRM_DIALOG_STATE: OutgoingConfirmDialogState =
  { status: "idle" };

function canCancelMove(item: PendingWriteQueueItem): boolean {
  const caps = resolveWriteQueueEntryCapabilities({
    billingBlocked: false,
    item,
  });
  return caps.canCancelDocumentMove || caps.canCancelContainerMove;
}

export function getOutgoingConfirmDialogMode(
  state: ActiveOutgoingConfirmDialogState,
): WriteQueueConfirmMode {
  switch (state.status) {
    case "cancel-move":
      return "cancel-move";
    case "confirm-place":
      return "confirm-place";
    case "discard":
      return state.mode;
  }
}

function reconcileOutgoingConfirmDialog(
  state: Extract<
    OutgoingConfirmDialogState,
    { readonly status: "cancel-move" | "confirm-place" }
  >,
  writes: ReadonlyArray<PendingWriteQueueItem>,
): OutgoingConfirmDialogState {
  const key = getWriteQueueItemKey(state.item);
  const live = writes.find((write) => getWriteQueueItemKey(write) === key);
  if (!live) return INITIAL_OUTGOING_CONFIRM_DIALOG_STATE;
  const stillValid =
    state.status === "cancel-move"
      ? canCancelMove(live)
      : live.heldPlace?.heldPath === state.heldPath;
  if (!stillValid) return INITIAL_OUTGOING_CONFIRM_DIALOG_STATE;
  return live === state.item ? state : { ...state, item: live };
}

export function transitionOutgoingConfirmDialog(
  state: OutgoingConfirmDialogState,
  event: OutgoingConfirmDialogEvent,
): OutgoingConfirmDialogState {
  switch (event.type) {
    case "open-cancel-move":
      return { item: event.item, status: "cancel-move" };
    case "open-confirm-place":
      return {
        heldPath: event.heldPath,
        item: event.item,
        status: "confirm-place",
      };
    case "open-discard":
      return { item: event.item, mode: event.mode, status: "discard" };
    case "close":
      return INITIAL_OUTGOING_CONFIRM_DIALOG_STATE;
    case "reconcile":
      return state.status === "cancel-move" || state.status === "confirm-place"
        ? reconcileOutgoingConfirmDialog(state, event.writes)
        : state;
  }
}
