export {
  ensureContainerSearchSchema,
  syncContainerSearchIndex,
} from "../../../data/persistence/container-contents/containerSearchIndexPersistence";
export { searchLocalDocuments } from "./searchDocuments";
export type {
  DocumentSearchContainerRow,
  DocumentSearchDocumentRow,
  DocumentSearchInput,
  DocumentSearchItemKind,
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
