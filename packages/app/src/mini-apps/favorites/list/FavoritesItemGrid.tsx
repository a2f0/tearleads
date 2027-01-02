import {
  MiniAppItemGrid,
  MiniAppItemGridHeader,
  MiniAppItemTile,
} from "../../../components/mini-app/item-view/MiniAppItemGrid";
import { useKeyboardGridNavigation } from "../../../components/mini-app/keyboard/useKeyboardGridNavigation";
import { MiniAppTableFrame } from "../../../components/mini-app/MiniAppTable";
import { getMiniAppVirtualFrameStyle } from "../../../components/mini-app/virtual/MiniAppVirtual";
import { classNames } from "../../../components/shared/classNames";
import { ItemCompactSortHeader } from "../../shared/explorer-items/ItemCompactSortHeader";
import {
  getSharedItemDisplayName,
  renderSharedItemVisual,
} from "../../shared/explorer-items/itemVisual";
import { FAVORITES_LABELS } from "../labels";
import { getFavoriteItemRowKey } from "../model/favoritesItemModel";
import { getFavoritesListStatus } from "./FavoritesListStatus";
import type { FavoritesListProps } from "./favoritesListProps";

interface FavoritesItemGridProps extends FavoritesListProps {
  readonly columns: number;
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
          status={getFavoritesListStatus(params)}
          totalCount={params.totalCount}
        />
      </div>
    </MiniAppTableFrame>
  );
}
