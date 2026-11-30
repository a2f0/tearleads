import type { SearchScopeMessageTarget } from "../messages";
import type { SearchRoute } from "../routes";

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
