import type {
  ContainerItemRow,
  ContainerItemSort,
  ContainerItemSortKey,
} from "@tearleads/client-sdk";
import type { MouseEvent, Ref } from "react";
import {
  MiniAppItemGrid,
  MiniAppItemGridHeader,
  MiniAppItemTile,
} from "../../../components/mini-app/item-view/MiniAppItemGrid";
import { useKeyboardGridNavigation } from "../../../components/mini-app/keyboard/useKeyboardGridNavigation";
import { MiniAppTableFrame } from "../../../components/mini-app/MiniAppTable";
import { getMiniAppVirtualFrameStyle } from "../../../components/mini-app/virtual/MiniAppVirtual";
import { classNames } from "../../../components/shared/classNames";
import type { AvatarUrlById } from "../../../document-types/shared/avatar/useAvatarUrls";
import { ItemCompactSortHeader } from "../../shared/explorer-items/ItemCompactSortHeader";
import {
  getSharedItemDisplayName,
  renderSharedItemVisual,
} from "../../shared/explorer-items/itemVisual";
import { FAVORITES_LABELS } from "../labels";
import { getFavoriteItemRowKey } from "../model/favoritesItemModel";
import "../../shared/explorer-items/ExplorerItemList.css";

export interface FavoritesItemGridProps {
  readonly avatarUrlByLocalId: AvatarUrlById;
  readonly columns: number;
  readonly contextRowKey: string | null;
  readonly currentSelfContactLocalId: string | null | undefined;
  readonly currentSigningFingerprint: string | null | undefined;
  readonly currentUserId: string | null | undefined;
  readonly error: string | null;
  readonly frame: HTMLDivElement | null;
  readonly frameRef: Ref<HTMLDivElement>;
  readonly isLoading: boolean;
  readonly onItemContextMenu: (
    event: MouseEvent<HTMLElement>,
    row: ContainerItemRow,
  ) => void;
  readonly onOpenItem: (row: ContainerItemRow) => void;
  readonly onSort: (key: ContainerItemSortKey) => void;
  readonly resetKey: string;
  readonly rowHeight: number;
  readonly rowOffset: number;
  readonly rows: ReadonlyArray<ContainerItemRow>;
  readonly sort: ContainerItemSort;
  readonly totalCount: number;
}

function getFavoritesGridStatus(params: {
  readonly error: string | null;
  readonly isLoading: boolean;
  readonly rows: ReadonlyArray<ContainerItemRow>;
  readonly totalCount: number;
}): string | null {
  if (params.rows.length > 0) {
    return null;
  }
  if (params.isLoading) {
    return FAVORITES_LABELS.loadingLabel;
  }
  if (params.error) {
    return params.error;
  }
  return params.totalCount === 0 ? FAVORITES_LABELS.emptyList : null;
}

export function FavoritesItemGrid(params: FavoritesItemGridProps) {
  const keyboard = useKeyboardGridNavigation({
    columns: params.columns,
    frame: params.frame,
    getItemKey: getFavoriteItemRowKey,
    items: params.rows,
    offset: params.rowOffset,
    primary: true,
    resetKey: params.resetKey,
    rowHeight: params.rowHeight,
    totalCount: params.totalCount,
  });

  return (
    <MiniAppTableFrame
      className={classNames(
        "explorer-item-grid-frame",
        "favorites-item-grid-frame",
        "mini-app-table-frame--bleed",
        "mini-app-table-frame--edges",
        "mini-app-table-frame--bleed-block-end",
      )}
      data-item-view="grid"
      ref={params.frameRef}
      style={getMiniAppVirtualFrameStyle(params.rowHeight)}
      tabIndex={-1}
    >
      <MiniAppItemGridHeader>
        <ItemCompactSortHeader onSort={params.onSort} sort={params.sort} />
      </MiniAppItemGridHeader>
      <div {...keyboard.containerProps} ref={keyboard.setContainerNode}>
        <MiniAppItemGrid
          aria-label={FAVORITES_LABELS.tableLabel}
          columns={params.columns}
          getItemKey={getFavoriteItemRowKey}
          itemOffset={params.rowOffset}
          items={params.rows}
          renderItem={(row, localIndex) => {
            const key = getFavoriteItemRowKey(row);
            const label = getSharedItemDisplayName({
              currentSelfContactLocalId: params.currentSelfContactLocalId,
              currentSigningFingerprint: params.currentSigningFingerprint,
              currentUserId: params.currentUserId,
              row,
            });
            return (
              <MiniAppItemTile
                {...keyboard.getItemProps({
                  index: params.rowOffset + localIndex,
                  key,
                  onActivate: () => params.onOpenItem(row),
                })}
                data-document-local-id={
                  row.itemKind === "document" ? row.localId : undefined
                }
                label={label}
                onClick={() => params.onOpenItem(row)}
                onContextMenu={(event) => params.onItemContextMenu(event, row)}
                selected={params.contextRowKey === key}
                visual={renderSharedItemVisual(
                  {
                    avatarUrlByLocalId: params.avatarUrlByLocalId,
                    row,
                  },
                  "fill",
                )}
              />
            );
          }}
          status={getFavoritesGridStatus(params)}
          totalCount={params.totalCount}
        />
      </div>
    </MiniAppTableFrame>
  );
}
