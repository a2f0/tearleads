import type { StoredDocumentKind } from "../../../data/documents/documentKindTypes";
import type { DocumentListAvatar } from "../../../data/documents/documentSummary";
import type { ContainerDocumentObjectSyncState } from "../syncState";

export type DocumentSearchItemKind = "container" | "document";

export type DocumentSearchScope =
  | {
      readonly kind: "global";
      readonly includeTrash?: boolean | undefined;
      readonly organizationId?: string | null | undefined;
      /** Root container ids of Trash folders to exclude when `includeTrash` is false. */
      readonly trashContainerIds?: ReadonlyArray<string> | undefined;
    }
  | {
      readonly kind: "folder";
      readonly containerId: string;
      /** Defaults to true (searches the folder and all descendant subfolders). */
      readonly includeSubfolders?: boolean | undefined;
      /** Root container ids of Trash folders to skip when recursing from a non-Trash folder. */
      readonly trashContainerIds?: ReadonlyArray<string> | undefined;
    };

export type DocumentSearchSortKey = "relevance" | "modified" | "name" | "type";
export type DocumentSearchSortDirection = "asc" | "desc";

export interface DocumentSearchSort {
  readonly direction: DocumentSearchSortDirection;
  readonly key: DocumentSearchSortKey;
}

export interface DocumentSearchInput {
  /**
   * When true and `query` is blank (empty or whitespace-only), return all
   * visible hydrated items matching `scope`, `itemKinds`, and `documentKinds`
   * instead of returning an empty result. Non-blank queries that yield no
   * searchable tokens (such as punctuation-only input) still return no matches.
   */
  readonly allowEmptyQuery?: boolean | undefined;
  readonly currentOrganizationId?: string | null | undefined;
  readonly documentKinds?: ReadonlyArray<StoredDocumentKind> | undefined;
  /**
   * Which item kinds to return. When omitted, returns both folders and
   * documents unless `documentKinds` narrows the query to specific document
   * types (in which case only documents are returned).
   */
  readonly itemKinds?: ReadonlyArray<DocumentSearchItemKind> | undefined;
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
  readonly query: string;
  readonly scope: DocumentSearchScope;
  readonly sort?: DocumentSearchSort | undefined;
  readonly visibleForeignSystemContainerNames?:
    | ReadonlyArray<string>
    | undefined;
  readonly visibleSystemSlots?: ReadonlyArray<string> | undefined;
}

export type DocumentSearchMatchField =
  | "title"
  | "structured"
  | "attachment"
  | "body";

export interface DocumentSearchSnippetSegment {
  readonly highlighted: boolean;
  readonly text: string;
}

export interface DocumentSearchSnippet {
  readonly field: DocumentSearchMatchField;
  readonly segments: ReadonlyArray<DocumentSearchSnippetSegment>;
}

export interface DocumentSearchDocumentRow {
  /** The document's avatar once its bytes are on this device; absent without one. */
  readonly avatar?: DocumentListAvatar;
  readonly containerId: string;
  readonly documentId: string | null;
  readonly documentKind: StoredDocumentKind;
  readonly icon?: string | null | undefined;
  readonly itemKind: "document";
  readonly linkedContainerCount: number;
  readonly localId: string;
  readonly matchSource: "word" | "trigram";
  readonly snippet: DocumentSearchSnippet | null;
  readonly syncState: ContainerDocumentObjectSyncState;
  readonly title: string;
  readonly titleSegments: ReadonlyArray<DocumentSearchSnippetSegment>;
  readonly updatedAt: string;
}

export interface DocumentSearchContainerRow {
  readonly icon?: string | null | undefined;
  readonly id: string;
  readonly itemKind: "container";
  readonly matchSource: "word" | "trigram";
  readonly parentId: string | null;
  readonly syncState: ContainerDocumentObjectSyncState;
  readonly title: string;
  readonly titleSegments: ReadonlyArray<DocumentSearchSnippetSegment>;
  readonly updatedAt: string;
}

export type DocumentSearchResultRow =
  | DocumentSearchDocumentRow
  | DocumentSearchContainerRow;

export interface DocumentSearchResult {
  readonly rows: ReadonlyArray<DocumentSearchResultRow>;
  readonly totalCount: number;
  readonly unhydratedDocumentCount: number;
}
