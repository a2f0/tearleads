import type {
  EngineBlobsNeedingThumbnailsResult,
  EngineBlobThumbnailRecord,
  EngineBlobThumbnailStatus,
  EngineBootstrapLocalRootResult,
  EngineConfirmHeldPlaceInput,
  EngineConfirmHeldPlaceResult,
  EngineContactIdentityCandidate,
  EngineDatabaseCharacteristicsResult,
  EngineDigestDocumentsOptions,
  EngineDismissLocalSyncNoticeResult,
  EngineDocumentFolderDigest,
  EngineDocumentShardDigest,
  EngineDocumentSyncState,
  EngineFindDocumentSummaryOptions,
  EngineIdentityAccountBindingResult,
  EngineListAllDocumentsOptions,
  EngineListAllDocumentsResult,
  EngineListCalendarSourcesInput,
  EngineListCalendarSourcesResult,
  EngineListContactIdentityCandidatesOptions,
  EngineListItemWindowInput,
  EngineListItemWindowResult,
  EngineLocalOrganizationSummary,
  EngineOrganizationRootInput,
  EngineOrganizationRootResult,
  EnginePendingWritesResult,
  EngineQueryCalendarDetailedInput,
  EngineQueryCalendarDetailedResult,
  EngineSearchDocumentsDetailedInput,
  EngineSearchDocumentsDetailedResult,
  EngineSetIdentityAccountBindingInput,
  EngineWasmDocumentSummary,
} from "@tearleads/core/engine-wasm";
import type {
  EngineCommandOf,
  EngineRequestOf,
  EngineResultOf,
  WithoutRequestId,
} from "./engineMessageTypes";

/** Asks sync for one thing, and steps it. */
interface SyncRequestFields {
  readonly syncRequestDocumentSync: {
    readonly localId: string;
    readonly documentId: string;
    readonly ifNeeded?: boolean;
  };
  readonly syncRequestAttachmentSync: {
    readonly localId: string;
    readonly documentId: string;
  };
  readonly syncWantGroupNames: { readonly organizationId: string };
}

/** The identity of the store, and searches. */
interface IdentityQueryFields {
  readonly bootstrapLocalRootContainer: {
    readonly containerId?: string;
    readonly organizationId?: string;
  };
  readonly getBoundUserId: {
    readonly identityTrustDomain: string;
    readonly signingKeyFingerprint: string;
  };
  readonly getOrganizationRoot: { readonly input: EngineOrganizationRootInput };
  readonly setIdentityAccountBinding: {
    readonly input: EngineSetIdentityAccountBindingInput;
  };
  readonly getDatabaseCharacteristics: unknown;
  readonly listLocalOrganizations: unknown;
  readonly loadDocumentSummary: {
    readonly localId: string;
    readonly requireHydrated?: boolean;
  };
  readonly findDocumentSummary: {
    readonly documentId: string;
    readonly options?: EngineFindDocumentSummaryOptions;
  };
  readonly searchDocumentsDetailed: {
    readonly options: EngineSearchDocumentsDetailedInput;
  };
  readonly queryCalendarDetailed: {
    readonly options: EngineQueryCalendarDetailedInput;
  };
  readonly listCalendarSources: {
    readonly options?: EngineListCalendarSourcesInput;
  };
}

/** Lists of documents. */
interface DocumentListFields {
  readonly listAllDocuments: {
    readonly options?: EngineListAllDocumentsOptions;
  };
  readonly listItemWindow: { readonly input: EngineListItemWindowInput };
  readonly digestDocuments: { readonly options?: EngineDigestDocumentsOptions };
  readonly digestDocumentFolders: unknown;
  readonly listDocumentFinalVoidUpdateIds: { readonly documentId: string };
}

/** What waits for sync, and thumbnails. */
interface QueueAndThumbnailFields {
  readonly listPendingWrites: {
    readonly limit?: number;
    readonly withLeavers?: boolean;
  };
  readonly loadDocumentSyncState: { readonly localId: string };
  readonly confirmHeldPlace: { readonly input: EngineConfirmHeldPlaceInput };
  readonly dismissLocalSyncNotice: { readonly noticeId: string };
  readonly getBlobThumbnail: { readonly storageKey: string };
  readonly recordBlobThumbnail: {
    readonly storageKey: string;
    readonly status: EngineBlobThumbnailStatus;
    readonly mimeType: string | null;
    readonly rendererVersion?: number;
  };
  readonly deleteBlobThumbnail: { readonly storageKey: string };
  readonly clearBlobThumbnails: unknown;
  readonly listBlobsNeedingThumbnails: {
    readonly after?: string | null;
    readonly limit?: number;
    readonly rendererVersion?: number;
  };
  readonly listContactIdentityCandidates: {
    readonly options?: EngineListContactIdentityCandidatesOptions;
  };
}

export type CoLocatedRustEngineQueryRequest =
  | EngineRequestOf<SyncRequestFields>
  | EngineRequestOf<IdentityQueryFields>
  | EngineRequestOf<DocumentListFields>
  | EngineRequestOf<QueueAndThumbnailFields>;

export type CoLocatedRustEngineQueryCommand =
  WithoutRequestId<CoLocatedRustEngineQueryRequest>;

interface QueryResultFields {
  readonly localRootBootstrapped: {
    readonly result: EngineBootstrapLocalRootResult;
  };
  readonly allDocuments: { readonly result: EngineListAllDocumentsResult };
  readonly itemWindow: { readonly result: EngineListItemWindowResult };
  readonly searchDocumentsDetailed: {
    readonly result: EngineSearchDocumentsDetailedResult;
  };
  readonly calendarDetailed: {
    readonly result: EngineQueryCalendarDetailedResult;
  };
  readonly calendarSources: {
    readonly result: EngineListCalendarSourcesResult;
  };
  readonly pendingWrites: { readonly result: EnginePendingWritesResult };
  readonly heldPlaceConfirmed: {
    readonly result: EngineConfirmHeldPlaceResult;
  };
  readonly localSyncNoticeDismissed: {
    readonly result: EngineDismissLocalSyncNoticeResult;
  };
  readonly boundUserId: { readonly userId: string | null };
  readonly organizationRoot: { readonly root: EngineOrganizationRootResult };
  readonly identityAccountBinding: {
    readonly binding: EngineIdentityAccountBindingResult;
  };
  readonly databaseCharacteristics: {
    readonly characteristics: EngineDatabaseCharacteristicsResult;
  };
  readonly localOrganizations: {
    readonly organizations: ReadonlyArray<EngineLocalOrganizationSummary>;
  };
  readonly documentDigests: {
    readonly shards: ReadonlyArray<EngineDocumentShardDigest>;
  };
  readonly documentFolderDigests: {
    readonly folders: ReadonlyArray<EngineDocumentFolderDigest>;
  };
  readonly documentSummary: {
    readonly document: EngineWasmDocumentSummary | null;
  };
  readonly documentFinalVoidUpdateIds: {
    readonly updateIds: ReadonlyArray<string>;
  };
  readonly documentSyncState: { readonly state: EngineDocumentSyncState };
  readonly blobThumbnail: {
    readonly thumbnail: EngineBlobThumbnailRecord | null;
  };
  readonly blobThumbnailDeleted: {
    readonly storageKey: string;
    readonly deleted: boolean;
  };
  readonly blobThumbnailsCleared: { readonly clearedCount: number };
  readonly blobsNeedingThumbnails: {
    readonly result: EngineBlobsNeedingThumbnailsResult;
  };
  readonly contactIdentityCandidates: {
    readonly candidates: ReadonlyArray<EngineContactIdentityCandidate>;
  };
}

export type CoLocatedRustEngineQueryResultPayload =
  EngineResultOf<QueryResultFields>;

export type IdentityQueryCommand = EngineCommandOf<IdentityQueryFields>;
export type DocumentListCommand = EngineCommandOf<DocumentListFields>;
export type QueueAndThumbnailCommand = EngineCommandOf<QueueAndThumbnailFields>;
