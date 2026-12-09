import type {
  ContainerNode,
  DocumentSearchItemKind,
  DocumentSearchScope,
  DocumentSearchSortKey,
  StoredDocumentKind,
} from "@tearleads/client-sdk";
import { useMiniAppRouteSegments } from "@tearleads/windowing";
import { type Dispatch, useCallback, useEffect, useMemo, useRef } from "react";
import { useMiniAppMessage } from "../../shared/bus/bus";
import { useActiveExplorerContainerId } from "../../shared/containers/activeExplorerContainer";
import { getNextSearchSort } from "../../shared/search/searchQueryMachine";
import { useVisibleSearchFolders } from "../../shared/search/useVisibleSearchFolders";
import type { MiniAppId } from "../../types";
import type { SearchMiniAppMessage } from "../messages";
import type {
  SearchScopeEvent,
  SearchScopeState,
} from "../model/searchStateMachine";
import {
  ALL_DOCUMENT_TYPES_FILTER,
  FOLDER_ITEM_TYPE_FILTER,
} from "../results/SearchToolbar";
import {
  formatSearchRouteSegments,
  parseSearchRouteSegments,
  type SearchRoute,
} from "../routes";
import { useHistoryBackedSearchState } from "./useSearchHistorySync";

function getRouteKey(route: SearchRoute): string {
  return route.kind === "folder" ? `folder:${route.containerId}` : "global";
}

function useSearchRouteAndBusSync(params: {
  readonly dispatchScope: Dispatch<SearchScopeEvent>;
  readonly isRouted: boolean;
  readonly parsedRoute: SearchRoute;
  readonly setImmediateQuery: (value: string) => void;
  readonly setPathSegments: (
    segments: ReadonlyArray<string>,
    options?: { replace?: boolean },
  ) => void;
}) {
  const {
    dispatchScope,
    isRouted,
    parsedRoute,
    setImmediateQuery,
    setPathSegments,
  } = params;
  const routeKey = getRouteKey(parsedRoute);
  const lastRouteKeyRef = useRef(routeKey);

  useEffect(() => {
    if (!isRouted || lastRouteKeyRef.current === routeKey) {
      return;
    }
    lastRouteKeyRef.current = routeKey;
    dispatchScope({ route: parsedRoute, type: "sync-route" });
  }, [dispatchScope, isRouted, parsedRoute, routeKey]);

  const syncRoute = useCallback(
    (nextRoute: SearchRoute) => {
      if (!isRouted) {
        return;
      }
      lastRouteKeyRef.current = getRouteKey(nextRoute);
      setPathSegments(formatSearchRouteSegments(nextRoute), {
        replace: true,
      });
    },
    [isRouted, setPathSegments],
  );

  const handleBusMessage = useCallback(
    (message: SearchMiniAppMessage) => {
      if (message.type !== "set-scope") {
        return;
      }
      dispatchScope({ scope: message.scope, type: "apply-bus-scope" });
      syncRoute(
        message.scope.kind === "folder"
          ? { containerId: message.scope.containerId, kind: "folder" }
          : { kind: "global" },
      );
      if (message.initialQuery !== undefined) {
        setImmediateQuery(message.initialQuery);
      }
    },
    [dispatchScope, setImmediateQuery, syncRoute],
  );
  useMiniAppMessage("search", handleBusMessage);

  return { syncRoute };
}

function resolveSearchFolderPresentation(params: {
  readonly activeExplorerContainerId: string | null;
  readonly fallbackFolderId: string | null;
  readonly nodesById: ReadonlyMap<string, ContainerNode>;
  readonly scopeState: SearchScopeState;
}): {
  readonly currentFolderName: string | null;
  readonly defaultFolderTargetId: string | null;
  readonly selectedFolderId: string | null;
} {
  const { activeExplorerContainerId, nodesById, scopeState } = params;
  const activeValidId =
    activeExplorerContainerId && nodesById.has(activeExplorerContainerId)
      ? activeExplorerContainerId
      : null;
  const rememberedFolderId =
    scopeState.status === "global" &&
    scopeState.lastFolderId &&
    nodesById.has(scopeState.lastFolderId)
      ? scopeState.lastFolderId
      : null;
  const defaultFolderTargetId =
    activeValidId ?? rememberedFolderId ?? params.fallbackFolderId;
  const selectedFolderId =
    scopeState.status === "folder"
      ? scopeState.containerId
      : defaultFolderTargetId;
  const nameCandidateId =
    scopeState.status === "folder"
      ? scopeState.containerId
      : defaultFolderTargetId;

  return {
    currentFolderName: nameCandidateId
      ? (nodesById.get(nameCandidateId)?.name ?? null)
      : null,
    defaultFolderTargetId,
    selectedFolderId,
  };
}

function useDerivedSearchScope(params: {
  readonly activeExplorerContainerId: string | null;
  readonly documentKindFilter: string;
  readonly fallbackFolderId: string | null;
  readonly nodesById: ReadonlyMap<string, ContainerNode>;
  readonly scopeState: SearchScopeState;
  readonly trashContainerIds: ReadonlyArray<string>;
}) {
  const presentation = useMemo(
    () =>
      resolveSearchFolderPresentation({
        activeExplorerContainerId: params.activeExplorerContainerId,
        fallbackFolderId: params.fallbackFolderId,
        nodesById: params.nodesById,
        scopeState: params.scopeState,
      }),
    [
      params.activeExplorerContainerId,
      params.fallbackFolderId,
      params.nodesById,
      params.scopeState,
    ],
  );

  // Never downgrade an explicit folder scope to global while containerStore is
  // still hydrating; query that exact containerId directly.
  const searchScope = useMemo<DocumentSearchScope>(() => {
    if (params.scopeState.status === "folder") {
      return {
        containerId: params.scopeState.containerId,
        includeSubfolders: params.scopeState.includeSubfolders,
        kind: "folder",
        trashContainerIds: params.trashContainerIds,
      };
    }
    return {
      includeTrash: params.scopeState.includeTrash,
      kind: "global",
      trashContainerIds: params.trashContainerIds,
    };
  }, [params.scopeState, params.trashContainerIds]);

  const { documentKindsFilterList, itemKindsFilterList } = useMemo<{
    readonly documentKindsFilterList:
      | ReadonlyArray<StoredDocumentKind>
      | undefined;
    readonly itemKindsFilterList:
      | ReadonlyArray<DocumentSearchItemKind>
      | undefined;
  }>(() => {
    if (params.documentKindFilter === ALL_DOCUMENT_TYPES_FILTER) {
      return {
        documentKindsFilterList: undefined,
        itemKindsFilterList: undefined,
      };
    }
    if (params.documentKindFilter === FOLDER_ITEM_TYPE_FILTER) {
      return {
        documentKindsFilterList: undefined,
        itemKindsFilterList: ["container"],
      };
    }
    return {
      documentKindsFilterList: [params.documentKindFilter],
      itemKindsFilterList: ["document"],
    };
  }, [params.documentKindFilter]);

  return {
    ...presentation,
    documentKindsFilterList,
    itemKindsFilterList,
    searchScope,
  };
}

function useSearchScopeActions(params: {
  readonly currentScopeKind: "folder" | "global";
  readonly defaultFolderTargetId: string | null;
  readonly dispatchScope: Dispatch<SearchScopeEvent>;
  readonly syncRoute: (nextRoute: SearchRoute) => void;
}) {
  const { currentScopeKind, defaultFolderTargetId, dispatchScope, syncRoute } =
    params;

  const setScopeKind = useCallback(
    (nextKind: "folder" | "global") => {
      if (nextKind === currentScopeKind) {
        return;
      }
      if (nextKind === "folder") {
        if (!defaultFolderTargetId) {
          return;
        }
        dispatchScope({
          containerId: defaultFolderTargetId,
          type: "select-folder",
        });
        syncRoute({ containerId: defaultFolderTargetId, kind: "folder" });
        return;
      }
      dispatchScope({ type: "select-global" });
      syncRoute({ kind: "global" });
    },
    [currentScopeKind, defaultFolderTargetId, dispatchScope, syncRoute],
  );

  const setSelectedFolderId = useCallback(
    (containerId: string) => {
      dispatchScope({ containerId, type: "select-folder" });
      syncRoute({ containerId, kind: "folder" });
    },
    [dispatchScope, syncRoute],
  );

  const searchInFolder = useCallback(
    (containerId: string) => {
      dispatchScope({ containerId, type: "search-in-folder" });
      syncRoute({ containerId, kind: "folder" });
    },
    [dispatchScope, syncRoute],
  );

  const setIncludeSubfolders = useCallback(
    (checked: boolean) => {
      dispatchScope({ checked, type: "set-include-subfolders" });
    },
    [dispatchScope],
  );

  const setIncludeTrash = useCallback(
    (checked: boolean) => {
      dispatchScope({ checked, type: "set-include-trash" });
    },
    [dispatchScope],
  );

  return {
    searchInFolder,
    setIncludeSubfolders,
    setIncludeTrash,
    setScopeKind,
    setSelectedFolderId,
  };
}

function useReconcileMissingSearchFolder(params: {
  readonly containersReady: boolean;
  readonly dispatchScope: Dispatch<SearchScopeEvent>;
  readonly nodesById: ReadonlyMap<string, ContainerNode>;
  readonly scopeState: SearchScopeState;
  readonly syncRoute: (nextRoute: SearchRoute) => void;
}) {
  const { containersReady, dispatchScope, nodesById, scopeState, syncRoute } =
    params;
  useEffect(() => {
    if (
      containersReady &&
      scopeState.status === "folder" &&
      !nodesById.has(scopeState.containerId)
    ) {
      dispatchScope({ type: "reconcile-missing-folder" });
      syncRoute({ kind: "global" });
    }
  }, [containersReady, dispatchScope, nodesById, scopeState, syncRoute]);
}

export function useSearchScopeState() {
  const { historyEntryKey, isRouted, pathSegments, setPathSegments } =
    useMiniAppRouteSegments("search" satisfies MiniAppId);
  const activeExplorerContainerId = useActiveExplorerContainerId();
  const folders = useVisibleSearchFolders();
  const parsedRoute = useMemo(
    () => parseSearchRouteSegments(pathSegments),
    [pathSegments],
  );
  const state = useHistoryBackedSearchState({
    activeExplorerContainerId,
    domainScope: folders.domainScope,
    historyEntryKey,
    parsedRoute,
  });
  const { syncRoute } = useSearchRouteAndBusSync({
    dispatchScope: state.dispatchScope,
    isRouted,
    parsedRoute,
    setImmediateQuery: state.setImmediateQuery,
    setPathSegments,
  });
  useReconcileMissingSearchFolder({
    containersReady: folders.containersReady,
    dispatchScope: state.dispatchScope,
    nodesById: folders.nodesById,
    scopeState: state.scopeState,
    syncRoute,
  });

  const derived = useDerivedSearchScope({
    activeExplorerContainerId,
    documentKindFilter: state.documentKindFilter,
    fallbackFolderId: folders.folderOptions[0]?.id ?? null,
    nodesById: folders.nodesById,
    scopeState: state.scopeState,
    trashContainerIds: folders.trashContainerIds,
  });
  const actions = useSearchScopeActions({
    currentScopeKind: state.scopeState.status,
    defaultFolderTargetId: derived.defaultFolderTargetId,
    dispatchScope: state.dispatchScope,
    syncRoute,
  });
  const toggleSort = useCallback(
    (key: DocumentSearchSortKey) => {
      state.setSort((current) => getNextSearchSort(current, key));
    },
    [state.setSort],
  );

  return {
    ...actions,
    allowEmptyQuery: state.allowEmptyQuery,
    canClear: state.canClear,
    clearQuery: state.clearQuery,
    containersReady: folders.containersReady,
    currentFolderName: derived.currentFolderName,
    currentOrganizationId: folders.currentOrganizationId,
    documentKindFilter: state.documentKindFilter,
    documentKindsFilterList: derived.documentKindsFilterList,
    domainScope: folders.domainScope,
    effectiveQuery: state.effectiveQuery,
    folderOptions: folders.folderOptions,
    hasActiveSearch: state.hasActiveSearch,
    historyEntryKey,
    includeSubfolders: state.scopeState.includeSubfolders,
    includeTrash: state.scopeState.includeTrash,
    itemKindsFilterList: derived.itemKindsFilterList,
    nodesById: folders.nodesById,
    query: state.query,
    restoredSnapshot: state.restoredSnapshot,
    scopeKind: state.scopeState.status,
    scopeState: state.scopeState,
    searchScope: derived.searchScope,
    selectedFolderId: derived.selectedFolderId,
    setDocumentKindFilter: state.setDocumentKindFilter,
    setQuery: state.setQuery,
    sort: state.sort,
    submitQuery: state.submitQuery,
    toggleSort,
    visibleForeignSystemContainerNames:
      folders.visibleForeignSystemContainerNames,
    visibleSystemSlots: folders.visibleSystemSlotList,
  };
}

export type SearchScopeModel = ReturnType<typeof useSearchScopeState>;
