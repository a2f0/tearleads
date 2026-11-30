import type { CalendarItemRow, CalendarSourceRow } from "@tearleads/client-sdk";

/**
 * Explicit modal state machine for the Calendar mini-app. Ensures at most one
 * modal is open at a time and automatically reconciles or closes an edit modal
 * if its backing calendar disappears or loses write permission.
 *
 * | state \ event         | open-create-event | open-item                    | open-create-calendar | open-edit-calendar | close  | sources-changed                    |
 * | --------------------- | ----------------- | ---------------------------- | -------------------- | ------------------ | ------ | ---------------------------------- |
 * | closed                | creating-event    | editing-event / viewing-item | creating-calendar    | editing-calendar   | closed | closed                             |
 * | creating-event        | creating-event    | editing-event / viewing-item | creating-calendar    | editing-calendar   | closed | closed if no writable calendar     |
 * | editing-event(s)      | creating-event    | editing-event / viewing-item | creating-calendar    | editing-calendar   | closed | viewing-item if read-only / closed |
 * | viewing-item          | creating-event    | editing-event / viewing-item | creating-calendar    | editing-calendar   | closed | (same)                             |
 * | creating-calendar     | creating-event    | editing-event / viewing-item | creating-calendar    | editing-calendar   | closed | (same)                             |
 * | editing-calendar(s)   | creating-event    | editing-event / viewing-item | creating-calendar    | editing-calendar   | closed | closed if missing or read-only     |
 */
export type CalendarModalState =
  | { readonly status: "closed" }
  | { readonly status: "creating-calendar" }
  | {
      readonly calendarLocalId: string | null;
      readonly dateIso: string;
      readonly startTime: string | null;
      readonly status: "creating-event";
    }
  | {
      readonly source: CalendarSourceRow;
      readonly status: "editing-calendar";
    }
  | {
      readonly item: CalendarItemRow;
      readonly occurrenceDate: string;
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
  | { readonly type: "close" }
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
  | {
      readonly sourcesByLocalId: ReadonlyMap<string, CalendarSourceRow>;
      readonly type: "sources-changed";
    };

export const INITIAL_CALENDAR_MODAL_STATE: CalendarModalState = {
  status: "closed",
};

function openItemModal(
  item: CalendarItemRow,
  occurrenceDate: string,
  source: CalendarSourceRow | null,
): CalendarModalState {
  if (item.category === "event" && item.rowId !== null && source?.canWrite) {
    return {
      item,
      occurrenceDate,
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

function reconcileSourcesChanged(
  state: CalendarModalState,
  sourcesByLocalId: ReadonlyMap<string, CalendarSourceRow>,
): CalendarModalState {
  if (state.status === "editing-calendar") {
    const live = sourcesByLocalId.get(state.source.localId);
    if (!live?.canWrite) return INITIAL_CALENDAR_MODAL_STATE;
    return live === state.source ? state : { ...state, source: live };
  }
  if (state.status === "editing-event") {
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
  return state;
}

export function transitionCalendarModal(
  state: CalendarModalState,
  event: CalendarModalEvent,
): CalendarModalState {
  switch (event.type) {
    case "close":
      return state.status === "closed" ? state : INITIAL_CALENDAR_MODAL_STATE;
    case "open-create-calendar":
      return { status: "creating-calendar" };
    case "open-create-event":
      return {
        calendarLocalId: event.calendarLocalId ?? null,
        dateIso: event.dateIso,
        startTime: event.startTime ?? null,
        status: "creating-event",
      };
    case "open-edit-calendar":
      return event.source.canWrite
        ? { source: event.source, status: "editing-calendar" }
        : state;
    case "open-item":
      return openItemModal(event.item, event.occurrenceDate, event.source);
    case "sources-changed":
      return reconcileSourcesChanged(state, event.sourcesByLocalId);
    default: {
      const unreachable: never = event;
      throw new Error(`Unknown calendar modal event ${String(unreachable)}`);
    }
  }
}
