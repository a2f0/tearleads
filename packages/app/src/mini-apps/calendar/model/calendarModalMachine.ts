import type { CalendarItemRow, CalendarSourceRow } from "@tearleads/client-sdk";

/**
 * Explicit modal state machine for the Calendar mini-app. Ensures at most one
 * modal is open at a time, tracks in-flight save/delete phases so Escape or
 * menu triggers cannot dismiss mid-write, and reconciles open edit/create
 * modals when backing calendars disappear or lose write permission.
 *
 * | state \ event         | open-* (idle)                | begin-save / save-failed | confirm/cancel/begin/fail delete | close (force?)         | sources-changed                    |
 * | --------------------- | ---------------------------- | ------------------------ | -------------------------------- | ---------------------- | ---------------------------------- |
 * | closed                | target modal (phase: form)   | (same)                   | (same)                           | closed                 | closed                             |
 * | creating-event        | replaced (ignored if saving) | form <-> saving          | (same)                           | closed (ignored busy)  | closed if no writable calendar     |
 * | editing-event(s)      | replaced (ignored if busy)   | form <-> saving          | form <-> confirming <-> deleting | closed (ignored busy)  | viewing-item if read-only / closed |
 * | viewing-item          | replaced                     | (same)                   | (same)                           | closed                 | (same)                             |
 * | creating-calendar     | replaced (ignored if saving) | form <-> saving          | (same)                           | closed (ignored busy)  | (same)                             |
 * | editing-calendar(s)   | replaced (ignored if saving) | form <-> saving          | (same)                           | closed (ignored busy)  | closed if missing or read-only     |
 */
export type CalendarWritableModalPhase = "form" | "saving";
export type CalendarEditEventPhase =
  | "confirming-delete"
  | "deleting"
  | "form"
  | "saving";

export type CalendarModalState =
  | { readonly status: "closed" }
  | {
      readonly phase: CalendarWritableModalPhase;
      readonly status: "creating-calendar";
    }
  | {
      readonly calendarLocalId: string | null;
      readonly dateIso: string;
      readonly phase: CalendarWritableModalPhase;
      readonly startTime: string | null;
      readonly status: "creating-event";
    }
  | {
      readonly phase: CalendarWritableModalPhase;
      readonly source: CalendarSourceRow;
      readonly status: "editing-calendar";
    }
  | {
      readonly item: CalendarItemRow;
      readonly occurrenceDate: string;
      readonly phase: CalendarEditEventPhase;
      readonly source: CalendarSourceRow;
      readonly status: "editing-event";
    }
  | {
      readonly item: CalendarItemRow;
      readonly occurrenceDate: string;
      readonly source: CalendarSourceRow | null;
      readonly status: "viewing-item";
    };

export type CalendarModalEvent =
  | { readonly type: "begin-delete" }
  | { readonly type: "begin-save" }
  | { readonly type: "cancel-delete" }
  | { readonly force?: boolean; readonly type: "close" }
  | { readonly type: "confirm-delete" }
  | { readonly type: "delete-failed" }
  | { readonly type: "open-create-calendar" }
  | {
      readonly calendarLocalId?: string | null | undefined;
      readonly dateIso: string;
      readonly startTime?: string | null | undefined;
      readonly type: "open-create-event";
    }
  | {
      readonly source: CalendarSourceRow;
      readonly type: "open-edit-calendar";
    }
  | {
      readonly item: CalendarItemRow;
      readonly occurrenceDate: string;
      readonly source: CalendarSourceRow | null;
      readonly type: "open-item";
    }
  | { readonly type: "save-failed" }
  | {
      readonly sourcesByLocalId: ReadonlyMap<string, CalendarSourceRow>;
      readonly type: "sources-changed";
    };

export const INITIAL_CALENDAR_MODAL_STATE: CalendarModalState = {
  status: "closed",
};

function isCalendarModalBusy(state: CalendarModalState): boolean {
  if (state.status === "closed" || state.status === "viewing-item") {
    return false;
  }
  return state.phase === "saving" || state.phase === "deleting";
}

function hasAnyWritableSource(
  sourcesByLocalId: ReadonlyMap<string, CalendarSourceRow>,
): boolean {
  for (const source of sourcesByLocalId.values()) {
    if (source.canWrite) return true;
  }
  return false;
}

function openItemModal(
  item: CalendarItemRow,
  occurrenceDate: string,
  source: CalendarSourceRow | null,
): CalendarModalState {
  if (item.category === "event" && item.rowId !== null && source?.canWrite) {
    return {
      item,
      occurrenceDate,
      phase: "form",
      source,
      status: "editing-event",
    };
  }
  return {
    item,
    occurrenceDate,
    source,
    status: "viewing-item",
  };
}

function reconcileCreatingEvent(
  state: Extract<CalendarModalState, { readonly status: "creating-event" }>,
  sourcesByLocalId: ReadonlyMap<string, CalendarSourceRow>,
): CalendarModalState {
  if (!hasAnyWritableSource(sourcesByLocalId)) {
    return INITIAL_CALENDAR_MODAL_STATE;
  }
  if (
    state.calendarLocalId !== null &&
    !sourcesByLocalId.get(state.calendarLocalId)?.canWrite
  ) {
    return { ...state, calendarLocalId: null };
  }
  return state;
}

function reconcileEditingEvent(
  state: Extract<CalendarModalState, { readonly status: "editing-event" }>,
  sourcesByLocalId: ReadonlyMap<string, CalendarSourceRow>,
): CalendarModalState {
  const live = sourcesByLocalId.get(state.source.localId);
  if (!live) return INITIAL_CALENDAR_MODAL_STATE;
  if (!live.canWrite) {
    return {
      item: state.item,
      occurrenceDate: state.occurrenceDate,
      source: live,
      status: "viewing-item",
    };
  }
  return live === state.source ? state : { ...state, source: live };
}

function reconcileSourcesChanged(
  state: CalendarModalState,
  sourcesByLocalId: ReadonlyMap<string, CalendarSourceRow>,
): CalendarModalState {
  if (isCalendarModalBusy(state)) return state;
  switch (state.status) {
    case "creating-event":
      return reconcileCreatingEvent(state, sourcesByLocalId);
    case "editing-calendar": {
      const live = sourcesByLocalId.get(state.source.localId);
      if (!live?.canWrite) return INITIAL_CALENDAR_MODAL_STATE;
      return live === state.source ? state : { ...state, source: live };
    }
    case "editing-event":
      return reconcileEditingEvent(state, sourcesByLocalId);
    default:
      return state;
  }
}

function transitionSavePhase(
  state: CalendarModalState,
  targetPhase: CalendarWritableModalPhase,
): CalendarModalState {
  if (state.status === "closed" || state.status === "viewing-item") {
    return state;
  }
  if (targetPhase === "saving") {
    return state.phase === "form" ? { ...state, phase: "saving" } : state;
  }
  return state.phase === "saving" ? { ...state, phase: "form" } : state;
}

function transitionDeletePhase(
  state: CalendarModalState,
  eventType:
    | "begin-delete"
    | "cancel-delete"
    | "confirm-delete"
    | "delete-failed",
): CalendarModalState {
  if (state.status !== "editing-event") return state;
  switch (eventType) {
    case "confirm-delete":
      return state.phase === "form"
        ? { ...state, phase: "confirming-delete" }
        : state;
    case "cancel-delete":
      return state.phase === "confirming-delete"
        ? { ...state, phase: "form" }
        : state;
    case "begin-delete":
      return state.phase === "confirming-delete"
        ? { ...state, phase: "deleting" }
        : state;
    case "delete-failed":
      return state.phase === "deleting"
        ? { ...state, phase: "confirming-delete" }
        : state;
  }
}

type CalendarModalOpenEvent = Extract<
  CalendarModalEvent,
  {
    readonly type:
      | "open-create-calendar"
      | "open-create-event"
      | "open-edit-calendar"
      | "open-item";
  }
>;

function transitionOpenModal(
  state: CalendarModalState,
  event: CalendarModalOpenEvent,
): CalendarModalState {
  if (isCalendarModalBusy(state)) return state;
  switch (event.type) {
    case "open-create-calendar":
      return { phase: "form", status: "creating-calendar" };
    case "open-create-event":
      return {
        calendarLocalId: event.calendarLocalId ?? null,
        dateIso: event.dateIso,
        phase: "form",
        startTime: event.startTime ?? null,
        status: "creating-event",
      };
    case "open-edit-calendar":
      return event.source.canWrite
        ? { phase: "form", source: event.source, status: "editing-calendar" }
        : state;
    case "open-item":
      return openItemModal(event.item, event.occurrenceDate, event.source);
  }
}

export function transitionCalendarModal(
  state: CalendarModalState,
  event: CalendarModalEvent,
): CalendarModalState {
  switch (event.type) {
    case "close":
      return state.status === "closed" ||
        (!event.force && isCalendarModalBusy(state))
        ? state
        : INITIAL_CALENDAR_MODAL_STATE;
    case "begin-save":
      return transitionSavePhase(state, "saving");
    case "save-failed":
      return transitionSavePhase(state, "form");
    case "confirm-delete":
    case "cancel-delete":
    case "begin-delete":
    case "delete-failed":
      return transitionDeletePhase(state, event.type);
    case "open-create-calendar":
    case "open-create-event":
    case "open-edit-calendar":
    case "open-item":
      return transitionOpenModal(state, event);
    case "sources-changed":
      return reconcileSourcesChanged(state, event.sourcesByLocalId);
    default: {
      const unreachable: never = event;
      throw new Error(`Unknown calendar modal event ${String(unreachable)}`);
    }
  }
}
