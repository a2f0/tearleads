import type {
  ContainerDocumentQueries,
  ContainerItemRow,
  ContainerItemSort,
  ContainerItemSortKey,
  ContainerNode,
  DomainScope,
} from "@tearleads/client-sdk";
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { useTearleadsRuntime } from "../../../providers/sdk/TearleadsProvider";
import { useDomainDocumentQueries } from "../../../providers/sdk/useDomainDocumentQueries";
import { explorerDocumentRouteContainerId } from "../../../stores/explorer/orphanedDocuments";
import {
  type FavoriteTarget,
  useFavorites,
} from "../../../stores/favorites/FavoritesProvider";
import { unknownErrorMessage } from "../../../utils/unknownErrorMessage";
import { useMiniAppBusActions } from "../../shared/bus/bus";
import { getNextSharedItemSort } from "../../shared/explorer-items/itemColumnIds";
import {
  type FavoriteDocumentRow,
  resolveFavoriteItemRows,
  sortFavoriteItemRows,
} from "../model/favoritesItemModel";
import {
  INITIAL_FAVORITES_DOCUMENT_LOAD_STATE,
  transitionFavoritesDocumentLoadState,
} from "../model/favoritesLoadMachine";
import { resolveFavoritesLoadFlags } from "./projectFavoritesEngineSlice";
import { loadVisibleFavoriteDocumentRows } from "./resolveFavoriteDocuments";
import { useEngineFavorites } from "./useEngineFavorites";
import { useFavoritesContainerContext } from "./useFavoritesContainerContext";

export interface FavoritesModel {
  readonly currentSelfContactLocalId: string | null;
  readonly currentSigningFingerprint: string | null;
  readonly currentUserId: string | null;
  readonly error: string | null;
  readonly isLoading: boolean;
  readonly isRefreshing: boolean;
  readonly online: boolean;
  readonly openContainingFolder: (containerId: string) => void;
  readonly openExplorer: () => void;
  readonly openItem: (row: ContainerItemRow) => void;
  readonly refresh: () => void;
  readonly removeFavoriteItem: (row: ContainerItemRow) => void;
  readonly rows: ReadonlyArray<ContainerItemRow>;
  readonly scopeKey: string;
  readonly sort: ContainerItemSort;
  readonly toggleSort: (key: ContainerItemSortKey) => void;
}

function useFavoriteDocumentRevision(): {
  readonly bumpRevision: () => void;
  readonly manualRefreshRevision: number | null;
  readonly revision: number;
} {
  const [revisionState, setRevisionState] = useState<{
    readonly manualRefreshRevision: number | null;
    readonly revision: number;
  }>({ manualRefreshRevision: null, revision: 0 });

  const bumpRevision = useCallback(() => {
    setRevisionState((current) => {
      const next = current.revision + 1;
      return { manualRefreshRevision: next, revision: next };
    });
  }, []);

  return {
    bumpRevision,
    manualRefreshRevision: revisionState.manualRefreshRevision,
    revision: revisionState.revision,
  };
}

function useResolvedFavoriteDocuments(params: {
  readonly containersReady: boolean;
  readonly currentOrganizationId: string | null;
  readonly dbStatus: string;
  readonly documentLocalIds: ReadonlyArray<string>;
  readonly documentQueries: ContainerDocumentQueries;
  readonly domainScope: DomainScope;
  readonly logError: (message: string, error: unknown) => void;
  readonly revision: number;
  readonly visibleContainerIds: ReadonlySet<string>;
}) {
  const {
    containersReady,
    currentOrganizationId,
    dbStatus,
    documentLocalIds,
    documentQueries,
    domainScope,
    logError,
    revision,
    visibleContainerIds,
  } = params;
  const [loadState, dispatch] = useReducer(
    transitionFavoritesDocumentLoadState,
    INITIAL_FAVORITES_DOCUMENT_LOAD_STATE,
  );
  const requestIdRef = useRef(0);
  const previousScopeRef = useRef({
    currentOrganizationId,
    documentQueries,
    domainScope,
  });

  useEffect(() => {
    const scopeChanged =
      previousScopeRef.current.domainScope !== domainScope ||
      previousScopeRef.current.documentQueries !== documentQueries ||
      previousScopeRef.current.currentOrganizationId !== currentOrganizationId;
    previousScopeRef.current = {
      currentOrganizationId,
      documentQueries,
      domainScope,
    };

    if (
      documentLocalIds.length === 0 ||
      dbStatus !== "ready" ||
      !containersReady
    ) {
      requestIdRef.current += 1;
      dispatch({ type: "reset" });
      return;
    }

    let cancelled = false;
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    dispatch({ requestId, type: scopeChanged ? "restart" : "start" });

    void loadVisibleFavoriteDocumentRows({
      currentOrganizationId,
      documentQueries,
      localIds: documentLocalIds,
      visibleContainerIds,
    })
      .then((documentsByLocalId) => {
        if (!cancelled && requestIdRef.current === requestId) {
          dispatch({ documentsByLocalId, requestId, type: "resolve" });
        }
      })
      .catch((error: unknown) => {
        if (!cancelled && requestIdRef.current === requestId) {
          logError("Favorites: failed to load favorited documents.", error);
          dispatch({
            message: unknownErrorMessage(error),
            requestId,
            type: "fail",
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    containersReady,
    currentOrganizationId,
    dbStatus,
    documentLocalIds,
    documentQueries,
    domainScope,
    logError,
    revision,
    visibleContainerIds,
  ]);

  return loadState;
}

function useFavoritesActions(params: {
  readonly bumpRevision: () => void;
  readonly logError: (message: string, error: unknown) => void;
  readonly refreshContainers: () => Promise<unknown>;
  readonly removeFavorite: (target: FavoriteTarget) => void;
}) {
  const { bumpRevision, logError, refreshContainers, removeFavorite } = params;
  const { openMiniApp } = useMiniAppBusActions();
  const [refreshState, setRefreshState] = useState<{
    readonly forRefresh: () => Promise<unknown>;
    readonly inFlight: boolean;
  }>({ forRefresh: refreshContainers, inFlight: false });
  const refreshRunRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      refreshRunRef.current += 1;
    };
  }, []);

  useEffect(() => {
    refreshRunRef.current += 1;
    setRefreshState({ forRefresh: refreshContainers, inFlight: false });
  }, [refreshContainers]);

  const openContainingFolder = useCallback(
    (containerId: string) => {
      openMiniApp({
        appId: "explorer",
        message: {
          appId: "explorer",
          containerId,
          type: "focus-container-contents",
        },
        pathSegments: ["items", containerId],
      });
    },
    [openMiniApp],
  );

  const openItem = useCallback(
    (row: ContainerItemRow) => {
      if (row.itemKind === "container") {
        openContainingFolder(row.id);
        return;
      }
      openMiniApp({
        appId: "explorer",
        pathSegments: [
          "containers",
          explorerDocumentRouteContainerId(row.containerId),
          "documents",
          row.localId,
        ],
      });
    },
    [openContainingFolder, openMiniApp],
  );

  const openExplorer = useCallback(() => {
    openMiniApp({ appId: "explorer" });
  }, [openMiniApp]);

  const removeFavoriteItem = useCallback(
    (row: ContainerItemRow) => {
      removeFavorite(
        row.itemKind === "container"
          ? { containerId: row.id, kind: "container" }
          : { kind: "document", localId: row.localId },
      );
    },
    [removeFavorite],
  );

  const refresh = useCallback(() => {
    bumpRevision();
    const runId = refreshRunRef.current + 1;
    refreshRunRef.current = runId;
    setRefreshState({ forRefresh: refreshContainers, inFlight: true });
    void refreshContainers()
      .catch((error: unknown) => {
        logError("Favorites: failed to refresh containers.", error);
      })
      .finally(() => {
        if (mountedRef.current && refreshRunRef.current === runId) {
          setRefreshState({ forRefresh: refreshContainers, inFlight: false });
        }
      });
  }, [bumpRevision, logError, refreshContainers]);

  return {
    isRefreshingContainers:
      refreshState.forRefresh === refreshContainers && refreshState.inFlight,
    openContainingFolder,
    openExplorer,
    openItem,
    refresh,
    removeFavoriteItem,
  };
}

function useFavoriteTargetSummary(
  favorites: ReturnType<typeof useFavorites>["favorites"],
) {
  const documentLocalIdsKey = favorites
    .filter((record) => record.kind === "document")
    .map((record) => record.id)
    .join("\u0000");
  const documentLocalIds = useMemo(
    () =>
      documentLocalIdsKey.length > 0
        ? Array.from(new Set(documentLocalIdsKey.split("\u0000")))
        : [],
    [documentLocalIdsKey],
  );
  const hasContainerFavorites = favorites.some(
    (record) => record.kind === "container",
  );
  return { documentLocalIds, hasContainerFavorites };
}

function useSortedFavoriteRows(input: {
  readonly currentSelfContactLocalId: string | null;
  readonly currentSigningFingerprint: string | null;
  readonly currentUserId: string | null;
  readonly documentsByLocalId: ReadonlyMap<string, FavoriteDocumentRow>;
  readonly favorites: ReturnType<typeof useFavorites>["favorites"];
  readonly nodesById: ReadonlyMap<string, ContainerNode>;
}) {
  const [sort, setSort] = useState<ContainerItemSort>({
    direction: "asc",
    key: "name",
  });
  const toggleSort = useCallback((key: ContainerItemSortKey) => {
    setSort((current) => getNextSharedItemSort(current, key));
  }, []);

  const rows = useMemo(() => {
    const resolved = resolveFavoriteItemRows({
      documentsByLocalId: input.documentsByLocalId,
      favorites: input.favorites,
      nodesById: input.nodesById,
    });
    return sortFavoriteItemRows(resolved, sort, {
      currentSelfContactLocalId: input.currentSelfContactLocalId,
      currentSigningFingerprint: input.currentSigningFingerprint,
      currentUserId: input.currentUserId,
    });
  }, [
    input.currentSelfContactLocalId,
    input.currentSigningFingerprint,
    input.currentUserId,
    input.documentsByLocalId,
    input.favorites,
    input.nodesById,
    sort,
  ]);

  return { rows, sort, toggleSort };
}

export function useFavoritesModel(): FavoritesModel {
  const appData = useTearleadsRuntime();
  const { engineSlice, favorites, removeFavorite } = useFavorites();
  const documentQueries = useDomainDocumentQueries(appData);
  const engineFavorites = useEngineFavorites({
    dbStatus: appData.infra.dbStatus,
    documentQueries,
    domainScope: appData.state.domainScope,
    engineSlice,
  });
  const containerContext = useFavoritesContainerContext(appData);
  const { documentLocalIds, hasContainerFavorites } =
    useFavoriteTargetSummary(favorites);
  const effectiveContainersReady =
    engineFavorites?.ready ?? containerContext.containersReady;

  const { bumpRevision, manualRefreshRevision, revision } =
    useFavoriteDocumentRevision();
  const documentLoadState = useResolvedFavoriteDocuments({
    containersReady: engineFavorites ? false : containerContext.containersReady,
    currentOrganizationId: appData.auth.organizationId ?? null,
    dbStatus: engineFavorites ? "idle" : appData.infra.dbStatus,
    documentLocalIds,
    documentQueries,
    domainScope: appData.state.domainScope,
    logError: appData.util.logError,
    revision,
    visibleContainerIds: containerContext.visibleContainerIds,
  });

  const { rows, sort, toggleSort } = useSortedFavoriteRows({
    currentSelfContactLocalId: containerContext.currentSelfContactLocalId,
    currentSigningFingerprint: appData.crypto.signingFingerprint,
    currentUserId: appData.auth.userId,
    documentsByLocalId:
      engineFavorites?.documentsByLocalId ??
      documentLoadState.documentsByLocalId,
    favorites,
    nodesById: engineFavorites?.nodesById ?? containerContext.nodesById,
  });

  const { isRefreshingContainers, ...actions } = useFavoritesActions({
    bumpRevision,
    logError: appData.util.logError,
    refreshContainers: containerContext.containerStore.refresh,
    removeFavorite,
  });

  return {
    ...actions,
    ...resolveFavoritesLoadFlags({
      dbStatus: appData.infra.dbStatus,
      documentLoadState,
      documentLocalIdCount: documentLocalIds.length,
      effectiveContainersReady,
      engineFavoritesReady: engineFavorites ? engineFavorites.ready : null,
      engineSliceError:
        engineSlice?.status === "error" ? engineSlice.error : null,
      hasContainerFavorites,
      isRefreshingContainers,
      manualRefreshRevision,
      revision,
    }),
    currentSelfContactLocalId: containerContext.currentSelfContactLocalId,
    currentSigningFingerprint: appData.crypto.signingFingerprint,
    currentUserId: appData.auth.userId,
    online: appData.state.online,
    rows,
    scopeKey: `${String(appData.state.domainScope.id)}:${appData.crypto.signingFingerprint ?? ""}:${appData.auth.organizationId ?? ""}`,
    sort,
    toggleSort,
  };
}
