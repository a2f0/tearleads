import type { CalendarSearchResultRow } from "@tearleads/client-sdk";

/**
 * Request-id-tagged search state for Calendar item FTS5 queries. Previous
 * results remain visible while a refinement runs so typing never blanks the
 * list, and stale async completions are ignored.
 */
export type CalendarSearchState =
  | {
      readonly status: "idle";
      readonly unhydratedDocumentCount: number;
    }
  | {
      readonly previousItems: ReadonlyArray<CalendarSearchResultRow>;
      readonly previousTotalCount: number | null;
      readonly requestId: number;
      readonly status: "searching";
      readonly unhydratedDocumentCount: number;
    }
  | {
      readonly items: ReadonlyArray<CalendarSearchResultRow>;
      readonly requestId: number;
      readonly status: "ready";
      readonly totalCount: number;
      readonly unhydratedDocumentCount: number;
    }
  | {
      readonly message: string;
      readonly previousItems: ReadonlyArray<CalendarSearchResultRow>;
      readonly previousTotalCount: number | null;
      readonly requestId: number;
      readonly status: "error";
      readonly unhydratedDocumentCount: number;
    };

export type CalendarSearchEvent =
  | { readonly type: "clear" }
  | { readonly requestId: number; readonly type: "start" }
  | {
      readonly items: ReadonlyArray<CalendarSearchResultRow>;
      readonly requestId: number;
      readonly totalCount: number;
      readonly type: "resolve";
      readonly unhydratedDocumentCount: number;
    }
  | {
      readonly message: string;
      readonly requestId: number;
      readonly type: "fail";
    };

export const INITIAL_CALENDAR_SEARCH_STATE: CalendarSearchState = {
  status: "idle",
  unhydratedDocumentCount: 0,
};

const EMPTY_SEARCH_ITEMS: ReadonlyArray<CalendarSearchResultRow> = [];

function currentDisplayItems(state: CalendarSearchState): {
  readonly items: ReadonlyArray<CalendarSearchResultRow>;
  readonly totalCount: number | null;
} {
  switch (state.status) {
    case "ready":
      return { items: state.items, totalCount: state.totalCount };
    case "searching":
    case "error":
      return {
        items: state.previousItems,
        totalCount: state.previousTotalCount,
      };
    case "idle":
      return { items: EMPTY_SEARCH_ITEMS, totalCount: null };
  }
}

export interface DisplayedCalendarSearchResults {
  /** Settled match count, or null before any search has settled. */
  readonly displayedTotalCount: number | null;
  readonly items: ReadonlyArray<CalendarSearchResultRow>;
  readonly totalCount: number;
}

export function readDisplayedCalendarSearchResults(
  state: CalendarSearchState,
): DisplayedCalendarSearchResults {
  const { items, totalCount } = currentDisplayItems(state);
  return {
    displayedTotalCount: totalCount,
    items,
    totalCount: totalCount ?? 0,
  };
}

export function transitionCalendarSearchState(
  state: CalendarSearchState,
  event: CalendarSearchEvent,
): CalendarSearchState {
  switch (event.type) {
    case "clear":
      return state.status === "idle" && state.unhydratedDocumentCount === 0
        ? state
        : INITIAL_CALENDAR_SEARCH_STATE;
    case "start": {
      const preserved = currentDisplayItems(state);
      return {
        previousItems: preserved.items,
        previousTotalCount: preserved.totalCount,
        requestId: event.requestId,
        status: "searching",
        unhydratedDocumentCount: state.unhydratedDocumentCount,
      };
    }
    case "resolve": {
      if (state.status !== "searching" || state.requestId !== event.requestId) {
        return state;
      }
      return {
        items: event.items,
        requestId: event.requestId,
        status: "ready",
        totalCount: event.totalCount,
        unhydratedDocumentCount: event.unhydratedDocumentCount,
      };
    }
    case "fail": {
      if (state.status !== "searching" || state.requestId !== event.requestId) {
        return state;
      }
      return {
        message: event.message,
        previousItems: state.previousItems,
        previousTotalCount: state.previousTotalCount,
        requestId: event.requestId,
        status: "error",
        unhydratedDocumentCount: state.unhydratedDocumentCount,
      };
    }
    default: {
      const unreachable: never = event;
      throw new Error(`Unknown calendar search event ${String(unreachable)}`);
    }
  }
}
