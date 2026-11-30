/**
 * Explicit UI state machine for the standalone Calendar document view in
 * Explorer. Keeps creation, editing, and delete confirmation mutually
 * exclusive, tags every editor session with a monotonic `requestId` so a
 * stale async save completion can never close a freshly opened editor (even
 * for the same event or a second New Event form), preserves the editing
 * session when cancelling delete confirmation, and closes stale targets if
 * write access is lost or another peer removes the open event.
 *
 * | state \ event     | create-opened(r) | edit-opened(e,r) | editor-closed | create-saved(r)   | edit-saved(e,r)       | delete-requested(e) | delete-cancelled | delete-confirmed(e)   | events-changed      | write-access |
 * | ----------------- | ---------------- | ---------------- | ------------- | ----------------- | --------------------- | ------------------- | ---------------- | --------------------- | ------------------- | ------------ |
 * | locked            | (same)           | (same)           | (same)        | (same)            | (same)                | (same)              | (same)           | (same)                | (same)              | browsing/+   |
 * | browsing          | creating(r)      | editing(e,r)     | (same)        | (same)            | (same)                | confirming(e)       | (same)           | (same)                | (same)              | locked/-     |
 * | creating(r0)      | creating(r)      | editing(e,r)     | browsing      | browsing if r==r0 | (same)                | confirming(e)       | (same)           | (same)                | (same)              | locked/-     |
 * | editing(e0,r0)    | creating(r)      | editing(e,r)     | browsing      | (same)            | browsing if e,r match | confirming(e,r0)    | (same)           | (same)                | browsing if e0 gone | locked/-     |
 * | confirming(e0,r?) | (same)           | (same)           | (same)        | (same)            | (same)                | (same)              | editing or brow. | browsing if e==e0     | browsing if e0 gone | locked/-     |
 */
export type CalendarDocumentViewState =
  | { readonly status: "browsing" }
  | {
      readonly eventId: string;
      readonly returnRequestId: number | null;
      readonly status: "confirming-delete";
    }
  | { readonly requestId: number; readonly status: "creating" }
  | {
      readonly eventId: string;
      readonly requestId: number;
      readonly status: "editing";
    }
  | { readonly status: "locked" };

export type CalendarDocumentViewEvent =
  | { readonly requestId: number; readonly type: "create-opened" }
  | { readonly requestId: number; readonly type: "create-saved" }
  | { readonly type: "delete-cancelled" }
  | { readonly eventId: string; readonly type: "delete-confirmed" }
  | { readonly eventId: string; readonly type: "delete-requested" }
  | {
      readonly eventId: string;
      readonly requestId: number;
      readonly type: "edit-opened";
    }
  | {
      readonly eventId: string;
      readonly requestId: number;
      readonly type: "edit-saved";
    }
  | { readonly type: "editor-closed" }
  | { readonly eventIds: ReadonlySet<string>; readonly type: "events-changed" }
  | { readonly canWrite: boolean; readonly type: "write-access-changed" };

const BROWSING: CalendarDocumentViewState = { status: "browsing" };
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
  requestId: number,
): CalendarDocumentViewState {
  if (!isInteractive(state)) return state;
  if (state.status === "editing" && state.eventId === eventId) {
    return state;
  }
  return { eventId, requestId, status: "editing" };
}

function onDeleteRequested(
  state: CalendarDocumentViewState,
  eventId: string,
): CalendarDocumentViewState {
  if (!isInteractive(state)) return state;
  const returnRequestId =
    state.status === "editing" && state.eventId === eventId
      ? state.requestId
      : null;
  return { eventId, returnRequestId, status: "confirming-delete" };
}

function onDeleteCancelled(
  state: CalendarDocumentViewState,
): CalendarDocumentViewState {
  if (state.status !== "confirming-delete") return state;
  return state.returnRequestId !== null
    ? {
        eventId: state.eventId,
        requestId: state.returnRequestId,
        status: "editing",
      }
    : BROWSING;
}

export function transitionCalendarDocumentView(
  state: CalendarDocumentViewState,
  event: CalendarDocumentViewEvent,
): CalendarDocumentViewState {
  switch (event.type) {
    case "write-access-changed":
      return onWriteAccessChanged(state, event.canWrite);
    case "create-opened":
      return isInteractive(state)
        ? { requestId: event.requestId, status: "creating" }
        : state;
    case "create-saved":
      return state.status === "creating" && state.requestId === event.requestId
        ? BROWSING
        : state;
    case "edit-opened":
      return onEditOpened(state, event.eventId, event.requestId);
    case "edit-saved":
      return state.status === "editing" &&
        state.eventId === event.eventId &&
        state.requestId === event.requestId
        ? BROWSING
        : state;
    case "editor-closed":
      return state.status === "creating" || state.status === "editing"
        ? BROWSING
        : state;
    case "delete-requested":
      return onDeleteRequested(state, event.eventId);
    case "delete-cancelled":
      return onDeleteCancelled(state);
    case "delete-confirmed":
      return state.status === "confirming-delete" &&
        state.eventId === event.eventId
        ? BROWSING
        : state;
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
