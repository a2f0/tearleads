export type NoteAttachmentsDrawerState =
  { readonly status: "collapsed" } | { readonly status: "expanded" };

export type NoteAttachmentsDrawerEvent =
  | { readonly hasAttachments: boolean; readonly type: "toggled" }
  | { readonly type: "attachments-added" }
  | { readonly type: "attachments-cleared" }
  | { readonly type: "document-switched" };

export const INITIAL_NOTE_ATTACHMENTS_DRAWER_STATE: NoteAttachmentsDrawerState =
  {
    status: "collapsed",
  };

/**
 * Pure transition function for the mobile compact attachments drawer.
 *
 * The drawer starts collapsed so a note keeps the screen when opened. Adding
 * attachments expands it so newly attached files are immediately visible;
 * switching notes or removing the last attachment returns it to collapsed.
 */
export function transitionNoteAttachmentsDrawer(
  state: NoteAttachmentsDrawerState,
  event: NoteAttachmentsDrawerEvent,
): NoteAttachmentsDrawerState {
  switch (event.type) {
    case "toggled":
      if (state.status === "expanded") {
        return INITIAL_NOTE_ATTACHMENTS_DRAWER_STATE;
      }
      return event.hasAttachments ? { status: "expanded" } : state;
    case "attachments-added":
      return state.status === "expanded" ? state : { status: "expanded" };
    case "attachments-cleared":
    case "document-switched":
      return state.status === "collapsed"
        ? state
        : INITIAL_NOTE_ATTACHMENTS_DRAWER_STATE;
  }
}
