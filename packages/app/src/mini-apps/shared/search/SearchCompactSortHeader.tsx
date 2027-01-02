import type {
  DocumentSearchSort,
  DocumentSearchSortKey,
} from "@tearleads/client-sdk";
import {
  miniAppCompactSortHeader,
  orderSortKeys,
} from "../../../components/mini-app/MiniAppTable";
import {
  getSearchResultCountLabel,
  SEARCH_RESULT_LABELS,
} from "./searchResultLabels";
import "./SearchResults.css";

const SearchSortMenu = miniAppCompactSortHeader<DocumentSearchSortKey>({
  keys: orderSortKeys<DocumentSearchSortKey>()(
    "relevance",
    "modified",
    "name",
    "type",
  ),
  labels: {
    modified: SEARCH_RESULT_LABELS.modifiedColumnCompact,
    name: SEARCH_RESULT_LABELS.nameColumn,
    relevance: SEARCH_RESULT_LABELS.relevanceSortLabel,
    type: SEARCH_RESULT_LABELS.typeColumn,
  },
  leadingLabel: SEARCH_RESULT_LABELS.nameColumn,
  sortLabels: {
    ascending: SEARCH_RESULT_LABELS.columnSortedAscending,
    descending: SEARCH_RESULT_LABELS.columnSortedDescending,
    menu: SEARCH_RESULT_LABELS.sortMenuLabel,
    reverse: SEARCH_RESULT_LABELS.sortReverseAction,
  },
});

/**
 * The one header line a folded table or the grid sorts from. A host with no
 * room to count its matches elsewhere passes `matchCount` to show the count at
 * the line's trailing edge.
 */
export function SearchCompactSortHeader(params: {
  readonly matchCount?: number | undefined;
  readonly onSort: (key: DocumentSearchSortKey) => void;
  readonly sort: DocumentSearchSort;
}) {
  return (
    <div className="search-compact-sort-header">
      <SearchSortMenu onSort={params.onSort} sort={params.sort} />
      {params.matchCount === undefined ? null : (
        <span className="search-result-count">
          {getSearchResultCountLabel(params.matchCount)}
        </span>
      )}
    </div>
  );
}
