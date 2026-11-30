import type {
  DocumentSearchResultRow,
  DocumentSearchSort,
  DocumentSearchSortKey,
} from "@tearleads/client-sdk";

// The query and index-backfill state every document search host runs: which
// window of matches is on screen, and how far local indexing has got. Scope
// (which folders a host searches) belongs to the host.

export const DEFAULT_SEARCH_SORT: DocumentSearchSort = {
  direction: "asc",
  key: "relevance",
};

export type SearchQueryToken = symbol;

export type SearchQueryState =
  | {
      readonly status: "idle";
      readonly unhydratedDocumentCount: number;
    }
  | {
      readonly previousOffset: number;
      readonly previousRows: ReadonlyArray<DocumentSearchResultRow>;
      readonly previousTotalCount: number | null;
      readonly requestId: number;
      readonly status: "searching";
      readonly unhydratedDocumentCount: number;
    }
  | {
      readonly offset: number;
      readonly queryToken?: SearchQueryToken | undefined;
      readonly requestId: number;
      readonly rows: ReadonlyArray<DocumentSearchResultRow>;
      readonly status: "ready";
      readonly totalCount: number;
      readonly unhydratedDocumentCount: number;
    }
  | {
      readonly message: string;
      readonly previousOffset: number;
      readonly previousRows: ReadonlyArray<DocumentSearchResultRow>;
      readonly previousTotalCount: number | null;
      readonly requestId: number;
      readonly status: "error";
      readonly unhydratedDocumentCount: number;
    };

export type SearchQueryEvent =
  | {
      readonly type: "clear";
      readonly unhydratedDocumentCount?: number;
    }
  | {
      readonly requestId: number;
      readonly type: "start";
    }
  | {
      readonly offset: number;
      readonly queryToken?: SearchQueryToken | undefined;
      readonly requestId: number;
      readonly rows: ReadonlyArray<DocumentSearchResultRow>;
      readonly totalCount: number;
      readonly type: "resolve";
      readonly unhydratedDocumentCount: number;
    }
  | {
      readonly message: string;
      readonly requestId: number;
      readonly type: "fail";
    };

export const INITIAL_SEARCH_QUERY_STATE: SearchQueryState = {
  status: "idle",
  unhydratedDocumentCount: 0,
};

const EMPTY_SEARCH_ROWS: ReadonlyArray<DocumentSearchResultRow> = [];

function currentDisplayRows(state: SearchQueryState): {
  readonly offset: number;
  readonly rows: ReadonlyArray<DocumentSearchResultRow>;
  readonly totalCount: number | null;
} {
  switch (state.status) {
    case "ready":
      return {
        offset: state.offset,
        rows: state.rows,
        totalCount: state.totalCount,
      };
    case "searching":
    case "error":
      return {
        offset: state.previousOffset,
        rows: state.previousRows,
        totalCount: state.previousTotalCount,
      };
    case "idle":
      return { offset: 0, rows: EMPTY_SEARCH_ROWS, totalCount: null };
  }
}

export interface DisplayedSearchResults {
  /** The settled match count, or null before any search has settled. */
  readonly displayedTotalCount: number | null;
  readonly rows: ReadonlyArray<DocumentSearchResultRow>;
  readonly servedOffset: number;
  readonly totalCount: number;
}

/**
 * The rows a results view draws for a query state. A search in flight, or one
 * that failed, keeps the last settled window on screen so typing never blanks
 * the list.
 */
export function readDisplayedSearchResults(
  state: SearchQueryState,
): DisplayedSearchResults {
  const { offset, rows, totalCount } = currentDisplayRows(state);
  return {
    displayedTotalCount: totalCount,
    rows,
    servedOffset: offset,
    totalCount: totalCount ?? 0,
  };
}

export function transitionSearchQueryState(
  state: SearchQueryState,
  event: SearchQueryEvent,
): SearchQueryState {
  switch (event.type) {
    case "clear": {
      const nextUnhydratedCount =
        event.unhydratedDocumentCount ?? state.unhydratedDocumentCount;
      if (
        state.status === "idle" &&
        state.unhydratedDocumentCount === nextUnhydratedCount
      ) {
        return state;
      }
      return {
        status: "idle",
        unhydratedDocumentCount: nextUnhydratedCount,
      };
    }
    case "start": {
      const preserved = currentDisplayRows(state);
      return {
        previousOffset: preserved.offset,
        previousRows: preserved.rows,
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
        offset: event.offset,
        ...(event.queryToken !== undefined
          ? { queryToken: event.queryToken }
          : {}),
        requestId: event.requestId,
        rows: event.rows,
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
        previousOffset: state.previousOffset,
        previousRows: state.previousRows,
        previousTotalCount: state.previousTotalCount,
        requestId: event.requestId,
        status: "error",
        unhydratedDocumentCount: state.unhydratedDocumentCount,
      };
    }
  }
}

export type SearchBackfillState =
  | { readonly status: "idle" }
  | {
      readonly indexedCount: number;
      readonly status: "indexing";
      readonly totalCount: number;
    }
  | {
      readonly indexedCount: number;
      readonly status: "ready";
      readonly totalCount: number;
    }
  | {
      readonly message: string;
      readonly status: "error";
    };

export type SearchBackfillEvent =
  | { readonly type: "reset" }
  | {
      readonly indexedCount: number;
      readonly totalCount: number;
      readonly type: "progress";
    }
  | {
      readonly indexedCount: number;
      readonly totalCount: number;
      readonly type: "complete";
    }
  | {
      readonly message: string;
      readonly type: "fail";
    };

export const INITIAL_SEARCH_BACKFILL_STATE: SearchBackfillState = {
  status: "idle",
};

export function transitionSearchBackfillState(
  _state: SearchBackfillState,
  event: SearchBackfillEvent,
): SearchBackfillState {
  switch (event.type) {
    case "reset":
      return INITIAL_SEARCH_BACKFILL_STATE;
    case "progress":
      return event.indexedCount >= event.totalCount
        ? {
            indexedCount: event.indexedCount,
            status: "ready",
            totalCount: event.totalCount,
          }
        : {
            indexedCount: event.indexedCount,
            status: "indexing",
            totalCount: event.totalCount,
          };
    case "complete":
      return {
        indexedCount: event.indexedCount,
        status: "ready",
        totalCount: event.totalCount,
      };
    case "fail":
      return {
        message: event.message,
        status: "error",
      };
  }
}

export function isSearchQueryWindowCovered(params: {
  readonly limit: number;
  readonly offset: number;
  readonly queryToken: SearchQueryToken;
  readonly state: SearchQueryState;
}): boolean {
  const { limit, offset, queryToken, state } = params;
  if (state.status !== "ready" || state.queryToken !== queryToken) {
    return false;
  }
  if (state.totalCount === 0) {
    return true;
  }
  if (offset < state.offset) {
    return false;
  }
  const resolvedEnd = state.offset + state.rows.length;
  return resolvedEnd >= state.totalCount || offset + limit <= resolvedEnd;
}

export function getNextSearchSort(
  current: DocumentSearchSort,
  key: DocumentSearchSortKey,
): DocumentSearchSort {
  if (key === "relevance") {
    return { direction: "asc", key: "relevance" };
  }
  if (current.key === key) {
    return {
      direction: current.direction === "asc" ? "desc" : "asc",
      key,
    };
  }
  return {
    direction: key === "modified" ? "desc" : "asc",
    key,
  };
}
