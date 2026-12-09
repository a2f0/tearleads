import type { DocumentSearchResultRow } from "@tearleads/client-sdk";
import {
  useContextMenuState,
  useMiniAppRouteSegments,
} from "@tearleads/windowing";
import { type RefObject, useCallback, useMemo, useRef } from "react";
import { useMiniAppItemView } from "../../components/mini-app/item-view/miniAppItemView";
import {
  MiniAppRoot,
  MiniAppStatePanel,
} from "../../components/mini-app/MiniAppLayout";
import { useTearleadsRuntime } from "../../providers/sdk/TearleadsProvider";
import { useDocumentRowAvatarUrls } from "../shared/explorer-items/documentAvatar";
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
  getSearchResultRowKey,
  isDocumentSearchRow,
  readDisplayedSearchResults,
} from "../shared/search/searchQueryMachine";
import { useSearchResultsViewport } from "../shared/search/useSearchResultsViewport";
import type { MiniAppId } from "../types";
import { useSearchEscapeClear } from "./hooks/useSearchEscapeClear";
import {
  useApplySearchScrollRestore,
  usePendingSearchScrollRestore,
} from "./hooks/useSearchHistorySync";
import { type SearchModel, useSearchModel } from "./hooks/useSearchModel";
import {
  type SearchScopeModel,
  useSearchScopeState,
} from "./hooks/useSearchScopeState";
import { SEARCH_LABELS } from "./labels";
import { useSearchStatusBar } from "./results/SearchStatusBar";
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
  readonly displayedTotalCount: number | null;
  readonly hasQuery: boolean;
  readonly model: SearchModel;
  readonly onFocusResults: () => boolean;
  readonly queryInputRef: RefObject<HTMLInputElement | null>;
}) {
  const { displayedTotalCount, hasQuery, model } = props;
  return (
    <SearchToolbar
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
      onSubmitQuery={model.submitQuery}
      query={model.query}
      queryInputRef={props.queryInputRef}
      scopeKind={model.scopeKind}
      selectedFolderId={model.selectedFolderId}
      totalCount={displayedTotalCount}
    />
  );
}

function useSearchContentAvatarUrls(
  model: SearchModel,
  rows: ReadonlyArray<DocumentSearchResultRow>,
) {
  const documentRows = useMemo(() => rows.filter(isDocumentSearchRow), [rows]);
  return useDocumentRowAvatarUrls(model.documentAvatarSource, documentRows);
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
  const { displayedTotalCount, rows, totalCount } = results;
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
  useSearchStatusBar(model.backfillState, model.queryState);
  const escapeClear = useSearchEscapeClear(
    model.query.length > 0 || hasQuery,
    model.clearQuery,
  );
  const focusSearch = useCallback(
    () => focusSearchQueryInput(escapeClear.queryInputRef.current),
    [escapeClear.queryInputRef],
  );
  const avatarUrlByLocalId = useSearchContentAvatarUrls(model, rows);
  const { closeContextMenu, contextMenu, openContextMenu } =
    useContextMenuState<DocumentSearchResultRow>();
  const contextRow = contextMenu?.id ?? null;

  return (
    <MiniAppRoot className="search">
      <div
        className="search-panel mini-app-panel"
        ref={panelRef}
        {...escapeClear.panelProps}
      >
        <SearchToolbarFromModel
          displayedTotalCount={displayedTotalCount}
          hasQuery={hasQuery}
          model={model}
          onFocusResults={() => focusFirstResultRow(panelRef.current)}
          queryInputRef={escapeClear.queryInputRef}
        />
        <SearchErrorBanners
          backfillState={model.backfillState}
          queryState={model.queryState}
        />
        <SearchResultsBody
          avatarUrlByLocalId={avatarUrlByLocalId}
          backfillState={model.backfillState}
          contextRowKey={contextRow ? getSearchResultRowKey(contextRow) : null}
          hasQuery={hasQuery}
          isSearching={model.queryState.status === "searching"}
          noMatchesDescription={SEARCH_LABELS.emptyNoMatchesDescription}
          nodesById={model.nodesById}
          onFocusSearch={focusSearch}
          onOpenContainer={model.openContainingFolder}
          onOpenDocument={model.openDocument}
          onRowContextMenu={openContextMenu}
          onSort={model.toggleSort}
          online={model.online}
          prompt={SEARCH_EMPTY_PROMPT}
          results={results}
          sort={model.sort}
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
