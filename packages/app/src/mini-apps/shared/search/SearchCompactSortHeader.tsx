import type {
  DocumentSearchSort,
  DocumentSearchSortKey,
} from "@tearleads/client-sdk";
import { MiniAppCompactSortMenu } from "../../../components/mini-app/MiniAppTable";
import { SEARCH_RESULT_LABELS } from "./searchResultLabels";

const COMPACT_SORT_LABELS: Readonly<Record<DocumentSearchSortKey, string>> = {
  modified: SEARCH_RESULT_LABELS.modifiedColumnCompact,
  name: SEARCH_RESULT_LABELS.nameColumn,
  relevance: SEARCH_RESULT_LABELS.relevanceSortLabel,
  type: SEARCH_RESULT_LABELS.typeColumn,
};

const COMPACT_SORT_KEYS: readonly DocumentSearchSortKey[] = [
  "relevance",
  "modified",
  "name",
  "type",
];

export function SearchCompactSortHeader(params: {
  readonly onSort: (key: DocumentSearchSortKey) => void;
  readonly sort: DocumentSearchSort;
}) {
  return (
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
  );
}
