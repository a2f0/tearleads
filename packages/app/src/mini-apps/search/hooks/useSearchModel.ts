import type {
  ContainerNode,
  DocumentSearchResultRow,
  DocumentSearchScope,
  DocumentSearchSort,
  DocumentSearchSortKey,
  StoredDocumentKind,
} from "@tearleads/client-sdk";
import { useCallback, useEffect, useReducer, useRef } from "react";
import {
  type DocumentAvatarSource,
  useDocumentAvatarSource,
} from "../../../document-types/shared/avatar/documentAvatarSource";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";
import { useDomainDocumentQueries } from "../../../providers/sdk/useDomainDocumentQueries";
import { unknownErrorMessage } from "../../../utils/unknownErrorMessage";
import { useMiniAppBusActions } from "../../bus";
import type { ContainerSelectOption } from "../../shared/containers/containerTreeModel";
import {
  INITIAL_SEARCH_QUERY_STATE,
  type SearchBackfillState,
  type SearchQueryState,
  transitionSearchQueryState,
} from "../model/searchStateMachine";
import { useSearchIndexBackfill } from "./useSearchIndexBackfill";
import { useSearchScopeState } from "./useSearchScopeState";

export interface SearchModel {
  readonly backfillState: SearchBackfillState;
  readonly currentFolderName: string | null;
  readonly documentAvatarSource: DocumentAvatarSource;
  readonly documentKindFilter: string;
  readonly effectiveQuery: string;
  readonly folderOptions: ReadonlyArray<ContainerSelectOption>;
  readonly includeSubfolders: boolean;
  readonly includeTrash: boolean;
  readonly nodesById: ReadonlyMap<string, ContainerNode>;
  readonly online: boolean;
  readonly openContainingFolder: (containerId: string) => void;
  readonly openDocument: (row: DocumentSearchResultRow) => void;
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
  readonly toggleSort: (key: DocumentSearchSortKey) => void;
}

function useSearchQueryExecution(params: {
  readonly documentKindsFilterList:
    | ReadonlyArray<StoredDocumentKind>
    | undefined;
  readonly effectiveQuery: string;
  readonly limit: number;
  readonly offset: number;
  readonly refreshRevision: number;
  readonly searchScope: DocumentSearchScope;
  readonly sort: DocumentSearchSort;
}): SearchQueryState {
  const appData = useTearleadsRuntime();
  const tearleads = useTearleads();
  const [queryState, dispatchQuery] = useReducer(
    transitionSearchQueryState,
    INITIAL_SEARCH_QUERY_STATE,
  );
  const requestIdRef = useRef(0);

  useEffect(() => {
    if (appData.infra.dbStatus !== "ready") {
      dispatchQuery({ type: "clear", unhydratedDocumentCount: 0 });
      return;
    }

    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    const trimmed = params.effectiveQuery.trim();
    if (trimmed.length === 0) {
      void tearleads.containerContents
        .searchDocuments({
          documentKinds: params.documentKindsFilterList,
          limit: 0,
          offset: 0,
          query: "",
          scope: params.searchScope,
        })
        .then((result) => {
          if (requestIdRef.current === requestId) {
            dispatchQuery({
              type: "clear",
              unhydratedDocumentCount: result.unhydratedDocumentCount,
            });
          }
        })
        .catch(() => {
          if (requestIdRef.current === requestId) {
            dispatchQuery({ type: "clear", unhydratedDocumentCount: 0 });
          }
        });
      return;
    }

    dispatchQuery({ requestId, type: "start" });
    void tearleads.containerContents
      .searchDocuments({
        documentKinds: params.documentKindsFilterList,
        limit: params.limit,
        offset: params.offset,
        query: trimmed,
        scope: params.searchScope,
        sort: params.sort,
      })
      .then((result) => {
        dispatchQuery({
          offset: params.offset,
          requestId,
          rows: result.rows,
          totalCount: result.totalCount,
          type: "resolve",
          unhydratedDocumentCount: result.unhydratedDocumentCount,
        });
      })
      .catch((error) => {
        appData.util.logError("Search: local document search failed.", error);
        dispatchQuery({
          message: unknownErrorMessage(error),
          requestId,
          type: "fail",
        });
      });
  }, [
    appData.infra.dbStatus,
    appData.util.logError,
    params.documentKindsFilterList,
    params.effectiveQuery,
    params.limit,
    params.offset,
    params.refreshRevision,
    params.searchScope,
    params.sort,
    tearleads,
  ]);

  return queryState;
}

export function useSearchModel(params: {
  readonly limit: number;
  readonly offset: number;
}): SearchModel {
  const appData = useTearleadsRuntime();
  const { openMiniApp } = useMiniAppBusActions();
  const documentQueries = useDomainDocumentQueries(appData);
  const documentAvatarSource = useDocumentAvatarSource(
    appData,
    documentQueries,
  );
  const scope = useSearchScopeState();
  const { backfillState, refreshRevision } = useSearchIndexBackfill();
  const queryState = useSearchQueryExecution({
    documentKindsFilterList: scope.documentKindsFilterList,
    effectiveQuery: scope.effectiveQuery,
    limit: params.limit,
    offset: params.offset,
    refreshRevision,
    searchScope: scope.searchScope,
    sort: scope.sort,
  });

  const openDocument = useCallback(
    (row: DocumentSearchResultRow) => {
      openMiniApp({
        appId: "explorer",
        pathSegments: ["containers", row.containerId, "documents", row.localId],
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

  return {
    backfillState,
    currentFolderName: scope.currentFolderName,
    documentAvatarSource,
    documentKindFilter: scope.documentKindFilter,
    effectiveQuery: scope.effectiveQuery,
    folderOptions: scope.folderOptions,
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
    toggleSort: scope.toggleSort,
  };
}
