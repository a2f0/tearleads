import type {
  ContainerNode,
  DocumentIndexState,
  DocumentSearchDocumentRow,
  DocumentSearchSort,
  DocumentSearchSortKey,
} from "@tearleads/client-sdk";
import { useCallback } from "react";
import {
  type DocumentAvatarSource,
  useDocumentAvatarSource,
} from "../../../document-types/shared/avatar/documentAvatarSource";
import { normalizeSearchQueryForDocumentFind } from "../../../document-types/shared/find/DocumentFindInitialQuery";
import { useTearleadsRuntime } from "../../../providers/sdk/TearleadsProvider";
import { useDomainDocumentQueries } from "../../../providers/sdk/useDomainDocumentQueries";
import { useMiniAppBusActions } from "../../shared/bus/bus";
import type { ContainerSelectOption } from "../../shared/containers/containerTreeModel";
import type { SearchQueryState } from "../../shared/search/searchQueryMachine";
import { useDocumentSearchQuery } from "../../shared/search/useDocumentSearchQuery";
import { useSearchIndexBackfill } from "../../shared/search/useSearchIndexBackfill";
import { createRestoredSearchQueryState } from "../model/searchHistoryState";
import { useSearchHistoryPersistence } from "./useSearchHistorySync";
import type { SearchScopeModel } from "./useSearchScopeState";

export interface SearchModel {
  readonly backfillState: DocumentIndexState;
  readonly canClear: boolean;
  readonly clearQuery: () => void;
  readonly currentFolderName: string | null;
  readonly documentAvatarSource: DocumentAvatarSource;
  readonly documentKindFilter: string;
  readonly effectiveQuery: string;
  readonly folderOptions: ReadonlyArray<ContainerSelectOption>;
  readonly hasActiveSearch: boolean;
  readonly includeSubfolders: boolean;
  readonly includeTrash: boolean;
  readonly nodesById: ReadonlyMap<string, ContainerNode>;
  readonly online: boolean;
  readonly openContainingFolder: (containerId: string) => void;
  readonly openDocument: (row: DocumentSearchDocumentRow) => void;
  readonly query: string;
  readonly queryState: SearchQueryState;
  readonly scopeKind: "folder" | "global";
  readonly searchInFolder: (containerId: string) => void;
  readonly selectedFolderId: string | null;
  readonly setDocumentKindFilter: (value: string) => void;
  readonly setIncludeSubfolders: (checked: boolean) => void;
  readonly setIncludeTrash: (checked: boolean) => void;
  readonly setQuery: (value: string) => void;
  readonly setScopeKind: (kind: "folder" | "global") => void;
  readonly setSelectedFolderId: (containerId: string) => void;
  readonly sort: DocumentSearchSort;
  readonly submitQuery: () => void;
  readonly toggleSort: (key: DocumentSearchSortKey) => void;
}

function useSearchExplorerNavigation(
  persistNow: () => void,
  effectiveQuery: string,
) {
  const { openMiniApp } = useMiniAppBusActions();

  const openDocument = useCallback(
    (row: DocumentSearchDocumentRow) => {
      persistNow();
      const findQuery = normalizeSearchQueryForDocumentFind(effectiveQuery);
      openMiniApp({
        appId: "explorer",
        ...(findQuery.length > 0
          ? {
              message: {
                appId: "explorer",
                localId: row.localId,
                query: findQuery,
                type: "open-document-find",
              },
            }
          : {}),
        pathSegments: ["containers", row.containerId, "documents", row.localId],
      });
    },
    [effectiveQuery, openMiniApp, persistNow],
  );

  const openContainingFolder = useCallback(
    (containerId: string) => {
      persistNow();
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
    [openMiniApp, persistNow],
  );

  return { openContainingFolder, openDocument };
}

export function useSearchModel(params: {
  readonly getScrollTop?: (() => number) | undefined;
  readonly limit: number;
  readonly offset: number;
  readonly scope: SearchScopeModel;
  readonly scrollTop?: number | undefined;
}): SearchModel {
  const { scope } = params;
  const appData = useTearleadsRuntime();
  const documentQueries = useDomainDocumentQueries(appData);
  const documentAvatarSource = useDocumentAvatarSource(
    appData,
    documentQueries,
  );
  const { backfillState, progressRefreshRevision, refreshRevision } =
    useSearchIndexBackfill();
  const queryState = useDocumentSearchQuery({
    allowEmptyQuery: scope.allowEmptyQuery,
    containersReady: scope.containersReady,
    currentOrganizationId: scope.currentOrganizationId,
    documentKindsFilterList: scope.documentKindsFilterList,
    effectiveQuery: scope.effectiveQuery,
    itemKindsFilterList: scope.itemKindsFilterList,
    createInitialState: () =>
      createRestoredSearchQueryState(scope.restoredSnapshot),
    limit: params.limit,
    offset: params.offset,
    progressRefreshRevision,
    refreshRevision,
    searchScope: scope.searchScope,
    sort: scope.sort,
    visibleForeignSystemContainerNames:
      scope.visibleForeignSystemContainerNames,
    visibleSystemSlots: scope.visibleSystemSlots,
  });
  const { persistNow } = useSearchHistoryPersistence({
    getScrollTop: params.getScrollTop,
    queryState,
    scope,
    scrollTop: params.scrollTop,
  });
  const { openContainingFolder, openDocument } = useSearchExplorerNavigation(
    persistNow,
    scope.effectiveQuery,
  );

  return {
    backfillState,
    canClear: scope.canClear,
    clearQuery: scope.clearQuery,
    currentFolderName: scope.currentFolderName,
    documentAvatarSource,
    documentKindFilter: scope.documentKindFilter,
    effectiveQuery: scope.effectiveQuery,
    folderOptions: scope.folderOptions,
    hasActiveSearch: scope.hasActiveSearch,
    includeSubfolders: scope.includeSubfolders,
    includeTrash: scope.includeTrash,
    nodesById: scope.nodesById,
    online: appData.state.online,
    openContainingFolder,
    openDocument,
    query: scope.query,
    queryState,
    scopeKind: scope.scopeKind,
    searchInFolder: scope.searchInFolder,
    selectedFolderId: scope.selectedFolderId,
    setDocumentKindFilter: scope.setDocumentKindFilter,
    setIncludeSubfolders: scope.setIncludeSubfolders,
    setIncludeTrash: scope.setIncludeTrash,
    setQuery: scope.setQuery,
    setScopeKind: scope.setScopeKind,
    setSelectedFolderId: scope.setSelectedFolderId,
    sort: scope.sort,
    submitQuery: scope.submitQuery,
    toggleSort: scope.toggleSort,
  };
}
