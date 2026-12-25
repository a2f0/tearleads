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
  EngineWasmPullDocumentPageInput,
} from "@tearleads/core/engine-wasm";

export type CoLocatedRustEngineQueryRequest =
  | {
      readonly id: number;
      readonly method: "bootstrapLocalRootContainer";
      readonly containerId?: string;
      readonly organizationId?: string;
    }
  | {
      readonly id: number;
      readonly method: "getBoundUserId";
      readonly identityTrustDomain: string;
      readonly signingKeyFingerprint: string;
    }
  | {
      readonly id: number;
      readonly method: "getOrganizationRoot";
      readonly input: EngineOrganizationRootInput;
    }
  | {
      readonly id: number;
      readonly method: "setIdentityAccountBinding";
      readonly input: EngineSetIdentityAccountBindingInput;
    }
  | { readonly id: number; readonly method: "getDatabaseCharacteristics" }
  | {
      readonly id: number;
      readonly method: "listLocalOrganizations";
      readonly requesterUserId?: string;
    }
  | {
      readonly id: number;
      readonly method: "listAllDocuments";
      readonly options?: EngineListAllDocumentsOptions;
    }
  | {
      readonly id: number;
      readonly method: "listItemWindow";
      readonly input: EngineListItemWindowInput;
    }
  | {
      readonly id: number;
      readonly method: "digestDocuments";
      readonly options?: EngineDigestDocumentsOptions;
    }
  | { readonly id: number; readonly method: "digestDocumentFolders" }
  | {
      readonly id: number;
      readonly method: "loadDocumentSummary";
      readonly localId: string;
      readonly requireHydrated?: boolean;
    }
  | {
      readonly id: number;
      readonly method: "findDocumentSummary";
      readonly documentId: string;
      readonly options?: EngineFindDocumentSummaryOptions;
    }
  | {
      readonly id: number;
      readonly method: "listDocumentFinalVoidUpdateIds";
      readonly documentId: string;
    }
  | {
      readonly id: number;
      readonly method: "searchDocumentsDetailed";
      readonly options: EngineSearchDocumentsDetailedInput;
    }
  | {
      readonly id: number;
      readonly method: "queryCalendarDetailed";
      readonly options: EngineQueryCalendarDetailedInput;
    }
  | {
      readonly id: number;
      readonly method: "listCalendarSources";
      readonly options?: EngineListCalendarSourcesInput;
    }
  | {
      readonly id: number;
      readonly method: "listPendingWrites";
      readonly limit?: number;
      readonly withLeavers?: boolean;
    }
  | {
      readonly id: number;
      readonly method: "confirmHeldPlace";
      readonly input: EngineConfirmHeldPlaceInput;
    }
  | {
      readonly id: number;
      readonly method: "dismissLocalSyncNotice";
      readonly noticeId: string;
    }
  | {
      readonly id: number;
      readonly method: "getBlobThumbnail";
      readonly storageKey: string;
    }
  | {
      readonly id: number;
      readonly method: "recordBlobThumbnail";
      readonly storageKey: string;
      readonly status: EngineBlobThumbnailStatus;
      readonly mimeType: string | null;
    }
  | {
      readonly id: number;
      readonly method: "deleteBlobThumbnail";
      readonly storageKey: string;
    }
  | {
      readonly id: number;
      readonly method: "listBlobsNeedingThumbnails";
      readonly after?: string | null;
      readonly limit?: number;
    }
  | {
      readonly id: number;
      readonly method: "listContactIdentityCandidates";
      readonly options?: EngineListContactIdentityCandidatesOptions;
    }
  | {
      readonly id: number;
      readonly method: "syncRequestDocumentSync";
      readonly localId: string;
      readonly documentId: string;
      readonly ifNeeded?: boolean;
    }
  | {
      readonly id: number;
      readonly method: "syncRequestAttachmentSync";
      readonly localId: string;
      readonly documentId: string;
    }
  | {
      readonly id: number;
      readonly method: "syncWantGroupNames";
      readonly organizationId: string;
    }
  | {
      readonly id: number;
      readonly method: "syncPullDocumentPage";
      readonly frontier: EngineWasmPullDocumentPageInput;
    }
  | {
      readonly id: number;
      readonly method: "syncFetchPurgeProof";
      readonly documentId: string;
      readonly checkpointManifestHash?: string;
    }
  | {
      readonly id: number;
      readonly method: "syncQueryContainerProjections";
      readonly containerIds: ReadonlyArray<string>;
      readonly includeMetadataDocument?: boolean;
    }
  | {
      readonly id: number;
      readonly method: "syncListDocumentAttachments";
      readonly documentId: string;
    };

type OmitQueryRequestId<T> = T extends { readonly id: number }
  ? Omit<T, "id">
  : never;

export type CoLocatedRustEngineQueryCommand =
  OmitQueryRequestId<CoLocatedRustEngineQueryRequest>;

export type CoLocatedRustEngineQueryResultPayload =
  | {
      readonly kind: "localRootBootstrapped";
      readonly result: EngineBootstrapLocalRootResult;
    }
  | {
      readonly kind: "boundUserId";
      readonly userId: string | null;
    }
  | {
      readonly kind: "organizationRoot";
      readonly root: EngineOrganizationRootResult;
    }
  | {
      readonly kind: "identityAccountBinding";
      readonly binding: EngineIdentityAccountBindingResult;
    }
  | {
      readonly kind: "databaseCharacteristics";
      readonly characteristics: EngineDatabaseCharacteristicsResult;
    }
  | {
      readonly kind: "localOrganizations";
      readonly organizations: ReadonlyArray<EngineLocalOrganizationSummary>;
    }
  | {
      readonly kind: "allDocuments";
      readonly result: EngineListAllDocumentsResult;
    }
  | {
      readonly kind: "itemWindow";
      readonly result: EngineListItemWindowResult;
    }
  | {
      readonly kind: "documentDigests";
      readonly shards: ReadonlyArray<EngineDocumentShardDigest>;
    }
  | {
      readonly kind: "documentFolderDigests";
      readonly folders: ReadonlyArray<EngineDocumentFolderDigest>;
    }
  | {
      readonly kind: "documentSummary";
      readonly document: EngineWasmDocumentSummary | null;
    }
  | {
      readonly kind: "documentFinalVoidUpdateIds";
      readonly updateIds: ReadonlyArray<string>;
    }
  | {
      readonly kind: "searchDocumentsDetailed";
      readonly result: EngineSearchDocumentsDetailedResult;
    }
  | {
      readonly kind: "calendarDetailed";
      readonly result: EngineQueryCalendarDetailedResult;
    }
  | {
      readonly kind: "calendarSources";
      readonly result: EngineListCalendarSourcesResult;
    }
  | {
      readonly kind: "pendingWrites";
      readonly result: EnginePendingWritesResult;
    }
  | {
      readonly kind: "heldPlaceConfirmed";
      readonly result: EngineConfirmHeldPlaceResult;
    }
  | {
      readonly kind: "localSyncNoticeDismissed";
      readonly result: EngineDismissLocalSyncNoticeResult;
    }
  | {
      readonly kind: "blobThumbnail";
      readonly thumbnail: EngineBlobThumbnailRecord | null;
    }
  | {
      readonly kind: "blobThumbnailDeleted";
      readonly storageKey: string;
      readonly deleted: boolean;
    }
  | {
      readonly kind: "blobsNeedingThumbnails";
      readonly result: EngineBlobsNeedingThumbnailsResult;
    }
  | {
      readonly kind: "contactIdentityCandidates";
      readonly candidates: ReadonlyArray<EngineContactIdentityCandidate>;
    };
