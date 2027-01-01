import type { CalendarItemRow, CalendarSourceRow } from "@tearleads/client-sdk";
import { sameFields, sameItems } from "../../../utils/equality";
import type { CalendarVisibleRange } from "./calendarRange";

interface CalendarQueryStateBase {
  readonly items: ReadonlyArray<CalendarItemRow>;
  readonly loadedRange: CalendarVisibleRange | null;
  readonly requestId: number;
  readonly sources: ReadonlyArray<CalendarSourceRow>;
  readonly sourcesAuthoritative: boolean;
  readonly unhydratedDocumentCount: number;
}

/**
 * Request-id-tagged query state for loading calendar sources and items for the
 * active visible range. Stale responses from earlier queries are ignored.
 */
export type CalendarQueryState =
  | (CalendarQueryStateBase & { readonly status: "loading" })
  | (CalendarQueryStateBase & { readonly status: "ready" })
  | (CalendarQueryStateBase & {
      readonly message: string;
      readonly status: "error";
    });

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
  sourcesAuthoritative: false,
  status: "loading",
  unhydratedDocumentCount: 0,
};

const isSameCalendarSource = sameFields<CalendarSourceRow>({
  canWrite: "identical",
  color: "identical",
  containerId: "identical",
  containerName: "identical",
  description: "identical",
  documentId: "identical",
  linkedContainerCount: "identical",
  localId: "identical",
  organizationId: "identical",
  timeZone: "identical",
  title: "identical",
  updatedAt: "identical",
});

const isSameCalendarItem = sameFields<CalendarItemRow>({
  allDay: "identical",
  calendarColor: "identical",
  canWrite: "identical",
  category: "identical",
  containerId: "identical",
  documentId: "identical",
  documentKind: "identical",
  documentTitle: "identical",
  endDate: "identical",
  endTime: "identical",
  exdates: (left, right) => sameItems(left, right),
  itemKey: "identical",
  localId: "identical",
  location: "identical",
  notes: "identical",
  repeat: "identical",
  repeatInterval: "identical",
  repeatUntil: "identical",
  rowId: "identical",
  startDate: "identical",
  startTime: "identical",
  timeZone: "identical",
  title: "identical",
  updatedAt: "identical",
});

function reconcileRows<T>(
  previous: ReadonlyArray<T>,
  next: ReadonlyArray<T>,
  getKey: (row: T) => string,
  isSame: (left: T, right: T) => boolean,
): ReadonlyArray<T> {
  const previousByKey = new Map(previous.map((row) => [getKey(row), row]));
  const reconciled = next.map((row) => {
    const existing = previousByKey.get(getKey(row));
    return existing && isSame(existing, row) ? existing : row;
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
        sourcesAuthoritative: false,
        status: "loading",
        unhydratedDocumentCount: 0,
      };
    case "start":
      return {
        items: state.items,
        loadedRange: state.loadedRange,
        requestId: event.requestId,
        sources: state.sources,
        sourcesAuthoritative: false,
        status: "loading",
        unhydratedDocumentCount: state.unhydratedDocumentCount,
      };
    case "succeed": {
      if (event.requestId !== state.requestId) return state;
      const items = reconcileRows(
        state.items,
        event.items,
        (row) => row.itemKey,
        isSameCalendarItem,
      );
      const sources = reconcileRows(
        state.sources,
        event.sources,
        (row) => row.localId,
        isSameCalendarSource,
      );
      const loadedRange = reconcileRange(state.loadedRange, event.range);
      return {
        items,
        loadedRange,
        requestId: event.requestId,
        sources,
        sourcesAuthoritative: true,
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
        sourcesAuthoritative: false,
        status: "error",
        unhydratedDocumentCount: state.unhydratedDocumentCount,
      };
    default: {
      const unreachable: never = event;
      throw new Error(`Unknown calendar query event ${String(unreachable)}`);
    }
  }
}
