import type {
  ContainerNode,
  DocumentSearchScope,
  DocumentSearchSort,
  DocumentSearchSortKey,
  StoredDocumentKind,
} from "@tearleads/client-sdk";
import { useMiniAppRouteSegments } from "@tearleads/windowing";
import {
  type Dispatch,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { CONTACTS_CONTAINER_NAME } from "../../../stores/systemContainers";
import { useMiniAppMessage } from "../../bus";
import { useActiveExplorerContainerId } from "../../shared/containers/activeExplorerContainer";
import type { MiniAppId } from "../../types";
import type { SearchMiniAppMessage } from "../messages";
import {
  createInitialSearchScopeState,
  getNextSearchSort,
  type SearchScopeEvent,
  type SearchScopeState,
  transitionSearchScopeState,
} from "../model/searchStateMachine";
import { ALL_DOCUMENT_TYPES_FILTER } from "../results/SearchToolbar";
import {
  formatSearchRouteSegments,
  parseSearchRouteSegments,
  type SearchRoute,
} from "../routes";
import { useVisibleSearchFolders } from "./useVisibleSearchFolders";

const SEARCH_DEBOUNCE_MS = 130;
const VISIBLE_FOREIGN_SYSTEM_CONTAINER_NAMES: ReadonlyArray<string> = [
  CONTACTS_CONTAINER_NAME,
];

function getRouteKey(route: SearchRoute): string {
  return route.kind === "folder" ? `folder:${route.containerId}` : "global";
}

function useDebouncedSearchQuery() {
  const [query, setQueryState] = useState("");
  const [effectiveQuery, setEffectiveQuery] = useState("");

  useEffect(() => {
    if (query.trim().length === 0) {
      setEffectiveQuery("");
      return;
    }
    const timer = setTimeout(() => {
      setEffectiveQuery(query);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query]);

  const setQuery = useCallback((value: string) => {
    setQueryState(value);
    if (value.trim().length === 0) {
      setEffectiveQuery("");
    }
  }, []);

  const setImmediateQuery = useCallback((value: string) => {
    setQueryState(value);
    setEffectiveQuery(value);
  }, []);

  return { effectiveQuery, query, setImmediateQuery, setQuery };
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

  const documentKindsFilterList = useMemo<
    ReadonlyArray<StoredDocumentKind> | undefined
  >(
    () =>
      params.documentKindFilter === ALL_DOCUMENT_TYPES_FILTER
        ? undefined
        : [params.documentKindFilter],
    [params.documentKindFilter],
  );

  return { ...presentation, documentKindsFilterList, searchScope };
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

function useSearchScopeLifecycleSync(params: {
  readonly activeExplorerContainerId: string | null;
  readonly containersReady: boolean;
  readonly dispatchScope: Dispatch<SearchScopeEvent>;
  readonly domainScope: unknown;
  readonly nodesById: ReadonlyMap<string, ContainerNode>;
  readonly parsedRoute: SearchRoute;
  readonly scopeState: SearchScopeState;
  readonly syncRoute: (nextRoute: SearchRoute) => void;
}) {
  const {
    activeExplorerContainerId,
    containersReady,
    dispatchScope,
    domainScope,
    nodesById,
    parsedRoute,
    scopeState,
    syncRoute,
  } = params;
  const lastDomainScopeRef = useRef(domainScope);

  useEffect(() => {
    if (lastDomainScopeRef.current === domainScope) {
      return;
    }
    lastDomainScopeRef.current = domainScope;
    dispatchScope({
      activeExplorerContainerId,
      route: parsedRoute,
      type: "reset",
    });
  }, [activeExplorerContainerId, dispatchScope, domainScope, parsedRoute]);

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
  const { isRouted, pathSegments, setPathSegments } = useMiniAppRouteSegments(
    "search" satisfies MiniAppId,
  );
  const activeExplorerContainerId = useActiveExplorerContainerId();
  const folders = useVisibleSearchFolders();
  const parsedRoute = useMemo(
    () => parseSearchRouteSegments(pathSegments),
    [pathSegments],
  );
  const [scopeState, dispatchScope] = useReducer(
    transitionSearchScopeState,
    { activeExplorerContainerId, route: parsedRoute },
    createInitialSearchScopeState,
  );
  const [documentKindFilter, setDocumentKindFilter] = useState<string>(
    ALL_DOCUMENT_TYPES_FILTER,
  );
  const [sort, setSort] = useState<DocumentSearchSort>({
    direction: "asc",
    key: "relevance",
  });
  const { effectiveQuery, query, setImmediateQuery, setQuery } =
    useDebouncedSearchQuery();

  const { syncRoute } = useSearchRouteAndBusSync({
    dispatchScope,
    isRouted,
    parsedRoute,
    setImmediateQuery,
    setPathSegments,
  });

  useSearchScopeLifecycleSync({
    activeExplorerContainerId,
    containersReady: folders.containersReady,
    dispatchScope,
    domainScope: folders.domainScope,
    nodesById: folders.nodesById,
    parsedRoute,
    scopeState,
    syncRoute,
  });

  const derived = useDerivedSearchScope({
    activeExplorerContainerId,
    documentKindFilter,
    fallbackFolderId: folders.folderOptions[0]?.id ?? null,
    nodesById: folders.nodesById,
    scopeState,
    trashContainerIds: folders.trashContainerIds,
  });

  const actions = useSearchScopeActions({
    currentScopeKind: scopeState.status,
    defaultFolderTargetId: derived.defaultFolderTargetId,
    dispatchScope,
    syncRoute,
  });

  const toggleSort = useCallback((key: DocumentSearchSortKey) => {
    setSort((current) => getNextSearchSort(current, key));
  }, []);

  return {
    ...actions,
    containersReady: folders.containersReady,
    currentFolderName: derived.currentFolderName,
    currentOrganizationId: folders.currentOrganizationId,
    documentKindFilter,
    documentKindsFilterList: derived.documentKindsFilterList,
    effectiveQuery,
    folderOptions: folders.folderOptions,
    includeSubfolders: scopeState.includeSubfolders,
    includeTrash: scopeState.includeTrash,
    nodesById: folders.nodesById,
    query,
    scopeKind: scopeState.status,
    searchScope: derived.searchScope,
    selectedFolderId: derived.selectedFolderId,
    setDocumentKindFilter,
    setQuery,
    sort,
    toggleSort,
    visibleForeignSystemContainerNames: VISIBLE_FOREIGN_SYSTEM_CONTAINER_NAMES,
    visibleSystemSlots: folders.visibleSystemSlotList,
  };
}

export type SearchScopeModel = ReturnType<typeof useSearchScopeState>;
