import type {
  DocumentSearchResultRow,
  DocumentSearchSort,
  DocumentSearchSortKey,
} from "@tearleads/client-sdk";

export type SearchQueryState =
  | {
      readonly status: "idle";
      readonly unhydratedDocumentCount: number;
    }
  | {
      readonly previousOffset: number;
      readonly previousRows: ReadonlyArray<DocumentSearchResultRow>;
      readonly previousTotalCount: number;
      readonly requestId: number;
      readonly status: "searching";
      readonly unhydratedDocumentCount: number;
    }
  | {
      readonly offset: number;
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
      readonly previousTotalCount: number;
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

function currentDisplayRows(state: SearchQueryState): {
  readonly offset: number;
  readonly rows: ReadonlyArray<DocumentSearchResultRow>;
  readonly totalCount: number;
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
      return { offset: 0, rows: [], totalCount: 0 };
  }
}

export function transitionSearchQueryState(
  state: SearchQueryState,
  event: SearchQueryEvent,
): SearchQueryState {
  switch (event.type) {
    case "clear":
      return {
        status: "idle",
        unhydratedDocumentCount:
          event.unhydratedDocumentCount ?? state.unhydratedDocumentCount,
      };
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
  }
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
