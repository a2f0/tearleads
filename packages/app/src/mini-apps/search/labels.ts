import { SEARCH_RESULT_LABELS } from "../shared/search/searchResultLabels";

const COUNT_FORMATTER = new Intl.NumberFormat();
const PLURAL_RULES = new Intl.PluralRules();

export const SEARCH_LABELS = {
  ...SEARCH_RESULT_LABELS,
  allDocumentTypesOption: "All types",
  backfillProgressLabel: "Indexing local documents",
  currentFolderScope: "Current folder",
  documentTypeFilterLabel: "Document type",
  emptyNoMatchesDescription:
    "Try fewer words, check another folder, or include Trash.",
  emptyPromptDescription:
    "Search local folder names, document types, titles, text, structured fields, and attachment names. Sensitive fields stay excluded.",
  emptyPromptTitle: "Search workspace",
  folderPickerLabel: "Folder to search",
  folderPickerPlaceholder: "Choose folder",
  globalScope: "All folders",
  includeSubfoldersLabel: "Include subfolders",
  includeTrashLabel: "Include Trash",
  itemViewSwitchToGrid: "Switch to grid view",
  itemViewSwitchToLargeRows: "Switch to large rows",
  itemViewSwitchToRows: "Switch to compact rows",
  openInExplorerAction: "Open in Explorer",
  queryInputLabel: "Search documents",
  queryInputPlaceholder: "Search documents…",
  scopeGroupLabel: "Search scope",
  title: "Search",
} as const;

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
