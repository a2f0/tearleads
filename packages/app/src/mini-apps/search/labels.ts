const COUNT_FORMATTER = new Intl.NumberFormat();
const PLURAL_RULES = new Intl.PluralRules();

function formatCount(
  value: number,
  labels: { one: string; other: string },
): string {
  const noun = PLURAL_RULES.select(value) === "one" ? labels.one : labels.other;
  return `${COUNT_FORMATTER.format(value)} ${noun}`;
}

export const SEARCH_LABELS = {
  actionsButtonPrefix: "Actions for",
  actionsColumn: "Actions",
  allDocumentTypesOption: "All types",
  backfillProgressLabel: "Indexing local documents",
  clearQueryAction: "Clear search",
  columnsMenuButton: "Columns",
  columnsMenuStateOff: "Off",
  columnsMenuStateOn: "On",
  columnSortedAscending: "sorted ascending",
  columnSortedDescending: "sorted descending",
  currentFolderScope: "Current folder",
  documentTypeFilterLabel: "Document type",
  emptyNoMatchesDescription:
    "Try fewer words, check another folder, or include Trash.",
  emptyNoMatchesTitle: "No matching documents",
  emptyNoMatchesWhileIndexingDescription:
    "Still indexing local documents — more matches may appear as indexing finishes.",
  emptyPromptDescription:
    "Search local document titles, text, structured fields, and attachment names. Sensitive fields stay excluded.",
  emptyPromptTitle: "Search local documents",
  folderColumn: "Folder",
  folderPickerLabel: "Folder to search",
  folderPickerPlaceholder: "Choose folder",
  globalScope: "All folders",
  includeSubfoldersLabel: "Include subfolders",
  includeTrashLabel: "Include Trash",
  itemViewSwitchToGrid: "Switch to grid view",
  itemViewSwitchToLargeRows: "Switch to large rows",
  itemViewSwitchToRows: "Switch to compact rows",
  modifiedColumn: "Modified",
  modifiedColumnCompact: "Modified",
  nameColumn: "Document",
  openContainingFolderAction: "Open containing folder",
  openInExplorerAction: "Open in Explorer",
  queryInputLabel: "Search documents",
  queryInputPlaceholder: "Search documents…",
  relevanceSortLabel: "Relevance",
  resultsTableLabel: "Search results",
  scopeGroupLabel: "Search scope",
  searchInContainingFolderAction: "Search in this folder",
  sortMenuLabel: "Sort search results",
  sortReverseAction: "Reverse sort order",
  syncColumn: "Sync",
  title: "Search",
  typeColumn: "Type",
  unknownDate: "Unknown",
  unknownFolder: "Folder",
} as const;

export function getSearchResultCountLabel(totalCount: number): string {
  return formatCount(totalCount, { one: "match", other: "matches" });
}

export function getSearchBackfillProgressLabel(input: {
  indexedCount: number;
  totalCount: number;
}): string {
  return `Indexing ${COUNT_FORMATTER.format(input.indexedCount)} of ${COUNT_FORMATTER.format(input.totalCount)}…`;
}

export function getSearchUnhydratedNotice(unhydratedCount: number): string {
  const noun =
    PLURAL_RULES.select(unhydratedCount) === "one"
      ? "synced document is"
      : "synced documents are";
  return `${COUNT_FORMATTER.format(unhydratedCount)} ${noun} not downloaded locally yet and cannot be searched until opened or synced.`;
}

export function getSearchLinkedFoldersBadge(count: number): string {
  return `+${COUNT_FORMATTER.format(count - 1)}`;
}
