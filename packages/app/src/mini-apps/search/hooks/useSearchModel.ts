import type {
  ContainerNode,
  DocumentSearchResultRow,
  DocumentSearchScope,
  DocumentSearchSort,
  DocumentSearchSortKey,
  StoredDocumentKind,
} from "@tearleads/client-sdk";
import {
  type Dispatch,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
} from "react";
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
  type SearchQueryEvent,
  type SearchQueryState,
  transitionSearchQueryState,
} from "../model/searchStateMachine";
import { useSearchIndexBackfill } from "./useSearchIndexBackfill";
import type { SearchScopeModel } from "./useSearchScopeState";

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

function startEmptySearchRefresh(params: {
  readonly containerContents: ReturnType<
    typeof useTearleads
  >["containerContents"];
  readonly dispatchQuery: (event: {
    readonly type: "clear";
    readonly unhydratedDocumentCount?: number;
  }) => void;
  readonly isCurrent: () => boolean;
  readonly queryInput: {
    readonly currentOrganizationId: string | null;
    readonly documentKinds: ReadonlyArray<StoredDocumentKind> | undefined;
    readonly scope: DocumentSearchScope;
    readonly visibleForeignSystemContainerNames: ReadonlyArray<string>;
    readonly visibleSystemSlots: ReadonlyArray<string>;
  };
}): void {
  // Clear synchronously so any superseded in-flight search cannot land stale
  // rows or errors while the empty-query count refreshes.
  params.dispatchQuery({ type: "clear" });
  void params.containerContents
    .searchDocuments({
      ...params.queryInput,
      limit: 0,
      offset: 0,
      query: "",
    })
    .then((result) => {
      if (params.isCurrent()) {
        params.dispatchQuery({
          type: "clear",
          unhydratedDocumentCount: result.unhydratedDocumentCount,
        });
      }
    })
    .catch(() => {
      if (params.isCurrent()) {
        params.dispatchQuery({ type: "clear", unhydratedDocumentCount: 0 });
      }
    });
}

interface SearchQueryExecutionParams {
  readonly containersReady: boolean;
  readonly currentOrganizationId: string | null;
  readonly documentKindsFilterList:
    | ReadonlyArray<StoredDocumentKind>
    | undefined;
  readonly effectiveQuery: string;
  readonly limit: number;
  readonly offset: number;
  readonly refreshRevision: number;
  readonly searchScope: DocumentSearchScope;
  readonly sort: DocumentSearchSort;
  readonly visibleForeignSystemContainerNames: ReadonlyArray<string>;
  readonly visibleSystemSlots: ReadonlyArray<string>;
}

interface SearchQueryInputs {
  readonly containersReady: boolean;
  readonly currentOrganizationId: string | null;
  readonly documentKindsFilterList:
    | ReadonlyArray<StoredDocumentKind>
    | undefined;
  readonly effectiveQuery: string;
  readonly refreshRevision: number;
  readonly searchScope: DocumentSearchScope;
  readonly sort: DocumentSearchSort;
  readonly tearleads: ReturnType<typeof useTearleads>;
  readonly visibleForeignSystemContainerNames: ReadonlyArray<string>;
  readonly visibleSystemSlots: ReadonlyArray<string>;
}

interface ResolvedSearchWindow {
  readonly inputs: SearchQueryInputs;
  readonly offset: number;
  readonly rowCount: number;
  readonly totalCount: number;
}

function sameSearchQueryInputs(
  left: SearchQueryInputs,
  right: SearchQueryInputs,
): boolean {
  return (
    left.containersReady === right.containersReady &&
    left.currentOrganizationId === right.currentOrganizationId &&
    left.documentKindsFilterList === right.documentKindsFilterList &&
    left.effectiveQuery === right.effectiveQuery &&
    left.refreshRevision === right.refreshRevision &&
    left.searchScope === right.searchScope &&
    left.sort === right.sort &&
    left.tearleads === right.tearleads &&
    left.visibleForeignSystemContainerNames ===
      right.visibleForeignSystemContainerNames &&
    left.visibleSystemSlots === right.visibleSystemSlots
  );
}

function isWindowCoveredByResolved(
  resolved: ResolvedSearchWindow,
  offset: number,
  limit: number,
): boolean {
  if (offset < resolved.offset) {
    return false;
  }
  const resolvedEnd = resolved.offset + resolved.rowCount;
  return resolvedEnd >= resolved.totalCount || offset + limit <= resolvedEnd;
}

function startActiveSearchRequest(params: {
  readonly containerContents: ReturnType<
    typeof useTearleads
  >["containerContents"];
  readonly dispatchQuery: Dispatch<SearchQueryEvent>;
  readonly isCurrent: () => boolean;
  readonly limit: number;
  readonly logError: (message: string, error: unknown) => void;
  readonly offset: number;
  readonly onFailed: () => void;
  readonly onResolved: (rowCount: number, totalCount: number) => void;
  readonly query: string;
  readonly queryInput: {
    readonly currentOrganizationId: string | null;
    readonly documentKinds: ReadonlyArray<StoredDocumentKind> | undefined;
    readonly scope: DocumentSearchScope;
    readonly visibleForeignSystemContainerNames: ReadonlyArray<string>;
    readonly visibleSystemSlots: ReadonlyArray<string>;
  };
  readonly requestId: number;
  readonly sort: DocumentSearchSort;
}): void {
  params.dispatchQuery({ requestId: params.requestId, type: "start" });
  void params.containerContents
    .searchDocuments({
      ...params.queryInput,
      limit: params.limit,
      offset: params.offset,
      query: params.query,
      sort: params.sort,
    })
    .then((result) => {
      if (params.isCurrent()) {
        params.onResolved(result.rows.length, result.totalCount);
        params.dispatchQuery({
          offset: params.offset,
          requestId: params.requestId,
          rows: result.rows,
          totalCount: result.totalCount,
          type: "resolve",
          unhydratedDocumentCount: result.unhydratedDocumentCount,
        });
      }
    })
    .catch((error) => {
      if (params.isCurrent()) {
        params.onFailed();
        params.logError("Search: local document search failed.", error);
        params.dispatchQuery({
          message: unknownErrorMessage(error),
          requestId: params.requestId,
          type: "fail",
        });
      }
    });
}

function isSearchScopeReady(
  dbStatus: string,
  containersReady: boolean,
  searchScope: DocumentSearchScope,
): boolean {
  return (
    dbStatus === "ready" &&
    (containersReady ||
      (searchScope.kind === "folder" &&
        searchScope.includeSubfolders === false))
  );
}

function runSearchQueryEffect(params: {
  readonly currentInputs: SearchQueryInputs;
  readonly dispatchQuery: Dispatch<SearchQueryEvent>;
  readonly isCurrent: () => boolean;
  readonly lastResolvedRef: { current: ResolvedSearchWindow | null };
  readonly limit: number;
  readonly logError: (message: string, error: unknown) => void;
  readonly offset: number;
  readonly requestId: number;
}): void {
  const { currentInputs, dispatchQuery, isCurrent, lastResolvedRef } = params;
  const baseInput = {
    currentOrganizationId: currentInputs.currentOrganizationId,
    documentKinds: currentInputs.documentKindsFilterList,
    scope: currentInputs.searchScope,
    visibleForeignSystemContainerNames:
      currentInputs.visibleForeignSystemContainerNames,
    visibleSystemSlots: currentInputs.visibleSystemSlots,
  };

  if (currentInputs.effectiveQuery.length === 0) {
    lastResolvedRef.current = null;
    startEmptySearchRefresh({
      containerContents: currentInputs.tearleads.containerContents,
      dispatchQuery,
      isCurrent,
      queryInput: baseInput,
    });
    return;
  }

  const previousResolved = lastResolvedRef.current;
  if (
    previousResolved === null ||
    !sameSearchQueryInputs(previousResolved.inputs, currentInputs)
  ) {
    lastResolvedRef.current = null;
  }
  startActiveSearchRequest({
    containerContents: currentInputs.tearleads.containerContents,
    dispatchQuery,
    isCurrent,
    limit: params.limit,
    logError: params.logError,
    offset: params.offset,
    onFailed: () => {
      lastResolvedRef.current = null;
    },
    onResolved: (rowCount, totalCount) => {
      lastResolvedRef.current = {
        inputs: currentInputs,
        offset: params.offset,
        rowCount,
        totalCount,
      };
    },
    query: currentInputs.effectiveQuery,
    queryInput: baseInput,
    requestId: params.requestId,
    sort: currentInputs.sort,
  });
}

function useSearchQueryInputs(
  params: SearchQueryExecutionParams,
  tearleads: ReturnType<typeof useTearleads>,
): SearchQueryInputs {
  const {
    containersReady,
    currentOrganizationId,
    documentKindsFilterList,
    effectiveQuery,
    refreshRevision,
    searchScope,
    sort,
    visibleForeignSystemContainerNames,
    visibleSystemSlots,
  } = params;
  const trimmed = effectiveQuery.trim();

  return useMemo<SearchQueryInputs>(
    () => ({
      containersReady,
      currentOrganizationId,
      documentKindsFilterList,
      effectiveQuery: trimmed,
      refreshRevision,
      searchScope,
      sort,
      tearleads,
      visibleForeignSystemContainerNames,
      visibleSystemSlots,
    }),
    [
      containersReady,
      currentOrganizationId,
      documentKindsFilterList,
      refreshRevision,
      searchScope,
      sort,
      tearleads,
      trimmed,
      visibleForeignSystemContainerNames,
      visibleSystemSlots,
    ],
  );
}

function useSearchQueryExecution(
  params: SearchQueryExecutionParams,
): SearchQueryState {
  const { limit, offset } = params;
  const appData = useTearleadsRuntime();
  const tearleads = useTearleads();
  const currentInputs = useSearchQueryInputs(params, tearleads);
  const [queryState, dispatchQuery] = useReducer(
    transitionSearchQueryState,
    INITIAL_SEARCH_QUERY_STATE,
  );
  const requestIdRef = useRef(0);
  const lastResolvedRef = useRef<ResolvedSearchWindow | null>(null);

  useEffect(() => {
    if (
      !isSearchScopeReady(
        appData.infra.dbStatus,
        currentInputs.containersReady,
        currentInputs.searchScope,
      )
    ) {
      lastResolvedRef.current = null;
      requestIdRef.current += 1;
      dispatchQuery({ type: "clear", unhydratedDocumentCount: 0 });
      return;
    }

    const previousResolved = lastResolvedRef.current;
    if (
      currentInputs.effectiveQuery.length > 0 &&
      previousResolved !== null &&
      sameSearchQueryInputs(previousResolved.inputs, currentInputs) &&
      isWindowCoveredByResolved(previousResolved, offset, limit)
    ) {
      return;
    }

    let cancelled = false;
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    runSearchQueryEffect({
      currentInputs,
      dispatchQuery,
      isCurrent: () => !cancelled && requestIdRef.current === requestId,
      lastResolvedRef,
      limit,
      logError: (message, error) => appData.util.logError(message, error),
      offset,
      requestId,
    });

    return () => {
      cancelled = true;
    };
  }, [
    appData.infra.dbStatus,
    appData.util.logError,
    currentInputs,
    limit,
    offset,
  ]);

  return queryState;
}

export function useSearchModel(params: {
  readonly limit: number;
  readonly offset: number;
  readonly scope: SearchScopeModel;
}): SearchModel {
  const { scope } = params;
  const appData = useTearleadsRuntime();
  const { openMiniApp } = useMiniAppBusActions();
  const documentQueries = useDomainDocumentQueries(appData);
  const documentAvatarSource = useDocumentAvatarSource(
    appData,
    documentQueries,
  );
  const { backfillState, refreshRevision } = useSearchIndexBackfill();
  const queryState = useSearchQueryExecution({
    containersReady: scope.containersReady,
    currentOrganizationId: scope.currentOrganizationId,
    documentKindsFilterList: scope.documentKindsFilterList,
    effectiveQuery: scope.effectiveQuery,
    limit: params.limit,
    offset: params.offset,
    refreshRevision,
    searchScope: scope.searchScope,
    sort: scope.sort,
    visibleForeignSystemContainerNames:
      scope.visibleForeignSystemContainerNames,
    visibleSystemSlots: scope.visibleSystemSlots,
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
