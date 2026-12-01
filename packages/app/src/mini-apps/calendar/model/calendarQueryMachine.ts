import type { CalendarItemRow, CalendarSourceRow } from "@tearleads/client-sdk";

export interface CalendarQueryRange {
  readonly rangeEnd: string;
  readonly rangeStart: string;
}

/**
 * Request-id-tagged query state for loading calendar sources and items for the
 * active visible range. Stale responses from earlier queries are ignored.
 */
export type CalendarQueryState =
  | {
      readonly items: ReadonlyArray<CalendarItemRow>;
      readonly loadedRange: CalendarQueryRange | null;
      readonly requestId: number;
      readonly sources: ReadonlyArray<CalendarSourceRow>;
      readonly status: "loading";
      readonly unhydratedDocumentCount: number;
    }
  | {
      readonly items: ReadonlyArray<CalendarItemRow>;
      readonly loadedRange: CalendarQueryRange | null;
      readonly requestId: number;
      readonly sources: ReadonlyArray<CalendarSourceRow>;
      readonly status: "ready";
      readonly unhydratedDocumentCount: number;
    }
  | {
      readonly failedRange: CalendarQueryRange | null;
      readonly items: ReadonlyArray<CalendarItemRow>;
      readonly loadedRange: CalendarQueryRange | null;
      readonly message: string;
      readonly requestId: number;
      readonly sources: ReadonlyArray<CalendarSourceRow>;
      readonly status: "error";
      readonly unhydratedDocumentCount: number;
    };

export type CalendarQueryEvent =
  | {
      readonly message: string;
      readonly range?: CalendarQueryRange | null | undefined;
      readonly requestId: number;
      readonly type: "fail";
    }
  | { readonly requestId: number; readonly type: "reset" }
  | { readonly requestId: number; readonly type: "start" }
  | {
      readonly items: ReadonlyArray<CalendarItemRow>;
      readonly range?: CalendarQueryRange | null | undefined;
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
    case "succeed":
      if (event.requestId !== state.requestId) return state;
      return {
        items: event.items,
        loadedRange: event.range ?? null,
        requestId: event.requestId,
        sources: event.sources,
        status: "ready",
        unhydratedDocumentCount: event.unhydratedDocumentCount,
      };
    case "fail":
      if (event.requestId !== state.requestId) return state;
      return {
        failedRange: event.range ?? null,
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
