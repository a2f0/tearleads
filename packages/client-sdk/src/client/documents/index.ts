import type { StoredDocumentKind } from "../../data/documents/documentKindTypes";
import type {
  DiscoveredDocumentInput,
  DocumentSummary,
} from "../../data/documents/documentSummary";
import type {
  DocumentStore,
  DocumentStoreOpenOptions,
  PersistedDocumentListener,
  SeededDocumentInput,
} from "../../stores/documents/types";
import type {
  DocumentFoundingUpdate,
  DocumentHistory,
  DocumentHistoryVerification,
  DocumentHistoryVerificationOptions,
} from "../../workflows/documents/history/documentHistoryTypes";
import type { DocumentsRuntime } from "../../workflows/shared/shellRuntimeTypes";

export type {
  DocumentAttachmentStatus,
  DocumentAttachmentUpload,
  DocumentContextValue,
  DocumentStore,
  PersistedDocumentListener,
  SeededDocumentInput,
} from "../../stores/documents/types";
export type {
  DocumentFoundingUpdate,
  DocumentHistory,
  DocumentHistoryChange,
  DocumentHistoryStop,
  DocumentHistoryVerification,
  DocumentHistoryVerificationOptions,
  DocumentHistoryVerificationProgress,
  DocumentHistoryVerificationReport,
  DocumentHistoryVerificationUnavailable,
  DocumentHistoryVerifiedRange,
  DocumentHistoryVersion,
  DocumentHistoryView,
} from "../../workflows/documents/history/documentHistoryTypes";
export type { DocumentsRuntime } from "../../workflows/shared/shellRuntimeTypes";

export type DocumentSortDirection = "asc" | "desc";
export type DocumentSortKey = "kind" | "title" | "updated";

export interface DocumentSort {
  readonly direction: DocumentSortDirection;
  readonly key: DocumentSortKey;
}

export interface ListDocumentsInput {
  readonly containerId?: string | null | undefined;
  readonly documentKind?: StoredDocumentKind | undefined;
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
  readonly sort?: DocumentSort | undefined;
}

export interface DocumentList {
  readonly rows: ReadonlyArray<DocumentSummary>;
  readonly totalCount: number;
}

export interface OpenDocumentInput {
  readonly containerId?: string | null | undefined;
  readonly documentId?: string | null | undefined;
  readonly initialDocumentKind?: StoredDocumentKind | undefined;
  readonly initialRows?: DocumentStoreOpenOptions["initialRows"];
  readonly initialStructuredFields?: DocumentStoreOpenOptions["initialStructuredFields"];
  readonly initialText?: string | undefined;
  readonly localId?: string | undefined;
}

export interface OpenDocumentOptions {
  readonly createIfMissing?: boolean | undefined;
  readonly deferRuntimeUpdate?: boolean | undefined;
  readonly remoteSyncMode?: "on-demand" | "startup" | undefined;
  readonly workflowRuntime?: DocumentsRuntime | undefined;
}

export interface RetryDocumentDownloadInput {
  readonly documentId: string;
  readonly localId: string;
}

export interface DocumentSubscriptionOptions {
  readonly containerId?: string | null | undefined;
}

export interface Documents {
  createSeeded(
    input: SeededDocumentInput,
  ): Promise<DiscoveredDocumentInput | "purged">;
  delete(localId: string): Promise<boolean>;
  findLocalIdByDocumentId(documentId: string): Promise<string | null>;
  list(input?: ListDocumentsInput | undefined): Promise<DocumentList | null>;
  open(
    input?: OpenDocumentInput | undefined,
    options?: OpenDocumentOptions | undefined,
  ): DocumentStore;
  openHistory(localId: string): Promise<DocumentHistory | null>;
  readFoundingUpdate(localId: string): Promise<DocumentFoundingUpdate | null>;
  retryDownload(input: RetryDocumentDownloadInput): Promise<boolean>;
  subscribe(
    listener: PersistedDocumentListener,
    options?: DocumentSubscriptionOptions | undefined,
  ): () => void;
  verifyHistory(
    localId: string,
    options?: DocumentHistoryVerificationOptions | undefined,
  ): Promise<DocumentHistoryVerification | null>;
  workflowRuntime(containerId?: string | null | undefined): DocumentsRuntime;
}
