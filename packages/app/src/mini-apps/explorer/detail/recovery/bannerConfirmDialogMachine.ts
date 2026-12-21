export type BannerConfirmDialogState =
  | { readonly status: "idle" }
  | { readonly status: "cancel-move"; readonly documentId: string }
  | {
      readonly status: "confirm-place";
      readonly documentId: string;
      readonly heldPath: string;
    };

export type BannerConfirmDialogEvent =
  | { readonly type: "open-cancel-move"; readonly documentId: string }
  | {
      readonly type: "open-confirm-place";
      readonly documentId: string;
      readonly heldPath: string;
    }
  | { readonly type: "close" }
  | {
      readonly type: "reconcile";
      readonly canCancelMove: boolean;
      readonly canConfirmHeldPlace: boolean;
      readonly documentId: string;
      readonly hasControls: boolean;
      readonly heldPath: string | null;
    };

export const INITIAL_BANNER_CONFIRM_DIALOG_STATE: BannerConfirmDialogState = {
  status: "idle",
};

export function transitionBannerConfirmDialog(
  state: BannerConfirmDialogState,
  event: BannerConfirmDialogEvent,
): BannerConfirmDialogState {
  switch (event.type) {
    case "open-cancel-move":
      return { documentId: event.documentId, status: "cancel-move" };
    case "open-confirm-place":
      return {
        documentId: event.documentId,
        heldPath: event.heldPath,
        status: "confirm-place",
      };
    case "close":
      return INITIAL_BANNER_CONFIRM_DIALOG_STATE;
    case "reconcile": {
      if (!event.hasControls) return INITIAL_BANNER_CONFIRM_DIALOG_STATE;
      if (state.status === "cancel-move") {
        return state.documentId === event.documentId && event.canCancelMove
          ? state
          : INITIAL_BANNER_CONFIRM_DIALOG_STATE;
      }
      if (state.status === "confirm-place") {
        return state.documentId === event.documentId &&
          state.heldPath === event.heldPath &&
          event.canConfirmHeldPlace
          ? state
          : INITIAL_BANNER_CONFIRM_DIALOG_STATE;
      }
      return state;
    }
  }
}
