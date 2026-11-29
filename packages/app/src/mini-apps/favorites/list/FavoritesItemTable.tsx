import type {
  ContainerItemRow,
  ContainerItemSort,
  ContainerItemSortKey,
} from "@tearleads/client-sdk";
import { type MouseEvent, type Ref, useMemo } from "react";
import type { MiniAppItemView } from "../../../components/mini-app/item-view/miniAppItemView";
import { useKeyboardListNavigation } from "../../../components/mini-app/keyboard/useKeyboardListNavigation";
import {
  MiniAppColumnMenuButton,
  MiniAppTable,
  type MiniAppTableColumn,
  MiniAppTableEmptyRow,
  MiniAppTableFrame,
  MiniAppTableRow,
  useMiniAppColumnWidths,
} from "../../../components/mini-app/MiniAppTable";
import {
  getMiniAppVirtualFrameStyle,
  MiniAppVirtualTableSpacerRow,
} from "../../../components/mini-app/virtual/MiniAppVirtual";
import { classNames } from "../../../components/shared/classNames";
import type { AvatarUrlById } from "../../../document-types/shared/avatar/useAvatarUrls";
import {
  getVisibleSharedItemColumnIds,
  type SharedItemColumnId,
} from "../../shared/explorer-items/itemColumnIds";
import {
  getSharedItemTableColumns,
  renderSharedItemCell,
  SHARED_ITEM_COLUMN_MENU_OPTIONS,
  type SharedItemKeyboardRowProps,
} from "../../shared/explorer-items/sharedItemTableColumns";
import { FAVORITES_LABELS } from "../labels";
import { getFavoriteItemRowKey } from "../model/favoritesItemModel";
import { FAVORITES_COLUMN_WIDTHS_STORAGE_KEY } from "./favoritesColumnPreferences";
import "../../../components/mini-app/item-view/MiniAppItemView.css";

export interface FavoritesItemTableProps {
  readonly avatarUrlByLocalId: AvatarUrlById;
  readonly compact: boolean;
  readonly contextRowKey: string | null;
  readonly currentSelfContactLocalId: string | null | undefined;
  readonly currentSigningFingerprint: string | null | undefined;
  readonly currentUserId: string | null | undefined;
  readonly error: string | null;
  readonly frame: HTMLDivElement | null;
  readonly frameRef: Ref<HTMLDivElement>;
  readonly hiddenColumns: ReadonlySet<SharedItemColumnId>;
  readonly isLoading: boolean;
  readonly onItemContextMenu: (
    event: MouseEvent<HTMLElement>,
    row: ContainerItemRow,
  ) => void;
  readonly onOpenItem: (row: ContainerItemRow) => void;
  readonly onSort: (key: ContainerItemSortKey) => void;
  readonly online: boolean;
  readonly resetKey: string;
  readonly rowHeight: number;
  readonly rowOffset: number;
  readonly rows: ReadonlyArray<ContainerItemRow>;
  readonly sort: ContainerItemSort;
  readonly toggleColumn: (id: SharedItemColumnId) => void;
  readonly totalCount: number;
  readonly view: Exclude<MiniAppItemView, "grid">;
}

function getFavoritesListStatus(params: {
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

function useFavoritesItemTableColumns(
  params: Pick<
    FavoritesItemTableProps,
    "compact" | "hiddenColumns" | "onSort" | "sort" | "toggleColumn"
  >,
): {
  readonly columnIds: ReadonlyArray<SharedItemColumnId>;
  readonly columns: ReadonlyArray<MiniAppTableColumn>;
} {
  const { compact, hiddenColumns, onSort, sort, toggleColumn } = params;
  const columnIds = useMemo(
    () => getVisibleSharedItemColumnIds({ compact, hiddenColumns }),
    [compact, hiddenColumns],
  );
  const columns = useMemo(() => {
    const columnMenu = compact ? null : (
      <MiniAppColumnMenuButton
        ariaLabel={FAVORITES_LABELS.columnsMenuButton}
        hiddenColumns={hiddenColumns}
        options={SHARED_ITEM_COLUMN_MENU_OPTIONS}
        stateLabels={{
          off: FAVORITES_LABELS.columnsMenuStateOff,
          on: FAVORITES_LABELS.columnsMenuStateOn,
        }}
        toggleColumn={toggleColumn}
      />
    );

    return [
      ...getSharedItemTableColumns({
        columnIds: columnIds.filter((id) => id !== "actions"),
        onSort,
        sort,
      }),
      ...getSharedItemTableColumns({
        columnIds: ["actions"],
        columnMenu,
        onSort,
        sort,
      }),
    ];
  }, [columnIds, compact, hiddenColumns, onSort, sort, toggleColumn]);

  return { columnIds, columns };
}

function FavoritesItemTableBody(
  params: FavoritesItemTableProps & {
    readonly columnIds: ReadonlyArray<SharedItemColumnId>;
    readonly columnCount: number;
    readonly getKeyboardRowProps: (
      row: ContainerItemRow,
      globalIndex: number,
    ) => SharedItemKeyboardRowProps;
  },
) {
  const status = getFavoritesListStatus(params);
  const topPadding = params.rowOffset * params.rowHeight;
  const bottomPadding =
    Math.max(0, params.totalCount - params.rowOffset - params.rows.length) *
    params.rowHeight;

  return (
    <>
      {topPadding > 0 ? (
        <MiniAppVirtualTableSpacerRow
          colSpan={params.columnCount}
          height={topPadding}
        />
      ) : null}
      {params.rows.length > 0 ? (
        params.rows.map((row, localIndex) => {
          const key = getFavoriteItemRowKey(row);
          const cellContext = {
            avatarUrlByLocalId: params.avatarUrlByLocalId,
            currentSelfContactLocalId: params.currentSelfContactLocalId,
            currentSigningFingerprint: params.currentSigningFingerprint,
            currentUserId: params.currentUserId,
            keyboardRowProps: params.getKeyboardRowProps(
              row,
              params.rowOffset + localIndex,
            ),
            largeRows: params.view === "large-rows",
            onItemContextMenu: params.onItemContextMenu,
            onOpenItem: params.onOpenItem,
            online: params.online,
            row,
          };

          return (
            <MiniAppTableRow
              className="explorer-item-table-row"
              interactive
              key={key}
              onActivate={() => params.onOpenItem(row)}
              onContextMenu={(event) => params.onItemContextMenu(event, row)}
              selected={params.contextRowKey === key}
            >
              {params.columnIds.map((columnId) =>
                renderSharedItemCell(columnId, cellContext),
              )}
            </MiniAppTableRow>
          );
        })
      ) : status ? (
        <MiniAppTableEmptyRow colSpan={params.columnCount}>
          {status}
        </MiniAppTableEmptyRow>
      ) : null}
      {bottomPadding > 0 ? (
        <MiniAppVirtualTableSpacerRow
          colSpan={params.columnCount}
          height={bottomPadding}
        />
      ) : null}
    </>
  );
}

export function FavoritesItemTable(params: FavoritesItemTableProps) {
  const { compact, frame, rowHeight } = params;
  const { columnIds, columns } = useFavoritesItemTableColumns(params);
  const columnWidths = useMiniAppColumnWidths(
    FAVORITES_COLUMN_WIDTHS_STORAGE_KEY,
  );
  const keyboard = useKeyboardListNavigation({
    frame,
    getItemKey: getFavoriteItemRowKey,
    items: params.rows,
    offset: params.rowOffset,
    primary: true,
    resetKey: params.resetKey,
    rowHeight,
    totalCount: params.totalCount,
  });

  const getKeyboardRowProps = (row: ContainerItemRow, globalIndex: number) =>
    keyboard.getItemProps({
      index: globalIndex,
      key: getFavoriteItemRowKey(row),
      onActivate: () => params.onOpenItem(row),
    });

  return (
    <MiniAppTableFrame
      className={classNames(
        "explorer-item-table-wrap",
        "favorites-item-table-wrap",
        "mini-app-table-frame--virtual",
        "mini-app-table-frame--compact",
        "mini-app-table-frame--bleed",
        "mini-app-table-frame--edges",
        "mini-app-table-frame--bleed-block-end",
        compact && "mini-app-table-frame--two-line",
      )}
      data-item-view={params.view}
      ref={params.frameRef}
      style={getMiniAppVirtualFrameStyle(rowHeight)}
      tabIndex={-1}
    >
      <MiniAppTable
        {...keyboard.containerProps}
        aria-label={FAVORITES_LABELS.tableLabel}
        columns={columns}
        columnWidths={compact ? undefined : columnWidths}
        ref={keyboard.setContainerNode}
      >
        <FavoritesItemTableBody
          {...params}
          columnCount={columns.length}
          columnIds={columnIds}
          getKeyboardRowProps={getKeyboardRowProps}
        />
      </MiniAppTable>
    </MiniAppTableFrame>
  );
}
