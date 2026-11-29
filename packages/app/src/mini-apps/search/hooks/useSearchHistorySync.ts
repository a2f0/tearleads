import type { DocumentSearchSort, DomainScope } from "@tearleads/client-sdk";
import {
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import {
  extractSearchHistoryResults,
  readSearchHistorySnapshot,
  reconcileRestoredSearchScopeState,
  type SearchHistorySnapshot,
  writeSearchHistorySnapshot,
} from "../model/searchHistoryState";
import {
  DEFAULT_SEARCH_SORT,
  type SearchQueryState,
  type SearchScopeEvent,
  type SearchScopeState,
  transitionSearchScopeState,
} from "../model/searchStateMachine";
import { ALL_DOCUMENT_TYPES_FILTER } from "../results/SearchToolbar";
import type { SearchRoute } from "../routes";

const SEARCH_DEBOUNCE_MS = 130;

interface ActiveSearchHistoryIdentity {
  readonly domainScope: DomainScope;
  readonly historyEntryKey: string | null;
  readonly restoredSnapshot: SearchHistorySnapshot | null;
  readonly revision: number;
}

interface SearchHistoryPersistableScope {
  readonly activeDomainScope: DomainScope;
  readonly activeHistoryEntryKey: string | null;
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

function useSearchHistoryRestoreSync(params: {
  readonly activeExplorerContainerId: string | null;
  readonly activeHistoryIdentity: ActiveSearchHistoryIdentity;
  readonly dispatchScope: Dispatch<SearchScopeEvent>;
  readonly domainScope: DomainScope;
  readonly historyEntryKey: string | null;
  readonly parsedRoute: SearchRoute;
  readonly setActiveHistoryIdentity: Dispatch<
    SetStateAction<ActiveSearchHistoryIdentity>
  >;
  readonly setDocumentKindFilter: Dispatch<SetStateAction<string>>;
  readonly setImmediateQuery: (value: string) => void;
  readonly setSort: Dispatch<SetStateAction<DocumentSearchSort>>;
}) {
  const {
    activeExplorerContainerId,
    activeHistoryIdentity,
    dispatchScope,
    domainScope,
    historyEntryKey,
    parsedRoute,
    setActiveHistoryIdentity,
    setDocumentKindFilter,
    setImmediateQuery,
    setSort,
  } = params;

  useEffect(() => {
    if (
      activeHistoryIdentity.domainScope === domainScope &&
      activeHistoryIdentity.historyEntryKey === historyEntryKey
    ) {
      return;
    }
    const nextSnapshot = readSearchHistorySnapshot(
      domainScope,
      historyEntryKey,
    );
    dispatchScope({
      scopeState: reconcileRestoredSearchScopeState({
        activeExplorerContainerId,
        route: parsedRoute,
        snapshot: nextSnapshot,
      }),
      type: "restore",
    });
    setDocumentKindFilter(
      nextSnapshot?.documentKindFilter ?? ALL_DOCUMENT_TYPES_FILTER,
    );
    setSort(nextSnapshot?.sort ?? DEFAULT_SEARCH_SORT);
    setImmediateQuery(nextSnapshot?.query ?? "");
    setActiveHistoryIdentity((current) => ({
      domainScope,
      historyEntryKey,
      restoredSnapshot: nextSnapshot,
      revision: current.revision + 1,
    }));
  }, [
    activeExplorerContainerId,
    activeHistoryIdentity.domainScope,
    activeHistoryIdentity.historyEntryKey,
    dispatchScope,
    domainScope,
    historyEntryKey,
    parsedRoute,
    setActiveHistoryIdentity,
    setDocumentKindFilter,
    setImmediateQuery,
    setSort,
  ]);
}

function useDebouncedSearchQuery(initialQuery: string) {
  const [query, setQueryState] = useState(initialQuery);
  const [effectiveQuery, setEffectiveQuery] = useState(initialQuery);
  const effectiveQueryRef = useRef(effectiveQuery);
  effectiveQueryRef.current = effectiveQuery;

  useEffect(() => {
    if (query.trim().length === 0) {
      setEffectiveQuery("");
      return;
    }
    if (query === effectiveQueryRef.current) {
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
  const initialSnapshot = useInitialSearchHistorySnapshot(
    domainScope,
    historyEntryKey,
  );
  const [activeHistoryIdentity, setActiveHistoryIdentity] =
    useState<ActiveSearchHistoryIdentity>(() => ({
      domainScope,
      historyEntryKey,
      restoredSnapshot: initialSnapshot,
      revision: 0,
    }));
  const [scopeState, dispatchScope] = useReducer(
    transitionSearchScopeState,
    {
      activeExplorerContainerId,
      route: parsedRoute,
      snapshot: initialSnapshot,
    },
    reconcileRestoredSearchScopeState,
  );
  const [documentKindFilter, setDocumentKindFilter] = useState<string>(
    () => initialSnapshot?.documentKindFilter ?? ALL_DOCUMENT_TYPES_FILTER,
  );
  const [sort, setSort] = useState<DocumentSearchSort>(
    () => initialSnapshot?.sort ?? DEFAULT_SEARCH_SORT,
  );
  const queryState = useDebouncedSearchQuery(initialSnapshot?.query ?? "");

  useSearchHistoryRestoreSync({
    activeExplorerContainerId,
    activeHistoryIdentity,
    dispatchScope,
    domainScope,
    historyEntryKey,
    parsedRoute,
    setActiveHistoryIdentity,
    setDocumentKindFilter,
    setImmediateQuery: queryState.setImmediateQuery,
    setSort,
  });

  return {
    ...queryState,
    activeHistoryIdentity,
    dispatchScope,
    documentKindFilter,
    scopeState,
    setDocumentKindFilter,
    setSort,
    sort,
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
  const latestRef = useRef({ getScrollTop, queryState, scope, scrollTop });
  latestRef.current = { getScrollTop, queryState, scope, scrollTop };

  const persistSnapshot = useCallback(
    (override?: {
      readonly domainScope: DomainScope;
      readonly historyEntryKey: string | null;
      readonly scrollTop?: number;
    }) => {
      const current = latestRef.current;
      const targetScope = override?.domainScope ?? current.scope.domainScope;
      const targetKey =
        override?.historyEntryKey !== undefined
          ? override.historyEntryKey
          : current.scope.historyEntryKey;
      // Never write state that still belongs to a departing history entry or
      // domain scope into a newly entered entry before its restore runs.
      if (
        !targetKey ||
        targetKey !== current.scope.activeHistoryEntryKey ||
        targetScope !== current.scope.activeDomainScope
      ) {
        return;
      }

      const trimmedQuery = current.scope.query.trim();
      const hasMatchingResults =
        trimmedQuery.length > 0 &&
        trimmedQuery === current.scope.effectiveQuery.trim();
      const rawScrollTop =
        override?.scrollTop ?? current.getScrollTop?.() ?? current.scrollTop;
      const normalizedScrollTop =
        trimmedQuery.length > 0 && Number.isFinite(rawScrollTop)
          ? Math.max(0, rawScrollTop)
          : 0;
      writeSearchHistorySnapshot(targetScope, targetKey, {
        documentKindFilter: current.scope.documentKindFilter,
        query: current.scope.query,
        results: hasMatchingResults
          ? extractSearchHistoryResults(current.queryState)
          : null,
        scopeState: current.scope.scopeState,
        scrollTop: normalizedScrollTop,
        sort: current.scope.sort,
      });
    },
    [],
  );

  // Keep the active history entry's snapshot current whenever search inputs,
  // settled results, or scroll position change.
  useEffect(() => {
    persistSnapshot();
  }, [
    persistSnapshot,
    queryState,
    scope.activeDomainScope,
    scope.activeHistoryEntryKey,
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
    const boundDomainScope = scope.domainScope;
    const boundHistoryEntryKey = scope.historyEntryKey;
    return () => {
      persistSnapshot({
        domainScope: boundDomainScope,
        historyEntryKey: boundHistoryEntryKey,
      });
    };
  }, [persistSnapshot, scope.domainScope, scope.historyEntryKey]);

  return { persistNow: persistSnapshot };
}

export function usePendingSearchScrollRestore(params: {
  readonly frame: HTMLDivElement | null;
  readonly resetKey: string;
  readonly restoredRevision: number;
  readonly restoredSnapshot: SearchHistorySnapshot | null;
  readonly scrollTop: number;
}): {
  readonly getScrollTop: () => number;
  readonly pendingRestoreScrollTopRef: MutableRefObject<number | null>;
} {
  const { frame, resetKey, restoredRevision, restoredSnapshot, scrollTop } =
    params;
  const pendingRestoreScrollTopRef = useRef<number | null>(
    restoredSnapshot && restoredSnapshot.scrollTop > 0
      ? restoredSnapshot.scrollTop
      : null,
  );
  const lastRestoredRevisionRef = useRef(restoredRevision);
  const lastResetKeyRef = useRef(resetKey);

  useEffect(() => {
    if (lastRestoredRevisionRef.current !== restoredRevision) {
      lastRestoredRevisionRef.current = restoredRevision;
      lastResetKeyRef.current = resetKey;
      pendingRestoreScrollTopRef.current =
        restoredSnapshot && restoredSnapshot.scrollTop > 0
          ? restoredSnapshot.scrollTop
          : null;
      return;
    }
    if (lastResetKeyRef.current !== resetKey) {
      lastResetKeyRef.current = resetKey;
      pendingRestoreScrollTopRef.current = null;
    }
  }, [resetKey, restoredRevision, restoredSnapshot]);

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
