import { getRustDocumentProjectorClient } from "@tearleads/app-domain/utils/rustViewModels";
import {
  CalendarDocumentViewEventKind,
  CalendarDocumentViewStatus,
} from "@tearleads/core";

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

function encodeCalendarState(state: CalendarDocumentViewState): {
  currentEventId: string;
  currentRequestId: number;
  currentReturnRequestId: number | undefined;
  status: CalendarDocumentViewStatus;
} {
  switch (state.status) {
    case "browsing":
      return {
        currentEventId: "",
        currentRequestId: 0,
        currentReturnRequestId: undefined,
        status: CalendarDocumentViewStatus.BROWSING,
      };
    case "confirming-delete":
      return {
        currentEventId: state.eventId,
        currentRequestId: 0,
        currentReturnRequestId: state.returnRequestId ?? undefined,
        status: CalendarDocumentViewStatus.CONFIRMING_DELETE,
      };
    case "creating":
      return {
        currentEventId: "",
        currentRequestId: state.requestId,
        currentReturnRequestId: undefined,
        status: CalendarDocumentViewStatus.CREATING,
      };
    case "editing":
      return {
        currentEventId: state.eventId,
        currentRequestId: state.requestId,
        currentReturnRequestId: undefined,
        status: CalendarDocumentViewStatus.EDITING,
      };
    case "locked":
      return {
        currentEventId: "",
        currentRequestId: 0,
        currentReturnRequestId: undefined,
        status: CalendarDocumentViewStatus.LOCKED,
      };
    default: {
      const unreachable: never = state;
      throw new Error(
        `Unknown calendar document view state ${String(unreachable)}`,
      );
    }
  }
}

function encodeCalendarEvent(
  state: CalendarDocumentViewState,
  event: CalendarDocumentViewEvent,
): {
  canWrite: boolean;
  currentEventPresent: boolean;
  eventId: string;
  eventKind: CalendarDocumentViewEventKind;
  eventRequestId: number;
} {
  const base = {
    canWrite: false,
    currentEventPresent: false,
    eventId: "",
    eventRequestId: 0,
  };
  switch (event.type) {
    case "write-access-changed":
      return {
        ...base,
        canWrite: event.canWrite,
        eventKind: CalendarDocumentViewEventKind.WRITE_ACCESS_CHANGED,
      };
    case "create-opened":
      return {
        ...base,
        eventKind: CalendarDocumentViewEventKind.CREATE_OPENED,
        eventRequestId: event.requestId,
      };
    case "create-saved":
      return {
        ...base,
        eventKind: CalendarDocumentViewEventKind.CREATE_SAVED,
        eventRequestId: event.requestId,
      };
    case "edit-opened":
      return {
        ...base,
        eventId: event.eventId,
        eventKind: CalendarDocumentViewEventKind.EDIT_OPENED,
        eventRequestId: event.requestId,
      };
    case "edit-saved":
      return {
        ...base,
        eventId: event.eventId,
        eventKind: CalendarDocumentViewEventKind.EDIT_SAVED,
        eventRequestId: event.requestId,
      };
    case "editor-closed":
      return {
        ...base,
        eventKind: CalendarDocumentViewEventKind.EDITOR_CLOSED,
      };
    case "delete-requested":
      return {
        ...base,
        eventId: event.eventId,
        eventKind: CalendarDocumentViewEventKind.DELETE_REQUESTED,
      };
    case "delete-cancelled":
      return {
        ...base,
        eventKind: CalendarDocumentViewEventKind.DELETE_CANCELLED,
      };
    case "delete-confirmed":
      return {
        ...base,
        eventId: event.eventId,
        eventKind: CalendarDocumentViewEventKind.DELETE_CONFIRMED,
      };
    case "events-changed":
      return {
        ...base,
        currentEventPresent:
          (state.status === "editing" ||
            state.status === "confirming-delete") &&
          event.eventIds.has(state.eventId),
        eventKind: CalendarDocumentViewEventKind.EVENTS_CHANGED,
      };
    default: {
      const unreachable: never = event;
      throw new Error(
        `Unknown calendar document view event ${String(unreachable)}`,
      );
    }
  }
}

function decodeCalendarState(
  status: CalendarDocumentViewStatus,
  eventId: string,
  requestId: number,
  returnRequestId: number | undefined,
): CalendarDocumentViewState {
  switch (status) {
    case CalendarDocumentViewStatus.BROWSING:
      return BROWSING;
    case CalendarDocumentViewStatus.CONFIRMING_DELETE:
      return {
        eventId,
        returnRequestId: returnRequestId ?? null,
        status: "confirming-delete",
      };
    case CalendarDocumentViewStatus.CREATING:
      return { requestId, status: "creating" };
    case CalendarDocumentViewStatus.EDITING:
      return { eventId, requestId, status: "editing" };
    case CalendarDocumentViewStatus.LOCKED:
      return LOCKED;
    default:
      throw new Error(`Unexpected calendar document view status: ${status}`);
  }
}

export function transitionCalendarDocumentView(
  state: CalendarDocumentViewState,
  event: CalendarDocumentViewEvent,
): CalendarDocumentViewState {
  const response =
    getRustDocumentProjectorClient().transitionCalendarDocumentView({
      ...encodeCalendarState(state),
      ...encodeCalendarEvent(state, event),
    });
  if (!response.changed) {
    return state;
  }
  return decodeCalendarState(
    response.status,
    response.eventId,
    response.requestId,
    response.returnRequestId,
  );
}
