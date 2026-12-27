import type { CalendarItemRow, CalendarSourceRow } from "@tearleads/client-sdk";

/**
 * Explicit modal state machine for the Calendar mini-app. Ensures at most one
 * modal is open at a time, tags in-flight saves/deletes with a monotonic
 * `opId` so completions always settle cleanly even if a child form unmounts
 * mid-write (while stale completions are ignored), and reconciles open
 * edit/create modals when backing calendars disappear or lose write access.
 *
 * | state \ event         | open-* (idle)              | begin-save / save-* (opId) | delete phase events (opId)       | close                 | sources-changed                    |
 * | --------------------- | -------------------------- | -------------------------- | -------------------------------- | --------------------- | ---------------------------------- |
 * | closed                | target modal (phase: form) | (same)                     | (same)                           | closed                | closed                             |
 * | creating-event        | replaced (ignored if busy) | form -> saving -> closed   | (same)                           | closed (ignored busy) | closed if no writable calendar     |
 * | editing-event(s)      | replaced (ignored if busy) | form -> saving -> closed   | form <-> confirming <-> deleting | closed (ignored busy) | viewing-item if read-only / closed |
 * | viewing-item          | replaced                   | (same)                     | (same)                           | closed                | (same)                             |
 * | creating-calendar     | replaced (ignored if busy) | form -> saving -> closed   | (same)                           | closed (ignored busy) | (same)                             |
 * | editing-calendar(s)   | replaced (ignored if busy) | form -> saving -> closed   | (same)                           | closed (ignored busy) | closed if missing or read-only     |
 * | importing-ics         | replaced (ignored if busy) | form -> saving -> closed   | (same)                           | closed (ignored busy) | (same)                             |
 */
export type CalendarWritableModalPhase =
  | { readonly status: "form" }
  | { readonly opId: number; readonly status: "saving" };

export type CalendarEditEventPhase =
  | CalendarWritableModalPhase
  | { readonly status: "confirming-delete" }
  | { readonly opId: number; readonly status: "deleting" };

export type CalendarModalState =
  | { readonly status: "closed" }
  | {
      readonly phase: CalendarWritableModalPhase;
      readonly status: "creating-calendar";
    }
  | {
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
      readonly phase: CalendarWritableModalPhase;
      readonly status: "importing-ics";
    }
  | {
      readonly item: CalendarItemRow;
      readonly occurrenceDate: string;
      readonly source: CalendarSourceRow | null;
      readonly status: "viewing-item";
    };

export type CalendarModalEvent =
  | { readonly opId: number; readonly type: "begin-delete" }
  | { readonly opId: number; readonly type: "begin-save" }
  | { readonly type: "cancel-delete" }
  | { readonly type: "close" }
  | { readonly type: "confirm-delete" }
  | { readonly opId: number; readonly type: "delete-failed" }
  | { readonly opId: number; readonly type: "delete-succeeded" }
  | { readonly type: "open-create-calendar" }
  | {
      readonly dateIso: string;
      readonly startTime?: string | null | undefined;
      readonly type: "open-create-event";
    }
  | {
      readonly source: CalendarSourceRow;
      readonly type: "open-edit-calendar";
    }
  | { readonly type: "open-import-ics" }
  | {
      readonly item: CalendarItemRow;
      readonly occurrenceDate: string;
      readonly source: CalendarSourceRow | null;
      readonly type: "open-item";
    }
  | { readonly opId: number; readonly type: "save-failed" }
  | { readonly opId: number; readonly type: "save-succeeded" }
  | {
      readonly sourcesByLocalId: ReadonlyMap<string, CalendarSourceRow>;
      readonly type: "sources-changed";
    };

const FORM_PHASE: CalendarWritableModalPhase = { status: "form" };
const CONFIRMING_DELETE_PHASE: CalendarEditEventPhase = {
  status: "confirming-delete",
};

export const INITIAL_CALENDAR_MODAL_STATE: CalendarModalState = {
  status: "closed",
};

function isCalendarModalBusy(state: CalendarModalState): boolean {
  if (state.status === "closed" || state.status === "viewing-item") {
    return false;
  }
  return state.phase.status === "saving" || state.phase.status === "deleting";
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
      phase: FORM_PHASE,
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
      return hasAnyWritableSource(sourcesByLocalId)
        ? state
        : INITIAL_CALENDAR_MODAL_STATE;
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

type CalendarModalSaveEvent = Extract<
  CalendarModalEvent,
  { readonly type: "begin-save" | "save-failed" | "save-succeeded" }
>;

function transitionSaveEvent(
  state: CalendarModalState,
  event: CalendarModalSaveEvent,
): CalendarModalState {
  if (state.status === "closed" || state.status === "viewing-item") {
    return state;
  }
  switch (event.type) {
    case "begin-save":
      return state.phase.status === "form"
        ? { ...state, phase: { opId: event.opId, status: "saving" } }
        : state;
    case "save-succeeded":
      return state.phase.status === "saving" && state.phase.opId === event.opId
        ? INITIAL_CALENDAR_MODAL_STATE
        : state;
    case "save-failed":
      return state.phase.status === "saving" && state.phase.opId === event.opId
        ? { ...state, phase: FORM_PHASE }
        : state;
  }
}

type CalendarModalDeleteEvent = Extract<
  CalendarModalEvent,
  {
    readonly type:
      | "begin-delete"
      | "cancel-delete"
      | "confirm-delete"
      | "delete-failed"
      | "delete-succeeded";
  }
>;

function transitionDeleteEvent(
  state: CalendarModalState,
  event: CalendarModalDeleteEvent,
): CalendarModalState {
  if (state.status !== "editing-event") return state;
  switch (event.type) {
    case "confirm-delete":
      return state.phase.status === "form"
        ? { ...state, phase: CONFIRMING_DELETE_PHASE }
        : state;
    case "cancel-delete":
      return state.phase.status === "confirming-delete"
        ? { ...state, phase: FORM_PHASE }
        : state;
    case "begin-delete":
      return state.phase.status === "confirming-delete"
        ? { ...state, phase: { opId: event.opId, status: "deleting" } }
        : state;
    case "delete-succeeded":
      return state.phase.status === "deleting" &&
        state.phase.opId === event.opId
        ? INITIAL_CALENDAR_MODAL_STATE
        : state;
    case "delete-failed":
      return state.phase.status === "deleting" &&
        state.phase.opId === event.opId
        ? { ...state, phase: CONFIRMING_DELETE_PHASE }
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
      | "open-import-ics"
      | "open-item";
  }
>;

export function isCalendarModalOpenEvent(
  event: CalendarModalEvent,
): event is CalendarModalOpenEvent {
  switch (event.type) {
    case "open-create-calendar":
    case "open-create-event":
    case "open-edit-calendar":
    case "open-import-ics":
    case "open-item":
      return true;
    case "begin-delete":
    case "begin-save":
    case "cancel-delete":
    case "close":
    case "confirm-delete":
    case "delete-failed":
    case "delete-succeeded":
    case "save-failed":
    case "save-succeeded":
    case "sources-changed":
      return false;
    default: {
      const unreachable: never = event;
      throw new Error(`Unknown calendar modal event ${String(unreachable)}`);
    }
  }
}

function transitionOpenModal(
  state: CalendarModalState,
  event: CalendarModalOpenEvent,
): CalendarModalState {
  if (isCalendarModalBusy(state)) return state;
  switch (event.type) {
    case "open-create-calendar":
      return { phase: FORM_PHASE, status: "creating-calendar" };
    case "open-create-event":
      return {
        dateIso: event.dateIso,
        phase: FORM_PHASE,
        startTime: event.startTime ?? null,
        status: "creating-event",
      };
    case "open-edit-calendar":
      return event.source.canWrite
        ? {
            phase: FORM_PHASE,
            source: event.source,
            status: "editing-calendar",
          }
        : state;
    case "open-import-ics":
      return { phase: FORM_PHASE, status: "importing-ics" };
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
      return state.status === "closed" || isCalendarModalBusy(state)
        ? state
        : INITIAL_CALENDAR_MODAL_STATE;
    case "begin-save":
    case "save-succeeded":
    case "save-failed":
      return transitionSaveEvent(state, event);
    case "confirm-delete":
    case "cancel-delete":
    case "begin-delete":
    case "delete-succeeded":
    case "delete-failed":
      return transitionDeleteEvent(state, event);
    case "open-create-calendar":
    case "open-create-event":
    case "open-edit-calendar":
    case "open-import-ics":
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
