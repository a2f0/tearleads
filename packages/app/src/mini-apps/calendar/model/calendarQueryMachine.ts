import type { CalendarItemRow, CalendarSourceRow } from "@tearleads/client-sdk";
import type { CalendarVisibleRange } from "./calendarRange";

/**
 * Request-id-tagged query state for loading calendar sources and items for the
 * active visible range. Stale responses from earlier queries are ignored.
 */
export type CalendarQueryState =
  | {
      readonly items: ReadonlyArray<CalendarItemRow>;
      readonly loadedRange: CalendarVisibleRange | null;
      readonly requestId: number;
      readonly sources: ReadonlyArray<CalendarSourceRow>;
      readonly status: "loading";
      readonly unhydratedDocumentCount: number;
    }
  | {
      readonly items: ReadonlyArray<CalendarItemRow>;
      readonly loadedRange: CalendarVisibleRange | null;
      readonly requestId: number;
      readonly sources: ReadonlyArray<CalendarSourceRow>;
      readonly status: "ready";
      readonly unhydratedDocumentCount: number;
    }
  | {
      readonly items: ReadonlyArray<CalendarItemRow>;
      readonly loadedRange: CalendarVisibleRange | null;
      readonly message: string;
      readonly requestId: number;
      readonly sources: ReadonlyArray<CalendarSourceRow>;
      readonly status: "error";
      readonly unhydratedDocumentCount: number;
    };

export type CalendarQueryEvent =
  | {
      readonly message: string;
      readonly requestId: number;
      readonly type: "fail";
    }
  | { readonly requestId: number; readonly type: "reset" }
  | { readonly requestId: number; readonly type: "start" }
  | {
      readonly items: ReadonlyArray<CalendarItemRow>;
      readonly range: CalendarVisibleRange;
      readonly requestId: number;
      readonly sources: ReadonlyArray<CalendarSourceRow>;
      readonly type: "succeed";
      readonly unhydratedDocumentCount: number;
    };

export const INITIAL_CALENDAR_QUERY_STATE: CalendarQueryState = {
  items: [],
  loadedRange: null,
  requestId: 0,
  sources: [],
  status: "loading",
  unhydratedDocumentCount: 0,
};

type FieldComparators<T> = {
  readonly [K in keyof T]: (left: T, right: T) => boolean;
};

function areStringArraysEqual(
  left: ReadonlyArray<string>,
  right: ReadonlyArray<string>,
): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

const CALENDAR_SOURCE_COMPARATORS = Object.values({
  canWrite: (left, right) => left.canWrite === right.canWrite,
  color: (left, right) => left.color === right.color,
  containerId: (left, right) => left.containerId === right.containerId,
  containerName: (left, right) => left.containerName === right.containerName,
  description: (left, right) => left.description === right.description,
  documentId: (left, right) => left.documentId === right.documentId,
  linkedContainerCount: (left, right) =>
    left.linkedContainerCount === right.linkedContainerCount,
  localId: (left, right) => left.localId === right.localId,
  organizationId: (left, right) => left.organizationId === right.organizationId,
  timeZone: (left, right) => left.timeZone === right.timeZone,
  title: (left, right) => left.title === right.title,
  updatedAt: (left, right) => left.updatedAt === right.updatedAt,
} satisfies FieldComparators<CalendarSourceRow>);

const CALENDAR_ITEM_COMPARATORS = Object.values({
  allDay: (left, right) => left.allDay === right.allDay,
  calendarColor: (left, right) => left.calendarColor === right.calendarColor,
  canWrite: (left, right) => left.canWrite === right.canWrite,
  category: (left, right) => left.category === right.category,
  containerId: (left, right) => left.containerId === right.containerId,
  documentId: (left, right) => left.documentId === right.documentId,
  documentKind: (left, right) => left.documentKind === right.documentKind,
  documentTitle: (left, right) => left.documentTitle === right.documentTitle,
  endDate: (left, right) => left.endDate === right.endDate,
  endTime: (left, right) => left.endTime === right.endTime,
  exdates: (left, right) => areStringArraysEqual(left.exdates, right.exdates),
  itemKey: (left, right) => left.itemKey === right.itemKey,
  localId: (left, right) => left.localId === right.localId,
  location: (left, right) => left.location === right.location,
  notes: (left, right) => left.notes === right.notes,
  repeat: (left, right) => left.repeat === right.repeat,
  repeatInterval: (left, right) => left.repeatInterval === right.repeatInterval,
  repeatUntil: (left, right) => left.repeatUntil === right.repeatUntil,
  rowId: (left, right) => left.rowId === right.rowId,
  startDate: (left, right) => left.startDate === right.startDate,
  startTime: (left, right) => left.startTime === right.startTime,
  timeZone: (left, right) => left.timeZone === right.timeZone,
  title: (left, right) => left.title === right.title,
  updatedAt: (left, right) => left.updatedAt === right.updatedAt,
} satisfies FieldComparators<CalendarItemRow>);

function reconcileRows<T>(
  previous: ReadonlyArray<T>,
  next: ReadonlyArray<T>,
  getKey: (row: T) => string,
  comparators: ReadonlyArray<(left: T, right: T) => boolean>,
): ReadonlyArray<T> {
  const previousByKey = new Map(previous.map((row) => [getKey(row), row]));
  const reconciled = next.map((row) => {
    const existing = previousByKey.get(getKey(row));
    return existing && comparators.every((compare) => compare(existing, row))
      ? existing
      : row;
  });
  const unchanged =
    reconciled.length === previous.length &&
    reconciled.every((row, index) => row === previous[index]);
  return unchanged ? previous : reconciled;
}

function reconcileRange(
  previous: CalendarVisibleRange | null,
  next: CalendarVisibleRange,
): CalendarVisibleRange {
  return previous !== null &&
    previous.rangeStart === next.rangeStart &&
    previous.rangeEnd === next.rangeEnd
    ? previous
    : next;
}

export function transitionCalendarQueryState(
  state: CalendarQueryState,
  event: CalendarQueryEvent,
): CalendarQueryState {
  switch (event.type) {
    case "reset":
      return {
        items: [],
        loadedRange: null,
        requestId: event.requestId,
        sources: [],
        status: "loading",
        unhydratedDocumentCount: 0,
      };
    case "start":
      return {
        items: state.items,
        loadedRange: state.loadedRange,
        requestId: event.requestId,
        sources: state.sources,
        status: "loading",
        unhydratedDocumentCount: state.unhydratedDocumentCount,
      };
    case "succeed": {
      if (event.requestId !== state.requestId) return state;
      const items = reconcileRows(
        state.items,
        event.items,
        (row) => row.itemKey,
        CALENDAR_ITEM_COMPARATORS,
      );
      const sources = reconcileRows(
        state.sources,
        event.sources,
        (row) => row.localId,
        CALENDAR_SOURCE_COMPARATORS,
      );
      const loadedRange = reconcileRange(state.loadedRange, event.range);
      if (
        state.status === "ready" &&
        items === state.items &&
        sources === state.sources &&
        loadedRange === state.loadedRange &&
        state.unhydratedDocumentCount === event.unhydratedDocumentCount
      ) {
        return state;
      }
      return {
        items,
        loadedRange,
        requestId: event.requestId,
        sources,
        status: "ready",
        unhydratedDocumentCount: event.unhydratedDocumentCount,
      };
    }
    case "fail":
      if (event.requestId !== state.requestId) return state;
      return {
        items: state.items,
        loadedRange: state.loadedRange,
        message: event.message,
        requestId: event.requestId,
        sources: state.sources,
        status: "error",
        unhydratedDocumentCount: state.unhydratedDocumentCount,
      };
    default: {
      const unreachable: never = event;
      throw new Error(`Unknown calendar query event ${String(unreachable)}`);
    }
  }
}
