import {
  MiniAppItemGrid,
  MiniAppItemGridHeader,
  MiniAppItemTile,
} from "../../../components/mini-app/item-view/MiniAppItemGrid";
import { useKeyboardGridNavigation } from "../../../components/mini-app/keyboard/useKeyboardGridNavigation";
import { MiniAppTableFrame } from "../../../components/mini-app/MiniAppTable";
import { getMiniAppVirtualFrameStyle } from "../../../components/mini-app/virtual/MiniAppVirtual";
import { classNames } from "../../../components/shared/classNames";
import { renderSharedItemVisual } from "../explorer-items/itemVisual";
import { SearchCompactSortHeader } from "./SearchCompactSortHeader";
import {
  activateSearchResultRow,
  getSearchResultRowKey,
  toSearchResultVisualItem,
} from "./searchQueryMachine";
import { SEARCH_RESULT_LABELS } from "./searchResultLabels";
import type { SearchResultViewProps } from "./searchResultViewProps";

export interface SearchResultGridProps extends SearchResultViewProps {
  readonly columns: number;
}

export function SearchResultGrid(props: SearchResultGridProps) {
  const { onOpenContainer, onOpenDocument } = props;
  const keyboard = useKeyboardGridNavigation({
    columns: props.columns,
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
        <SearchCompactSortHeader
          matchCount={props.matchCount}
          onSort={props.onSort}
          sort={props.sort}
        />
      </MiniAppItemGridHeader>
      <div {...keyboard.containerProps} ref={keyboard.setContainerNode}>
        <MiniAppItemGrid
          aria-label={SEARCH_RESULT_LABELS.resultsTableLabel}
          columns={props.columns}
          getItemKey={getSearchResultRowKey}
          itemOffset={props.rowOffset}
          items={props.rows}
          renderItem={(row, localIndex) => {
            const rowKey = getSearchResultRowKey(row);
            const onActivate = () =>
              activateSearchResultRow(row, onOpenContainer, onOpenDocument);
            return (
              <MiniAppItemTile
                {...keyboard.getItemProps({
                  index: props.rowOffset + localIndex,
                  key: rowKey,
                  onActivate,
                })}
                data-container-id={
                  row.itemKind === "container" ? row.id : undefined
                }
                data-document-local-id={
                  row.itemKind === "document" ? row.localId : undefined
                }
                label={row.title}
                onClick={onActivate}
                onContextMenu={(event) => props.onRowContextMenu(event, row)}
                selected={props.contextRowKey === rowKey}
                visual={renderSharedItemVisual(
                  {
                    avatarUrlByLocalId: props.avatarUrlByLocalId,
                    row: toSearchResultVisualItem(row),
                  },
                  "fill",
                )}
              />
            );
          }}
          status={null}
          totalCount={props.totalCount}
        />
      </div>
    </MiniAppTableFrame>
  );
}
