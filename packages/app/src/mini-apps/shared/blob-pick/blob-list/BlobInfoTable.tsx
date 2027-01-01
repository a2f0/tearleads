import type {
  BlobInfo,
  BlobInfoSort,
  BlobInfoSortKey,
  BlobStore,
} from "@tearleads/client-sdk";
import { type MouseEvent, useMemo } from "react";
import {
  type KeyboardRovingItemProps,
  useKeyboardListNavigation,
} from "../../../../components/mini-app/keyboard/useKeyboardListNavigation";
import { MiniAppStatus } from "../../../../components/mini-app/MiniAppLayout";
import {
  addMiniAppTableHeaderAction,
  MiniAppColumnMenuButton,
  MiniAppTable,
  MiniAppTableEmptyRow,
  MiniAppTableFrame,
  MiniAppTableRow,
} from "../../../../components/mini-app/MiniAppTable";
import {
  getMiniAppVirtualFrameStyle,
  getMiniAppVirtualPadding,
  MiniAppVirtualTableRows,
} from "../../../../components/mini-app/virtual/MiniAppVirtual";
import { classNames } from "../../../../components/shared/classNames";
import {
  type BlobRowCellProps,
  BlobSummaryCell,
  type RenderBlobSyncCell,
  renderBlobInfoCell,
} from "./blobInfoCells";
import {
  useBlobInfoColumnVisibility,
  useBlobInfoColumnWidths,
} from "./blobListColumnPreferences";
import {
  type BlobInfoColumnId,
  getBlobInfoColumnMenuOptions,
  getBlobInfoCompactFieldColumnIds,
  getBlobInfoTableLayout,
  getVisibleBlobInfoColumnIds,
} from "./blobListColumns";
import { BLOB_LIST_LABELS } from "./blobListLabels";
import { createBlobRowKeyResolver } from "./blobListState";
import { EMPTY_ORGANIZATION_NAMES } from "./useBlobOrganizationNames";
import "./BlobList.css";

interface BlobInfoTableProps {
  activeBlob: BlobInfo | null;
  bleed?: boolean | undefined;
  blobStore: BlobStore;
  compact: boolean;
  error: string | null;
  frame?: HTMLDivElement | null | undefined;
  frameRef: (frame: HTMLDivElement | null) => void;
  isRowSelectable?: ((blob: BlobInfo) => boolean) | undefined;
  isLoading: boolean;
  largeRows: boolean;
  onExitTop?: (() => boolean) | undefined;
  online: boolean;
  onRowContextMenu?:
    | ((event: MouseEvent<HTMLElement>, blob: BlobInfo) => void)
    | undefined;
  onSelectBlob: (blob: BlobInfo) => void;
  onSort: (key: BlobInfoSortKey) => void;
  organizationNamesById?: ReadonlyMap<string, string> | undefined;
  renderSyncCell?: RenderBlobSyncCell | undefined;
  resetKey?: string | undefined;
  rowHeight: number;
  rowOffset: number;
  rows: ReadonlyArray<BlobInfo>;
  sort: BlobInfoSort;
  totalCount: number;
}

function BlobInfoTableRow({
  compact,
  compactFieldColumnIds,
  onRowContextMenu,
  selected,
  visibleColumnIds,
  ...cellProps
}: BlobRowCellProps &
  Pick<BlobInfoTableProps, "compact" | "onRowContextMenu"> & {
    compactFieldColumnIds: ReturnType<typeof getBlobInfoCompactFieldColumnIds>;
    selected: boolean;
    visibleColumnIds: ReadonlyArray<BlobInfoColumnId>;
  }) {
  const { blob, onSelectBlob, selectable } = cellProps;
  return (
    <MiniAppTableRow
      className="explorer-blob-browser-table-row"
      interactive
      onActivate={selectable ? () => onSelectBlob(blob) : undefined}
      onContextMenu={
        onRowContextMenu ? (event) => onRowContextMenu(event, blob) : undefined
      }
      selected={selected}
    >
      {compact ? (
        <BlobSummaryCell {...cellProps} columnIds={compactFieldColumnIds} />
      ) : (
        visibleColumnIds.map((columnId) =>
          renderBlobInfoCell(columnId, cellProps),
        )
      )}
    </MiniAppTableRow>
  );
}

function BlobInfoTableContent(
  params: BlobInfoTableProps & {
    columnCount: number;
    getKeyboardProps: (
      blob: BlobInfo,
      globalIndex: number,
    ) => KeyboardRovingItemProps;
    getRowKey: (blob: BlobInfo) => string;
    organizationNamesById: ReadonlyMap<string, string>;
    visibleColumnIds: ReadonlyArray<BlobInfoColumnId>;
  },
) {
  const compactFieldColumnIds = getBlobInfoCompactFieldColumnIds(
    params.visibleColumnIds,
  );

  return (
    <MiniAppVirtualTableRows
      {...getMiniAppVirtualPadding(params)}
      colSpan={params.columnCount}
    >
      {params.rows.length > 0 ? (
        params.rows.map((blob, localIndex) => {
          const selectable = params.isRowSelectable
            ? params.isRowSelectable(blob)
            : true;
          return (
            <BlobInfoTableRow
              blob={blob}
              blobStore={params.blobStore}
              compact={params.compact}
              compactFieldColumnIds={compactFieldColumnIds}
              key={params.getRowKey(blob)}
              keyboardProps={
                selectable
                  ? params.getKeyboardProps(blob, params.rowOffset + localIndex)
                  : undefined
              }
              largeRows={params.largeRows}
              online={params.online}
              onRowContextMenu={params.onRowContextMenu}
              onSelectBlob={params.onSelectBlob}
              organizationNamesById={params.organizationNamesById}
              renderSyncCell={params.renderSyncCell}
              selectable={selectable}
              selected={params.activeBlob?.key === blob.key}
              visibleColumnIds={params.visibleColumnIds}
            />
          );
        })
      ) : (
        <MiniAppTableEmptyRow colSpan={params.columnCount}>
          {params.isLoading
            ? BLOB_LIST_LABELS.loading
            : params.error || BLOB_LIST_LABELS.empty}
        </MiniAppTableEmptyRow>
      )}
    </MiniAppVirtualTableRows>
  );
}

function useBlobInfoTableColumns(params: {
  compact: boolean;
  includeSync: boolean;
  onSort: (key: BlobInfoSortKey) => void;
  sort: BlobInfoSort;
}) {
  const { compact, includeSync, onSort, sort } = params;
  const columnVisibility = useBlobInfoColumnVisibility();
  const visibleColumnIds = useMemo(
    () =>
      getVisibleBlobInfoColumnIds(columnVisibility.hiddenColumns, includeSync),
    [columnVisibility.hiddenColumns, includeSync],
  );
  const columns = useMemo(
    () =>
      addMiniAppTableHeaderAction(
        getBlobInfoTableLayout({
          compact,
          hiddenColumns: columnVisibility.hiddenColumns,
          includeSync,
          onSort,
          sort,
        }),
        <MiniAppColumnMenuButton
          ariaLabel={BLOB_LIST_LABELS.columnsMenuButton}
          hiddenColumns={columnVisibility.hiddenColumns}
          options={getBlobInfoColumnMenuOptions(includeSync)}
          stateLabels={{
            off: BLOB_LIST_LABELS.columnsMenuStateOff,
            on: BLOB_LIST_LABELS.columnsMenuStateOn,
          }}
          toggleColumn={columnVisibility.toggleColumn}
        />,
      ),
    [
      columnVisibility.hiddenColumns,
      columnVisibility.toggleColumn,
      compact,
      includeSync,
      onSort,
      sort,
    ],
  );
  return { columns, visibleColumnIds };
}

export function BlobInfoTable(params: BlobInfoTableProps) {
  const organizationNamesById =
    params.organizationNamesById ?? EMPTY_ORGANIZATION_NAMES;
  const { columns, visibleColumnIds } = useBlobInfoTableColumns({
    compact: params.compact,
    includeSync: params.renderSyncCell !== undefined,
    onSort: params.onSort,
    sort: params.sort,
  });
  const columnWidths = useBlobInfoColumnWidths();
  const getRowKey = useMemo(
    () => createBlobRowKeyResolver(params.rows),
    [params.rows],
  );
  const keyboard = useKeyboardListNavigation({
    canFocusItem: params.isRowSelectable,
    frame: params.frame,
    getItemKey: getRowKey,
    items: params.rows,
    offset: params.rowOffset,
    onExitTop: params.onExitTop,
    primary: true,
    resetKey: params.resetKey,
    rowHeight: params.rowHeight,
    totalCount: params.totalCount,
  });

  return (
    <MiniAppTableFrame
      className={classNames(
        "explorer-blob-browser-table-wrap",
        "mini-app-table-frame--virtual",
        "mini-app-table-frame--compact",
        params.bleed && "mini-app-table-frame--bleed",
        // Folded rows take the taller two-line pitch; the shared modifier
        // restores it over the routed 44px floor.
        params.compact && "mini-app-table-frame--two-line",
      )}
      ref={params.frameRef}
      style={getMiniAppVirtualFrameStyle(params.rowHeight)}
    >
      <MiniAppTable
        {...keyboard.containerProps}
        aria-label={BLOB_LIST_LABELS.title}
        columns={columns}
        // A folded list has one summary column and nothing to resize. Unfolded,
        // the table reserves the width its visible columns need.
        columnWidths={params.compact ? undefined : columnWidths}
        ref={keyboard.setContainerNode}
      >
        <BlobInfoTableContent
          {...params}
          columnCount={columns.length}
          getKeyboardProps={(blob, globalIndex) =>
            keyboard.getItemProps({
              index: globalIndex,
              key: getRowKey(blob),
              onActivate: () => params.onSelectBlob(blob),
            })
          }
          getRowKey={getRowKey}
          organizationNamesById={organizationNamesById}
          visibleColumnIds={visibleColumnIds}
        />
      </MiniAppTable>
      {params.totalCount > params.rows.length ? (
        <MiniAppStatus as="span">
          {params.rows.length}/{params.totalCount}
        </MiniAppStatus>
      ) : null}
    </MiniAppTableFrame>
  );
}
