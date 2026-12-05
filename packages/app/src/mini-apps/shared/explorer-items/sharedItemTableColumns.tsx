import type {
  ContainerItemRow,
  ContainerItemSort,
  ContainerItemSortKey,
} from "@tearleads/client-sdk";
import type {
  MouseEvent,
  KeyboardEvent as ReactKeyboardEvent,
  ReactNode,
} from "react";
import {
  getMiniAppTableSortAria,
  MINI_APP_TABLE_DATE_COLUMN_WIDTH,
  type MiniAppColumnMenuOption,
  MiniAppRowActionsButton,
  MiniAppTableCell,
  type MiniAppTableColumn,
  MiniAppTableSortButton,
  MiniAppTableText,
  miniAppRowActionsColumn,
} from "../../../components/mini-app/MiniAppTable";
import type { AvatarUrlById } from "../../../document-types/shared/avatar/useAvatarUrls";
import { formatMiniAppDateTime } from "../../../utils/formatMiniAppDate";
import { ItemCompactSortHeader } from "./ItemCompactSortHeader";
import {
  type SharedItemColumnId,
  TOGGLEABLE_SHARED_ITEM_COLUMN_IDS,
} from "./itemColumnIds";
import {
  getSharedContainerItemTypeLabel,
  SHARED_ITEM_LABELS,
} from "./itemLabels";
import {
  getSharedItemDisplayName,
  renderSharedItemRowVisual,
} from "./itemVisual";
import {
  isAttentionSyncStatus,
  ObjectSyncStateBadge,
} from "./ObjectSyncStateBadge";
import "../../../components/mini-app/item-view/MiniAppItemView.css";
import "./ExplorerItemList.css";

function getSharedItemColumnLabel(id: SharedItemColumnId): string {
  switch (id) {
    case "actions":
      return SHARED_ITEM_LABELS.itemActionsColumn;
    case "name":
    case "summary":
      return SHARED_ITEM_LABELS.itemNameColumn;
    case "type":
      return SHARED_ITEM_LABELS.itemTypeColumn;
    case "created":
      return SHARED_ITEM_LABELS.dateCreatedColumn;
    case "modified":
      return SHARED_ITEM_LABELS.dateModifiedColumn;
    case "sync":
      return SHARED_ITEM_LABELS.itemSyncColumn;
  }
}

export const SHARED_ITEM_COLUMN_MENU_OPTIONS: ReadonlyArray<
  MiniAppColumnMenuOption<SharedItemColumnId>
> = TOGGLEABLE_SHARED_ITEM_COLUMN_IDS.map((id) => ({
  id,
  label: getSharedItemColumnLabel(id),
}));

interface ColumnBuildContext {
  columnMenu?: ReactNode;
  onSort: (key: ContainerItemSortKey) => void;
  sort: ContainerItemSort;
}

function buildSharedItemColumn(
  id: SharedItemColumnId,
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
        SHARED_ITEM_LABELS.itemActionsColumn,
        columnMenu,
      );
    case "name":
      return {
        ariaSort: getMiniAppTableSortAria(sort, "name"),
        id,
        header: sortableHeader("name", SHARED_ITEM_LABELS.itemNameColumn),
        minWidth: "10rem",
        resizeLabel: SHARED_ITEM_LABELS.itemNameColumn,
      };
    case "type":
      return {
        ariaSort: getMiniAppTableSortAria(sort, "type"),
        id,
        header: sortableHeader("type", SHARED_ITEM_LABELS.itemTypeColumn),
        resizeLabel: SHARED_ITEM_LABELS.itemTypeColumn,
        width: "8rem",
      };
    case "created":
      return {
        ariaSort: getMiniAppTableSortAria(sort, "created"),
        id,
        header: sortableHeader("created", SHARED_ITEM_LABELS.dateCreatedColumn),
        resizeLabel: SHARED_ITEM_LABELS.dateCreatedColumn,
        width: MINI_APP_TABLE_DATE_COLUMN_WIDTH,
      };
    case "modified":
      return {
        ariaSort: getMiniAppTableSortAria(sort, "modified"),
        id,
        header: sortableHeader(
          "modified",
          SHARED_ITEM_LABELS.dateModifiedColumn,
        ),
        resizeLabel: SHARED_ITEM_LABELS.dateModifiedColumn,
        width: MINI_APP_TABLE_DATE_COLUMN_WIDTH,
      };
    case "sync":
      return {
        id,
        header: SHARED_ITEM_LABELS.itemSyncColumn,
        resizeLabel: SHARED_ITEM_LABELS.itemSyncColumn,
        width: "4.5rem",
      };
    case "summary":
      return {
        ariaSort: "none",
        id,
        header: <ItemCompactSortHeader onSort={onSort} sort={sort} />,
      };
  }
}

export function getSharedItemTableColumns(params: {
  columnIds: ReadonlyArray<SharedItemColumnId>;
  columnMenu?: ReactNode;
  onSort: (key: ContainerItemSortKey) => void;
  sort: ContainerItemSort;
}): ReadonlyArray<MiniAppTableColumn> {
  const { columnIds, columnMenu, onSort, sort } = params;
  return columnIds.map((id) =>
    buildSharedItemColumn(id, { columnMenu, onSort, sort }),
  );
}

export interface SharedItemKeyboardRowProps {
  "data-keyboard-item-index": number;
  "data-keyboard-item-key": string;
  onFocus: () => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
  tabIndex: number;
}

export interface SharedItemCellContext {
  avatarUrlByLocalId: AvatarUrlById;
  canShowRowActions?: ((row: ContainerItemRow) => boolean) | undefined;
  currentSelfContactLocalId: string | null | undefined;
  currentSigningFingerprint: string | null | undefined;
  currentUserId: string | null | undefined;
  keyboardRowProps?: SharedItemKeyboardRowProps | undefined;
  largeRows: boolean;
  onItemContextMenu: (
    event: MouseEvent<HTMLElement>,
    row: ContainerItemRow,
  ) => void;
  onOpenItem: (row: ContainerItemRow) => void;
  online: boolean;
  row: ContainerItemRow;
}

function SharedItemNameButton(
  ctx: SharedItemCellContext,
  options: { showVisual: boolean } = { showVisual: true },
): ReactNode {
  const { keyboardRowProps, row } = ctx;
  const name = getSharedItemDisplayName(ctx);

  return (
    <button
      {...keyboardRowProps}
      className="mini-app-item-row-button explorer-item-row-button"
      data-document-local-id={
        row.itemKind === "document" ? row.localId : undefined
      }
      onClick={() => ctx.onOpenItem(row)}
      type="button"
    >
      <span className="mini-app-item-row-name explorer-item-name">
        {options.showVisual ? renderSharedItemRowVisual(ctx, "inline") : null}
        <MiniAppTableText title={name}>{name}</MiniAppTableText>
      </span>
    </button>
  );
}

function SharedItemSummaryCell(ctx: SharedItemCellContext): ReactNode {
  const type = getSharedContainerItemTypeLabel(ctx.row);
  const showAttentionBadge = isAttentionSyncStatus(ctx.row.syncState.status);

  return (
    <MiniAppTableCell key="summary">
      <span className="mini-app-item-summary explorer-item-summary">
        <span className="mini-app-item-summary-visual mini-app-item-summary-visual--summary explorer-item-summary-visual">
          {renderSharedItemRowVisual(ctx, "summary")}
        </span>
        <span className="mini-app-item-summary-copy explorer-item-summary-copy">
          {SharedItemNameButton(ctx, { showVisual: false })}
          <span className="explorer-item-summary-meta">
            <span className="explorer-item-summary-type" title={type}>
              <span className="explorer-item-summary-field-label">
                {SHARED_ITEM_LABELS.itemTypeColumn}:{" "}
              </span>
              {type}
            </span>
            {showAttentionBadge ? (
              <ObjectSyncStateBadge
                online={ctx.online}
                syncState={ctx.row.syncState}
              />
            ) : null}
          </span>
        </span>
      </span>
    </MiniAppTableCell>
  );
}

function SharedItemActionsCell(ctx: SharedItemCellContext): ReactNode {
  const { canShowRowActions, row } = ctx;
  if (canShowRowActions && !canShowRowActions(row)) {
    return (
      <MiniAppTableCell className="mini-app-row-actions-cell" key="actions" />
    );
  }

  const name = getSharedItemDisplayName(ctx);

  return (
    <MiniAppTableCell className="mini-app-row-actions-cell" key="actions">
      <MiniAppRowActionsButton
        aria-label={`${SHARED_ITEM_LABELS.itemActionsButtonPrefix} ${name}`}
        onClick={(event) => {
          event.stopPropagation();
          ctx.onItemContextMenu(event, row);
        }}
        tabIndex={-1}
        title={`${SHARED_ITEM_LABELS.itemActionsButtonPrefix} ${name}`}
      />
    </MiniAppTableCell>
  );
}

export function renderSharedItemCell(
  columnId: SharedItemColumnId,
  ctx: SharedItemCellContext,
): ReactNode {
  const { row } = ctx;
  switch (columnId) {
    case "actions":
      return SharedItemActionsCell(ctx);
    case "name":
      return (
        <MiniAppTableCell key="name">
          {SharedItemNameButton(ctx)}
        </MiniAppTableCell>
      );
    case "summary":
      return SharedItemSummaryCell(ctx);
    case "type":
      return (
        <MiniAppTableCell key="type">
          {getSharedContainerItemTypeLabel(row)}
        </MiniAppTableCell>
      );
    case "sync":
      return (
        <MiniAppTableCell key="sync">
          <ObjectSyncStateBadge online={ctx.online} syncState={row.syncState} />
        </MiniAppTableCell>
      );
    case "created":
      return (
        <MiniAppTableCell key="created" title={row.createdAt ?? undefined}>
          {formatMiniAppDateTime(row.createdAt, {
            emptyFallback: SHARED_ITEM_LABELS.unknownDate,
          })}
        </MiniAppTableCell>
      );
    case "modified":
      return (
        <MiniAppTableCell key="modified" title={row.updatedAt ?? undefined}>
          {formatMiniAppDateTime(row.updatedAt, {
            emptyFallback: SHARED_ITEM_LABELS.unknownDate,
          })}
        </MiniAppTableCell>
      );
  }
}
