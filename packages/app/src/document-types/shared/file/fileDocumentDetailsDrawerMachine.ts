export type FileDocumentDetailsDrawerState =
  | { readonly status: "collapsed" }
  | { readonly openedForEdit: boolean; readonly status: "expanded" };

export type FileDocumentDetailsDrawerEvent =
  | { readonly type: "editing-started" }
  | { readonly type: "editing-ended" }
  | { readonly type: "toggled" }
  | { readonly type: "document-switched" };

const COLLAPSED_DRAWER: FileDocumentDetailsDrawerState = {
  status: "collapsed",
};

export function initialFileDocumentDetailsDrawerState(
  isEditing: boolean,
): FileDocumentDetailsDrawerState {
  return isEditing
    ? { openedForEdit: true, status: "expanded" }
    : COLLAPSED_DRAWER;
}

/**
 * Pure transition function for the mobile compact file details drawer.
 *
 * The drawer starts collapsed so a previewed PDF, photo, video, audio track, or
 * text file owns the screen when opened. Entering edit mode auto-expands it so
 * the File Name rename input is immediately reachable; finishing edit collapses
 * it back only when edit was what opened it. Switching documents resets to
 * collapsed.
 */
export function transitionFileDocumentDetailsDrawer(
  state: FileDocumentDetailsDrawerState,
  event: FileDocumentDetailsDrawerEvent,
): FileDocumentDetailsDrawerState {
  switch (event.type) {
    case "editing-started":
      return state.status === "expanded"
        ? state
        : { openedForEdit: true, status: "expanded" };
    case "editing-ended":
      return state.status === "expanded" && state.openedForEdit
        ? COLLAPSED_DRAWER
        : state;
    case "toggled":
      return state.status === "expanded"
        ? COLLAPSED_DRAWER
        : { openedForEdit: false, status: "expanded" };
    case "document-switched":
      return state.status === "collapsed" ? state : COLLAPSED_DRAWER;
  }
}
