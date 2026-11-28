export { searchLocalDocuments } from "./searchDocuments";
export {
  type ParsedHybridSearchQuery,
  type ParsedSearchTerm,
  parseHybridSearchQuery,
} from "./searchQueryParser";
export {
  buildDocumentSearchSnippet,
  highlightSearchText,
} from "./searchSnippets";
export type {
  DocumentSearchInput,
  DocumentSearchMatchField,
  DocumentSearchResult,
  DocumentSearchResultRow,
  DocumentSearchScope,
  DocumentSearchSnippet,
  DocumentSearchSnippetSegment,
  DocumentSearchSort,
  DocumentSearchSortDirection,
  DocumentSearchSortKey,
} from "./searchTypes";
