import type {
  DocumentSearchResultRow,
  DocumentSearchSort,
  DocumentSearchSortKey,
} from "@tearleads/client-sdk";
import type { SearchScopeMessageTarget } from "../messages";
import type { SearchRoute } from "../routes";

export const DEFAULT_SEARCH_SORT: DocumentSearchSort = {
  direction: "asc",
  key: "relevance",
};

export type SearchScopeState =
  | {
      readonly includeSubfolders: boolean;
      readonly includeTrash: boolean;
      readonly lastFolderId: string | null;
      readonly status: "global";
    }
  | {
      readonly containerId: string;
      readonly includeSubfolders: boolean;
      readonly includeTrash: boolean;
      readonly status: "folder";
    };

export type SearchScopeEvent =
  | {
      readonly activeExplorerContainerId: string | null;
      readonly route: SearchRoute;
      readonly type: "reset";
    }
  | {
      readonly scopeState: SearchScopeState;
      readonly type: "restore";
    }
  | { readonly type: "reconcile-missing-folder" }
  | { readonly route: SearchRoute; readonly type: "sync-route" }
  | {
      readonly scope: SearchScopeMessageTarget;
      readonly type: "apply-bus-scope";
    }
  | { readonly type: "select-global" }
  | { readonly containerId: string; readonly type: "select-folder" }
  | { readonly containerId: string; readonly type: "search-in-folder" }
  | { readonly checked: boolean; readonly type: "set-include-subfolders" }
  | { readonly checked: boolean; readonly type: "set-include-trash" };

export function createInitialSearchScopeState(input: {
  readonly activeExplorerContainerId: string | null;
  readonly route: SearchRoute;
}): SearchScopeState {
  if (input.route.kind === "folder") {
    return {
      containerId: input.route.containerId,
      includeSubfolders: true,
      includeTrash: false,
      status: "folder",
    };
  }
  return {
    includeSubfolders: true,
    includeTrash: false,
    lastFolderId: input.activeExplorerContainerId,
    status: "global",
  };
}

function toGlobalScope(state: SearchScopeState): SearchScopeState {
  return {
    includeSubfolders: state.includeSubfolders,
    includeTrash: state.includeTrash,
    lastFolderId:
      state.status === "folder" ? state.containerId : state.lastFolderId,
    status: "global",
  };
}

export function transitionSearchScopeState(
  state: SearchScopeState,
  event: SearchScopeEvent,
): SearchScopeState {
  switch (event.type) {
    case "reset":
      return createInitialSearchScopeState({
        activeExplorerContainerId: event.activeExplorerContainerId,
        route: event.route,
      });
    case "restore":
      return event.scopeState;
    case "reconcile-missing-folder":
      return {
        includeSubfolders: state.includeSubfolders,
        includeTrash: state.includeTrash,
        lastFolderId: null,
        status: "global",
      };
    case "sync-route":
      return event.route.kind === "folder"
        ? {
            containerId: event.route.containerId,
            includeSubfolders: state.includeSubfolders,
            includeTrash: state.includeTrash,
            status: "folder",
          }
        : toGlobalScope(state);
    case "apply-bus-scope":
      return event.scope.kind === "folder"
        ? {
            containerId: event.scope.containerId,
            includeSubfolders:
              event.scope.includeSubfolders ?? state.includeSubfolders,
            includeTrash: state.includeTrash,
            status: "folder",
          }
        : toGlobalScope(state);
    case "select-global":
      return toGlobalScope(state);
    case "select-folder":
      return {
        containerId: event.containerId,
        includeSubfolders: state.includeSubfolders,
        includeTrash: state.includeTrash,
        status: "folder",
      };
    case "search-in-folder":
      return {
        containerId: event.containerId,
        includeSubfolders: true,
        includeTrash: state.includeTrash,
        status: "folder",
      };
    case "set-include-subfolders":
      return { ...state, includeSubfolders: event.checked };
    case "set-include-trash":
      return { ...state, includeTrash: event.checked };
  }
}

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
      readonly state: SearchQueryState;
      readonly type: "restore";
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
    case "restore":
      return event.state;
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
