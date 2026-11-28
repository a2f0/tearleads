import type {
  ContainerItemRow,
  ContainerItemSort,
  ContainerItemSortKey,
} from "@tearleads/client-sdk";
import { getStoredDocumentTypeLabel } from "@tearleads/client-sdk";
import type {
  MouseEvent,
  KeyboardEvent as ReactKeyboardEvent,
  ReactNode,
} from "react";
import {
  getMiniAppTableSortAria,
  MiniAppRowActionsButton,
  MiniAppTableCell,
  type MiniAppTableColumn,
  MiniAppTableSortButton,
  MiniAppTableText,
  miniAppRowActionsColumn,
} from "../../../../components/mini-app/MiniAppTable";
import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "../../../../document-types/projectors";
import type { AvatarUrlById } from "../../../../document-types/shared/avatar/useAvatarUrls";
import { formatMiniAppDateTime } from "../../../../utils/formatMiniAppDate";
import { capitalizeExplorerLabel, EXPLORER_LABELS } from "../../labels";
import { ExplorerSyncStateBadge } from "../../shared/ExplorerSyncStateBadge";
import { ExplorerCompactSortHeader } from "../ExplorerCompactSortHeader";
import { openExplorerItem } from "../item-views/explorerItemList";
import {
  getExplorerContainerItemName,
  renderExplorerItemRowVisual,
} from "../item-views/explorerItemVisual";
import type { ExplorerItemColumnId } from "./explorerItemColumnIds";
import "./ExplorerContainerDetail.css";

// Fits the longest date the list formats ("Sep 30, 2026, 12:59 PM", 22
// characters) on one line: the name column takes the table's slack, so a date
// column is drawn at exactly this width and has no spare room to borrow. Cells
// are set in the app's monospace face at `--font-size-sm`, which a touch layout
// enlarges, so the width follows it: 0.6em a character, plus the cell padding.
const EXPLORER_DATE_COLUMN_WIDTH =
  "calc(13.5 * var(--font-size-sm) + 2 * var(--space-sm))";

interface ColumnBuildContext {
  columnMenu?: ReactNode;
  onSort: (key: ContainerItemSortKey) => void;
  sort: ContainerItemSort;
}

function buildExplorerItemColumn(
  id: ExplorerItemColumnId,
  ctx: ColumnBuildContext,
): MiniAppTableColumn {
  const { columnMenu, onSort, sort } = ctx;
  const sortableHeader = (key: ContainerItemSortKey, label: string) => (
    <MiniAppTableSortButton
      activeDirection={sort.key === key ? sort.direction : null}
      label={label}
      onClick={() => onSort(key)}
    />
  );

  switch (id) {
    case "actions":
      return miniAppRowActionsColumn(
        EXPLORER_LABELS.itemActionsColumn,
        columnMenu,
      );
    case "name":
      return {
        ariaSort: getMiniAppTableSortAria(sort, "name"),
        id,
        header: sortableHeader("name", EXPLORER_LABELS.itemNameColumn),
        // No width: the name takes whatever the measured columns leave, which
        // is also what lets the reader resize them.
        minWidth: "10rem",
        resizeLabel: EXPLORER_LABELS.itemNameColumn,
      };
    case "type":
      return {
        ariaSort: getMiniAppTableSortAria(sort, "type"),
        id,
        header: sortableHeader("type", EXPLORER_LABELS.itemTypeColumn),
        resizeLabel: EXPLORER_LABELS.itemTypeColumn,
        width: "8rem",
      };
    case "created":
      return {
        ariaSort: getMiniAppTableSortAria(sort, "created"),
        id,
        header: sortableHeader("created", EXPLORER_LABELS.dateCreatedColumn),
        resizeLabel: EXPLORER_LABELS.dateCreatedColumn,
        width: EXPLORER_DATE_COLUMN_WIDTH,
      };
    case "modified":
      return {
        ariaSort: getMiniAppTableSortAria(sort, "modified"),
        id,
        header: sortableHeader("modified", EXPLORER_LABELS.dateModifiedColumn),
        resizeLabel: EXPLORER_LABELS.dateModifiedColumn,
        width: EXPLORER_DATE_COLUMN_WIDTH,
      };
    case "sync":
      return {
        id,
        header: EXPLORER_LABELS.itemSyncColumn,
        resizeLabel: EXPLORER_LABELS.itemSyncColumn,
        // Wide enough for the header word; the cell below it is a single glyph.
        width: "4.5rem",
      };
    case "summary":
      return {
        // The selector identifies both the active field and direction. The
        // summary cell itself represents multiple fields, so announcing a
        // direction on the <th> would duplicate an incomplete sort state.
        ariaSort: "none",
        id,
        header: <ExplorerCompactSortHeader onSort={onSort} sort={sort} />,
      };
  }
}

export function getExplorerItemTableColumns(params: {
  columnIds: ReadonlyArray<ExplorerItemColumnId>;
  columnMenu?: ReactNode;
  onSort: (key: ContainerItemSortKey) => void;
  sort: ContainerItemSort;
}): ReadonlyArray<MiniAppTableColumn> {
  const { columnIds, columnMenu, onSort, sort } = params;
  return columnIds.map((id) =>
    buildExplorerItemColumn(id, { columnMenu, onSort, sort }),
  );
}

function getExplorerContainerItemTypeLabel(row: ContainerItemRow): string {
  if (row.itemKind === "container") {
    return EXPLORER_LABELS.folderType;
  }

  return capitalizeExplorerLabel(
    getStoredDocumentTypeLabel(
      row.documentKind,
      APP_DOCUMENT_PROJECTOR_DEFINITIONS,
    ),
  );
}

export interface ExplorerItemKeyboardRowProps {
  "data-keyboard-item-index": number;
  "data-keyboard-item-key": string;
  onFocus: () => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
  tabIndex: number;
}

export interface ExplorerItemCellContext {
  // Object URLs for listed documents' avatars, keyed by local id. Covers the
  // loaded window's documents whose kind keeps a photo gallery;
  // DocumentAvatarImage draws the kind's fallback glyph when a row has none.
  avatarUrlByLocalId: AvatarUrlById;
  currentSigningFingerprint: string | null | undefined;
  currentSelfContactLocalId: string | null | undefined;
  currentUserId: string | null | undefined;
  keyboardRowProps?: ExplorerItemKeyboardRowProps | undefined;
  // Large rows draw the visual in the shared large-row square.
  largeRows: boolean;
  online: boolean;
  row: ContainerItemRow;
  selectDocumentProjection: (documentId: string, containerId: string) => void;
  onItemContextMenu: (
    event: MouseEvent<HTMLElement>,
    row: ContainerItemRow,
  ) => void;
  setSelectedId: (id: string | null) => void;
}

// Keep standard table-row semantics: a native button owns click and keyboard
// behavior, while the row handles clicks elsewhere. The compact summary lets
// its spanning visual sit outside this otherwise-identical name control.
function ExplorerItemNameButton(
  ctx: ExplorerItemCellContext,
  options: { showVisual: boolean } = { showVisual: true },
): ReactNode {
  const { keyboardRowProps, row } = ctx;
  const name = getExplorerContainerItemName(ctx);

  return (
    <button
      {...keyboardRowProps}
      className="explorer-item-row-button"
      data-document-local-id={
        row.itemKind === "document" ? row.localId : undefined
      }
      onClick={() => openExplorerItem(ctx)}
      type="button"
    >
      <span className="explorer-item-name">
        {options.showVisual ? renderExplorerItemRowVisual(ctx, "inline") : null}
        <MiniAppTableText title={name}>{name}</MiniAppTableText>
      </span>
    </button>
  );
}

function ExplorerItemNameCell(ctx: ExplorerItemCellContext): ReactNode {
  return (
    <MiniAppTableCell key="name">
      {ExplorerItemNameButton(ctx)}
    </MiniAppTableCell>
  );
}

function ExplorerItemSummaryCell(ctx: ExplorerItemCellContext): ReactNode {
  const type = getExplorerContainerItemTypeLabel(ctx.row);

  return (
    <MiniAppTableCell key="summary">
      <span className="explorer-item-summary">
        <span className="explorer-item-summary-visual">
          {renderExplorerItemRowVisual(ctx, "summary")}
        </span>
        <span className="explorer-item-summary-copy">
          {ExplorerItemNameButton(ctx, { showVisual: false })}
          <span className="explorer-item-summary-type" title={type}>
            <span className="explorer-item-summary-field-label">
              {EXPLORER_LABELS.itemTypeColumn}:{" "}
            </span>
            {type}
          </span>
        </span>
      </span>
    </MiniAppTableCell>
  );
}

function ExplorerItemActionsCell(ctx: ExplorerItemCellContext): ReactNode {
  const { row } = ctx;
  if (row.itemKind === "document" && row.containerId === null) {
    return (
      <MiniAppTableCell className="mini-app-row-actions-cell" key="actions" />
    );
  }

  const name = getExplorerContainerItemName(ctx);

  return (
    <MiniAppTableCell className="mini-app-row-actions-cell" key="actions">
      <MiniAppRowActionsButton
        aria-label={`${EXPLORER_LABELS.itemActionsButtonPrefix} ${name}`}
        onClick={(event) => {
          event.stopPropagation();
          ctx.onItemContextMenu(event, row);
        }}
        tabIndex={-1}
        title={`${EXPLORER_LABELS.itemActionsButtonPrefix} ${name}`}
      />
    </MiniAppTableCell>
  );
}

// Returns the cell for one column id. Driven by the same visible-column-id list
// as the header columns so the two never desync. The returned element carries a
// stable key so callers can map directly over the column ids.
export function renderExplorerItemCell(
  columnId: ExplorerItemColumnId,
  ctx: ExplorerItemCellContext,
): ReactNode {
  const { row } = ctx;
  switch (columnId) {
    case "actions":
      return ExplorerItemActionsCell(ctx);
    case "name":
      return ExplorerItemNameCell(ctx);
    case "summary":
      return ExplorerItemSummaryCell(ctx);
    case "type":
      return (
        <MiniAppTableCell key="type">
          {getExplorerContainerItemTypeLabel(row)}
        </MiniAppTableCell>
      );
    case "sync":
      return (
        <MiniAppTableCell key="sync">
          <ExplorerSyncStateBadge
            online={ctx.online}
            syncState={row.syncState}
          />
        </MiniAppTableCell>
      );
    case "created":
      return (
        <MiniAppTableCell key="created" title={row.createdAt ?? undefined}>
          {formatMiniAppDateTime(row.createdAt, {
            emptyFallback: EXPLORER_LABELS.unknownDate,
          })}
        </MiniAppTableCell>
      );
    case "modified":
      return (
        <MiniAppTableCell key="modified" title={row.updatedAt ?? undefined}>
          {formatMiniAppDateTime(row.updatedAt, {
            emptyFallback: EXPLORER_LABELS.unknownDate,
          })}
        </MiniAppTableCell>
      );
  }
}
