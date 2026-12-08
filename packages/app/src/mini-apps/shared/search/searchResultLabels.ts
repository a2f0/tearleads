const COUNT_FORMATTER = new Intl.NumberFormat();
const PLURAL_RULES = new Intl.PluralRules();

/**
 * Strings for the document search surfaces every host draws the same way: the
 * query box, the results table and grid, and a result's menu. Each host keeps
 * its own labels for its scope controls and empty prompts.
 */
export const SEARCH_RESULT_LABELS = {
  actionsButtonPrefix: "Actions for",
  actionsColumn: "Actions",
  clearQueryAction: "Clear search",
  columnsMenuButton: "Columns",
  columnsMenuStateOff: "Off",
  columnsMenuStateOn: "On",
  columnSortedAscending: "sorted ascending",
  columnSortedDescending: "sorted descending",
  emptyNoMatchesTitle: "No matches",
  emptyNoMatchesWhileIndexingDescription:
    "Still indexing local documents — more matches may appear as indexing finishes.",
  folderColumn: "Folder",
  folderTypeLabel: "Folder",
  modifiedColumn: "Modified",
  modifiedColumnCompact: "Modified",
  nameColumn: "Name",
  openContainingFolderAction: "Open containing folder",
  relevanceSortLabel: "Relevance",
  resultsTableLabel: "Search results",
  searchInContainingFolderAction: "Search in this folder",
  sortMenuLabel: "Sort search results",
  sortReverseAction: "Reverse sort order",
  syncColumn: "Sync",
  typeColumn: "Type",
  unknownDate: "Unknown",
  unknownFolder: "Folder",
} as const;

export function getSearchResultCountLabel(totalCount: number): string {
  const noun = PLURAL_RULES.select(totalCount) === "one" ? "match" : "matches";
  return `${COUNT_FORMATTER.format(totalCount)} ${noun}`;
}

export function getSearchLinkedFoldersBadge(count: number): string {
  return `+${COUNT_FORMATTER.format(count - 1)}`;
}
