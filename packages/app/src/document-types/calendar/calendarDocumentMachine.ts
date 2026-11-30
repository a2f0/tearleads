/**
 * Explicit UI state machine for the standalone Calendar document view in
 * Explorer. Keeps creation, editing, and delete confirmation mutually
 * exclusive and closes stale targets if write access is lost or another peer
 * removes the open event.
 */
export type CalendarDocumentViewState =
  | { readonly status: "browsing" }
  | { readonly eventId: string; readonly status: "confirming-delete" }
  | { readonly status: "creating" }
  | { readonly eventId: string; readonly status: "editing" }
  | { readonly status: "locked" };

export type CalendarDocumentViewEvent =
  | { readonly type: "confirmation-settled" }
  | { readonly type: "create-opened" }
  | { readonly eventId: string; readonly type: "delete-requested" }
  | { readonly eventId: string; readonly type: "edit-opened" }
  | { readonly type: "editor-closed" }
  | { readonly eventIds: ReadonlySet<string>; readonly type: "events-changed" }
  | { readonly canWrite: boolean; readonly type: "write-access-changed" };

const BROWSING: CalendarDocumentViewState = { status: "browsing" };
const CREATING: CalendarDocumentViewState = { status: "creating" };
const LOCKED: CalendarDocumentViewState = { status: "locked" };

export function initialCalendarDocumentViewState(
  canWrite: boolean,
): CalendarDocumentViewState {
  return canWrite ? BROWSING : LOCKED;
}

function isInteractive(state: CalendarDocumentViewState): boolean {
  return (
    state.status === "browsing" ||
    state.status === "creating" ||
    state.status === "editing"
  );
}

function onWriteAccessChanged(
  state: CalendarDocumentViewState,
  canWrite: boolean,
): CalendarDocumentViewState {
  if (!canWrite) {
    return state.status === "locked" ? state : LOCKED;
  }
  return state.status === "locked" ? BROWSING : state;
}

function onEventsChanged(
  state: CalendarDocumentViewState,
  eventIds: ReadonlySet<string>,
): CalendarDocumentViewState {
  if (state.status !== "editing" && state.status !== "confirming-delete") {
    return state;
  }
  return eventIds.has(state.eventId) ? state : BROWSING;
}

export function transitionCalendarDocumentView(
  state: CalendarDocumentViewState,
  event: CalendarDocumentViewEvent,
): CalendarDocumentViewState {
  switch (event.type) {
    case "write-access-changed":
      return onWriteAccessChanged(state, event.canWrite);
    case "create-opened":
      return isInteractive(state) ? CREATING : state;
    case "edit-opened":
      if (!isInteractive(state)) return state;
      return state.status === "editing" && state.eventId === event.eventId
        ? state
        : { eventId: event.eventId, status: "editing" };
    case "editor-closed":
      return state.status === "creating" || state.status === "editing"
        ? BROWSING
        : state;
    case "delete-requested":
      return isInteractive(state)
        ? { eventId: event.eventId, status: "confirming-delete" }
        : state;
    case "confirmation-settled":
      return state.status === "confirming-delete" ? BROWSING : state;
    case "events-changed":
      return onEventsChanged(state, event.eventIds);
    default: {
      const unreachable: never = event;
      throw new Error(
        `Unknown calendar document view event ${String(unreachable)}`,
      );
    }
  }
}
