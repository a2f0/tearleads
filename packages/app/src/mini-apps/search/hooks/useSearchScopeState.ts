import type {
  ContainerNode,
  DocumentSearchScope,
  DocumentSearchSort,
  DocumentSearchSortKey,
  StoredDocumentKind,
} from "@tearleads/client-sdk";
import { useMiniAppRouteSegments } from "@tearleads/windowing";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";
import { useTearleadsExternalStoreSnapshot } from "../../../providers/sdk/useTearleadsSubscription";
import {
  EXPLORER_TRASH_CONTAINER_ICON,
  isTrashSystemContainerNode,
} from "../../../stores/systemContainers";
import { useMiniAppMessage } from "../../bus";
import { useActiveExplorerContainerId } from "../../shared/containers/activeExplorerContainer";
import { buildSortedContainerSelectOptions } from "../../shared/containers/containerTreeModel";
import type { MiniAppId } from "../../types";
import type { SearchMiniAppMessage } from "../messages";
import { getNextSearchSort } from "../model/searchStateMachine";
import { ALL_DOCUMENT_TYPES_FILTER } from "../results/SearchToolbar";
import {
  formatSearchRouteSegments,
  parseSearchRouteSegments,
  type SearchRoute,
} from "../routes";

const SEARCH_DEBOUNCE_MS = 130;

function collectTrashContainerIds(
  nodes: ReadonlyArray<ContainerNode>,
  currentOrganizationId: string | null | undefined,
): string[] {
  const ids: string[] = [];
  for (const node of nodes) {
    if (
      isTrashSystemContainerNode(node, {
        currentOrganizationId,
        trashSystemSlot: null,
      }) ||
      (node.systemSlot !== null &&
        node.icon?.trim() === EXPLORER_TRASH_CONTAINER_ICON)
    ) {
      ids.push(node.id);
    }
  }
  return ids;
}

function getRouteKey(route: SearchRoute): string {
  return route.kind === "folder" ? `folder:${route.containerId}` : "global";
}

function useDebouncedSearchQuery() {
  const [query, setQuery] = useState("");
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

  const setImmediateQuery = useCallback((value: string) => {
    setQuery(value);
    setEffectiveQuery(value);
  }, []);

  return { effectiveQuery, query, setImmediateQuery, setQuery };
}

function useVisibleSearchFolders() {
  const appData = useTearleadsRuntime();
  const tearleads = useTearleads();
  const scopeKey = appData.state.domainScope;
  const containerStore = useMemo(
    () => tearleads.deviceFirst.open().containerStore,
    [scopeKey, tearleads],
  );
  const containerSnapshot = useTearleadsExternalStoreSnapshot(containerStore);

  const visibleNodes = useMemo(
    () =>
      containerSnapshot.nodes.filter((node) => node.metadataReady !== false),
    [containerSnapshot.nodes],
  );
  const nodesById = useMemo(
    () => new Map(visibleNodes.map((node) => [node.id, node])),
    [visibleNodes],
  );
  const folderOptions = useMemo(
    () => buildSortedContainerSelectOptions(visibleNodes, nodesById),
    [nodesById, visibleNodes],
  );
  const trashContainerIds = useMemo(
    () => collectTrashContainerIds(visibleNodes, appData.auth.organizationId),
    [appData.auth.organizationId, visibleNodes],
  );

  return { folderOptions, nodesById, trashContainerIds };
}

function useSearchRouteAndBusSync(params: {
  readonly isRouted: boolean;
  readonly parsedRoute: SearchRoute;
  readonly setImmediateQuery: (value: string) => void;
  readonly setIncludeSubfolders: (checked: boolean) => void;
  readonly setPathSegments: (
    segments: ReadonlyArray<string>,
    options?: { replace?: boolean },
  ) => void;
  readonly setScopeKindState: (kind: "folder" | "global") => void;
  readonly setSelectedFolderIdState: (containerId: string | null) => void;
}) {
  const {
    isRouted,
    parsedRoute,
    setImmediateQuery,
    setIncludeSubfolders,
    setPathSegments,
    setScopeKindState,
    setSelectedFolderIdState,
  } = params;
  const routeKey = getRouteKey(parsedRoute);
  const lastRouteKeyRef = useRef(routeKey);

  useEffect(() => {
    if (lastRouteKeyRef.current === routeKey) {
      return;
    }
    lastRouteKeyRef.current = routeKey;
    if (parsedRoute.kind === "folder") {
      setScopeKindState("folder");
      setSelectedFolderIdState(parsedRoute.containerId);
    } else {
      setScopeKindState("global");
    }
  }, [parsedRoute, routeKey, setScopeKindState, setSelectedFolderIdState]);

  const syncRoute = useCallback(
    (nextRoute: SearchRoute) => {
      lastRouteKeyRef.current = getRouteKey(nextRoute);
      if (isRouted) {
        setPathSegments(formatSearchRouteSegments(nextRoute), {
          replace: true,
        });
      }
    },
    [isRouted, setPathSegments],
  );

  const handleBusMessage = useCallback(
    (message: SearchMiniAppMessage) => {
      if (message.type !== "set-scope") {
        return;
      }
      if (message.scope.kind === "folder") {
        setScopeKindState("folder");
        setSelectedFolderIdState(message.scope.containerId);
        if (message.scope.includeSubfolders !== undefined) {
          setIncludeSubfolders(message.scope.includeSubfolders);
        }
        syncRoute({ containerId: message.scope.containerId, kind: "folder" });
      } else {
        setScopeKindState("global");
        syncRoute({ kind: "global" });
      }
      if (message.initialQuery !== undefined) {
        setImmediateQuery(message.initialQuery);
      }
    },
    [
      setImmediateQuery,
      setIncludeSubfolders,
      setScopeKindState,
      setSelectedFolderIdState,
      syncRoute,
    ],
  );
  useMiniAppMessage("search", handleBusMessage);

  return { syncRoute };
}

function resolveSearchFolderSelection(params: {
  readonly activeExplorerContainerId: string | null;
  readonly fallbackFolderId: string | null;
  readonly nodesById: ReadonlyMap<string, ContainerNode>;
  readonly scopeKind: "folder" | "global";
  readonly selectedFolderId: string | null;
}): {
  readonly currentFolderName: string | null;
  readonly resolvedFolderId: string | null;
} {
  const { activeExplorerContainerId, nodesById, selectedFolderId } = params;
  const activeValidId =
    activeExplorerContainerId && nodesById.has(activeExplorerContainerId)
      ? activeExplorerContainerId
      : null;
  const resolvedFolderId =
    selectedFolderId && nodesById.has(selectedFolderId)
      ? selectedFolderId
      : (activeValidId ?? params.fallbackFolderId);
  const nameCandidateId =
    params.scopeKind === "folder"
      ? resolvedFolderId
      : (activeValidId ?? resolvedFolderId);
  return {
    currentFolderName: nameCandidateId
      ? (nodesById.get(nameCandidateId)?.name ?? null)
      : null,
    resolvedFolderId,
  };
}

function useSearchScopeActions(params: {
  readonly activeExplorerContainerId: string | null;
  readonly nodesById: ReadonlyMap<string, ContainerNode>;
  readonly resolvedFolderId: string | null;
  readonly setIncludeSubfolders: (checked: boolean) => void;
  readonly setScopeKindState: (kind: "folder" | "global") => void;
  readonly setSelectedFolderIdState: (containerId: string | null) => void;
  readonly syncRoute: (nextRoute: SearchRoute) => void;
}) {
  const {
    activeExplorerContainerId,
    nodesById,
    resolvedFolderId,
    setIncludeSubfolders,
    setScopeKindState,
    setSelectedFolderIdState,
    syncRoute,
  } = params;

  const setScopeKind = useCallback(
    (nextKind: "folder" | "global") => {
      if (nextKind === "folder") {
        const targetId =
          (activeExplorerContainerId && nodesById.has(activeExplorerContainerId)
            ? activeExplorerContainerId
            : null) ?? resolvedFolderId;
        if (!targetId) {
          return;
        }
        setScopeKindState("folder");
        setSelectedFolderIdState(targetId);
        syncRoute({ containerId: targetId, kind: "folder" });
        return;
      }
      setScopeKindState("global");
      syncRoute({ kind: "global" });
    },
    [
      activeExplorerContainerId,
      nodesById,
      resolvedFolderId,
      setScopeKindState,
      setSelectedFolderIdState,
      syncRoute,
    ],
  );

  const setSelectedFolderId = useCallback(
    (containerId: string) => {
      setScopeKindState("folder");
      setSelectedFolderIdState(containerId);
      syncRoute({ containerId, kind: "folder" });
    },
    [setScopeKindState, setSelectedFolderIdState, syncRoute],
  );

  const searchInFolder = useCallback(
    (containerId: string) => {
      setScopeKindState("folder");
      setSelectedFolderIdState(containerId);
      setIncludeSubfolders(true);
      syncRoute({ containerId, kind: "folder" });
    },
    [
      setIncludeSubfolders,
      setScopeKindState,
      setSelectedFolderIdState,
      syncRoute,
    ],
  );

  return { searchInFolder, setScopeKind, setSelectedFolderId };
}

function useDerivedSearchScope(params: {
  readonly activeExplorerContainerId: string | null;
  readonly documentKindFilter: string;
  readonly fallbackFolderId: string | null;
  readonly includeSubfolders: boolean;
  readonly includeTrash: boolean;
  readonly nodesById: ReadonlyMap<string, ContainerNode>;
  readonly scopeKind: "folder" | "global";
  readonly selectedFolderId: string | null;
  readonly trashContainerIds: ReadonlyArray<string>;
}) {
  const { currentFolderName, resolvedFolderId } = useMemo(
    () =>
      resolveSearchFolderSelection({
        activeExplorerContainerId: params.activeExplorerContainerId,
        fallbackFolderId: params.fallbackFolderId,
        nodesById: params.nodesById,
        scopeKind: params.scopeKind,
        selectedFolderId: params.selectedFolderId,
      }),
    [
      params.activeExplorerContainerId,
      params.fallbackFolderId,
      params.nodesById,
      params.scopeKind,
      params.selectedFolderId,
    ],
  );

  const searchScope = useMemo<DocumentSearchScope>(() => {
    if (params.scopeKind === "folder" && resolvedFolderId) {
      return {
        containerId: resolvedFolderId,
        includeSubfolders: params.includeSubfolders,
        kind: "folder",
      };
    }
    return {
      includeTrash: params.includeTrash,
      kind: "global",
      trashContainerIds: params.trashContainerIds,
    };
  }, [
    params.includeSubfolders,
    params.includeTrash,
    params.scopeKind,
    params.trashContainerIds,
    resolvedFolderId,
  ]);

  const documentKindsFilterList = useMemo<
    ReadonlyArray<StoredDocumentKind> | undefined
  >(
    () =>
      params.documentKindFilter === ALL_DOCUMENT_TYPES_FILTER
        ? undefined
        : [params.documentKindFilter],
    [params.documentKindFilter],
  );

  return {
    currentFolderName,
    documentKindsFilterList,
    resolvedFolderId,
    searchScope,
  };
}

export function useSearchScopeState() {
  const { isRouted, pathSegments, setPathSegments } = useMiniAppRouteSegments(
    "search" satisfies MiniAppId,
  );
  const activeExplorerContainerId = useActiveExplorerContainerId();
  const { folderOptions, nodesById, trashContainerIds } =
    useVisibleSearchFolders();
  const parsedRoute = useMemo(
    () => parseSearchRouteSegments(pathSegments),
    [pathSegments],
  );

  const [scopeKind, setScopeKindState] = useState<"folder" | "global">(() =>
    parsedRoute.kind === "folder" ? "folder" : "global",
  );
  const [selectedFolderId, setSelectedFolderIdState] = useState<string | null>(
    () =>
      parsedRoute.kind === "folder"
        ? parsedRoute.containerId
        : activeExplorerContainerId,
  );
  const [includeSubfolders, setIncludeSubfolders] = useState(true);
  const [includeTrash, setIncludeTrash] = useState(false);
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
    isRouted,
    parsedRoute,
    setImmediateQuery,
    setIncludeSubfolders,
    setPathSegments,
    setScopeKindState,
    setSelectedFolderIdState,
  });

  const derived = useDerivedSearchScope({
    activeExplorerContainerId,
    documentKindFilter,
    fallbackFolderId: folderOptions[0]?.id ?? null,
    includeSubfolders,
    includeTrash,
    nodesById,
    scopeKind,
    selectedFolderId,
    trashContainerIds,
  });

  const actions = useSearchScopeActions({
    activeExplorerContainerId,
    nodesById,
    resolvedFolderId: derived.resolvedFolderId,
    setIncludeSubfolders,
    setScopeKindState,
    setSelectedFolderIdState,
    syncRoute,
  });

  const toggleSort = useCallback((key: DocumentSearchSortKey) => {
    setSort((current) => getNextSearchSort(current, key));
  }, []);

  return {
    ...actions,
    ...derived,
    documentKindFilter,
    effectiveQuery,
    folderOptions,
    includeSubfolders,
    includeTrash,
    nodesById,
    query,
    scopeKind,
    selectedFolderId: derived.resolvedFolderId,
    setDocumentKindFilter,
    setIncludeSubfolders,
    setIncludeTrash,
    setQuery,
    sort,
    toggleSort,
  };
}
