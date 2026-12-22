import type { DocumentSearchResultRow } from "@tearleads/client-sdk";
import {
  useCompactRoutedMode,
  useContextMenuState,
  useMiniAppRouteSegments,
} from "@tearleads/windowing";
import {
  type MouseEvent,
  type RefObject,
  useCallback,
  useMemo,
  useRef,
} from "react";
import { useMiniAppItemView } from "../../components/mini-app/item-view/miniAppItemView";
import {
  MiniAppRoot,
  MiniAppStatePanel,
} from "../../components/mini-app/MiniAppLayout";
import { classNames } from "../../components/shared/classNames";
import { useListedDocumentAvatarUrls } from "../../document-types/shared/avatar/useListedDocumentAvatarUrls";
import { useTearleadsRuntime } from "../../providers/sdk/TearleadsProvider";
import { SystemBootstrapGate } from "../shared/gates/SystemBootstrapGate";
import { focusFirstResultRow } from "../shared/search/focusFirstResultRow";
import { focusSearchQueryInput } from "../shared/search/focusSearchQueryInput";
import { SearchContextMenu } from "../shared/search/SearchContextMenu";
import {
  SEARCH_EMPTY_ICON,
  SearchResultsBody,
} from "../shared/search/SearchResultsBody";
import { SearchErrorBanners } from "../shared/search/SearchStatusBanners";
import {
  type DisplayedSearchResults,
  getSearchResultRowKey,
  isDocumentSearchRow,
  readDisplayedSearchResults,
} from "../shared/search/searchQueryMachine";
import {
  type SearchResultsViewport,
  useSearchResultsViewport,
} from "../shared/search/useSearchResultsViewport";
import type { MiniAppId } from "../types";
import { useSearchEscapeClear } from "./hooks/useSearchEscapeClear";
import {
  useApplySearchScrollRestore,
  usePendingSearchScrollRestore,
} from "./hooks/useSearchHistorySync";
import { useSearchKeyboardDismiss } from "./hooks/useSearchKeyboardDismiss";
import { type SearchModel, useSearchModel } from "./hooks/useSearchModel";
import {
  type SearchScopeModel,
  useSearchScopeState,
} from "./hooks/useSearchScopeState";
import { SEARCH_LABELS } from "./labels";
import { SearchStatusBar } from "./results/SearchStatusBar";
import { SearchToolbar } from "./results/SearchToolbar";
import { useSearchRoutedChromeActions } from "./SearchRoutedChrome";
import "./Search.css";

const SEARCH_ITEM_VIEW_STORAGE_KEY = "tearleads.search:item-view";
const SEARCH_EMPTY_PROMPT = (
  <MiniAppStatePanel
    description={SEARCH_LABELS.emptyPromptDescription}
    icon={SEARCH_EMPTY_ICON}
    title={SEARCH_LABELS.emptyPromptTitle}
  />
);

function buildSearchResetKey(scope: SearchScopeModel): string {
  return [
    scope.allowEmptyQuery ? "all" : "query",
    scope.effectiveQuery.trim(),
    scope.scopeKind,
    scope.selectedFolderId ?? "",
    scope.includeSubfolders ? "sub" : "direct",
    scope.includeTrash ? "trash" : "notrash",
    scope.documentKindFilter,
    scope.sort.key,
    scope.sort.direction,
  ].join(":");
}

function useSearchViewport(scope: SearchScopeModel) {
  const itemView = useMiniAppItemView(SEARCH_ITEM_VIEW_STORAGE_KEY);
  const viewport = useSearchResultsViewport({
    resetKey: buildSearchResetKey(scope),
    view: itemView.view,
  });
  const scrollRestore = usePendingSearchScrollRestore({
    frame: viewport.frame,
    resetKey: viewport.resetKey,
    restoredSnapshot: scope.restoredSnapshot,
    scrollTop: viewport.scrollTop,
  });

  return {
    ...viewport,
    getScrollTop: scrollRestore.getScrollTop,
    itemView,
    pendingRestoreScrollTopRef: scrollRestore.pendingRestoreScrollTopRef,
  };
}

function SearchToolbarFromModel(props: {
  readonly compact: boolean;
  readonly displayedTotalCount: number | null;
  readonly hasQuery: boolean;
  readonly model: SearchModel;
  readonly onFocusResults: () => boolean;
  readonly onSubmitQuery: () => void;
  readonly queryInputRef: RefObject<HTMLInputElement | null>;
}) {
  const { displayedTotalCount, hasQuery, model } = props;
  return (
    <SearchToolbar
      compact={props.compact}
      currentFolderName={model.currentFolderName}
      documentKindFilter={model.documentKindFilter}
      folderOptions={model.folderOptions}
      hasQuery={hasQuery}
      includeSubfolders={model.includeSubfolders}
      includeTrash={model.includeTrash}
      onChangeDocumentKindFilter={model.setDocumentKindFilter}
      onChangeIncludeSubfolders={model.setIncludeSubfolders}
      onChangeIncludeTrash={model.setIncludeTrash}
      onChangeQuery={model.setQuery}
      onChangeScopeKind={model.setScopeKind}
      onChangeSelectedFolderId={model.setSelectedFolderId}
      onClearQuery={model.clearQuery}
      onFocusResults={props.onFocusResults}
      onSubmitQuery={props.onSubmitQuery}
      query={model.query}
      queryInputRef={props.queryInputRef}
      scopeKind={model.scopeKind}
      selectedFolderId={model.selectedFolderId}
      totalCount={displayedTotalCount}
    />
  );
}

function useSearchContentAvatarUrls(
  rows: ReadonlyArray<DocumentSearchResultRow>,
) {
  const documentRows = useMemo(() => rows.filter(isDocumentSearchRow), [rows]);
  return useListedDocumentAvatarUrls(documentRows);
}

function SearchResultsFromModel(props: {
  readonly compact: boolean;
  readonly contextRow: DocumentSearchResultRow | null;
  readonly model: SearchModel;
  readonly onFocusSearch: () => boolean;
  readonly onRowContextMenu: (
    event: MouseEvent<HTMLElement>,
    row: DocumentSearchResultRow,
  ) => void;
  readonly results: DisplayedSearchResults;
  readonly viewport: SearchResultsViewport;
}) {
  const { contextRow, model, results } = props;
  const avatarUrlByLocalId = useSearchContentAvatarUrls(results.rows);
  return (
    <SearchResultsBody
      avatarUrlByLocalId={avatarUrlByLocalId}
      backfillState={model.backfillState}
      contextRowKey={contextRow ? getSearchResultRowKey(contextRow) : null}
      hasQuery={model.hasActiveSearch}
      isSearching={model.queryState.status === "searching"}
      noMatchesDescription={SEARCH_LABELS.emptyNoMatchesDescription}
      nodesById={model.nodesById}
      onFocusSearch={props.onFocusSearch}
      onOpenContainer={model.openContainingFolder}
      onOpenDocument={model.openDocument}
      onRowContextMenu={props.onRowContextMenu}
      onSort={model.toggleSort}
      online={model.online}
      prompt={SEARCH_EMPTY_PROMPT}
      results={results}
      showMatchCount={props.compact}
      sort={model.sort}
      viewport={props.viewport}
    />
  );
}

function SearchContextMenuFromModel(props: {
  readonly contextMenu: {
    readonly id: DocumentSearchResultRow;
    readonly position: { readonly x: number; readonly y: number };
  } | null;
  readonly model: SearchModel;
  readonly onClose: () => void;
}) {
  if (!props.contextMenu) {
    return null;
  }
  return (
    <SearchContextMenu
      onClose={props.onClose}
      onOpenContainingFolder={props.model.openContainingFolder}
      onOpenDocument={props.model.openDocument}
      onSearchInFolder={props.model.searchInFolder}
      openDocumentLabel={SEARCH_LABELS.openInExplorerAction}
      position={props.contextMenu.position}
      row={props.contextMenu.id}
    />
  );
}

function SearchContent() {
  const compact = useCompactRoutedMode();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const scope = useSearchScopeState();
  const viewport = useSearchViewport(scope);
  const model = useSearchModel({
    getScrollTop: viewport.getScrollTop,
    limit: viewport.itemRange.limit,
    offset: viewport.itemRange.offset,
    scope,
    scrollTop: viewport.scrollTop,
  });
  const results = readDisplayedSearchResults(model.queryState);
  const { displayedTotalCount, totalCount } = results;
  useApplySearchScrollRestore({
    frame: viewport.frame,
    pendingRestoreScrollTopRef: viewport.pendingRestoreScrollTopRef,
    totalCount,
  });
  const hasQuery = model.hasActiveSearch;
  useSearchRoutedChromeActions({
    cycleView: viewport.itemView.cycleView,
    nextView: viewport.itemView.nextView,
    showItemViewSwitch: hasQuery && totalCount > 0,
  });
  const escapeClear = useSearchEscapeClear(model.canClear, model.clearQuery);
  const keyboardDismiss = useSearchKeyboardDismiss({
    inputRef: escapeClear.queryInputRef,
    submitQuery: model.submitQuery,
  });
  const focusSearch = useCallback(
    () => focusSearchQueryInput(escapeClear.queryInputRef.current),
    [escapeClear.queryInputRef],
  );
  const { closeContextMenu, contextMenu, openContextMenu } =
    useContextMenuState<DocumentSearchResultRow>();

  return (
    <MiniAppRoot className={classNames("search", compact && "search--compact")}>
      <SearchStatusBar
        backfillState={model.backfillState}
        compact={compact}
        queryState={model.queryState}
      />
      <div
        className="search-panel mini-app-panel"
        onTouchMove={keyboardDismiss.onTouchMove}
        ref={panelRef}
        {...escapeClear.panelProps}
      >
        <SearchToolbarFromModel
          compact={compact}
          displayedTotalCount={displayedTotalCount}
          hasQuery={hasQuery}
          model={model}
          onFocusResults={() => focusFirstResultRow(panelRef.current)}
          onSubmitQuery={keyboardDismiss.onSubmitQuery}
          queryInputRef={escapeClear.queryInputRef}
        />
        <SearchErrorBanners
          backfillState={model.backfillState}
          queryState={model.queryState}
        />
        <SearchResultsFromModel
          compact={compact}
          contextRow={contextMenu?.id ?? null}
          model={model}
          onFocusSearch={focusSearch}
          onRowContextMenu={openContextMenu}
          results={results}
          viewport={viewport}
        />
      </div>
      <SearchContextMenuFromModel
        contextMenu={contextMenu}
        model={model}
        onClose={closeContextMenu}
      />
    </MiniAppRoot>
  );
}

function SearchRouteBoundary() {
  const {
    state: { domainScope },
  } = useTearleadsRuntime();
  const { historyEntryKey } = useMiniAppRouteSegments(
    "search" satisfies MiniAppId,
  );
  // Key by (domainScope, historyEntryKey) so Back/Forward between two Search
  // entries and DomainScope rotations always take the synchronous mount/unmount
  // restore path with no multi-pass stale-row or scroll-restore drift.
  return (
    <SearchContent key={`${domainScope.id}:${historyEntryKey ?? "windowed"}`} />
  );
}

export function Search() {
  return (
    <SystemBootstrapGate message="Setting up your workspace">
      <SearchRouteBoundary />
    </SystemBootstrapGate>
  );
}
