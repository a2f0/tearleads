import type { CalendarItemRow, CalendarSourceRow } from "@tearleads/client-sdk";

export type CalendarBackfillState =
  | { readonly status: "idle" }
  | {
      readonly indexedCount: number;
      readonly status: "indexing";
      readonly totalCount: number;
    }
  | { readonly indexedCount: number; readonly status: "ready" }
  | { readonly message: string; readonly status: "error" };

export type CalendarBackfillEvent =
  | {
      readonly indexedCount: number;
      readonly totalCount: number;
      readonly type: "complete";
    }
  | { readonly message: string; readonly type: "fail" }
  | {
      readonly indexedCount: number;
      readonly totalCount: number;
      readonly type: "progress";
    }
  | { readonly type: "reset" };

export const INITIAL_CALENDAR_BACKFILL_STATE: CalendarBackfillState = {
  status: "idle",
};

export function transitionCalendarBackfillState(
  state: CalendarBackfillState,
  event: CalendarBackfillEvent,
): CalendarBackfillState {
  switch (event.type) {
    case "reset":
      return state.status === "idle" ? state : INITIAL_CALENDAR_BACKFILL_STATE;
    case "progress":
      if (event.totalCount <= event.indexedCount) {
        return { indexedCount: event.indexedCount, status: "ready" };
      }
      return {
        indexedCount: event.indexedCount,
        status: "indexing",
        totalCount: event.totalCount,
      };
    case "complete":
      return { indexedCount: event.indexedCount, status: "ready" };
    case "fail":
      return { message: event.message, status: "error" };
    default: {
      const unreachable: never = event;
      throw new Error(`Unknown calendar backfill event ${String(unreachable)}`);
    }
  }
}

/**
 * Request-id-tagged query state for loading calendar sources and items for the
 * active visible range. Stale responses from earlier queries are ignored.
 */
export type CalendarQueryState =
  | {
      readonly items: ReadonlyArray<CalendarItemRow>;
      readonly requestId: number;
      readonly sources: ReadonlyArray<CalendarSourceRow>;
      readonly status: "loading";
      readonly unhydratedDocumentCount: number;
    }
  | {
      readonly items: ReadonlyArray<CalendarItemRow>;
      readonly requestId: number;
      readonly sources: ReadonlyArray<CalendarSourceRow>;
      readonly status: "ready";
      readonly unhydratedDocumentCount: number;
    }
  | {
      readonly items: ReadonlyArray<CalendarItemRow>;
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
      readonly requestId: number;
      readonly sources: ReadonlyArray<CalendarSourceRow>;
      readonly type: "succeed";
      readonly unhydratedDocumentCount: number;
    };

export const INITIAL_CALENDAR_QUERY_STATE: CalendarQueryState = {
  items: [],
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
        requestId: event.requestId,
        sources: [],
        status: "loading",
        unhydratedDocumentCount: 0,
      };
    case "start":
      return {
        items: state.items,
        requestId: event.requestId,
        sources: state.sources,
        status: "loading",
        unhydratedDocumentCount: state.unhydratedDocumentCount,
      };
    case "succeed":
      if (event.requestId !== state.requestId) return state;
      return {
        items: event.items,
        requestId: event.requestId,
        sources: event.sources,
        status: "ready",
        unhydratedDocumentCount: event.unhydratedDocumentCount,
      };
    case "fail":
      if (event.requestId !== state.requestId) return state;
      return {
        items: state.items,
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
