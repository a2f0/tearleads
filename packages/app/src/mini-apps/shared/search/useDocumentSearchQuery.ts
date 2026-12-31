import type {
  DocumentSearchItemKind,
  DocumentSearchScope,
  DocumentSearchSort,
  EngineClient,
  StoredDocumentKind,
} from "@tearleads/client-sdk";
import {
  type Dispatch,
  useEffect,
  useEffectEvent,
  useMemo,
  useReducer,
  useRef,
} from "react";
import { searchEngineDocuments } from "../../../providers/engine/search/engineSearchAndCalendar";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";
import { unknownErrorMessage } from "../../../utils/unknownErrorMessage";
import { useSettledRevision } from "../../../utils/useSettledRevision";
import {
  INITIAL_SEARCH_QUERY_STATE,
  isSearchQueryWindowCovered,
  type SearchQueryEvent,
  type SearchQueryState,
  type SearchQueryToken,
  transitionSearchQueryState,
} from "./searchQueryMachine";

interface SearchQueryFilterInput {
  readonly currentOrganizationId: string | null;
  readonly documentKinds: ReadonlyArray<StoredDocumentKind> | undefined;
  readonly itemKinds: ReadonlyArray<DocumentSearchItemKind> | undefined;
  readonly scope: DocumentSearchScope;
  readonly visibleForeignSystemContainerNames: ReadonlyArray<string>;
  readonly visibleSystemSlots: ReadonlyArray<string>;
}

function dispatchDocumentSearch(
  engineClient: EngineClient | null,
  containerContents: ReturnType<typeof useTearleads>["containerContents"],
  searchInput: Parameters<
    ReturnType<typeof useTearleads>["containerContents"]["searchDocuments"]
  >[0],
) {
  return engineClient
    ? searchEngineDocuments(engineClient, searchInput)
    : containerContents.searchDocuments(searchInput);
}

function startEmptySearchRefresh(params: {
  readonly containerContents: ReturnType<
    typeof useTearleads
  >["containerContents"];
  readonly dispatchQuery: (event: {
    readonly type: "clear";
    readonly unhydratedDocumentCount?: number;
  }) => void;
  readonly engineClient: EngineClient | null;
  readonly isCurrent: () => boolean;
  readonly queryInput: SearchQueryFilterInput;
}): void {
  // Clear synchronously so any superseded in-flight search cannot land stale
  // rows or errors while the empty-query count refreshes.
  params.dispatchQuery({ type: "clear" });
  void dispatchDocumentSearch(params.engineClient, params.containerContents, {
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

export interface DocumentSearchQueryParams {
  readonly allowEmptyQuery?: boolean | undefined;
  readonly containersReady: boolean;
  readonly currentOrganizationId: string | null;
  readonly documentKindsFilterList:
    | ReadonlyArray<StoredDocumentKind>
    | undefined;
  readonly effectiveQuery: string;
  readonly itemKindsFilterList?:
    | ReadonlyArray<DocumentSearchItemKind>
    | undefined;
  /** Builds the state to open on, called once at mount (a restored entry). */
  readonly createInitialState?: (() => SearchQueryState) | undefined;
  readonly limit: number;
  readonly offset: number;
  readonly progressRefreshRevision: number;
  readonly refreshRevision: number;
  readonly searchScope: DocumentSearchScope;
  readonly sort: DocumentSearchSort;
  readonly visibleForeignSystemContainerNames: ReadonlyArray<string>;
  readonly visibleSystemSlots: ReadonlyArray<string>;
}

interface SearchQueryInputs {
  readonly allowEmptyQuery: boolean;
  readonly containersReady: boolean;
  readonly currentOrganizationId: string | null;
  readonly documentKindsFilterList:
    | ReadonlyArray<StoredDocumentKind>
    | undefined;
  readonly effectiveQuery: string;
  readonly engineClient: EngineClient | null;
  readonly hasActiveQuery: boolean;
  readonly itemKindsFilterList:
    | ReadonlyArray<DocumentSearchItemKind>
    | undefined;
  readonly progressRefreshRevision: number;
  readonly queryToken: SearchQueryToken;
  readonly refreshRevision: number;
  readonly searchScope: DocumentSearchScope;
  readonly sort: DocumentSearchSort;
  readonly tearleads: ReturnType<typeof useTearleads>;
  readonly visibleForeignSystemContainerNames: ReadonlyArray<string>;
  readonly visibleSystemSlots: ReadonlyArray<string>;
}

function startActiveSearchRequest(params: {
  readonly allowEmptyQuery: boolean;
  readonly containerContents: ReturnType<
    typeof useTearleads
  >["containerContents"];
  readonly dispatchQuery: Dispatch<SearchQueryEvent>;
  readonly engineClient: EngineClient | null;
  readonly isCurrent: () => boolean;
  readonly limit: number;
  readonly logError: (message: string, error: unknown) => void;
  readonly offset: number;
  readonly query: string;
  readonly queryInput: SearchQueryFilterInput;
  readonly queryToken: SearchQueryToken;
  readonly requestId: number;
  readonly sort: DocumentSearchSort;
}): void {
  params.dispatchQuery({ requestId: params.requestId, type: "start" });
  void dispatchDocumentSearch(params.engineClient, params.containerContents, {
    ...params.queryInput,
    ...(params.allowEmptyQuery ? { allowEmptyQuery: true } : {}),
    limit: params.limit,
    offset: params.offset,
    query: params.query,
    sort: params.sort,
  })
    .then((result) => {
      if (params.isCurrent()) {
        params.dispatchQuery({
          offset: params.offset,
          queryToken: params.queryToken,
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
  readonly engineClient: EngineClient | null;
  readonly isCurrent: () => boolean;
  readonly limit: number;
  readonly logError: (message: string, error: unknown) => void;
  readonly offset: number;
  readonly requestId: number;
}): void {
  const { currentInputs, dispatchQuery, isCurrent } = params;
  const baseInput = {
    currentOrganizationId: currentInputs.currentOrganizationId,
    documentKinds: currentInputs.documentKindsFilterList,
    itemKinds: currentInputs.itemKindsFilterList,
    scope: currentInputs.searchScope,
    visibleForeignSystemContainerNames:
      currentInputs.visibleForeignSystemContainerNames,
    visibleSystemSlots: currentInputs.visibleSystemSlots,
  };

  if (!currentInputs.hasActiveQuery) {
    startEmptySearchRefresh({
      containerContents: currentInputs.tearleads.containerContents,
      dispatchQuery,
      engineClient: currentInputs.engineClient,
      isCurrent,
      queryInput: baseInput,
    });
    return;
  }

  startActiveSearchRequest({
    allowEmptyQuery: currentInputs.allowEmptyQuery,
    containerContents: currentInputs.tearleads.containerContents,
    dispatchQuery,
    engineClient: currentInputs.engineClient,
    isCurrent,
    limit: params.limit,
    logError: params.logError,
    offset: params.offset,
    query: currentInputs.effectiveQuery,
    queryInput: baseInput,
    queryToken: currentInputs.queryToken,
    requestId: params.requestId,
    sort: currentInputs.sort,
  });
}

function useSearchQueryInputs(
  params: DocumentSearchQueryParams,
  settledProgressRefreshRevision: number,
  settledRefreshRevision: number,
  tearleads: ReturnType<typeof useTearleads>,
  engineClient: EngineClient | null,
): SearchQueryInputs {
  const {
    containersReady,
    currentOrganizationId,
    documentKindsFilterList,
    effectiveQuery,
    itemKindsFilterList,
    searchScope,
    sort,
    visibleForeignSystemContainerNames,
    visibleSystemSlots,
  } = params;
  const allowEmptyQuery = params.allowEmptyQuery === true;
  const trimmed = effectiveQuery.trim();
  const hasActiveQuery = trimmed.length > 0 || allowEmptyQuery;
  const activeProgressRefreshRevision = hasActiveQuery
    ? settledProgressRefreshRevision
    : 0;

  return useMemo<SearchQueryInputs>(
    () => ({
      allowEmptyQuery,
      containersReady,
      currentOrganizationId,
      documentKindsFilterList,
      effectiveQuery: trimmed,
      engineClient,
      hasActiveQuery,
      itemKindsFilterList,
      progressRefreshRevision: activeProgressRefreshRevision,
      queryToken: Symbol("search-query"),
      refreshRevision: settledRefreshRevision,
      searchScope,
      sort,
      tearleads,
      visibleForeignSystemContainerNames,
      visibleSystemSlots,
    }),
    [
      activeProgressRefreshRevision,
      allowEmptyQuery,
      containersReady,
      currentOrganizationId,
      documentKindsFilterList,
      engineClient,
      hasActiveQuery,
      itemKindsFilterList,
      settledRefreshRevision,
      searchScope,
      sort,
      tearleads,
      trimmed,
      visibleForeignSystemContainerNames,
      visibleSystemSlots,
    ],
  );
}

/**
 * Run one document search against the local FTS5 index and keep its window of
 * matches in a {@link SearchQueryState}. The window follows `offset`/`limit`
 * (a virtual list's visible range), skips a query the served rows already
 * cover, and refreshes when the index reports newly searchable documents.
 * Only the latest request may settle the state.
 */
export function useDocumentSearchQuery(
  params: DocumentSearchQueryParams,
): SearchQueryState {
  const { limit, offset } = params;
  const appData = useTearleadsRuntime();
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const [queryState, dispatchQuery] = useReducer(
    transitionSearchQueryState,
    params.createInitialState,
    (create) => create?.() ?? INITIAL_SEARCH_QUERY_STATE,
  );
  // Defer intermediate backfill progress refreshes while searching or errored
  // so failing queries do not repeatedly log on every indexing tick, and defer
  // background index refreshes while searching so slow queries publish before
  // running one trailing refresh (while still allowing failed searches to
  // recover when the index revision advances).
  const settledProgressRefreshRevision = useSettledRevision(
    params.progressRefreshRevision,
    queryState.status === "searching" || queryState.status === "error",
  );
  const settledRefreshRevision = useSettledRevision(
    params.refreshRevision,
    queryState.status === "searching",
  );
  const currentInputs = useSearchQueryInputs(
    params,
    settledProgressRefreshRevision,
    settledRefreshRevision,
    tearleads,
    engineClient,
  );
  const requestIdRef = useRef(0);
  const isCurrentWindowCovered = useEffectEvent(
    (queryToken: SearchQueryToken, nextOffset: number, nextLimit: number) =>
      isSearchQueryWindowCovered({
        limit: nextLimit,
        offset: nextOffset,
        queryToken,
        state: queryState,
      }),
  );

  useEffect(() => {
    if (
      !isSearchScopeReady(
        appData.infra.dbStatus,
        currentInputs.containersReady,
        currentInputs.searchScope,
      )
    ) {
      requestIdRef.current += 1;
      dispatchQuery({ type: "clear", unhydratedDocumentCount: 0 });
      return;
    }

    if (
      currentInputs.hasActiveQuery &&
      isCurrentWindowCovered(currentInputs.queryToken, offset, limit)
    ) {
      return;
    }

    let cancelled = false;
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    runSearchQueryEffect({
      currentInputs,
      dispatchQuery,
      engineClient,
      isCurrent: () => !cancelled && requestIdRef.current === requestId,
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
    engineClient,
    limit,
    offset,
  ]);

  return queryState;
}
