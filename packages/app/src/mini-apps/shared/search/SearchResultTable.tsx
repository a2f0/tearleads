import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/document-types/projectors";
import type {
  ContainerNode,
  DocumentSearchDocumentRow,
  DocumentSearchResultRow,
  DocumentSearchSort,
  DocumentSearchSortKey,
} from "@tearleads/client-sdk";
import { getStoredDocumentTypeLabel } from "@tearleads/client-sdk";
import type { KeyboardEvent, MouseEvent, ReactNode, Ref } from "react";
import type { MiniAppItemView } from "../../../components/mini-app/item-view/miniAppItemView";
import {
  type KeyboardRovingItemProps,
  useKeyboardListNavigation,
} from "../../../components/mini-app/keyboard/useKeyboardListNavigation";
import {
  MiniAppRowActionsButton,
  MiniAppTable,
  MiniAppTableCell,
  MiniAppTableFrame,
  MiniAppTableRow,
  MiniAppTableText,
  useMiniAppColumnWidths,
} from "../../../components/mini-app/MiniAppTable";
import {
  getMiniAppVirtualFrameStyle,
  MiniAppVirtualTableSpacerRow,
} from "../../../components/mini-app/virtual/MiniAppVirtual";
import { classNames } from "../../../components/shared/classNames";
import type { AvatarUrlById } from "../../../document-types/shared/avatar/useAvatarUrls";
import { formatMiniAppDateTime } from "../../../utils/formatMiniAppDate";
import { formatContainerPath } from "../containers/containerTreeModel";
import {
  renderSharedItemRowVisual,
  type SharedVisualItem,
} from "../explorer-items/itemVisual";
import { ObjectSyncStateBadge } from "../explorer-items/ObjectSyncStateBadge";
import { SearchHighlightedText } from "./SearchSnippet";
import { getSearchResultRowKey } from "./searchQueryMachine";
import {
  type SearchDetailColumnId,
  useSearchTableColumns,
} from "./searchResultColumns";
import {
  getSearchLinkedFoldersBadge,
  SEARCH_RESULT_LABELS,
} from "./searchResultLabels";
import "../../../components/mini-app/item-view/MiniAppItemView.css";
import "./SearchResults.css";

// The widths the reader dragged the search results columns to, kept as a
// device display preference like Explorer's item list.
export const SEARCH_COLUMN_WIDTHS_STORAGE_KEY =
  "tearleads.search:column-widths";

function formatDocumentTypeLabel(documentKind: string): string {
  const raw = getStoredDocumentTypeLabel(
    documentKind,
    APP_DOCUMENT_PROJECTOR_DEFINITIONS,
  );
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

function toSharedVisualItem(row: DocumentSearchResultRow): SharedVisualItem {
  if (row.itemKind === "container") {
    return {
      icon: row.icon,
      itemKind: "container",
      name: row.title,
    };
  }
  return {
    documentKind: row.documentKind,
    icon: row.icon,
    itemKind: "document",
    localId: row.localId,
    name: row.title,
  };
}

function SearchResultNameContent(props: {
  readonly avatarUrlByLocalId: AvatarUrlById;
  readonly folderPath?: string | null | undefined;
  readonly keyboardProps: KeyboardRovingItemProps;
  readonly largeRows: boolean;
  readonly onActivate: () => void;
  readonly row: DocumentSearchResultRow;
  readonly typeLabel?: string;
  readonly visualSize: "inline" | "summary";
}) {
  const { keyboardProps, row } = props;
  const visualItem = toSharedVisualItem(row);
  const snippet = row.itemKind === "document" ? row.snippet : null;

  return (
    <button
      {...keyboardProps}
      className="mini-app-item-row-button search-result-row-button"
      data-container-id={row.itemKind === "container" ? row.id : undefined}
      data-document-local-id={
        row.itemKind === "document" ? row.localId : undefined
      }
      onClick={props.onActivate}
      type="button"
    >
      <span className="mini-app-item-summary search-result-primary">
        <span
          className={classNames(
            "mini-app-item-summary-visual",
            props.visualSize === "summary" &&
              "mini-app-item-summary-visual--summary",
            "search-result-visual",
          )}
        >
          {renderSharedItemRowVisual(
            {
              avatarUrlByLocalId: props.avatarUrlByLocalId,
              largeRows: props.largeRows,
              row: visualItem,
            },
            props.visualSize,
          )}
        </span>
        <span className="mini-app-item-summary-copy search-result-copy">
          <SearchHighlightedText
            className="search-result-title"
            segments={row.titleSegments}
          />
          {snippet ? (
            <SearchHighlightedText
              className="search-snippet"
              segments={snippet.segments}
            />
          ) : null}
          {props.typeLabel ? (
            <span className="search-result-summary-meta">
              {props.folderPath ? (
                <>
                  <span>{props.folderPath}</span>
                  <span>·</span>
                </>
              ) : null}
              <span>{props.typeLabel}</span>
            </span>
          ) : null}
        </span>
      </span>
    </button>
  );
}

function renderSearchDetailCell(
  columnId: SearchDetailColumnId,
  ctx: {
    readonly avatarUrlByLocalId: AvatarUrlById;
    readonly folderNode: ContainerNode | undefined;
    readonly folderPath: string | null;
    readonly largeRows: boolean;
    readonly online: boolean;
    readonly row: DocumentSearchResultRow;
    readonly typeLabel: string;
  },
): ReactNode {
  const { folderNode, folderPath, row, typeLabel } = ctx;
  switch (columnId) {
    case "folder":
      if (folderPath === null) {
        return (
          <MiniAppTableCell key="folder">
            <MiniAppTableText>—</MiniAppTableText>
          </MiniAppTableCell>
        );
      }
      // The folder's glyph draws like the document's: inline in regular rows,
      // the shared large-row square in large rows.
      return (
        <MiniAppTableCell key="folder" title={folderPath}>
          <span className="mini-app-item-row-name search-result-folder">
            {renderSharedItemRowVisual(
              {
                avatarUrlByLocalId: ctx.avatarUrlByLocalId,
                largeRows: ctx.largeRows,
                row: {
                  icon: folderNode?.icon,
                  itemKind: "container",
                  name: folderPath,
                },
              },
              "inline",
            )}
            <span className="search-result-folder-path">{folderPath}</span>
            {row.itemKind === "document" && row.linkedContainerCount > 1 ? (
              <span className="search-result-linked-badge">
                {getSearchLinkedFoldersBadge(row.linkedContainerCount)}
              </span>
            ) : null}
          </span>
        </MiniAppTableCell>
      );
    case "type":
      return (
        <MiniAppTableCell key="type">
          <MiniAppTableText title={typeLabel}>{typeLabel}</MiniAppTableText>
        </MiniAppTableCell>
      );
    case "modified":
      return (
        <MiniAppTableCell key="modified" title={row.updatedAt}>
          {formatMiniAppDateTime(row.updatedAt, {
            emptyFallback: SEARCH_RESULT_LABELS.unknownDate,
          })}
        </MiniAppTableCell>
      );
    case "sync":
      return (
        <MiniAppTableCell key="sync">
          <ObjectSyncStateBadge
            className="search-sync-badge"
            online={ctx.online}
            syncState={row.syncState}
          />
        </MiniAppTableCell>
      );
  }
}

function resolveRowFolderMeta(
  row: DocumentSearchResultRow,
  nodesById: ReadonlyMap<string, ContainerNode>,
): {
  readonly folderNode: ContainerNode | undefined;
  readonly folderPath: string | null;
} {
  const parentContainerId =
    row.itemKind === "container" ? row.parentId : row.containerId;
  if (parentContainerId === null) {
    return { folderNode: undefined, folderPath: null };
  }
  const folderNode = nodesById.get(parentContainerId);
  return {
    folderNode,
    folderPath:
      formatContainerPath(nodesById, parentContainerId) ||
      folderNode?.name ||
      SEARCH_RESULT_LABELS.unknownFolder,
  };
}

function SearchResultTableRow(props: {
  readonly avatarUrlByLocalId: AvatarUrlById;
  readonly compact: boolean;
  readonly detailColumnIds: ReadonlyArray<SearchDetailColumnId>;
  readonly keyboardProps: KeyboardRovingItemProps;
  readonly largeRows: boolean;
  readonly nodesById: ReadonlyMap<string, ContainerNode>;
  readonly onActivate: () => void;
  readonly onRowContextMenu: (
    event: MouseEvent<HTMLElement>,
    row: DocumentSearchResultRow,
  ) => void;
  readonly online: boolean;
  readonly row: DocumentSearchResultRow;
  readonly selected: boolean;
}) {
  const { compact, keyboardProps, nodesById, row } = props;
  const { folderNode, folderPath } = resolveRowFolderMeta(row, nodesById);
  const typeLabel =
    row.itemKind === "container"
      ? SEARCH_RESULT_LABELS.folderTypeLabel
      : formatDocumentTypeLabel(row.documentKind);

  return (
    <MiniAppTableRow
      interactive
      onActivate={props.onActivate}
      onContextMenu={(event) => props.onRowContextMenu(event, row)}
      selected={props.selected}
    >
      {compact ? (
        <MiniAppTableCell key="summary">
          <SearchResultNameContent
            avatarUrlByLocalId={props.avatarUrlByLocalId}
            folderPath={folderPath}
            keyboardProps={keyboardProps}
            largeRows={props.largeRows}
            onActivate={props.onActivate}
            row={row}
            typeLabel={typeLabel}
            visualSize="summary"
          />
        </MiniAppTableCell>
      ) : (
        <>
          <MiniAppTableCell key="name">
            <SearchResultNameContent
              avatarUrlByLocalId={props.avatarUrlByLocalId}
              keyboardProps={keyboardProps}
              largeRows={props.largeRows}
              onActivate={props.onActivate}
              row={row}
              visualSize="inline"
            />
          </MiniAppTableCell>
          {props.detailColumnIds.map((columnId) =>
            renderSearchDetailCell(columnId, {
              avatarUrlByLocalId: props.avatarUrlByLocalId,
              folderNode,
              folderPath,
              largeRows: props.largeRows,
              online: props.online,
              row,
              typeLabel,
            }),
          )}
        </>
      )}
      <MiniAppTableCell className="mini-app-row-actions-cell" key="actions">
        <MiniAppRowActionsButton
          aria-label={`${SEARCH_RESULT_LABELS.actionsButtonPrefix} ${row.title}`}
          onClick={(event) => {
            event.stopPropagation();
            props.onRowContextMenu(event, row);
          }}
          onKeyDown={(event: KeyboardEvent<HTMLButtonElement>) => {
            if (event.key === "Enter" || event.key === " ") {
              event.stopPropagation();
            }
          }}
          tabIndex={-1}
          title={`${SEARCH_RESULT_LABELS.actionsButtonPrefix} ${row.title}`}
        />
      </MiniAppTableCell>
    </MiniAppTableRow>
  );
}

export interface SearchResultTableProps {
  readonly avatarUrlByLocalId: AvatarUrlById;
  readonly compact: boolean;
  readonly contextRowKey: string | null;
  readonly frame?: HTMLDivElement | null | undefined;
  readonly frameRef: Ref<HTMLDivElement>;
  readonly isSearching: boolean;
  readonly nodesById: ReadonlyMap<string, ContainerNode>;
  readonly onFocusSearch?: (() => boolean) | undefined;
  readonly onOpenContainer: (containerId: string) => void;
  readonly onOpenDocument: (row: DocumentSearchDocumentRow) => void;
  readonly onRowContextMenu: (
    event: MouseEvent<HTMLElement>,
    row: DocumentSearchResultRow,
  ) => void;
  readonly onSort: (key: DocumentSearchSortKey) => void;
  readonly online: boolean;
  readonly resetKey?: string | undefined;
  readonly rowHeight: number;
  readonly rowOffset: number;
  readonly rows: ReadonlyArray<DocumentSearchResultRow>;
  readonly sort: DocumentSearchSort;
  readonly totalCount: number;
  readonly view: Exclude<MiniAppItemView, "grid">;
}

function activateSearchRow(
  row: DocumentSearchResultRow,
  onOpenContainer: (containerId: string) => void,
  onOpenDocument: (row: DocumentSearchDocumentRow) => void,
): void {
  if (row.itemKind === "container") {
    onOpenContainer(row.id);
    return;
  }
  onOpenDocument(row);
}

export function SearchResultTable(props: SearchResultTableProps) {
  const { compact, onOpenContainer, onOpenDocument, onSort, sort, view } =
    props;
  const { columns, detailColumnIds } = useSearchTableColumns({
    compact,
    onSort,
    sort,
  });
  const columnWidths = useMiniAppColumnWidths(SEARCH_COLUMN_WIDTHS_STORAGE_KEY);
  const keyboard = useKeyboardListNavigation({
    frame: props.frame,
    getItemKey: getSearchResultRowKey,
    items: props.rows,
    offset: props.rowOffset,
    onExitTop: props.onFocusSearch,
    primary: true,
    resetKey: props.resetKey,
    rowHeight: props.rowHeight,
    totalCount: props.totalCount,
  });
  const topPadding = props.rowOffset * props.rowHeight;
  const bottomPadding =
    Math.max(0, props.totalCount - props.rowOffset - props.rows.length) *
    props.rowHeight;

  return (
    <MiniAppTableFrame
      aria-busy={props.isSearching}
      className={classNames(
        "search-item-table-wrap",
        "mini-app-table-frame--virtual",
        "mini-app-table-frame--compact",
        "mini-app-table-frame--bleed",
        "mini-app-table-frame--edges",
        "mini-app-table-frame--bleed-block-end",
        "mini-app-table-frame--two-line",
      )}
      data-item-view={view}
      ref={props.frameRef}
      style={getMiniAppVirtualFrameStyle(props.rowHeight)}
    >
      <MiniAppTable
        {...keyboard.containerProps}
        aria-label={SEARCH_RESULT_LABELS.resultsTableLabel}
        columns={columns}
        // A folded list has one summary column and nothing to resize.
        columnWidths={compact ? undefined : columnWidths}
        ref={keyboard.setContainerNode}
      >
        {topPadding > 0 ? (
          <MiniAppVirtualTableSpacerRow
            colSpan={columns.length}
            height={topPadding}
          />
        ) : null}
        {props.rows.map((row, localIndex) => {
          const rowKey = getSearchResultRowKey(row);
          const onActivate = () =>
            activateSearchRow(row, onOpenContainer, onOpenDocument);
          return (
            <SearchResultTableRow
              avatarUrlByLocalId={props.avatarUrlByLocalId}
              compact={compact}
              detailColumnIds={detailColumnIds}
              key={rowKey}
              keyboardProps={keyboard.getItemProps({
                index: props.rowOffset + localIndex,
                key: rowKey,
                onActivate,
              })}
              largeRows={view === "large-rows"}
              nodesById={props.nodesById}
              onActivate={onActivate}
              onRowContextMenu={props.onRowContextMenu}
              online={props.online}
              row={row}
              selected={props.contextRowKey === rowKey}
            />
          );
        })}
        {bottomPadding > 0 ? (
          <MiniAppVirtualTableSpacerRow
            colSpan={columns.length}
            height={bottomPadding}
          />
        ) : null}
      </MiniAppTable>
    </MiniAppTableFrame>
  );
}
