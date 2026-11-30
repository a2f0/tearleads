/**
 * Explicit UI state machine for the standalone Calendar document view in
 * Explorer. Keeps creation, editing, and delete confirmation mutually
 * exclusive, tags async save completions so a stale save cannot close another
 * open editor, and closes stale targets if write access is lost or another
 * peer removes the open event.
 *
 * | state \ event     | create-opened | edit-opened | editor-closed | create-saved | edit-saved(id)        | delete-requested  | confirmation-settled | events-changed        | write-access |
 * | ----------------- | ------------- | ----------- | ------------- | ------------ | --------------------- | ----------------- | -------------------- | --------------------- | ------------ |
 * | locked            | (same)        | (same)      | (same)        | (same)       | (same)                | (same)            | (same)               | (same)                | browsing/+   |
 * | browsing          | creating      | editing(id) | (same)        | (same)       | (same)                | confirming-delete | (same)               | (same)                | locked/-     |
 * | creating          | creating      | editing(id) | browsing      | browsing     | (same)                | confirming-delete | (same)               | (same)                | locked/-     |
 * | editing(e)        | creating      | editing(id) | browsing      | (same)       | browsing if id === e  | confirming-delete | (same)               | browsing if e missing | locked/-     |
 * | confirming-delete | (same)        | (same)      | (same)        | (same)       | (same)                | (same)            | browsing             | browsing if e missing | locked/-     |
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
  | { readonly type: "create-saved" }
  | { readonly eventId: string; readonly type: "delete-requested" }
  | { readonly eventId: string; readonly type: "edit-opened" }
  | { readonly eventId: string; readonly type: "edit-saved" }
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

function onEditOpened(
  state: CalendarDocumentViewState,
  eventId: string,
): CalendarDocumentViewState {
  if (!isInteractive(state)) return state;
  return state.status === "editing" && state.eventId === eventId
    ? state
    : { eventId, status: "editing" };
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
    case "create-saved":
      return state.status === "creating" ? BROWSING : state;
    case "edit-opened":
      return onEditOpened(state, event.eventId);
    case "edit-saved":
      return state.status === "editing" && state.eventId === event.eventId
        ? BROWSING
        : state;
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
