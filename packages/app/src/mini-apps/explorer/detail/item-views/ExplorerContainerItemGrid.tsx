import type { ContainerItemRow } from "@tearleads/client-sdk";
import { type KeyboardEvent as ReactKeyboardEvent, useEffect } from "react";
import {
  MiniAppItemGrid,
  MiniAppItemGridHeader,
  MiniAppItemTile,
} from "../../../../components/mini-app/item-view/MiniAppItemGrid";
import { useKeyboardGridNavigation } from "../../../../components/mini-app/keyboard/useKeyboardGridNavigation";
import { MiniAppTableFrame } from "../../../../components/mini-app/MiniAppTable";
import { getMiniAppVirtualFrameStyle } from "../../../../components/mini-app/virtual/MiniAppVirtual";
import { classNames } from "../../../../components/shared/classNames";
import { getExplorerItemTableLabel } from "../../labels";
import { ExplorerCompactSortHeader } from "../ExplorerCompactSortHeader";
import {
  type ExplorerItemListProps,
  getExplorerContainerItemRowKey,
  getExplorerItemListFrameHandlers,
  getExplorerItemListStatus,
  isExplorerContainerItemContextTarget,
  openExplorerItem,
} from "./explorerItemList";
import {
  getExplorerContainerItemName,
  renderExplorerItemVisual,
} from "./explorerItemVisual";

interface GridKeyboardItemProps {
  "data-keyboard-item-index": number;
  "data-keyboard-item-key": string;
  onFocus: () => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
  tabIndex: number;
}

function ExplorerContainerItemTile(
  params: ExplorerItemListProps & {
    keyboardProps: GridKeyboardItemProps;
    row: ContainerItemRow;
  },
) {
  const { keyboardProps, row } = params;

  return (
    <MiniAppItemTile
      {...keyboardProps}
      data-document-local-id={
        row.itemKind === "document" ? row.localId : undefined
      }
      label={getExplorerContainerItemName(params)}
      onClick={() => openExplorerItem(params)}
      onContextMenu={(event) => params.onItemContextMenu(event, row)}
      selected={isExplorerContainerItemContextTarget(row, params.contextTarget)}
      visual={renderExplorerItemVisual(params, "fill")}
    />
  );
}

/**
 * The grid view of a container's items: square tiles in lines, windowed the
 * way the table windows rows. The detail pane counts columns from the frame it
 * measured and fetches whole lines, so `rowOffset` and `rows` arrive in items
 * and `columns` turns them back into lines here.
 *
 * Sorting keeps the folded table's single sort menu, pinned above the tiles.
 */
export function ExplorerContainerItemGrid(
  params: ExplorerItemListProps & { columns: number },
) {
  const keyboard = useKeyboardGridNavigation({
    columns: params.columns,
    frame: params.frame,
    getItemKey: getExplorerContainerItemRowKey,
    items: params.rows,
    offset: params.rowOffset,
    primary: true,
    resetKey: params.resetKey ?? params.selectedNode.id,
    rowHeight: params.rowHeight,
    totalCount: params.totalCount,
  });

  useEffect(() => {
    if (!params.shouldAutoFocusList || params.isLoading) {
      return;
    }
    params.onAutoFocusListConsumed?.();
    const active =
      params.frame?.ownerDocument.activeElement ?? document.activeElement;
    if (
      active instanceof HTMLElement &&
      active !== document.body &&
      active.closest('[role="dialog"], [role="alertdialog"], [role="menu"]') !==
        null
    ) {
      return;
    }
    if (params.rows.length > 0) {
      keyboard.focusIndex(params.rowOffset);
    } else {
      params.frame?.focus({ preventScroll: true });
    }
  }, [
    keyboard,
    params.frame,
    params.isLoading,
    params.onAutoFocusListConsumed,
    params.rowOffset,
    params.rows.length,
    params.shouldAutoFocusList,
  ]);

  return (
    <MiniAppTableFrame
      {...getExplorerItemListFrameHandlers(params)}
      aria-busy={params.isImporting}
      className={classNames(
        "explorer-item-grid-frame",
        "mini-app-table-frame--bleed",
        "mini-app-table-frame--edges",
        "mini-app-table-frame--bleed-block-end",
        params.dragActive && "explorer-item-grid-frame--drop-active",
      )}
      data-item-view="grid"
      ref={params.frameRef}
      style={getMiniAppVirtualFrameStyle(params.rowHeight)}
      tabIndex={-1}
    >
      <MiniAppItemGridHeader>
        <ExplorerCompactSortHeader onSort={params.onSort} sort={params.sort} />
      </MiniAppItemGridHeader>
      <div {...keyboard.containerProps} ref={keyboard.setContainerNode}>
        <MiniAppItemGrid
          aria-label={getExplorerItemTableLabel(params.selectedNode.name)}
          columns={params.columns}
          getItemKey={getExplorerContainerItemRowKey}
          itemOffset={params.rowOffset}
          items={params.rows}
          renderItem={(row, localIndex) => (
            <ExplorerContainerItemTile
              {...params}
              keyboardProps={keyboard.getItemProps({
                index: params.rowOffset + localIndex,
                key: getExplorerContainerItemRowKey(row),
                onActivate: () => {
                  if (row.itemKind === "container") {
                    params.onKeyboardOpenContainer?.();
                  }
                  openExplorerItem({
                    row,
                    selectDocumentProjection: params.selectDocumentProjection,
                    setSelectedId: params.setSelectedId,
                  });
                },
              })}
              row={row}
            />
          )}
          status={getExplorerItemListStatus(params)}
          totalCount={params.totalCount}
        />
      </div>
    </MiniAppTableFrame>
  );
}
