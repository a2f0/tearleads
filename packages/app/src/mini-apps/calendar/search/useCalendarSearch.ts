import {
  type DocumentCalendarCategory,
  type EngineClient,
  isDatabaseUnavailableError,
} from "@tearleads/client-sdk";
import {
  type Dispatch,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { useOptionalEngineHost } from "../../../providers/engine/EngineProvider";
import { searchEngineCalendarItems } from "../../../providers/engine/engineSearchAndCalendar";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";
import { unknownErrorMessage } from "../../../utils/unknownErrorMessage";
import { focusFirstResultRow } from "../../shared/search/focusFirstResultRow";
import { focusSearchQueryInput } from "../../shared/search/focusSearchQueryInput";
import { useDebouncedSearchQuery } from "../../shared/search/useDebouncedSearchQuery";
import { APP_CALENDAR_DOCUMENT_KINDS } from "../hooks/useCalendarQuery";
import {
  type CalendarSearchEvent,
  INITIAL_CALENDAR_SEARCH_STATE,
  readDisplayedCalendarSearchResults,
  transitionCalendarSearchState,
} from "./calendarSearchMachine";
import {
  type CalendarSearchSortMode,
  groupCalendarSearchMatchesByDate,
  resolveCalendarSearchMatches,
} from "./calendarSearchViewModel";

const CALENDAR_SEARCH_LIMIT = 200;

export interface UseCalendarSearchParams {
  readonly calendarColorByLocalId: ReadonlyMap<string, string | null>;
  readonly categories: ReadonlyArray<DocumentCalendarCategory>;
  readonly containersReady: boolean;
  readonly currentOrganizationId: string | null;
  readonly domainScope: unknown;
  readonly hiddenCalendarIds: ReadonlyArray<string>;
  readonly refreshRevision: number;
  readonly todayIso: string;
  readonly trashContainerIds: ReadonlyArray<string>;
  readonly visibleForeignSystemContainerNames: ReadonlyArray<string>;
  readonly visibleSystemSlotList: ReadonlyArray<string>;
}

function executeCalendarSearchRequest(input: {
  readonly categories: ReadonlyArray<DocumentCalendarCategory>;
  readonly currentOrganizationId: string | null;
  readonly dispatchSearch: Dispatch<CalendarSearchEvent>;
  readonly engineClient: EngineClient | null;
  readonly hiddenCalendarIds: ReadonlyArray<string>;
  readonly isCurrent: () => boolean;
  readonly logError: (message: string, error: unknown) => void;
  readonly query: string;
  readonly requestId: number;
  readonly tearleads: ReturnType<typeof useTearleads>;
  readonly trashContainerIds: ReadonlyArray<string>;
  readonly visibleForeignSystemContainerNames: ReadonlyArray<string>;
  readonly visibleSystemSlotList: ReadonlyArray<string>;
}): void {
  input.dispatchSearch({
    query: input.query,
    requestId: input.requestId,
    type: "start",
  });
  const queryParams = {
    categories: input.categories,
    currentOrganizationId: input.currentOrganizationId,
    documentKinds: APP_CALENDAR_DOCUMENT_KINDS,
    excludedSourceLocalIds: input.hiddenCalendarIds,
    limit: CALENDAR_SEARCH_LIMIT,
    query: input.query,
    scope: {
      includeTrash: false,
      kind: "global" as const,
      trashContainerIds: input.trashContainerIds,
    },
    visibleSystemSlots: input.visibleSystemSlotList,
  };
  const searchPromise = input.engineClient
    ? searchEngineCalendarItems(input.engineClient, queryParams)
    : input.tearleads.containerContents.searchCalendarItems({
        ...queryParams,
        visibleForeignSystemContainerNames:
          input.visibleForeignSystemContainerNames,
      });
  void searchPromise
    .then((result) => {
      if (!input.isCurrent()) return;
      input.dispatchSearch({
        items: result.items,
        requestId: input.requestId,
        totalCount: result.totalCount,
        type: "resolve",
        unhydratedDocumentCount: result.unhydratedDocumentCount,
      });
    })
    .catch((error) => {
      if (!input.isCurrent() || isDatabaseUnavailableError(error)) return;
      input.logError("Calendar: local calendar search failed.", error);
      input.dispatchSearch({
        message: unknownErrorMessage(error),
        requestId: input.requestId,
        type: "fail",
      });
    });
}

function useCalendarSearchQueryEffect(
  params: UseCalendarSearchParams,
  trimmedEffectiveQuery: string,
) {
  const {
    categories,
    containersReady,
    currentOrganizationId,
    domainScope,
    hiddenCalendarIds,
    refreshRevision,
    trashContainerIds,
    visibleForeignSystemContainerNames,
    visibleSystemSlotList,
  } = params;
  const appData = useTearleadsRuntime();
  const tearleads = useTearleads();
  const engineClient = useOptionalEngineHost()?.client ?? null;
  const [searchState, dispatchSearch] = useReducer(
    transitionCalendarSearchState,
    INITIAL_CALENDAR_SEARCH_STATE,
  );
  const requestIdRef = useRef(0);

  useEffect(() => {
    void refreshRevision;
    void domainScope;
    let cancelled = false;
    requestIdRef.current += 1;
    const requestId = requestIdRef.current;

    if (
      appData.infra.dbStatus !== "ready" ||
      !containersReady ||
      trimmedEffectiveQuery.length === 0
    ) {
      dispatchSearch({ type: "clear" });
      return;
    }

    executeCalendarSearchRequest({
      categories,
      currentOrganizationId,
      dispatchSearch,
      engineClient,
      hiddenCalendarIds,
      isCurrent: () => !cancelled && requestIdRef.current === requestId,
      logError: appData.util.logError,
      query: trimmedEffectiveQuery,
      requestId,
      tearleads,
      trashContainerIds,
      visibleForeignSystemContainerNames,
      visibleSystemSlotList,
    });

    return () => {
      cancelled = true;
    };
  }, [
    appData.infra.dbStatus,
    appData.util.logError,
    categories,
    containersReady,
    currentOrganizationId,
    domainScope,
    engineClient,
    hiddenCalendarIds,
    refreshRevision,
    tearleads,
    trashContainerIds,
    trimmedEffectiveQuery,
    visibleForeignSystemContainerNames,
    visibleSystemSlotList,
  ]);

  return searchState;
}

/**
 * Manages the Calendar toolbar search query, debounced FTS5 lookup, live
 * calendar/overlay filter updates, representative occurrence resolution, and
 * Date / Relevance ordering.
 */
export function useCalendarSearch(params: UseCalendarSearchParams) {
  const { calendarColorByLocalId, todayIso } = params;
  const { effectiveQuery, query, setImmediateQuery, setQuery } =
    useDebouncedSearchQuery("");
  const [sortMode, setSortMode] = useState<CalendarSearchSortMode>("date");
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const resultsContainerRef = useRef<HTMLElement | null>(null);
  const trimmedEffectiveQuery = effectiveQuery.trim();
  const searchState = useCalendarSearchQueryEffect(
    params,
    trimmedEffectiveQuery,
  );

  const displayed = useMemo(
    () => readDisplayedCalendarSearchResults(searchState),
    [searchState],
  );
  const resolvedMatches = useMemo(
    () =>
      resolveCalendarSearchMatches({
        calendarColorByLocalId,
        items: displayed.items,
        todayIso,
      }),
    [calendarColorByLocalId, displayed.items, todayIso],
  );
  const dateGroups = useMemo(
    () => groupCalendarSearchMatchesByDate(resolvedMatches, todayIso),
    [resolvedMatches, todayIso],
  );

  const clearSearch = useCallback(() => {
    setImmediateQuery("");
  }, [setImmediateQuery]);
  const focusSearch = useCallback(
    () => focusSearchQueryInput(searchInputRef.current),
    [],
  );
  const focusFirstResult = useCallback(
    () => focusFirstResultRow(resultsContainerRef.current),
    [],
  );

  return {
    clearSearch,
    dateGroups,
    displayed,
    effectiveQuery: trimmedEffectiveQuery,
    focusFirstResult,
    focusSearch,
    isSearchActive: query.trim().length > 0,
    query,
    resolvedMatches,
    resultsContainerRef,
    searchInputRef,
    searchState,
    setQuery,
    setSortMode,
    sortMode,
  };
}
