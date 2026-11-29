import {
  type ContainerDocumentQueries,
  type ContainerItemRow,
  type ContainerItemSort,
  type ContainerItemSortKey,
  type ContainerNode,
  type DomainScope,
  subscribeToPersistedDocuments,
} from "@tearleads/client-sdk";
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import {
  type DocumentAvatarSource,
  useDocumentAvatarSource,
} from "../../../document-types/shared/avatar/documentAvatarSource";
import { useAppFeatureFlags } from "../../../providers/feature-flags/AppFeatureFlagsProvider";
import {
  type RuntimeSnapshot,
  useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";
import { useDomainDocumentQueries } from "../../../providers/sdk/useDomainDocumentQueries";
import { useTearleadsExternalStoreSnapshot } from "../../../providers/sdk/useTearleadsSubscription";
import { findCurrentSelfContactLocalId } from "../../../stores/contacts/contactLabels";
import { useContactsStoreForContainer } from "../../../stores/contacts/useContactsStoreForContainer";
import { useCurrentSelfContactIdentity } from "../../../stores/contacts/useCurrentSelfContactIdentity";
import {
  getExplorerSystemContainerId,
  getVisibleExplorerNodes,
} from "../../../stores/explorer/ExplorerSystemContainers";
import { explorerDocumentRouteContainerId } from "../../../stores/explorer/orphanedDocuments";
import { useExplorerSystemProvisioning } from "../../../stores/explorer/useExplorerSystemProvisioning";
import {
  type FavoriteTarget,
  useFavorites,
} from "../../../stores/favorites/FavoritesProvider";
import { unknownErrorMessage } from "../../../utils/unknownErrorMessage";
import { useMiniAppBusActions } from "../../bus";
import { getNextSharedItemSort } from "../../shared/explorer-items/itemColumnIds";
import {
  documentSummaryToFavoriteRow,
  type FavoriteDocumentRow,
  resolveFavoriteItemRows,
  sortFavoriteItemRows,
} from "../model/favoritesItemModel";
import {
  INITIAL_FAVORITES_DOCUMENT_LOAD_STATE,
  transitionFavoritesDocumentLoadState,
} from "../model/favoritesLoadMachine";

const DOCUMENT_SUBSCRIPTION_FLUSH_MS = 150;

export interface FavoritesModel {
  readonly currentSelfContactLocalId: string | null;
  readonly currentSigningFingerprint: string | null;
  readonly currentUserId: string | null;
  readonly documentAvatarSource: DocumentAvatarSource;
  readonly error: string | null;
  readonly isLoading: boolean;
  readonly isRefreshing: boolean;
  readonly online: boolean;
  readonly openContainingFolder: (containerId: string) => void;
  readonly openItem: (row: ContainerItemRow) => void;
  readonly refresh: () => void;
  readonly removeFavoriteItem: (row: ContainerItemRow) => void;
  readonly rows: ReadonlyArray<ContainerItemRow>;
  readonly sort: ContainerItemSort;
  readonly toggleSort: (key: ContainerItemSortKey) => void;
}

async function loadFavoriteDocumentRows(params: {
  readonly documentQueries: ContainerDocumentQueries;
  readonly localIds: ReadonlyArray<string>;
  readonly nodesById: ReadonlyMap<string, ContainerNode>;
}): Promise<ReadonlyMap<string, FavoriteDocumentRow>> {
  const { documentQueries, localIds, nodesById } = params;
  const loaded = await Promise.all(
    localIds.map(async (localId) => {
      const summary = await documentQueries.loadDocumentSummary(localId, {
        requireHydrated: true,
      });
      if (!summary) {
        return null;
      }
      const syncState = await documentQueries.loadDocumentSyncState(localId);
      return { summary, syncState };
    }),
  );

  const present = loaded.filter(
    (entry): entry is NonNullable<typeof entry> => entry !== null,
  );
  const unplacedDocumentIds = present
    .filter(
      (entry) =>
        entry.summary.containerId === null && entry.summary.documentId !== null,
    )
    .map((entry) => entry.summary.documentId)
    .filter((id): id is string => id !== null);

  const linkedByDocId =
    unplacedDocumentIds.length > 0
      ? await documentQueries.listLinkedContainerIdsByDocumentIds(
          unplacedDocumentIds,
        )
      : new Map<string, ReadonlyArray<string>>();

  const result = new Map<string, FavoriteDocumentRow>();
  for (const { summary, syncState } of present) {
    let resolvedContainerId = summary.containerId;
    if (resolvedContainerId === null && summary.documentId !== null) {
      const linkedIds = linkedByDocId.get(summary.documentId) ?? [];
      resolvedContainerId =
        linkedIds.find((candidateId) => nodesById.has(candidateId)) ??
        linkedIds[0] ??
        null;
    }

    result.set(
      summary.id,
      documentSummaryToFavoriteRow({
        containerId: resolvedContainerId,
        summary,
        syncState,
      }),
    );
  }

  return result;
}

function useFavoriteDocumentRevision(
  domainScope: DomainScope,
  dbStatus: string,
): {
  readonly bumpRevision: () => void;
  readonly revision: number;
} {
  const [revision, setRevision] = useState(0);
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const bumpRevision = useCallback(() => {
    setRevision((value) => value + 1);
  }, []);

  useEffect(() => {
    if (dbStatus !== "ready") {
      return;
    }

    const unsubscribe = subscribeToPersistedDocuments(domainScope, () => {
      if (flushTimerRef.current !== null) {
        return;
      }
      flushTimerRef.current = setTimeout(() => {
        flushTimerRef.current = null;
        setRevision((value) => value + 1);
      }, DOCUMENT_SUBSCRIPTION_FLUSH_MS);
    });

    return () => {
      unsubscribe();
      if (flushTimerRef.current !== null) {
        clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
    };
  }, [dbStatus, domainScope]);

  return { bumpRevision, revision };
}

function useResolvedFavoriteDocuments(params: {
  readonly dbStatus: string;
  readonly documentLocalIds: ReadonlyArray<string>;
  readonly documentQueries: ContainerDocumentQueries;
  readonly logError: (message: string, error: unknown) => void;
  readonly nodesById: ReadonlyMap<string, ContainerNode>;
  readonly revision: number;
}) {
  const {
    dbStatus,
    documentLocalIds,
    documentQueries,
    logError,
    nodesById,
    revision,
  } = params;
  const [loadState, dispatch] = useReducer(
    transitionFavoritesDocumentLoadState,
    INITIAL_FAVORITES_DOCUMENT_LOAD_STATE,
  );
  const requestIdRef = useRef(0);
  const nodesByIdRef = useRef(nodesById);
  nodesByIdRef.current = nodesById;

  useEffect(() => {
    if (documentLocalIds.length === 0 || dbStatus !== "ready") {
      requestIdRef.current += 1;
      dispatch({ type: "reset" });
      return;
    }

    let cancelled = false;
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    dispatch({ requestId, type: "start" });

    void loadFavoriteDocumentRows({
      documentQueries,
      localIds: documentLocalIds,
      nodesById: nodesByIdRef.current,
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
  }, [dbStatus, documentLocalIds, documentQueries, logError, revision]);

  return loadState;
}

function useFavoritesContainerContext(appData: RuntimeSnapshot) {
  const tearleads = useTearleads();
  const { isEnabled } = useAppFeatureFlags();
  const scopeKey = appData.state.domainScope;

  const containerStore = useMemo(
    () => tearleads.deviceFirst.open().containerStore,
    [scopeKey, tearleads],
  );
  const containerSnapshot = useTearleadsExternalStoreSnapshot(containerStore);
  const { contactsSystemSlot, visibleSystemSlots } =
    useExplorerSystemProvisioning({
      logError: appData.util.logError,
      organizationId: appData.auth.organizationId,
      showBuiltInSystemContainers: isEnabled("built-in-system-containers"),
    });

  const visibleNodes = useMemo(
    () =>
      getVisibleExplorerNodes(
        containerSnapshot.nodes,
        visibleSystemSlots,
        appData.auth.organizationId,
      ),
    [appData.auth.organizationId, containerSnapshot.nodes, visibleSystemSlots],
  );
  const nodesById = useMemo(
    () => new Map(visibleNodes.map((node) => [node.id, node])),
    [visibleNodes],
  );
  const contactsContainerId = getExplorerSystemContainerId(
    visibleNodes,
    contactsSystemSlot,
    appData.auth.organizationId,
    appData.state.containerId,
  );
  const contactsStore = useContactsStoreForContainer(contactsContainerId);
  const contactsSnapshot = useTearleadsExternalStoreSnapshot(contactsStore);
  const selfContactIdentity = useCurrentSelfContactIdentity();
  const currentSelfContactLocalId = useMemo(
    () =>
      findCurrentSelfContactLocalId(
        contactsSnapshot.entries,
        selfContactIdentity,
      ),
    [contactsSnapshot.entries, selfContactIdentity],
  );

  return {
    containerStore,
    containersReady: containerSnapshot.ready,
    currentSelfContactLocalId,
    nodesById,
  };
}

function useFavoritesActions(params: {
  readonly bumpRevision: () => void;
  readonly logError: (message: string, error: unknown) => void;
  readonly refreshContainers: () => Promise<unknown>;
  readonly removeFavorite: (target: FavoriteTarget) => void;
}) {
  const { bumpRevision, logError, refreshContainers, removeFavorite } = params;
  const { openMiniApp } = useMiniAppBusActions();

  const openItem = useCallback(
    (row: ContainerItemRow) => {
      if (row.itemKind === "container") {
        openMiniApp({
          appId: "explorer",
          pathSegments: ["items", row.id],
        });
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
    [openMiniApp],
  );

  const openContainingFolder = useCallback(
    (containerId: string) => {
      openMiniApp({
        appId: "explorer",
        pathSegments: ["items", containerId],
      });
    },
    [openMiniApp],
  );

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
    void refreshContainers().catch((error: unknown) => {
      logError("Favorites: failed to refresh containers.", error);
    });
  }, [bumpRevision, logError, refreshContainers]);

  return { openContainingFolder, openItem, refresh, removeFavoriteItem };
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

export function useFavoritesModel(): FavoritesModel {
  const appData = useTearleadsRuntime();
  const { favorites, removeFavorite } = useFavorites();
  const {
    containerStore,
    containersReady,
    currentSelfContactLocalId,
    nodesById,
  } = useFavoritesContainerContext(appData);
  const documentQueries = useDomainDocumentQueries(appData);
  const documentAvatarSource = useDocumentAvatarSource(
    appData,
    documentQueries,
  );
  const { documentLocalIds, hasContainerFavorites } =
    useFavoriteTargetSummary(favorites);

  const { bumpRevision, revision } = useFavoriteDocumentRevision(
    appData.state.domainScope,
    appData.infra.dbStatus,
  );
  const documentLoadState = useResolvedFavoriteDocuments({
    dbStatus: appData.infra.dbStatus,
    documentLocalIds,
    documentQueries,
    logError: appData.util.logError,
    nodesById,
    revision,
  });

  const [sort, setSort] = useState<ContainerItemSort>({
    direction: "asc",
    key: "name",
  });
  const toggleSort = useCallback((key: ContainerItemSortKey) => {
    setSort((current) => getNextSharedItemSort(current, key));
  }, []);

  const rows = useMemo(() => {
    const resolved = resolveFavoriteItemRows({
      documentsByLocalId: documentLoadState.documentsByLocalId,
      favorites,
      nodesById,
    });
    return sortFavoriteItemRows(resolved, sort, {
      currentSelfContactLocalId,
      currentSigningFingerprint: appData.crypto.signingFingerprint,
      currentUserId: appData.auth.userId,
    });
  }, [
    appData.auth.userId,
    appData.crypto.signingFingerprint,
    currentSelfContactLocalId,
    documentLoadState.documentsByLocalId,
    favorites,
    nodesById,
    sort,
  ]);

  const actions = useFavoritesActions({
    bumpRevision,
    logError: appData.util.logError,
    refreshContainers: containerStore.refresh,
    removeFavorite,
  });

  const waitingForDocuments =
    documentLocalIds.length > 0 &&
    (appData.infra.dbStatus !== "ready" ||
      documentLoadState.status === "idle" ||
      (documentLoadState.status === "loading" &&
        !documentLoadState.hasSettled));

  return {
    ...actions,
    currentSelfContactLocalId,
    currentSigningFingerprint: appData.crypto.signingFingerprint,
    currentUserId: appData.auth.userId,
    documentAvatarSource,
    error:
      documentLoadState.status === "error" ? documentLoadState.message : null,
    isLoading:
      (hasContainerFavorites && !containersReady) || waitingForDocuments,
    isRefreshing: documentLoadState.status === "loading",
    online: appData.state.online,
    rows,
    sort,
    toggleSort,
  };
}
