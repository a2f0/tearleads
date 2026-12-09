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
  MiniAppVirtualTableSpacerRow,
} from "../../../../components/mini-app/virtual/MiniAppVirtual";
import { classNames } from "../../../../components/shared/classNames";
import {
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

function BlobInfoTableRow(params: {
  blob: BlobInfo;
  blobStore: BlobStore;
  compact: boolean;
  compactFieldColumnIds: ReadonlyArray<
    ReturnType<typeof getBlobInfoCompactFieldColumnIds>[number]
  >;
  keyboardProps?: KeyboardRovingItemProps | undefined;
  largeRows: boolean;
  online: boolean;
  onRowContextMenu?:
    | ((event: MouseEvent<HTMLElement>, blob: BlobInfo) => void)
    | undefined;
  onSelectBlob: (blob: BlobInfo) => void;
  organizationNamesById: ReadonlyMap<string, string>;
  renderSyncCell: RenderBlobSyncCell | undefined;
  selectable: boolean;
  selected: boolean;
  visibleColumnIds: ReadonlyArray<BlobInfoColumnId>;
}) {
  const { blob, keyboardProps, selectable } = params;
  return (
    <MiniAppTableRow
      className="explorer-blob-browser-table-row"
      interactive
      onActivate={selectable ? () => params.onSelectBlob(blob) : undefined}
      onContextMenu={
        params.onRowContextMenu
          ? (event) => params.onRowContextMenu?.(event, blob)
          : undefined
      }
      selected={params.selected}
    >
      {params.compact ? (
        <BlobSummaryCell
          blob={blob}
          blobStore={params.blobStore}
          columnIds={params.compactFieldColumnIds}
          keyboardProps={keyboardProps}
          largeRows={params.largeRows}
          online={params.online}
          onSelectBlob={params.onSelectBlob}
          organizationNamesById={params.organizationNamesById}
          renderSyncCell={params.renderSyncCell}
          selectable={selectable}
        />
      ) : (
        params.visibleColumnIds.map((columnId) =>
          renderBlobInfoCell({
            blob,
            blobStore: params.blobStore,
            columnId,
            keyboardProps: columnId === "blob" ? keyboardProps : undefined,
            largeRows: params.largeRows,
            online: params.online,
            onSelectBlob: params.onSelectBlob,
            organizationNamesById: params.organizationNamesById,
            renderSyncCell: params.renderSyncCell,
            selectable,
          }),
        )
      )}
    </MiniAppTableRow>
  );
}

function BlobInfoTableContent(params: {
  activeBlob: BlobInfo | null;
  blobStore: BlobStore;
  columnCount: number;
  compact: boolean;
  error: string | null;
  getKeyboardProps: (
    blob: BlobInfo,
    globalIndex: number,
  ) => KeyboardRovingItemProps;
  getRowKey: (blob: BlobInfo) => string;
  isRowSelectable?: ((blob: BlobInfo) => boolean) | undefined;
  isLoading: boolean;
  largeRows: boolean;
  online: boolean;
  onRowContextMenu?:
    | ((event: MouseEvent<HTMLElement>, blob: BlobInfo) => void)
    | undefined;
  onSelectBlob: (blob: BlobInfo) => void;
  organizationNamesById: ReadonlyMap<string, string>;
  renderSyncCell: RenderBlobSyncCell | undefined;
  rowHeight: number;
  rowOffset: number;
  rows: ReadonlyArray<BlobInfo>;
  totalCount: number;
  visibleColumnIds: ReadonlyArray<BlobInfoColumnId>;
}) {
  const topPadding = params.rowOffset * params.rowHeight;
  const bottomPadding =
    Math.max(0, params.totalCount - params.rowOffset - params.rows.length) *
    params.rowHeight;
  const compactFieldColumnIds = getBlobInfoCompactFieldColumnIds(
    params.visibleColumnIds,
  );

  return (
    <>
      {topPadding > 0 ? (
        <MiniAppVirtualTableSpacerRow
          colSpan={params.columnCount}
          height={topPadding}
        />
      ) : null}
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
      ) : params.isLoading ? (
        <MiniAppTableEmptyRow colSpan={params.columnCount}>
          {BLOB_LIST_LABELS.loading}
        </MiniAppTableEmptyRow>
      ) : params.error ? (
        <MiniAppTableEmptyRow colSpan={params.columnCount}>
          {params.error}
        </MiniAppTableEmptyRow>
      ) : (
        <MiniAppTableEmptyRow colSpan={params.columnCount}>
          {BLOB_LIST_LABELS.empty}
        </MiniAppTableEmptyRow>
      )}
      {bottomPadding > 0 ? (
        <MiniAppVirtualTableSpacerRow
          colSpan={params.columnCount}
          height={bottomPadding}
        />
      ) : null}
    </>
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

export function BlobInfoTable(params: {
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
}) {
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
          activeBlob={params.activeBlob}
          blobStore={params.blobStore}
          columnCount={columns.length}
          compact={params.compact}
          error={params.error}
          getKeyboardProps={(blob, globalIndex) =>
            keyboard.getItemProps({
              index: globalIndex,
              key: getRowKey(blob),
              onActivate: () => params.onSelectBlob(blob),
            })
          }
          getRowKey={getRowKey}
          isLoading={params.isLoading}
          isRowSelectable={params.isRowSelectable}
          largeRows={params.largeRows}
          online={params.online}
          onRowContextMenu={params.onRowContextMenu}
          onSelectBlob={params.onSelectBlob}
          organizationNamesById={organizationNamesById}
          renderSyncCell={params.renderSyncCell}
          rowHeight={params.rowHeight}
          rowOffset={params.rowOffset}
          rows={params.rows}
          totalCount={params.totalCount}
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
