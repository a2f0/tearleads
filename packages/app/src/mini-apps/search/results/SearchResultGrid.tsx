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
import { MiniAppTableFrame } from "../../../components/mini-app/MiniAppTable";
import { getMiniAppVirtualFrameStyle } from "../../../components/mini-app/virtual/MiniAppVirtual";
import { classNames } from "../../../components/shared/classNames";
import type { AvatarUrlById } from "../../../document-types/shared/avatar/useAvatarUrls";
import { renderSharedItemVisual } from "../../shared/explorer-items/itemVisual";
import { SEARCH_LABELS } from "../labels";
import { SearchCompactSortHeader } from "./SearchCompactSortHeader";

export interface SearchResultGridProps {
  readonly avatarUrlByLocalId: AvatarUrlById;
  readonly columns: number;
  readonly contextRowLocalId: string | null;
  readonly frameRef: Ref<HTMLDivElement>;
  readonly isSearching: boolean;
  readonly onOpenDocument: (row: DocumentSearchResultRow) => void;
  readonly onRowContextMenu: (
    event: MouseEvent<HTMLElement>,
    row: DocumentSearchResultRow,
  ) => void;
  readonly onSort: (key: DocumentSearchSortKey) => void;
  readonly rowHeight: number;
  readonly rowOffset: number;
  readonly rows: ReadonlyArray<DocumentSearchResultRow>;
  readonly sort: DocumentSearchSort;
  readonly totalCount: number;
}

export function SearchResultGrid(props: SearchResultGridProps) {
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
      <MiniAppItemGrid
        aria-label={SEARCH_LABELS.resultsTableLabel}
        columns={props.columns}
        getItemKey={(row) => row.localId}
        itemOffset={props.rowOffset}
        items={props.rows}
        renderItem={(row) => (
          <MiniAppItemTile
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
                  itemKind: "document",
                  localId: row.localId,
                  name: row.title,
                },
              },
              "fill",
            )}
          />
        )}
        status={props.isSearching ? SEARCH_LABELS.loadingStatus : null}
        totalCount={props.totalCount}
      />
    </MiniAppTableFrame>
  );
}
