import type {
  DocumentSearchResultRow,
  DocumentSearchSort,
  DocumentSearchSortKey,
} from "@tearleads/client-sdk";
import type { MouseEvent, Ref } from "react";
import {
  MiniAppItemGrid,
  MiniAppItemGridHeader,
  MiniAppItemTile,
} from "../../../components/mini-app/item-view/MiniAppItemGrid";
import { useKeyboardGridNavigation } from "../../../components/mini-app/keyboard/useKeyboardGridNavigation";
import { MiniAppTableFrame } from "../../../components/mini-app/MiniAppTable";
import { getMiniAppVirtualFrameStyle } from "../../../components/mini-app/virtual/MiniAppVirtual";
import { classNames } from "../../../components/shared/classNames";
import type { AvatarUrlById } from "../../../document-types/shared/avatar/useAvatarUrls";
import { renderSharedItemVisual } from "../explorer-items/itemVisual";
import { SearchCompactSortHeader } from "./SearchCompactSortHeader";
import { SEARCH_RESULT_LABELS } from "./searchResultLabels";

export interface SearchResultGridProps {
  readonly avatarUrlByLocalId: AvatarUrlById;
  readonly columns: number;
  readonly contextRowLocalId: string | null;
  readonly frame?: HTMLDivElement | null | undefined;
  readonly frameRef: Ref<HTMLDivElement>;
  readonly isSearching: boolean;
  readonly onFocusSearch?: (() => boolean) | undefined;
  readonly onOpenDocument: (row: DocumentSearchResultRow) => void;
  readonly onRowContextMenu: (
    event: MouseEvent<HTMLElement>,
    row: DocumentSearchResultRow,
  ) => void;
  readonly onSort: (key: DocumentSearchSortKey) => void;
  readonly resetKey?: string | undefined;
  readonly rowHeight: number;
  readonly rowOffset: number;
  readonly rows: ReadonlyArray<DocumentSearchResultRow>;
  readonly sort: DocumentSearchSort;
  readonly totalCount: number;
}

export function SearchResultGrid(props: SearchResultGridProps) {
  const keyboard = useKeyboardGridNavigation({
    columns: props.columns,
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

  return (
    <MiniAppTableFrame
      aria-busy={props.isSearching}
      className={classNames(
        "search-item-grid-frame",
        "mini-app-table-frame--bleed",
        "mini-app-table-frame--edges",
        "mini-app-table-frame--bleed-block-end",
      )}
      data-item-view="grid"
      ref={props.frameRef}
      style={getMiniAppVirtualFrameStyle(props.rowHeight)}
    >
      <MiniAppItemGridHeader>
        <SearchCompactSortHeader onSort={props.onSort} sort={props.sort} />
      </MiniAppItemGridHeader>
      <div {...keyboard.containerProps} ref={keyboard.setContainerNode}>
        <MiniAppItemGrid
          aria-label={SEARCH_RESULT_LABELS.resultsTableLabel}
          columns={props.columns}
          getItemKey={(row) => row.localId}
          itemOffset={props.rowOffset}
          items={props.rows}
          renderItem={(row, localIndex) => (
            <MiniAppItemTile
              {...keyboard.getItemProps({
                index: props.rowOffset + localIndex,
                key: row.localId,
                onActivate: () => props.onOpenDocument(row),
              })}
              data-document-local-id={row.localId}
              label={row.title}
              onClick={() => props.onOpenDocument(row)}
              onContextMenu={(event) => props.onRowContextMenu(event, row)}
              selected={props.contextRowLocalId === row.localId}
              visual={renderSharedItemVisual(
                {
                  avatarUrlByLocalId: props.avatarUrlByLocalId,
                  row: {
                    documentKind: row.documentKind,
                    icon: row.icon,
                    itemKind: "document",
                    localId: row.localId,
                    name: row.title,
                  },
                },
                "fill",
              )}
            />
          )}
          status={null}
          totalCount={props.totalCount}
        />
      </div>
    </MiniAppTableFrame>
  );
}
