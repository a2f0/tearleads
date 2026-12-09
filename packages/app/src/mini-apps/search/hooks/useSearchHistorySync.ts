import type { DocumentSearchSort, DomainScope } from "@tearleads/client-sdk";
import {
  type MutableRefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import {
  DEFAULT_SEARCH_SORT,
  type SearchQueryState,
} from "../../shared/search/searchQueryMachine";
import { SEARCH_DEBOUNCE_MS } from "../../shared/search/useDebouncedSearchQuery";
import {
  extractSearchHistoryResults,
  readSearchHistorySnapshot,
  reconcileRestoredSearchScopeState,
  type SearchHistorySnapshot,
  writeSearchHistorySnapshot,
} from "../model/searchHistoryState";
import {
  type SearchScopeState,
  transitionSearchScopeState,
} from "../model/searchStateMachine";
import {
  canClearSearchSubmission,
  createInitialSearchSubmissionState,
  hasActiveSearchSubmission,
  isSearchSubmissionAllResults,
  needsSearchSubmissionDebounce,
  readEffectiveSearchQuery,
  transitionSearchSubmissionState,
} from "../model/searchSubmissionMachine";
import { ALL_DOCUMENT_TYPES_FILTER } from "../results/SearchToolbar";
import type { SearchRoute } from "../routes";

interface SearchHistoryPersistableScope {
  readonly allowEmptyQuery: boolean;
  readonly documentKindFilter: string;
  readonly domainScope: DomainScope;
  readonly effectiveQuery: string;
  readonly historyEntryKey: string | null;
  readonly query: string;
  readonly scopeState: SearchScopeState;
  readonly sort: DocumentSearchSort;
}

function useInitialSearchHistorySnapshot(
  domainScope: DomainScope,
  historyEntryKey: string | null,
): SearchHistorySnapshot | null {
  const initialSnapshotRef = useRef<SearchHistorySnapshot | null | undefined>(
    undefined,
  );
  if (initialSnapshotRef.current === undefined) {
    initialSnapshotRef.current = readSearchHistorySnapshot(
      domainScope,
      historyEntryKey,
    );
  }
  return initialSnapshotRef.current;
}

export function useHistoryBackedSearchState(params: {
  readonly activeExplorerContainerId: string | null;
  readonly domainScope: DomainScope;
  readonly historyEntryKey: string | null;
  readonly parsedRoute: SearchRoute;
}) {
  const {
    activeExplorerContainerId,
    domainScope,
    historyEntryKey,
    parsedRoute,
  } = params;
  const restoredSnapshot = useInitialSearchHistorySnapshot(
    domainScope,
    historyEntryKey,
  );
  const [scopeState, dispatchScope] = useReducer(
    transitionSearchScopeState,
    {
      activeExplorerContainerId,
      route: parsedRoute,
      snapshot: restoredSnapshot,
    },
    reconcileRestoredSearchScopeState,
  );
  const [documentKindFilter, setDocumentKindFilter] = useState<string>(
    () => restoredSnapshot?.documentKindFilter ?? ALL_DOCUMENT_TYPES_FILTER,
  );
  const [sort, setSort] = useState<DocumentSearchSort>(
    () => restoredSnapshot?.sort ?? DEFAULT_SEARCH_SORT,
  );
  const [submission, dispatchSubmission] = useReducer(
    transitionSearchSubmissionState,
    {
      allowEmptyQuery: restoredSnapshot?.allowEmptyQuery,
      query: restoredSnapshot?.query ?? "",
    },
    createInitialSearchSubmissionState,
  );
  const needsDebounce = needsSearchSubmissionDebounce(submission);
  useEffect(() => {
    if (!needsDebounce) {
      return;
    }
    const timer = setTimeout(() => {
      dispatchSubmission({ type: "debounce-settle" });
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [needsDebounce, submission.query]);

  const setQuery = useCallback((value: string) => {
    dispatchSubmission({ type: "change", value });
  }, []);
  const setImmediateQuery = useCallback((value: string) => {
    dispatchSubmission({ type: "set-immediate", value });
  }, []);
  const submitQuery = useCallback(() => {
    dispatchSubmission({ type: "submit" });
  }, []);
  const clearQuery = useCallback(() => {
    dispatchSubmission({ type: "clear" });
  }, []);

  return {
    allowEmptyQuery: isSearchSubmissionAllResults(submission),
    canClear: canClearSearchSubmission(submission),
    clearQuery,
    dispatchScope,
    documentKindFilter,
    effectiveQuery: readEffectiveSearchQuery(submission),
    hasActiveSearch: hasActiveSearchSubmission(submission),
    query: submission.query,
    restoredSnapshot,
    scopeState,
    setDocumentKindFilter,
    setImmediateQuery,
    setQuery,
    setSort,
    sort,
    submitQuery,
  };
}

export function useSearchHistoryPersistence(params: {
  readonly getScrollTop?: (() => number) | undefined;
  readonly queryState: SearchQueryState;
  readonly scope: SearchHistoryPersistableScope;
  readonly scrollTop?: number | undefined;
}): {
  readonly persistNow: () => void;
} {
  const { getScrollTop, queryState, scope, scrollTop = 0 } = params;
  // Bind to the mount identity so even a caller rendered without Search's
  // keyed route boundary cannot write one entry's state into another slot.
  const boundIdentityRef = useRef({
    domainScope: scope.domainScope,
    historyEntryKey: scope.historyEntryKey,
  });
  const latestRef = useRef({ getScrollTop, queryState, scope, scrollTop });
  latestRef.current = { getScrollTop, queryState, scope, scrollTop };

  const persistSnapshot = useCallback((overrideScrollTop?: number) => {
    const current = latestRef.current;
    const { domainScope, historyEntryKey } = boundIdentityRef.current;
    if (
      !historyEntryKey ||
      current.scope.domainScope !== domainScope ||
      current.scope.historyEntryKey !== historyEntryKey
    ) {
      return;
    }

    const trimmedQuery = current.scope.query.trim();
    const isCommittedAll =
      trimmedQuery.length === 0 && current.scope.allowEmptyQuery;
    const isCommittedText =
      trimmedQuery.length > 0 &&
      trimmedQuery === current.scope.effectiveQuery.trim();
    const hasActiveSearch = trimmedQuery.length > 0 || isCommittedAll;
    const hasMatchingResults = isCommittedAll || isCommittedText;
    const rawScrollTop =
      overrideScrollTop ?? current.getScrollTop?.() ?? current.scrollTop;
    const normalizedScrollTop =
      hasActiveSearch && Number.isFinite(rawScrollTop)
        ? Math.max(0, rawScrollTop)
        : 0;
    writeSearchHistorySnapshot(domainScope, historyEntryKey, {
      allowEmptyQuery: isCommittedAll,
      documentKindFilter: current.scope.documentKindFilter,
      query: current.scope.query,
      results: hasMatchingResults
        ? extractSearchHistoryResults(current.queryState)
        : null,
      scopeState: current.scope.scopeState,
      scrollTop: normalizedScrollTop,
      sort: current.scope.sort,
    });
  }, []);

  // Keep the active history entry's snapshot current whenever search inputs,
  // settled results, or scroll position change.
  useEffect(() => {
    persistSnapshot();
  }, [
    persistSnapshot,
    queryState,
    scope.allowEmptyQuery,
    scope.documentKindFilter,
    scope.domainScope,
    scope.effectiveQuery,
    scope.historyEntryKey,
    scope.query,
    scope.scopeState,
    scope.sort,
    scrollTop,
  ]);

  // Capture live scrollTop synchronously before unmount while the virtual
  // frame DOM element is still attached and measurable.
  useLayoutEffect(() => {
    return () => {
      persistSnapshot();
    };
  }, [persistSnapshot]);

  return { persistNow: persistSnapshot };
}

export function usePendingSearchScrollRestore(params: {
  readonly frame: HTMLDivElement | null;
  readonly resetKey: string;
  readonly restoredSnapshot: SearchHistorySnapshot | null;
  readonly scrollTop: number;
}): {
  readonly getScrollTop: () => number;
  readonly pendingRestoreScrollTopRef: MutableRefObject<number | null>;
} {
  const { frame, resetKey, restoredSnapshot, scrollTop } = params;
  const pendingRestoreScrollTopRef = useRef<number | null>(
    restoredSnapshot && restoredSnapshot.scrollTop > 0
      ? restoredSnapshot.scrollTop
      : null,
  );
  const lastResetKeyRef = useRef(resetKey);

  useEffect(() => {
    if (lastResetKeyRef.current !== resetKey) {
      lastResetKeyRef.current = resetKey;
      pendingRestoreScrollTopRef.current = null;
    }
  }, [resetKey]);

  const getScrollTop = useCallback(
    () => pendingRestoreScrollTopRef.current ?? frame?.scrollTop ?? scrollTop,
    [frame, scrollTop],
  );

  return { getScrollTop, pendingRestoreScrollTopRef };
}

export function useApplySearchScrollRestore(params: {
  readonly frame: HTMLDivElement | null;
  readonly pendingRestoreScrollTopRef: MutableRefObject<number | null>;
  readonly totalCount: number;
}): void {
  const { frame, pendingRestoreScrollTopRef, totalCount } = params;
  useLayoutEffect(() => {
    if (
      !frame ||
      totalCount === 0 ||
      pendingRestoreScrollTopRef.current === null
    ) {
      return;
    }
    const targetScrollTop = pendingRestoreScrollTopRef.current;
    pendingRestoreScrollTopRef.current = null;
    frame.scrollTop = targetScrollTop;
  }, [frame, pendingRestoreScrollTopRef, totalCount]);
}
