import type {
  ContainerItemRow,
  ContainerItemSort,
} from "@tearleads/client-sdk";
import { useContextMenuState } from "@tearleads/windowing";
import {
  type MouseEvent,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import { StarIcon } from "../../components/icons/themedIcons";
import {
  getMiniAppItemGridColumns,
  getMiniAppItemGridItemWindow,
} from "../../components/mini-app/item-view/MiniAppItemGrid";
import { useMiniAppItemView } from "../../components/mini-app/item-view/miniAppItemView";
import { useMiniAppItemViewLayout } from "../../components/mini-app/item-view/useMiniAppItemViewLayout";
import {
  MiniAppHeader,
  MiniAppHeaderCopy,
  MiniAppPanel,
  MiniAppRoot,
  MiniAppStatus,
} from "../../components/mini-app/MiniAppLayout";
import { shouldFoldCompactRows } from "../../components/mini-app/MiniAppTable";
import { useMiniAppVirtualWindow } from "../../components/mini-app/virtual/MiniAppVirtual";
import {
  type DocumentAvatarCandidate,
  useDocumentRowAvatarUrls,
} from "../shared/explorer-items/documentAvatar";
import { SystemBootstrapGate } from "../shared/gates/SystemBootstrapGate";
import { FavoritesContextMenu } from "./context-menu/FavoritesContextMenu";
import { useFavoritesRoutedChromeActions } from "./FavoritesRoutedChrome";
import { useFavoritesColumnVisibility } from "./hooks/useFavoritesColumnVisibility";
import { useFavoritesModel } from "./hooks/useFavoritesModel";
import { FAVORITES_LABELS, getFavoritesCountLabel } from "./labels";
import { FavoritesItemGrid } from "./list/FavoritesItemGrid";
import { FavoritesItemTable } from "./list/FavoritesItemTable";
import { getFavoriteItemRowKey } from "./model/favoritesItemModel";
import "./Favorites.css";

const FAVORITES_ITEM_VIEW_STORAGE_KEY = "tearleads.favorites:item-view";

function collectDocumentAvatarCandidates(
  rows: ReadonlyArray<ContainerItemRow>,
): ReadonlyArray<DocumentAvatarCandidate> {
  return rows.filter(
    (row): row is Extract<ContainerItemRow, { itemKind: "document" }> =>
      row.itemKind === "document",
  );
}

function FavoritesHeader({ count }: { readonly count: number }) {
  return (
    <MiniAppHeader>
      <section
        aria-label={FAVORITES_LABELS.title}
        className="favorites-header-identity"
      >
        <StarIcon
          aria-hidden="true"
          className="favorites-header-icon"
          focusable="false"
          weight="regular"
        />
        <MiniAppHeaderCopy>
          <strong>{FAVORITES_LABELS.title}</strong>
          <span>{getFavoritesCountLabel(count)}</span>
        </MiniAppHeaderCopy>
      </section>
    </MiniAppHeader>
  );
}

function useFavoritesViewport(
  sort: ContainerItemSort,
  scopeKey: string,
  totalCount: number,
) {
  const itemView = useMiniAppItemView(FAVORITES_ITEM_VIEW_STORAGE_KEY);
  const [narrowFrame, setNarrowFrame] = useState(false);
  const resetKey = [
    scopeKey,
    sort.key,
    sort.direction,
    itemView.view === "grid" ? "grid" : "rows",
  ].join(":");
  const { compact, rowHeight } = useMiniAppItemViewLayout(
    narrowFrame,
    itemView.view,
  );
  const { frame, frameRef, frameWidth, limit, offset } =
    useMiniAppVirtualWindow({
      resetKey,
      rowHeight,
    });

  useEffect(() => {
    setNarrowFrame((current) => shouldFoldCompactRows(frameWidth, current));
  }, [frameWidth]);

  const columns =
    itemView.view === "grid" ? getMiniAppItemGridColumns(frameWidth) : 1;
  const totalLines = Math.ceil(totalCount / columns);
  const clampedLineOffset = Math.min(offset, Math.max(0, totalLines - limit));
  const itemRange = getMiniAppItemGridItemWindow({
    columns,
    limit,
    offset: clampedLineOffset,
  });

  return {
    columns,
    compact,
    frame,
    frameRef,
    itemRange,
    itemView,
    resetKey,
    rowHeight,
  };
}

function useFavoritesItemContextMenu(rows: ReadonlyArray<ContainerItemRow>) {
  const { closeContextMenu, contextMenu, openContextMenu } =
    useContextMenuState<string>();
  const handleItemContextMenu = useCallback(
    (event: MouseEvent<HTMLElement>, row: ContainerItemRow) => {
      openContextMenu(event, getFavoriteItemRowKey(row));
    },
    [openContextMenu],
  );
  const menuRow = contextMenu
    ? rows.find((row) => getFavoriteItemRowKey(row) === contextMenu.id)
    : undefined;
  const menuRowGone = contextMenu !== null && menuRow === undefined;
  useEffect(() => {
    if (menuRowGone) {
      closeContextMenu();
    }
  }, [closeContextMenu, menuRowGone]);

  return { closeContextMenu, contextMenu, handleItemContextMenu, menuRow };
}

function FavoritesContent() {
  const model = useFavoritesModel();
  const viewport = useFavoritesViewport(
    model.sort,
    model.scopeKey,
    model.rows.length,
  );
  const columnVisibility = useFavoritesColumnVisibility();

  useFavoritesRoutedChromeActions({
    cycleView: viewport.itemView.cycleView,
    isRefreshing: model.isRefreshing,
    nextView: viewport.itemView.nextView,
    onRefresh: model.refresh,
  });

  const visibleRows = useMemo(
    () =>
      model.rows.slice(
        viewport.itemRange.offset,
        viewport.itemRange.offset + viewport.itemRange.limit,
      ),
    [model.rows, viewport.itemRange.limit, viewport.itemRange.offset],
  );
  const avatarCandidates = useMemo(
    () => collectDocumentAvatarCandidates(visibleRows),
    [visibleRows],
  );
  const avatarUrlByLocalId = useDocumentRowAvatarUrls(
    model.documentAvatarSource,
    avatarCandidates,
  );
  const { closeContextMenu, contextMenu, handleItemContextMenu, menuRow } =
    useFavoritesItemContextMenu(model.rows);

  const sharedListProps = {
    avatarUrlByLocalId,
    contextRowKey: menuRow ? getFavoriteItemRowKey(menuRow) : null,
    currentSelfContactLocalId: model.currentSelfContactLocalId,
    currentSigningFingerprint: model.currentSigningFingerprint,
    currentUserId: model.currentUserId,
    error: model.error,
    frame: viewport.frame,
    frameRef: viewport.frameRef,
    isLoading: model.isLoading,
    onItemContextMenu: handleItemContextMenu,
    onOpenExplorer: model.openExplorer,
    onOpenItem: model.openItem,
    onSort: model.toggleSort,
    resetKey: viewport.resetKey,
    rowHeight: viewport.rowHeight,
    rowOffset: viewport.itemRange.offset,
    rows: visibleRows,
    sort: model.sort,
    totalCount: model.rows.length,
  };

  return (
    <MiniAppRoot className="favorites">
      <MiniAppPanel className="favorites-detail">
        <FavoritesHeader count={model.rows.length} />
        {model.error && model.rows.length > 0 ? (
          <MiniAppStatus as="span" tone="error">
            {model.error}
          </MiniAppStatus>
        ) : null}
        {viewport.itemView.view === "grid" ? (
          <FavoritesItemGrid {...sharedListProps} columns={viewport.columns} />
        ) : (
          <FavoritesItemTable
            {...sharedListProps}
            compact={viewport.compact}
            hiddenColumns={columnVisibility.hiddenColumns}
            online={model.online}
            toggleColumn={columnVisibility.toggleColumn}
            view={viewport.itemView.view}
          />
        )}
      </MiniAppPanel>
      {contextMenu && menuRow ? (
        <FavoritesContextMenu
          onClose={closeContextMenu}
          onOpenContainingFolder={model.openContainingFolder}
          onOpenItem={model.openItem}
          onRemoveFavorite={model.removeFavoriteItem}
          position={contextMenu.position}
          row={menuRow}
        />
      ) : null}
    </MiniAppRoot>
  );
}

export function Favorites() {
  return (
    <SystemBootstrapGate message="Setting up your workspace">
      <FavoritesContent />
    </SystemBootstrapGate>
  );
}
