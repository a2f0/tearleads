import type {
  DocumentEditAttributionRangeResponse,
  DocumentEditAttributionResponse,
} from "@tearleads/validators/response";
import type { StoredDocumentKind } from "../../data/documents/documentKindTypes";
import type { DocumentSummary } from "../../data/documents/documentSummary";
import type {
  ContainerContentsStore,
  ContainerContentsStoreOptions,
} from "../../stores/container-contents/types";
import type {
  DocumentStore,
  DocumentStoreOpenOptions,
} from "../../stores/documents/types";
import type {
  ListCalendarSourcesInput,
  ListCalendarSourcesResult,
  QueryCalendarItemsInput,
  QueryCalendarItemsResult,
  SearchCalendarItemsInput,
  SearchCalendarItemsResult,
} from "../../workflows/container-contents/calendar/calendarTypes";
import type {
  ContainerDocumentQueries,
  SetLinkedContainerIdsForDocument,
} from "../../workflows/container-contents/documentQueries/types";
import type {
  BlobInfoInput,
  BlobInfoList,
} from "../../workflows/container-contents/info/blobInfoTypes";
import type {
  ContainerInfo,
  ContainerInfoRemoteMode,
  LocalContainerInfoRecord,
} from "../../workflows/container-contents/info/containerInfo";
import type {
  DocumentInfo,
  DocumentInfoAttachment,
  DocumentInfoLocalDetails,
  DocumentInfoRemoteMode,
} from "../../workflows/container-contents/info/documentInfoTypes";
import type {
  DocumentSearchInput,
  DocumentSearchResult,
} from "../../workflows/container-contents/search/searchTypes";
import type { OrganizationGroupSummary } from "../../workflows/organizations/readModel/types";
import type {
  ContainerContentsStoreRuntime,
  DocumentsRuntime,
} from "../../workflows/shared/shellRuntimeTypes";

export interface DocumentAttributionRangesInput {
  readonly cursor?: string | null | undefined;
  readonly documentId: string;
  readonly expectedRevision?: number | undefined;
  readonly limit?: number | undefined;
}

export interface DocumentAttributionRangesPage {
  readonly attributionRevision: number;
  readonly documentId: string;
  readonly hasMore: boolean;
  readonly items: DocumentEditAttributionRangeResponse[];
  readonly nextCursor: string | null;
  readonly voidUpdateIds: readonly string[];
}

export interface DocumentCalendarBackfillProgress {
  readonly indexedCount: number;
  readonly totalCount: number;
}

export interface DocumentCalendarBackfillStatus
  extends DocumentCalendarBackfillProgress {
  readonly aborted: boolean;
  readonly indexedThisRun: number;
}

export interface DocumentSearchBackfillProgress {
  readonly indexedCount: number;
  readonly totalCount: number;
}

export interface DocumentSearchBackfillStatus
  extends DocumentSearchBackfillProgress {
  readonly aborted: boolean;
  readonly indexedThisRun: number;
}

export interface EnsureDocumentCalendarIndexOptions {
  readonly fresh?: boolean | undefined;
  readonly onProgress?:
    | ((progress: DocumentCalendarBackfillProgress) => void)
    | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface EnsureDocumentSearchIndexOptions {
  readonly fresh?: boolean | undefined;
  readonly onProgress?:
    | ((progress: DocumentSearchBackfillProgress) => void)
    | undefined;
  readonly signal?: AbortSignal | undefined;
}

export type CancelDocumentMoveResult =
  | { readonly cancelled: false }
  | {
      readonly cancelled: true;
      readonly linkedContainerIds: ReadonlyArray<string>;
      readonly mode: "reverted" | "reconciled_partial";
      readonly restoredContainerId: string | null;
    };

export interface CopyDocumentToContainerInput {
  readonly allowCrossOrganizationCopy?: boolean | undefined;
  readonly sourceLocalId: string;
  readonly targetContainerId: string;
}

export interface CopyDocumentToContainerResult {
  readonly localId: string;
  readonly skippedAttachmentNames: ReadonlyArray<string>;
  readonly summary: DocumentSummary;
}

export interface ContainerInfoInput {
  containerId: string;
  loadOrganizationGroups?:
    | (() => Promise<ReadonlyArray<OrganizationGroupSummary>>)
    | undefined;
  localContainerInfo?: LocalContainerInfoRecord | undefined;
  parentId?: string | null | undefined;
  remoteInfoMode?: ContainerInfoRemoteMode | undefined;
}

export interface DocumentInfoInput {
  attributionRequestKey?: string | undefined;
  localDocumentInfo?:
    | {
        readonly attachments: DocumentInfoAttachment[];
        readonly contentSnapshot: string | null;
        readonly local: DocumentInfoLocalDetails;
      }
    | undefined;
  localId: string;
  remoteInfoMode?: DocumentInfoRemoteMode | undefined;
}

export type MergeDocumentSummary = (nextDocument: DocumentSummary) => void;

export interface OpenContainerDocumentInput {
  readonly containerId: string | null;
  readonly createIfMissing?: DocumentStoreOpenOptions["createIfMissing"];
  readonly deferInitialUpdate?: boolean | undefined;
  readonly documentId?: string | null | undefined;
  readonly initialDocumentKind?: StoredDocumentKind | undefined;
  readonly initialRows?: DocumentStoreOpenOptions["initialRows"];
  readonly initialStructuredFields?: DocumentStoreOpenOptions["initialStructuredFields"];
  readonly initialText?: string | undefined;
  readonly localId: string;
  readonly remoteSyncMode?: DocumentStoreOpenOptions["remoteSyncMode"];
}

export interface ContainerDocumentLinkInput {
  readonly mergeDocumentSummary: MergeDocumentSummary;
  readonly note: DocumentSummary;
}

export interface MoveDocumentToContainerInput
  extends ContainerDocumentLinkInput {
  readonly expandNode: (nodeId: string) => void;
  readonly replaceLinkedContainers?: boolean | undefined;
  readonly setLinkedContainerIdsForDocument: SetLinkedContainerIdsForDocument;
  readonly sourceContainerId?: string | null | undefined;
  readonly targetContainerId: string;
}

export interface LinkDocumentToContainerInput
  extends ContainerDocumentLinkInput {
  readonly setLinkedContainerIdsForDocument: SetLinkedContainerIdsForDocument;
  readonly targetContainerId: string;
}

export interface UnlinkDocumentFromContainerInput
  extends ContainerDocumentLinkInput {
  readonly removedContainerId: string;
  readonly setLinkedContainerIdsForDocument: SetLinkedContainerIdsForDocument;
}

export interface SetActiveDocumentContainerInput
  extends ContainerDocumentLinkInput {
  readonly targetContainerId: string;
}

export interface PurgeDocumentInput {
  readonly note: DocumentSummary;
}

export interface PurgeDocumentResult {
  readonly documentId: string;
  readonly purgedAt: string;
  readonly reclaimedBlobStorageKeys: ReadonlyArray<string>;
}

export interface CancelDocumentMoveInput {
  readonly localId: string;
  readonly mergeDocumentSummary?: MergeDocumentSummary | undefined;
  readonly setLinkedContainerIdsForDocument?:
    | SetLinkedContainerIdsForDocument
    | undefined;
}

export interface ContainerDocumentLinks extends ContainerContentsStoreRuntime {
  cancelDocumentMove(
    input: CancelDocumentMoveInput,
  ): Promise<CancelDocumentMoveResult>;
  copyDocumentToContainer(
    input: CopyDocumentToContainerInput,
  ): Promise<CopyDocumentToContainerResult | null>;
  discardLocalOnlyDocument(localId: string): Promise<boolean>;
  discardOrphanedDocument(localId: string): Promise<boolean>;
  documentRuntime(containerId: string | null): DocumentsRuntime;
  openDocument(input: OpenContainerDocumentInput): DocumentStore;
  setActiveDocumentContainer(
    input: SetActiveDocumentContainerInput,
  ): Promise<DocumentSummary | null>;
  readonly canMutateDocumentLinks: boolean;
  readonly canMutateUnsyncedDocumentLinks: boolean;
  linkDocumentToContainer(
    input: LinkDocumentToContainerInput,
  ): Promise<DocumentSummary | null>;
  moveDocumentToContainer(
    input: MoveDocumentToContainerInput,
  ): Promise<{ linksChanged: boolean; note: DocumentSummary | null }>;
  purgeDocument(input: PurgeDocumentInput): Promise<PurgeDocumentResult | null>;
  unlinkDocumentFromContainer(
    input: UnlinkDocumentFromContainerInput,
  ): Promise<DocumentSummary | null>;
}

export interface ContainerContents {
  openTree(
    options?: ContainerContentsStoreOptions | undefined,
  ): ContainerContentsStore;
  documentQueries(): ContainerDocumentQueries;
  documentLinks(): ContainerDocumentLinks;
  discoverContainerDocuments(
    containerId: string,
    options?: {
      onPendingDiscovery?: (delayMs: number) => void;
    },
  ): Promise<ReadonlyArray<DocumentSummary> | null>;
  pullDocumentContent(input: {
    containerId: string;
    localId: string;
    documentId?: string | null | undefined;
  }): void;
  loadDocumentInfo(input: DocumentInfoInput): Promise<DocumentInfo>;
  /**
   * Who signed which operations. Reads with the same `requestKey` share an
   * answer that is still under way, which the server may have given before the
   * later read was asked for.
   */
  loadDocumentEditAttribution(
    documentId: string,
    requestKey?: string | undefined,
  ): Promise<DocumentEditAttributionResponse | null>;
  loadDocumentAttributionRanges(
    input: DocumentAttributionRangesInput,
  ): Promise<DocumentAttributionRangesPage>;
  listBlobInfo(input?: BlobInfoInput | undefined): Promise<BlobInfoList>;
  loadContainerInfo(input: ContainerInfoInput): Promise<ContainerInfo>;
  ensureDocumentCalendarIndex(
    options?: EnsureDocumentCalendarIndexOptions | undefined,
  ): Promise<DocumentCalendarBackfillStatus>;
  listCalendarSources(
    input: ListCalendarSourcesInput,
  ): Promise<ListCalendarSourcesResult>;
  queryCalendarItems(
    input: QueryCalendarItemsInput,
  ): Promise<QueryCalendarItemsResult>;
  searchCalendarItems(
    input: SearchCalendarItemsInput,
  ): Promise<SearchCalendarItemsResult>;
  ensureDocumentSearchIndex(
    options?: EnsureDocumentSearchIndexOptions | undefined,
  ): Promise<DocumentSearchBackfillStatus>;
  searchDocuments(input: DocumentSearchInput): Promise<DocumentSearchResult>;
  workflowRuntime(): ContainerContentsStoreRuntime;
}
