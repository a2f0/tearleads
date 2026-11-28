import type { ContainerItemRow } from "@tearleads/client-sdk";
import { useEffect, useMemo } from "react";
import type { MiniAppItemView } from "../../../../components/mini-app/item-view/miniAppItemView";
import { useKeyboardListNavigation } from "../../../../components/mini-app/keyboard/useKeyboardListNavigation";
import {
  MiniAppColumnMenuButton,
  type MiniAppColumnMenuOption,
  MiniAppTable,
  type MiniAppTableColumn,
  MiniAppTableEmptyRow,
  MiniAppTableFrame,
  MiniAppTableRow,
  useMiniAppColumnWidths,
} from "../../../../components/mini-app/MiniAppTable";
import {
  getMiniAppVirtualFrameStyle,
  MiniAppVirtualTableSpacerRow,
} from "../../../../components/mini-app/virtual/MiniAppVirtual";
import { classNames } from "../../../../components/shared/classNames";
import type { ExplorerContextMenuTarget } from "../../context-menu/ExplorerContextMenu";
import { EXPLORER_LABELS, getExplorerItemTableLabel } from "../../labels";
import {
  type ExplorerItemListProps,
  getExplorerContainerItemRowKey,
  getExplorerItemListFrameHandlers,
  getExplorerItemListStatus,
  isExplorerContainerItemContextTarget,
  openExplorerItem,
} from "../item-views/explorerItemList";
import { EXPLORER_COLUMN_WIDTHS_STORAGE_KEY } from "./explorerColumnPreferences";
import {
  type ExplorerItemColumnId,
  getVisibleExplorerItemColumnIds,
  TOGGLEABLE_COLUMN_IDS,
} from "./explorerItemColumnIds";
import {
  type ExplorerItemCellContext,
  type ExplorerItemKeyboardRowProps,
  getExplorerItemTableColumns,
  renderExplorerItemCell,
} from "./explorerItemTableColumns";
import "../../../../components/mini-app/item-view/MiniAppItemView.css";

function getExplorerItemColumnLabel(id: ExplorerItemColumnId): string {
  switch (id) {
    case "actions":
      return EXPLORER_LABELS.itemActionsColumn;
    case "name":
    case "summary":
      return EXPLORER_LABELS.itemNameColumn;
    case "type":
      return EXPLORER_LABELS.itemTypeColumn;
    case "created":
      return EXPLORER_LABELS.dateCreatedColumn;
    case "modified":
      return EXPLORER_LABELS.dateModifiedColumn;
    case "sync":
      return EXPLORER_LABELS.itemSyncColumn;
  }
}

const EXPLORER_COLUMN_MENU_OPTIONS: ReadonlyArray<
  MiniAppColumnMenuOption<ExplorerItemColumnId>
> = TOGGLEABLE_COLUMN_IDS.map((id) => ({
  id,
  label: getExplorerItemColumnLabel(id),
}));

// The row's params are its cell context plus the table-level column list and
// selection flag, so cells receive the params object directly.
function ExplorerContainerItemTableRow(
  params: ExplorerItemCellContext & {
    columnIds: ReadonlyArray<ExplorerItemColumnId>;
    selected: boolean;
  },
) {
  return (
    <MiniAppTableRow
      className="explorer-item-table-row"
      interactive
      onActivate={() => openExplorerItem(params)}
      onContextMenu={(event) => params.onItemContextMenu(event, params.row)}
      selected={params.selected}
    >
      {params.columnIds.map((columnId) =>
        renderExplorerItemCell(columnId, params),
      )}
    </MiniAppTableRow>
  );
}

function ExplorerContainerItemTableBody(
  params: Omit<ExplorerItemCellContext, "row" | "keyboardRowProps"> & {
    columnIds: ReadonlyArray<ExplorerItemColumnId>;
    columns: ReadonlyArray<MiniAppTableColumn>;
    contextTarget: ExplorerContextMenuTarget | null;
    emptyLabel: string;
    error: string | null;
    getKeyboardRowProps: (
      row: ContainerItemRow,
      globalIndex: number,
    ) => ExplorerItemKeyboardRowProps;
    isLoading: boolean;
    rows: ReadonlyArray<ContainerItemRow>;
    rowHeight: number;
    rowOffset: number;
    totalCount: number;
  },
) {
  const {
    columns,
    contextTarget,
    emptyLabel,
    error,
    getKeyboardRowProps,
    isLoading,
    rows,
    rowHeight,
    rowOffset,
    totalCount,
    ...rowContext
  } = params;
  const status = getExplorerItemListStatus(params);
  const topPadding = rowOffset * rowHeight;
  const bottomPadding =
    Math.max(0, totalCount - rowOffset - rows.length) * rowHeight;

  return (
    <>
      {topPadding > 0 ? (
        <MiniAppVirtualTableSpacerRow
          colSpan={columns.length}
          height={topPadding}
        />
      ) : null}
      {rows.length > 0 ? (
        rows.map((row, localIndex) => (
          <ExplorerContainerItemTableRow
            key={getExplorerContainerItemRowKey(row)}
            {...rowContext}
            keyboardRowProps={getKeyboardRowProps(row, rowOffset + localIndex)}
            row={row}
            selected={isExplorerContainerItemContextTarget(row, contextTarget)}
          />
        ))
      ) : status ? (
        <MiniAppTableEmptyRow colSpan={columns.length}>
          {status}
        </MiniAppTableEmptyRow>
      ) : null}
      {bottomPadding > 0 ? (
        <MiniAppVirtualTableSpacerRow
          colSpan={columns.length}
          height={bottomPadding}
        />
      ) : null}
    </>
  );
}

interface ItemTableProps extends ExplorerItemListProps {
  // Both resolved by ExplorerContainerDetail, which owns the scroll frame and
  // therefore the only measurement of it. Deriving either here would risk a
  // second answer that disagrees with the one the window query already used.
  compact: boolean;
  hiddenColumns: ReadonlySet<ExplorerItemColumnId>;
  toggleColumn: (id: ExplorerItemColumnId) => void;
  // The table draws the two row views; the grid is its own component.
  view: Exclude<MiniAppItemView, "grid">;
}

function useExplorerContainerItemTableColumns({
  compact,
  hiddenColumns,
  onSort,
  sort,
  toggleColumn,
}: Pick<
  ItemTableProps,
  "compact" | "hiddenColumns" | "onSort" | "sort" | "toggleColumn"
>) {
  // `compact` folds the data columns into one two-line summary column. The
  // trailing kebab is not layout-dependent: every tier carries it.
  const columnIds = useMemo(
    () => getVisibleExplorerItemColumnIds({ compact, hiddenColumns }),
    [compact, hiddenColumns],
  );
  const columns = useMemo(() => {
    const columnMenu = compact ? null : (
      <MiniAppColumnMenuButton
        ariaLabel={EXPLORER_LABELS.columnsMenuButton}
        hiddenColumns={hiddenColumns}
        options={EXPLORER_COLUMN_MENU_OPTIONS}
        stateLabels={{
          off: EXPLORER_LABELS.columnsMenuStateOff,
          on: EXPLORER_LABELS.columnsMenuStateOn,
        }}
        toggleColumn={toggleColumn}
      />
    );

    // The kebab column is the table's trailing edge, so the column-menu button
    // rides in its header to stay flush right — on the last data column it
    // would sit one narrow column in from the edge.
    return [
      ...getExplorerItemTableColumns({
        columnIds: columnIds.filter((id) => id !== "actions"),
        onSort,
        sort,
      }),
      ...getExplorerItemTableColumns({
        columnIds: ["actions"],
        columnMenu,
        onSort,
        sort,
      }),
    ];
  }, [compact, columnIds, hiddenColumns, onSort, sort, toggleColumn]);

  return { columnIds, columns };
}

function getExplorerItemTableFrameClassName(params: {
  compact: boolean;
  dragActive: boolean;
}): string | undefined {
  return classNames(
    "explorer-item-table-wrap",
    "mini-app-table-frame--virtual",
    "mini-app-table-frame--compact",
    "mini-app-table-frame--bleed",
    "mini-app-table-frame--edges",
    // The item list fills its route, so it also bleeds its bottom edge to sit
    // flush against the mobile task bar.
    "mini-app-table-frame--bleed-block-end",
    // Phone rows fold onto two lines and take the taller pitch; the shared
    // modifier restores it over the routed 44px floor.
    params.compact && "mini-app-table-frame--two-line",
    params.dragActive && "explorer-item-table-wrap--drop-active",
  );
}

function useExplorerItemTableAutoFocus(params: {
  focusIndex: (index: number) => void;
  frame: HTMLElement | null | undefined;
  isLoading: boolean;
  onAutoFocusListConsumed?: (() => void) | undefined;
  rowCount: number;
  rowOffset: number;
  shouldAutoFocusList?: boolean | undefined;
}) {
  const {
    focusIndex,
    frame,
    isLoading,
    onAutoFocusListConsumed,
    rowCount,
    rowOffset,
    shouldAutoFocusList,
  } = params;
  useEffect(() => {
    if (!shouldAutoFocusList || isLoading) {
      return;
    }
    onAutoFocusListConsumed?.();
    const active = frame?.ownerDocument.activeElement ?? document.activeElement;
    if (
      active instanceof HTMLElement &&
      active !== document.body &&
      active.closest('[role="dialog"], [role="alertdialog"], [role="menu"]') !==
        null
    ) {
      return;
    }
    if (rowCount > 0) {
      focusIndex(rowOffset);
    } else {
      frame?.focus({ preventScroll: true });
    }
  }, [
    focusIndex,
    frame,
    isLoading,
    onAutoFocusListConsumed,
    rowCount,
    rowOffset,
    shouldAutoFocusList,
  ]);
}

function activateExplorerTableRow(
  params: Pick<
    ItemTableProps,
    "onKeyboardOpenContainer" | "selectDocumentProjection" | "setSelectedId"
  >,
  row: ContainerItemRow,
) {
  if (row.itemKind === "container") params.onKeyboardOpenContainer?.();
  openExplorerItem({
    row,
    selectDocumentProjection: params.selectDocumentProjection,
    setSelectedId: params.setSelectedId,
  });
}

export function ExplorerContainerItemTable(params: ItemTableProps) {
  const { compact, frame, rowHeight, selectedNode } = params;
  const { columnIds, columns } = useExplorerContainerItemTableColumns(params);
  const columnWidths = useMiniAppColumnWidths(
    EXPLORER_COLUMN_WIDTHS_STORAGE_KEY,
  );
  const keyboard = useKeyboardListNavigation({
    frame,
    getItemKey: getExplorerContainerItemRowKey,
    items: params.rows,
    offset: params.rowOffset,
    primary: true,
    resetKey: params.resetKey ?? selectedNode.id,
    rowHeight,
    totalCount: params.totalCount,
  });

  useExplorerItemTableAutoFocus({
    focusIndex: keyboard.focusIndex,
    frame,
    isLoading: params.isLoading,
    onAutoFocusListConsumed: params.onAutoFocusListConsumed,
    rowCount: params.rows.length,
    rowOffset: params.rowOffset,
    shouldAutoFocusList: params.shouldAutoFocusList,
  });

  const getKeyboardRowProps = (row: ContainerItemRow, globalIndex: number) =>
    keyboard.getItemProps({
      index: globalIndex,
      key: getExplorerContainerItemRowKey(row),
      onActivate: () => activateExplorerTableRow(params, row),
    });

  return (
    <MiniAppTableFrame
      {...getExplorerItemListFrameHandlers(params)}
      aria-busy={params.isImporting}
      className={getExplorerItemTableFrameClassName({
        compact,
        dragActive: params.dragActive,
      })}
      data-item-view={params.view}
      ref={params.frameRef}
      style={getMiniAppVirtualFrameStyle(rowHeight)}
      tabIndex={-1}
    >
      <MiniAppTable
        {...keyboard.containerProps}
        aria-label={getExplorerItemTableLabel(selectedNode.name)}
        columns={columns}
        columnWidths={compact ? undefined : columnWidths}
        ref={keyboard.setContainerNode}
      >
        <ExplorerContainerItemTableBody
          columnIds={columnIds}
          columns={columns}
          avatarUrlByLocalId={params.avatarUrlByLocalId}
          contextTarget={params.contextTarget}
          currentSigningFingerprint={params.currentSigningFingerprint}
          currentSelfContactLocalId={params.currentSelfContactLocalId}
          currentUserId={params.currentUserId}
          error={params.error}
          emptyLabel={params.emptyLabel}
          getKeyboardRowProps={getKeyboardRowProps}
          isLoading={params.isLoading}
          largeRows={params.view === "large-rows"}
          online={params.online}
          onItemContextMenu={params.onItemContextMenu}
          rows={params.rows}
          rowHeight={rowHeight}
          rowOffset={params.rowOffset}
          selectDocumentProjection={params.selectDocumentProjection}
          setSelectedId={params.setSelectedId}
          totalCount={params.totalCount}
        />
      </MiniAppTable>
    </MiniAppTableFrame>
  );
}
