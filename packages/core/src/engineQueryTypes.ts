import type {
  EngineListItemWindowInput,
  EngineListItemWindowResult,
} from "./engineItemWindow";
import type {
  EngineLocalIntentSummary,
  EngineWasmCalendarItem,
  EngineWasmDocumentSummary,
} from "./engineWasmTypes";

export interface EngineBootstrapLocalRootResult {
  readonly containerId: string;
  readonly created: boolean;
}

export interface EngineSetIdentityAccountBindingInput {
  readonly identityTrustDomain: string;
  readonly userId: string;
  readonly signingPublicKeyBase64: string;
  readonly encapsulationPublicKeyBase64: string;
  readonly provenance?: "observed" | "link" | "self";
  readonly firstSeenAt?: string;
}

export interface EngineIdentityAccountBindingResult {
  readonly identityTrustDomain: string;
  readonly userId: string;
  readonly signingKeyFingerprint: string;
  readonly encapsulationKeyFingerprint: string;
  readonly provenance: "observed" | "link" | "self";
  readonly firstSeenAt: string;
  /** What an identity link to this user names. */
  readonly bundleFingerprint: string;
}

export interface EngineDatabaseTableCharacteristic {
  readonly name: string;
  readonly rowCount: number;
}

export interface EngineDatabaseCharacteristicsResult {
  readonly tableCount: number;
  readonly totalRowCount: number;
  readonly tables: ReadonlyArray<EngineDatabaseTableCharacteristic>;
}

export interface EngineLocalOrganizationSummary {
  readonly organizationId: string;
  readonly paused: boolean;
  readonly profileDocumentId: string | null;
  readonly memberGroupId: string | null;
  readonly organizationStateVersion: number | null;
  readonly organizationKeyEpoch: number | null;
  readonly organizationMemberCount: number | null;
  readonly containerCount: number;
  readonly appliedCursor: string | null;
  readonly updatedAt: string | null;
}

export type EngineListAllDocumentsSort =
  | "updated_desc"
  | "updated_asc"
  | "modified_desc"
  | "modified_asc"
  | "title_asc"
  | "title_desc"
  | "name_asc"
  | "name_desc"
  | "kind_asc"
  | "type_asc";

export interface EngineListAllDocumentsOptions {
  readonly containerId?: string;
  readonly documentKind?: string;
  readonly organizationId?: string;
  readonly sort?: EngineListAllDocumentsSort;
  readonly offset?: number;
  readonly limit?: number;
  readonly requireHydrated?: boolean;
  /** Only the documents of these shards, as `digestDocuments` names them. */
  readonly shards?: ReadonlyArray<string>;
}

export interface EngineDigestDocumentsOptions {
  readonly containerId?: string;
  readonly documentKind?: string;
}

/** A document stays in one shard for good. */
export interface EngineDocumentShardDigest {
  /** Changes with anything that a document summary shows. */
  readonly content: string;
  readonly documentCount: number;
  readonly shard: string;
}

/** A document linked into several containers counts in each of them. */
export interface EngineDocumentFolderDigest {
  /** Null for the documents that no container holds. */
  readonly containerId: string | null;
  readonly documentCount: number;
  /**
   * Changes also when a document gets its remote ID, or when its own place
   * becomes a link or the other way round.
   */
  readonly identities: string;
  /** Changes only when a document enters or leaves. */
  readonly members: string;
}

export interface EngineFindDocumentSummaryOptions {
  /** Only a document in this container, as its place or as a link. */
  readonly containerId?: string;
  readonly requireHydrated?: boolean;
}

export interface EngineListAllDocumentsResult {
  readonly documents: ReadonlyArray<EngineWasmDocumentSummary>;
  /**
   * The fingerprints of the shards that the caller named, as they were when
   * `documents` were read.
   */
  readonly shards: ReadonlyArray<EngineDocumentShardDigest>;
  /** How many match. More than `documents` holds means this is a page. */
  readonly totalCount: number;
}

export interface EngineQueryScopeInput {
  readonly scope?:
    | "global"
    | "folder"
    | {
        readonly kind: "global" | "folder";
        readonly containerId?: string;
        readonly includeSubfolders?: boolean;
        readonly includeTrash?: boolean;
        readonly trashContainerIds?: ReadonlyArray<string>;
        readonly organizationId?: string | null;
      };
  readonly containerId?: string;
  readonly includeSubfolders?: boolean;
  readonly includeTrash?: boolean;
  readonly trashContainerIds?: ReadonlyArray<string>;
  readonly organizationId?: string;
  readonly currentOrganizationId?: string;
  readonly visibleSystemSlots?: ReadonlyArray<string>;
}

export interface EngineSearchDocumentsDetailedInput
  extends EngineQueryScopeInput {
  readonly query: string;
  readonly limit?: number;
  readonly offset?: number;
  readonly allowEmptyQuery?: boolean;
  readonly documentKinds?: ReadonlyArray<string>;
  readonly itemKinds?: ReadonlyArray<"container" | "document">;
  readonly sort?:
    | "relevance"
    | "modified"
    | "name"
    | "type"
    | {
        readonly key: "relevance" | "modified" | "name" | "type";
        readonly direction: "asc" | "desc";
      };
}

export type EngineSearchResultItem =
  | (EngineWasmDocumentSummary & { readonly itemKind: "document" })
  | {
      readonly itemKind: "container";
      readonly id: string;
      readonly parentId: string | null;
      readonly organizationId: string;
      readonly title: string;
      readonly icon: string | null;
      readonly updatedAt: string;
    };

export interface EngineSearchDocumentsDetailedResult {
  readonly localIds: ReadonlyArray<string>;
  readonly items: ReadonlyArray<EngineSearchResultItem>;
  readonly totalCount: number;
  readonly unhydratedDocumentCount: number;
}

export interface EngineCalendarSourceSummary {
  readonly localId: string;
  readonly documentId: string | null;
  readonly containerId: string | null;
  readonly containerName: string;
  readonly organizationId: string;
  readonly title: string;
  readonly color: string | null;
  readonly description: string | null;
  readonly timeZone: string | null;
  readonly canWrite: boolean;
  readonly linkedContainerCount: number;
  readonly updatedAt: string;
}

export interface EngineListCalendarSourcesInput extends EngineQueryScopeInput {
  readonly documentKinds?: ReadonlyArray<string>;
}

export interface EngineListCalendarSourcesResult {
  readonly sources: ReadonlyArray<EngineCalendarSourceSummary>;
  readonly unhydratedDocumentCount: number;
}

export interface EngineQueryCalendarDetailedInput
  extends EngineQueryScopeInput {
  readonly startDate: string;
  readonly endDate: string;
  readonly documentKinds?: ReadonlyArray<string>;
  readonly categories?: ReadonlyArray<string>;
  readonly sourceLocalIds?: ReadonlyArray<string>;
  readonly excludedSourceLocalIds?: ReadonlyArray<string>;
}

export interface EngineQueryCalendarDetailedResult {
  readonly items: ReadonlyArray<EngineWasmCalendarItem>;
  readonly sources: ReadonlyArray<EngineCalendarSourceSummary>;
  readonly unhydratedDocumentCount: number;
}

/** A try that failed and is simply repeated, as after a 5xx. It is no refusal. */
export interface EngineFailedTry {
  readonly error: string;
  readonly failedAt: string;
}

export interface EnginePendingQueuedUpdateItem {
  readonly appKind: string;
  readonly localId: string;
  readonly documentId: string | null;
  readonly containerId: string | null;
  readonly documentKind: string | null;
  readonly title: string | null;
  readonly updateCount: number;
  readonly oldestCreatedAt: string | null;
  readonly newestCreatedAt: string | null;
  readonly syncFailureCode: string | null;
  readonly syncFailureMessage: string | null;
  /** When the last attempt failed. */
  readonly syncFailureAttemptedAt: string | null;
  readonly lastTry: EngineFailedTry | null;
  readonly organizationId: string | null;
}

export interface EnginePendingAttachmentUploadItem {
  readonly localId: string;
  readonly slotId: string;
  readonly name: string;
  readonly mimeType: string | null;
  readonly byteLength: number;
  readonly createdAt: string;
  readonly requeued: boolean;
  readonly documentId: string | null;
  readonly containerId: string | null;
  readonly title: string | null;
  readonly syncFailureCode: string | null;
  readonly lastTry: EngineFailedTry | null;
  readonly organizationId: string | null;
}

/** Something that has to leave a folder on the server before that folder is moved. */
export interface EnginePendingLeaver {
  readonly isFolder: boolean;
  /** Its name on this device, if there is one. */
  readonly name: string | null;
  /** How many more have to leave. */
  readonly others: number;
}

export interface EnginePendingLocalIntentItem extends EngineLocalIntentSummary {
  readonly lastTry: EngineFailedTry | null;
  /** Of a folder's move that is kept back: what it waits for. */
  readonly leaver: EnginePendingLeaver | null;
  /** The organization of the target folder. */
  readonly organizationId: string | null;
}

export interface EnginePendingHeldPlace {
  readonly appKind: string;
  readonly localId: string;
  readonly heldPath: string;
  readonly containerIds: ReadonlyArray<string>;
  readonly containerNames: ReadonlyArray<string>;
}

export interface EngineConfirmHeldPlaceInput {
  readonly appKind: string;
  readonly localId: string;
  readonly heldPath: string;
}

export interface EngineConfirmHeldPlaceResult {
  readonly confirmed: boolean;
}

export interface EngineListPendingWritesInput {
  readonly limit?: number;
  /** Whether to work out what each folder waits for that is not moved yet. */
  readonly withLeavers?: boolean;
}

export interface EnginePendingWritesResult {
  readonly queuedUpdates: ReadonlyArray<EnginePendingQueuedUpdateItem>;
  readonly pendingAttachments: ReadonlyArray<EnginePendingAttachmentUploadItem>;
  readonly localIntents: ReadonlyArray<EnginePendingLocalIntentItem>;
  readonly orphanedDocumentCount: number;
  readonly orphanedDocumentIds: ReadonlyArray<string>;
  readonly retainedRecoveryFolderCount: number;
  readonly retainedRecoveryFolderIds: ReadonlyArray<string>;
  readonly totalCount: number;
  readonly heldPlaces: ReadonlyArray<EnginePendingHeldPlace>;
  readonly leaversError?: string | null;
}

export interface EngineDismissLocalSyncNoticeResult {
  readonly id: string;
  readonly dismissed: boolean;
}

export type EngineBlobThumbnailStatus = "ready" | "unrenderable" | "retryable";

export interface EngineRecordBlobThumbnailInput {
  readonly storageKey: string;
  readonly status: EngineBlobThumbnailStatus;
  readonly mimeType: string | null;
  readonly rendererVersion?: number;
}

export interface EngineBlobThumbnailRecord {
  readonly storageKey: string;
  readonly status: EngineBlobThumbnailStatus;
  readonly mimeType: string | null;
  readonly rendererVersion: number;
  readonly attemptCount: number;
  readonly nextRetryAtMs: number | null;
}

export interface EngineClearBlobThumbnailsResult {
  readonly clearedCount: number;
}

export interface EngineBlobThumbnailCandidate {
  readonly storageKey: string;
  readonly mimeType: string;
  readonly byteLength: number;
}

export interface EngineListBlobsNeedingThumbnailsOptions {
  readonly after?: string | null;
  readonly limit?: number;
  readonly rendererVersion?: number;
}

export interface EngineBlobsNeedingThumbnailsResult {
  readonly candidates: ReadonlyArray<EngineBlobThumbnailCandidate>;
  readonly totalCount: number;
}

export interface EngineListContactIdentityCandidatesOptions {
  readonly userId?: string;
  readonly alias?: string;
  readonly documentId?: string;
  readonly localIds?: ReadonlyArray<string>;
  readonly limit?: number;
}

export interface EngineContactIdentityCandidate {
  readonly localId: string;
  readonly documentId: string | null;
  readonly containerId: string | null;
  readonly recoveryDocumentId: string | null;
  readonly userId: string | null;
  readonly firstName: string | null;
  readonly lastName: string | null;
  readonly nickname: string | null;
  readonly encapsulationPublicKey: string | null;
  readonly isSelf: boolean;
  readonly updatedAt: string | null;
}

export interface EngineOrganizationRootInput {
  readonly identityTrustDomain: string;
  readonly organizationId: string | null;
  /** Set for the user's own organization: only a root this user signed counts. */
  readonly ownerUserId: string | null;
}

export interface EngineOrganizationRootResult {
  /** The organization's root as this install has verified it, or null. */
  readonly rootContainerId: string | null;
  /**
   * The root made on this install before it belonged to an organization. When
   * none is asked for, the verified root of this install's user goes first.
   */
  readonly localRootContainerId: string | null;
}

export interface EngineQueryMethods {
  bootstrapLocalRootContainer(options?: {
    readonly containerId?: string;
    readonly organizationId?: string;
  }): EngineBootstrapLocalRootResult;
  getBoundUserId(
    identityTrustDomain: string,
    signingKeyFingerprint: string,
  ): string | null;
  getOrganizationRoot(
    input: EngineOrganizationRootInput,
  ): EngineOrganizationRootResult;
  setIdentityAccountBinding(
    input: EngineSetIdentityAccountBindingInput,
  ): EngineIdentityAccountBindingResult;
  getDatabaseCharacteristics(): EngineDatabaseCharacteristicsResult;
  listLocalOrganizations(
    requesterUserId?: string,
  ): ReadonlyArray<EngineLocalOrganizationSummary>;
  listAllDocuments(
    options?: EngineListAllDocumentsOptions,
  ): EngineListAllDocumentsResult;
  /** One page of what a folder shows, sorted and counted by the engine. */
  listItemWindow(input: EngineListItemWindowInput): EngineListItemWindowResult;
  digestDocuments(
    options?: EngineDigestDocumentsOptions,
  ): ReadonlyArray<EngineDocumentShardDigest>;
  digestDocumentFolders(): EngineDocumentFolderDigest[];
  loadDocumentSummary(
    localId: string,
    options?: { readonly requireHydrated?: boolean },
  ): EngineWasmDocumentSummary | null;
  /** The local row of one remote document, of any kind. */
  findDocumentSummary(
    documentId: string,
    options?: EngineFindDocumentSummaryOptions,
  ): EngineWasmDocumentSummary | null;
  /** Final void update IDs recorded by the active judge for one remote document. */
  listDocumentFinalVoidUpdateIds(documentId: string): string[];
  searchDocumentsDetailed(
    options: EngineSearchDocumentsDetailedInput,
  ): EngineSearchDocumentsDetailedResult;
  queryCalendarDetailed(
    options: EngineQueryCalendarDetailedInput,
  ): EngineQueryCalendarDetailedResult;
  listCalendarSources(
    options?: EngineListCalendarSourcesInput,
  ): EngineListCalendarSourcesResult;
  listPendingWrites(
    options?: EngineListPendingWritesInput,
  ): EnginePendingWritesResult;
  confirmHeldPlace(
    input: EngineConfirmHeldPlaceInput,
  ): EngineConfirmHeldPlaceResult;
  dismissLocalSyncNotice(id: string): EngineDismissLocalSyncNoticeResult;
  getBlobThumbnail(storageKey: string): EngineBlobThumbnailRecord | null;
  recordBlobThumbnail(
    input: EngineRecordBlobThumbnailInput,
  ): EngineBlobThumbnailRecord;
  deleteBlobThumbnail(storageKey: string): {
    readonly storageKey: string;
    readonly deleted: boolean;
  };
  clearBlobThumbnails(): EngineClearBlobThumbnailsResult;
  listBlobsNeedingThumbnails(
    options?: EngineListBlobsNeedingThumbnailsOptions,
  ): EngineBlobsNeedingThumbnailsResult;
  listContactIdentityCandidates(
    options?: EngineListContactIdentityCandidatesOptions,
  ): ReadonlyArray<EngineContactIdentityCandidate>;
}
