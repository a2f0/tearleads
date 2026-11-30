import type { DocumentSearchResultRow } from "@tearleads/client-sdk";
import {
  useContextMenuState,
  useMiniAppRouteSegments,
} from "@tearleads/windowing";
import {
  type MouseEvent,
  type Ref,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";
import { MagnifyingGlassIcon } from "../../components/icons/themedIcons";
import {
  getMiniAppItemGridColumns,
  getMiniAppItemGridItemWindow,
} from "../../components/mini-app/item-view/MiniAppItemGrid";
import {
  type MiniAppItemView,
  useMiniAppItemView,
} from "../../components/mini-app/item-view/miniAppItemView";
import { useMiniAppItemViewLayout } from "../../components/mini-app/item-view/useMiniAppItemViewLayout";
import {
  MiniAppRoot,
  MiniAppStatePanel,
} from "../../components/mini-app/MiniAppLayout";
import { shouldFoldCompactRows } from "../../components/mini-app/MiniAppTable";
import {
  getMiniAppVirtualWindowRange,
  useMiniAppVirtualWindow,
} from "../../components/mini-app/virtual/MiniAppVirtual";
import type { AvatarUrlById } from "../../document-types/shared/avatar/useAvatarUrls";
import { useTearleadsRuntime } from "../../providers/sdk/TearleadsProvider";
import { useDocumentRowAvatarUrls } from "../shared/explorer-items/documentAvatar";
import { SystemBootstrapGate } from "../shared/gates/SystemBootstrapGate";
import type { MiniAppId } from "../types";
import { SearchContextMenu } from "./context-menu/SearchContextMenu";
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
import type { SearchQueryState } from "./model/searchStateMachine";
import { SearchResultGrid } from "./results/SearchResultGrid";
import { SearchResultTable } from "./results/SearchResultTable";
import { SearchErrorBanners } from "./results/SearchStatusBanners";
import { useSearchStatusBar } from "./results/SearchStatusBar";
import { SearchToolbar } from "./results/SearchToolbar";
import { useSearchRoutedChromeActions } from "./SearchRoutedChrome";
import "./Search.css";

const SEARCH_ITEM_VIEW_STORAGE_KEY = "tearleads.search:item-view";
const EMPTY_ICON = <MagnifyingGlassIcon size={40} weight="light" />;
const EMPTY_SEARCH_ROWS: ReadonlyArray<DocumentSearchResultRow> = [];

function readDisplayedResults(queryState: SearchQueryState): {
  readonly displayedTotalCount: number | null;
  readonly rows: ReadonlyArray<DocumentSearchResultRow>;
  readonly servedOffset: number;
  readonly totalCount: number;
} {
  if (queryState.status === "ready") {
    return {
      displayedTotalCount: queryState.totalCount,
      rows: queryState.rows,
      servedOffset: queryState.offset,
      totalCount: queryState.totalCount,
    };
  }
  if (queryState.status === "searching" || queryState.status === "error") {
    return {
      displayedTotalCount: queryState.previousTotalCount,
      rows: queryState.previousRows,
      servedOffset: queryState.previousOffset,
      totalCount: queryState.previousTotalCount ?? 0,
    };
  }
  return {
    displayedTotalCount: null,
    rows: EMPTY_SEARCH_ROWS,
    servedOffset: 0,
    totalCount: 0,
  };
}

function SearchResultsBody(props: {
  readonly avatarUrlByLocalId: AvatarUrlById;
  readonly columns: number;
  readonly compact: boolean;
  readonly contextRowLocalId: string | null;
  readonly displayedTotalCount: number | null;
  readonly frame: HTMLDivElement | null;
  readonly frameRef: Ref<HTMLDivElement>;
  readonly hasQuery: boolean;
  readonly model: SearchModel;
  readonly onRowContextMenu: (
    event: MouseEvent<HTMLElement>,
    row: DocumentSearchResultRow,
  ) => void;
  readonly resetKey: string;
  readonly rowHeight: number;
  readonly rows: ReadonlyArray<DocumentSearchResultRow>;
  readonly servedOffset: number;
  readonly totalCount: number;
  readonly view: MiniAppItemView;
}) {
  const { displayedTotalCount, hasQuery, model } = props;
  // Keep the previously settled surface mounted while a fast local search is
  // in flight so typing or backspacing never swaps out the empty panel for a
  // brief table/grid mount or flashes transient loading copy.
  if (!hasQuery || displayedTotalCount === null) {
    return (
      <MiniAppStatePanel
        description={SEARCH_LABELS.emptyPromptDescription}
        icon={EMPTY_ICON}
        title={SEARCH_LABELS.emptyPromptTitle}
      />
    );
  }
  if (displayedTotalCount === 0) {
    return (
      <MiniAppStatePanel
        description={
          model.backfillState.status === "indexing"
            ? SEARCH_LABELS.emptyNoMatchesWhileIndexingDescription
            : SEARCH_LABELS.emptyNoMatchesDescription
        }
        icon={EMPTY_ICON}
        title={SEARCH_LABELS.emptyNoMatchesTitle}
      />
    );
  }
  if (props.view === "grid") {
    return (
      <SearchResultGrid
        avatarUrlByLocalId={props.avatarUrlByLocalId}
        columns={props.columns}
        contextRowLocalId={props.contextRowLocalId}
        frame={props.frame}
        frameRef={props.frameRef}
        isSearching={model.queryState.status === "searching"}
        onOpenDocument={model.openDocument}
        onRowContextMenu={props.onRowContextMenu}
        onSort={model.toggleSort}
        resetKey={props.resetKey}
        rowHeight={props.rowHeight}
        rowOffset={props.servedOffset}
        rows={props.rows}
        sort={model.sort}
        totalCount={props.totalCount}
      />
    );
  }
  return (
    <SearchResultTable
      avatarUrlByLocalId={props.avatarUrlByLocalId}
      compact={props.compact}
      contextRowLocalId={props.contextRowLocalId}
      frame={props.frame}
      frameRef={props.frameRef}
      isSearching={model.queryState.status === "searching"}
      nodesById={model.nodesById}
      onOpenDocument={model.openDocument}
      onRowContextMenu={props.onRowContextMenu}
      onSort={model.toggleSort}
      online={model.online}
      resetKey={props.resetKey}
      rowHeight={props.rowHeight}
      rowOffset={props.servedOffset}
      rows={props.rows}
      sort={model.sort}
      totalCount={props.totalCount}
      view={props.view}
    />
  );
}

function buildSearchResetKey(
  scope: SearchScopeModel,
  view: MiniAppItemView,
): string {
  return [
    scope.effectiveQuery.trim(),
    scope.scopeKind,
    scope.selectedFolderId ?? "",
    scope.includeSubfolders ? "sub" : "direct",
    scope.includeTrash ? "trash" : "notrash",
    scope.documentKindFilter,
    scope.sort.key,
    scope.sort.direction,
    view === "grid" ? "grid" : "rows",
  ].join(":");
}

function useSearchViewport(scope: SearchScopeModel) {
  const itemView = useMiniAppItemView(SEARCH_ITEM_VIEW_STORAGE_KEY);
  const [narrowFrame, setNarrowFrame] = useState(false);
  const [measuredBox, setMeasuredBox] = useState({
    frameWidth: 0,
    viewportHeight: 0,
  });
  const { compact, rowHeight } = useMiniAppItemViewLayout(
    narrowFrame,
    itemView.view,
  );
  const effectiveRowHeight =
    itemView.view === "rows"
      ? Math.max(rowHeight, compact ? 72 : 56)
      : rowHeight;
  const resetKey = buildSearchResetKey(scope, itemView.view);
  const {
    frame,
    frameRef,
    frameWidth,
    limit,
    offset,
    scrollTop,
    viewportHeight,
  } = useMiniAppVirtualWindow({
    resetKey,
    rowHeight: effectiveRowHeight,
  });
  const scrollRestore = usePendingSearchScrollRestore({
    frame,
    resetKey,
    restoredSnapshot: scope.restoredSnapshot,
    scrollTop,
  });

  useEffect(() => {
    setNarrowFrame((current) => shouldFoldCompactRows(frameWidth, current));
  }, [frameWidth]);

  // Keep the last measured viewport box across empty-state swaps where the
  // virtual frame unmounts; otherwise resetting height/width to 0 shrinks
  // `limit`, retriggers the search, remounts the frame, and loops forever.
  useEffect(() => {
    if (frame === null || (frameWidth === 0 && viewportHeight === 0)) {
      return;
    }
    setMeasuredBox((current) =>
      current.frameWidth === frameWidth &&
      current.viewportHeight === viewportHeight
        ? current
        : { frameWidth, viewportHeight },
    );
  }, [frame, frameWidth, viewportHeight]);

  const effectiveFrameWidth =
    frameWidth > 0 ? frameWidth : measuredBox.frameWidth;
  const effectiveLimit =
    viewportHeight > 0
      ? limit
      : getMiniAppVirtualWindowRange({
          rowHeight: effectiveRowHeight,
          scrollTop: 0,
          viewportHeight: measuredBox.viewportHeight,
        }).limit;
  const columns =
    itemView.view === "grid"
      ? getMiniAppItemGridColumns(effectiveFrameWidth)
      : 1;
  const itemRange = getMiniAppItemGridItemWindow({
    columns,
    limit: effectiveLimit,
    offset,
  });

  return {
    columns,
    compact,
    effectiveRowHeight,
    frame,
    frameRef,
    getScrollTop: scrollRestore.getScrollTop,
    itemRange,
    itemView,
    pendingRestoreScrollTopRef: scrollRestore.pendingRestoreScrollTopRef,
    resetKey,
    scrollTop,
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
      onFocusResults={props.onFocusResults}
      query={model.query}
      queryInputRef={props.queryInputRef}
      scopeKind={model.scopeKind}
      selectedFolderId={model.selectedFolderId}
      totalCount={displayedTotalCount}
    />
  );
}

function focusFirstResult(panel: HTMLElement | null): boolean {
  const target = panel?.querySelector<HTMLElement>(
    '[data-keyboard-item-key][tabindex="0"]:not(:disabled)',
  );
  if (!target) {
    return false;
  }
  target.focus();
  return true;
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

  const { displayedTotalCount, rows, servedOffset, totalCount } =
    readDisplayedResults(model.queryState);
  useApplySearchScrollRestore({
    frame: viewport.frame,
    pendingRestoreScrollTopRef: viewport.pendingRestoreScrollTopRef,
    totalCount,
  });
  const hasQuery = model.effectiveQuery.trim().length > 0;
  useSearchRoutedChromeActions({
    cycleView: viewport.itemView.cycleView,
    nextView: viewport.itemView.nextView,
    showItemViewSwitch: hasQuery && totalCount > 0,
  });
  useSearchStatusBar(model.backfillState, model.queryState);
  const escapeClear = useSearchEscapeClear(model.query, model.setQuery);

  const avatarUrlByLocalId = useDocumentRowAvatarUrls(
    model.documentAvatarSource,
    rows,
  );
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
          onFocusResults={() => focusFirstResult(panelRef.current)}
          queryInputRef={escapeClear.queryInputRef}
        />
        <SearchErrorBanners
          backfillState={model.backfillState}
          queryState={model.queryState}
        />
        <SearchResultsBody
          avatarUrlByLocalId={avatarUrlByLocalId}
          columns={viewport.columns}
          compact={viewport.compact}
          contextRowLocalId={contextRow?.localId ?? null}
          displayedTotalCount={displayedTotalCount}
          frame={viewport.frame}
          frameRef={viewport.frameRef}
          hasQuery={hasQuery}
          model={model}
          onRowContextMenu={openContextMenu}
          resetKey={viewport.resetKey}
          rowHeight={viewport.effectiveRowHeight}
          rows={rows}
          servedOffset={servedOffset}
          totalCount={totalCount}
          view={viewport.itemView.view}
        />
      </div>
      {contextMenu && contextRow ? (
        <SearchContextMenu
          onClose={closeContextMenu}
          onOpenContainingFolder={model.openContainingFolder}
          onOpenDocument={model.openDocument}
          onSearchInFolder={model.searchInFolder}
          position={contextMenu.position}
          row={contextRow}
        />
      ) : null}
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
