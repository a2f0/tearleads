import { MagnifyingGlassIcon } from "@phosphor-icons/react/dist/csr/MagnifyingGlass";
import type { DocumentSearchResultRow } from "@tearleads/client-sdk";
import { useContextMenuState } from "@tearleads/windowing";
import { type MouseEvent, type Ref, useEffect, useRef, useState } from "react";
import { MiniAppProgressBar } from "../../components/mini-app/controls/MiniAppProgressBar";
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
  MiniAppStatus,
} from "../../components/mini-app/MiniAppLayout";
import { shouldFoldCompactRows } from "../../components/mini-app/MiniAppTable";
import {
  getMiniAppVirtualWindowRange,
  useMiniAppVirtualWindow,
} from "../../components/mini-app/virtual/MiniAppVirtual";
import type { AvatarUrlById } from "../../document-types/shared/avatar/useAvatarUrls";
import { SystemBootstrapGate } from "../SystemBootstrapGate";
import { useDocumentRowAvatarUrls } from "../shared/explorer-items/documentAvatar";
import { SearchContextMenu } from "./context-menu/SearchContextMenu";
import { type SearchModel, useSearchModel } from "./hooks/useSearchModel";
import {
  type SearchScopeModel,
  useSearchScopeState,
} from "./hooks/useSearchScopeState";
import {
  getSearchBackfillProgressLabel,
  getSearchUnhydratedNotice,
  SEARCH_LABELS,
} from "./labels";
import type {
  SearchBackfillState,
  SearchQueryState,
} from "./model/searchStateMachine";
import { SearchResultGrid } from "./results/SearchResultGrid";
import { SearchResultTable } from "./results/SearchResultTable";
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

function SearchErrorBanners(props: {
  readonly backfillState: SearchBackfillState;
  readonly queryState: SearchQueryState;
}) {
  const { backfillState, queryState } = props;

  return (
    <>
      {backfillState.status === "error" ? (
        <MiniAppStatus role="alert" tone="error">
          {backfillState.message}
        </MiniAppStatus>
      ) : null}
      {queryState.status === "error" ? (
        <MiniAppStatus role="alert" tone="error">
          {queryState.message}
        </MiniAppStatus>
      ) : null}
    </>
  );
}

function hasSearchStatusFooter(
  backfillState: SearchBackfillState,
  queryState: SearchQueryState,
): boolean {
  return (
    backfillState.status === "indexing" ||
    queryState.unhydratedDocumentCount > 0
  );
}

function SearchStatusFooter(props: {
  readonly backfillState: SearchBackfillState;
  readonly queryState: SearchQueryState;
}) {
  const { backfillState, queryState } = props;
  if (!hasSearchStatusFooter(backfillState, queryState)) {
    return null;
  }

  return (
    <div className="search-status-footer">
      {backfillState.status === "indexing" ? (
        <div className="search-backfill-status">
          <MiniAppStatus tone="muted">
            {getSearchBackfillProgressLabel(backfillState)}
          </MiniAppStatus>
          <MiniAppProgressBar
            label={getSearchBackfillProgressLabel(backfillState)}
            percent={Math.round(
              (backfillState.indexedCount /
                Math.max(1, backfillState.totalCount)) *
                100,
            )}
          />
        </div>
      ) : null}
      {queryState.unhydratedDocumentCount > 0 ? (
        <MiniAppStatus tone="muted">
          {getSearchUnhydratedNotice(queryState.unhydratedDocumentCount)}
        </MiniAppStatus>
      ) : null}
    </div>
  );
}

function SearchResultsBody(props: {
  readonly avatarUrlByLocalId: AvatarUrlById;
  readonly bleedBlockEnd: boolean;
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
        bleedBlockEnd={props.bleedBlockEnd}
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
      bleedBlockEnd={props.bleedBlockEnd}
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
  const { frame, frameRef, frameWidth, limit, offset, viewportHeight } =
    useMiniAppVirtualWindow({
      resetKey,
      rowHeight: effectiveRowHeight,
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
    itemRange,
    itemView,
    resetKey,
  };
}

function SearchToolbarFromModel(props: {
  readonly displayedTotalCount: number | null;
  readonly hasQuery: boolean;
  readonly model: SearchModel;
  readonly onFocusResults: () => boolean;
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
      scopeKind={model.scopeKind}
      selectedFolderId={model.selectedFolderId}
      totalCount={displayedTotalCount}
    />
  );
}

function SearchContent() {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const scope = useSearchScopeState();
  const viewport = useSearchViewport(scope);
  const model = useSearchModel({
    limit: viewport.itemRange.limit,
    offset: viewport.itemRange.offset,
    scope,
  });

  const { displayedTotalCount, rows, servedOffset, totalCount } =
    readDisplayedResults(model.queryState);
  const hasQuery = model.effectiveQuery.trim().length > 0;
  useSearchRoutedChromeActions({
    cycleView: viewport.itemView.cycleView,
    nextView: viewport.itemView.nextView,
    showItemViewSwitch: hasQuery && totalCount > 0,
  });

  const avatarUrlByLocalId = useDocumentRowAvatarUrls(
    model.documentAvatarSource,
    rows,
  );
  const { closeContextMenu, contextMenu, openContextMenu } =
    useContextMenuState<DocumentSearchResultRow>();
  const contextRow = contextMenu?.id ?? null;

  function focusFirstResult(): boolean {
    const target = panelRef.current?.querySelector<HTMLElement>(
      '[data-keyboard-item-key][tabindex="0"]:not(:disabled)',
    );
    if (!target) {
      return false;
    }
    target.focus();
    return true;
  }

  const hasStatusFooter = hasSearchStatusFooter(
    model.backfillState,
    model.queryState,
  );

  return (
    <MiniAppRoot className="search">
      <div className="search-panel mini-app-panel" ref={panelRef}>
        <SearchToolbarFromModel
          displayedTotalCount={displayedTotalCount}
          hasQuery={hasQuery}
          model={model}
          onFocusResults={focusFirstResult}
        />
        <SearchErrorBanners
          backfillState={model.backfillState}
          queryState={model.queryState}
        />
        <SearchResultsBody
          avatarUrlByLocalId={avatarUrlByLocalId}
          bleedBlockEnd={!hasStatusFooter}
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
        <SearchStatusFooter
          backfillState={model.backfillState}
          queryState={model.queryState}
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

export function Search() {
  return (
    <SystemBootstrapGate message="Setting up your workspace">
      <SearchContent />
    </SystemBootstrapGate>
  );
}
