import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/document-types/projectors";
import type {
  ContainerNode,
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
import { renderSharedItemRowVisual } from "../explorer-items/itemVisual";
import { ObjectSyncStateBadge } from "../explorer-items/ObjectSyncStateBadge";
import { SearchHighlightedText } from "./SearchSnippet";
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

function SearchResultNameContent(props: {
  readonly avatarUrlByLocalId: AvatarUrlById;
  readonly folderPath?: string;
  readonly keyboardProps: KeyboardRovingItemProps;
  readonly largeRows: boolean;
  readonly onOpenDocument: (row: DocumentSearchResultRow) => void;
  readonly row: DocumentSearchResultRow;
  readonly typeLabel?: string;
  readonly visualSize: "inline" | "summary";
}) {
  const { keyboardProps, row } = props;
  const visualItem = {
    documentKind: row.documentKind,
    icon: row.icon,
    itemKind: "document" as const,
    localId: row.localId,
    name: row.title,
  };

  return (
    <button
      {...keyboardProps}
      className="mini-app-item-row-button search-result-row-button"
      data-document-local-id={row.localId}
      onClick={() => props.onOpenDocument(row)}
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
          {row.snippet ? (
            <SearchHighlightedText
              className="search-snippet"
              segments={row.snippet.segments}
            />
          ) : null}
          {props.folderPath && props.typeLabel ? (
            <span className="search-result-summary-meta">
              <span>{props.folderPath}</span>
              <span>·</span>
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
    readonly folderPath: string;
    readonly largeRows: boolean;
    readonly online: boolean;
    readonly row: DocumentSearchResultRow;
    readonly typeLabel: string;
  },
): ReactNode {
  const { folderNode, folderPath, row, typeLabel } = ctx;
  switch (columnId) {
    case "folder":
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
            {row.linkedContainerCount > 1 ? (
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

function SearchResultTableRow(props: {
  readonly avatarUrlByLocalId: AvatarUrlById;
  readonly compact: boolean;
  readonly detailColumnIds: ReadonlyArray<SearchDetailColumnId>;
  readonly keyboardProps: KeyboardRovingItemProps;
  readonly largeRows: boolean;
  readonly nodesById: ReadonlyMap<string, ContainerNode>;
  readonly onOpenDocument: (row: DocumentSearchResultRow) => void;
  readonly onRowContextMenu: (
    event: MouseEvent<HTMLElement>,
    row: DocumentSearchResultRow,
  ) => void;
  readonly online: boolean;
  readonly row: DocumentSearchResultRow;
  readonly selected: boolean;
}) {
  const { compact, keyboardProps, nodesById, row } = props;
  const folderNode = nodesById.get(row.containerId);
  const folderPath =
    formatContainerPath(nodesById, row.containerId) ||
    folderNode?.name ||
    SEARCH_RESULT_LABELS.unknownFolder;
  const typeLabel = formatDocumentTypeLabel(row.documentKind);

  return (
    <MiniAppTableRow
      interactive
      onActivate={() => props.onOpenDocument(row)}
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
            onOpenDocument={props.onOpenDocument}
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
              onOpenDocument={props.onOpenDocument}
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
  readonly contextRowLocalId: string | null;
  readonly frame?: HTMLDivElement | null | undefined;
  readonly frameRef: Ref<HTMLDivElement>;
  readonly isSearching: boolean;
  readonly nodesById: ReadonlyMap<string, ContainerNode>;
  readonly onFocusSearch?: (() => boolean) | undefined;
  readonly onOpenDocument: (row: DocumentSearchResultRow) => void;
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

export function SearchResultTable(props: SearchResultTableProps) {
  const { compact, onSort, sort, view } = props;
  const { columns, detailColumnIds } = useSearchTableColumns({
    compact,
    onSort,
    sort,
  });
  const columnWidths = useMiniAppColumnWidths(SEARCH_COLUMN_WIDTHS_STORAGE_KEY);
  const keyboard = useKeyboardListNavigation({
    frame: props.frame,
    getItemKey: (row) => row.localId,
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
        {props.rows.map((row, localIndex) => (
          <SearchResultTableRow
            avatarUrlByLocalId={props.avatarUrlByLocalId}
            compact={compact}
            detailColumnIds={detailColumnIds}
            key={row.localId}
            keyboardProps={keyboard.getItemProps({
              index: props.rowOffset + localIndex,
              key: row.localId,
              onActivate: () => props.onOpenDocument(row),
            })}
            largeRows={view === "large-rows"}
            nodesById={props.nodesById}
            onOpenDocument={props.onOpenDocument}
            onRowContextMenu={props.onRowContextMenu}
            online={props.online}
            row={row}
            selected={props.contextRowLocalId === row.localId}
          />
        ))}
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
