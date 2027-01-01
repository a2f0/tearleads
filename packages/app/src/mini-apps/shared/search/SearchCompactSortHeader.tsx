import type {
  DocumentSearchSort,
  DocumentSearchSortKey,
} from "@tearleads/client-sdk";
import {
  MiniAppCompactSortMenu,
  orderSortKeys,
} from "../../../components/mini-app/MiniAppTable";
import {
  getSearchResultCountLabel,
  SEARCH_RESULT_LABELS,
} from "./searchResultLabels";
import "./SearchResults.css";

const COMPACT_SORT_LABELS: Readonly<Record<DocumentSearchSortKey, string>> = {
  modified: SEARCH_RESULT_LABELS.modifiedColumnCompact,
  name: SEARCH_RESULT_LABELS.nameColumn,
  relevance: SEARCH_RESULT_LABELS.relevanceSortLabel,
  type: SEARCH_RESULT_LABELS.typeColumn,
};

const COMPACT_SORT_KEYS = orderSortKeys<DocumentSearchSortKey>()(
  "relevance",
  "modified",
  "name",
  "type",
);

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
      <MiniAppCompactSortMenu
        keys={COMPACT_SORT_KEYS}
        labels={COMPACT_SORT_LABELS}
        leadingLabel={SEARCH_RESULT_LABELS.nameColumn}
        onSort={params.onSort}
        sort={params.sort}
        sortLabels={{
          ascending: SEARCH_RESULT_LABELS.columnSortedAscending,
          descending: SEARCH_RESULT_LABELS.columnSortedDescending,
          menu: SEARCH_RESULT_LABELS.sortMenuLabel,
          reverse: SEARCH_RESULT_LABELS.sortReverseAction,
        }}
      />
      {params.matchCount === undefined ? null : (
        <span className="search-result-count">
          {getSearchResultCountLabel(params.matchCount)}
        </span>
      )}
    </div>
  );
}
