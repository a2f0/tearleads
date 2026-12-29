export type FileDocumentDetailsDrawerState =
  | { readonly status: "collapsed" }
  | { readonly openedForEdit: boolean; readonly status: "expanded" };

export type FileDocumentDetailsDrawerEvent =
  | { readonly type: "toggled" }
  | { readonly type: "editing-started" }
  | { readonly type: "editing-ended" }
  | { readonly type: "document-switched" };

export const INITIAL_FILE_DOCUMENT_DETAILS_DRAWER_STATE: FileDocumentDetailsDrawerState =
  {
    status: "collapsed",
  };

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
    case "toggled":
      return state.status === "expanded"
        ? INITIAL_FILE_DOCUMENT_DETAILS_DRAWER_STATE
        : { openedForEdit: false, status: "expanded" };
    case "editing-started":
      return state.status === "expanded"
        ? state
        : { openedForEdit: true, status: "expanded" };
    case "editing-ended":
      return state.status === "expanded" && state.openedForEdit
        ? INITIAL_FILE_DOCUMENT_DETAILS_DRAWER_STATE
        : state;
    case "document-switched":
      return state.status === "collapsed"
        ? state
        : INITIAL_FILE_DOCUMENT_DETAILS_DRAWER_STATE;
  }
}
