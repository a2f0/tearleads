import type { EngineWasmSyncStatus } from "../engine-wasm/engineWasmSyncTypes";
import type { EngineWasmSaveDocumentResult } from "../engine-wasm/engineWasmTypes";
import type { EngineProjectionContainerNode } from "./engineWorkflowTypes";

export interface EngineCreateChildContainerInput {
  readonly parentId: string;
  readonly organizationId?: string;
  readonly name: string;
  readonly icon?: string | null;
  readonly systemSlot?: string | null;
  readonly containerId?: string;
  readonly deferRemoteSync?: boolean;
  readonly awaitParentListing?: boolean;
  /** Ignored by engine hosts; the host's configured `runtimePeerSeed` always wins. */
  readonly runtimePeerSeed?: string;
  readonly userId?: string;
}

export interface EngineCreateChildContainerResult {
  readonly container: EngineProjectionContainerNode;
  readonly intentEnqueued: boolean;
}

export interface EngineEnsureSystemContainerInput {
  readonly parentId: string;
  readonly organizationId: string;
  readonly systemSlot: string;
  /**
   * A folder that this device made for the role before it knew the account's. It takes the role
   * if no folder has it, and folds into the one that has it otherwise.
   */
  readonly localCopyId?: string;
  readonly name: string;
  readonly icon?: string | null;
  readonly deferRemoteSync?: boolean;
  readonly promoteLocalOnly?: boolean;
  readonly awaitParentListing?: boolean;
  /** Ignored by engine hosts; the host's configured `runtimePeerSeed` always wins. */
  readonly runtimePeerSeed?: string;
  readonly userId?: string;
}

export interface EngineEnsureSystemContainerResult {
  readonly container: EngineProjectionContainerNode;
  readonly created: boolean;
  readonly promoted: boolean;
  readonly intentEnqueued: boolean;
  readonly metadataUpdated: boolean;
  /** Documents moved into the folder: those of the local copy, or those that waited for it. */
  readonly documentsMoved: boolean;
}

export interface EngineRenameContainerInput {
  readonly containerId: string;
  readonly name: string;
  /** Ignored by engine hosts; the host's configured `runtimePeerSeed` always wins. */
  readonly runtimePeerSeed?: string;
  readonly userId?: string;
}

export interface EngineSetContainerIconInput {
  readonly containerId: string;
  readonly icon?: string | null;
  /** Ignored by engine hosts; the host's configured `runtimePeerSeed` always wins. */
  readonly runtimePeerSeed?: string;
  readonly userId?: string;
}

export interface EngineContainerNodeResult {
  readonly container: EngineProjectionContainerNode;
}

export interface EngineMoveContainerResult {
  readonly container: EngineProjectionContainerNode;
  readonly previousParentId: string;
  readonly moved: boolean;
  readonly intentEnqueued: boolean;
}

export interface EngineCancelContainerMoveResult {
  readonly container: EngineProjectionContainerNode;
  readonly cancelled: boolean;
  readonly restoredParentId: string | null;
}

export interface EngineDiscardBlockedContainerCreateResult {
  readonly containerId: string;
  readonly discarded: boolean;
}

export type EngineDeleteContainerResult =
  | {
      readonly mode: "local";
      readonly containerId: string;
      readonly deleted: boolean;
      readonly deletedAt: string | null;
    }
  | {
      readonly mode: "remote";
      readonly syncStatus: EngineWasmSyncStatus;
    };

export type EnginePurgeContainerResult =
  | {
      readonly mode: "local";
      readonly rootContainerId: string;
      readonly purgedDocumentCount: number;
      readonly unlinkedDocumentCount: number;
      readonly deletedContainerIds: ReadonlyArray<string>;
    }
  | {
      readonly mode: "remote";
      readonly syncStatus: EngineWasmSyncStatus;
    };

export interface EnginePurgeDocumentOptions {
  readonly expectedContainerId?: string;
  readonly expectedTrashId?: string;
}

export type EnginePurgeDocumentResult =
  | {
      readonly mode: "local";
      readonly deleted: boolean;
      readonly documentId: string;
      readonly purgedAt: string;
      readonly reclaimedBlobStorageKeys: ReadonlyArray<string>;
    }
  | {
      readonly mode: "remote";
      readonly syncStatus: EngineWasmSyncStatus;
    };

export interface EngineCopyDocumentInput {
  readonly sourceLocalId: string;
  /** The folder of the copy. The copy is made in its organization. */
  readonly containerId: string;
  readonly userId?: string;
}

export interface EngineCopyDocumentResult {
  /** The copy, a new document with an ID of its own. */
  readonly saved: EngineWasmSaveDocumentResult;
  /** The attachments whose file is not on this device. The copy lacks them. */
  readonly skippedAttachmentNames: ReadonlyArray<string>;
}

export interface EngineRelinkDocumentInput {
  readonly localId?: string;
  readonly documentId?: string;
  readonly targetContainerId?: string;
  readonly sourceContainerId?: string;
  readonly addContainerIds?: ReadonlyArray<string>;
  readonly removeContainerIds?: ReadonlyArray<string>;
  readonly replaceLinkedContainers?: boolean;
}

export interface EngineRelinkDocumentResult {
  readonly localId: string;
  readonly documentId: string | null;
  readonly primaryContainerId: string;
  readonly linkedContainerIds: ReadonlyArray<string>;
  readonly changed: boolean;
  readonly intentEnqueued: boolean;
}

export interface EngineRestoreDocumentRowInput {
  readonly id: string;
  readonly fields: Readonly<Record<string, string>>;
}

export interface EngineRestoreDocumentAttachmentInput {
  readonly slotId: string;
  readonly contentSha256: string;
  readonly name: string;
  readonly byteLength: number;
  readonly mimeType?: string | null;
}

export interface EngineRestoreDocumentPayloadInput {
  readonly text: string;
  readonly structuredFields?: Readonly<Record<string, string>>;
  readonly rows?: ReadonlyArray<EngineRestoreDocumentRowInput>;
  readonly icon?: string | null;
  readonly attachments?: ReadonlyArray<EngineRestoreDocumentAttachmentInput>;
}

export interface EngineRestoreDocumentContentInput {
  readonly localId: string;
  readonly stopIndex?: number;
  readonly content?: EngineRestoreDocumentPayloadInput;
  readonly runtimePeerSeed?: string;
  readonly userId?: string;
  readonly authorUserId?: string;
}

export interface EngineRestoreDocumentContentResult {
  readonly localId: string;
  readonly documentId: string | null;
  readonly changed: boolean;
  readonly queuedUpdateId: string | null;
  readonly versionVector: string;
  readonly contactChanged: boolean;
  readonly calendarChanged: boolean;
}

interface EngineSeedLocalCommonInput {
  readonly rootId: string;
  readonly writerUserId: string;
  readonly signingPrivateKeyBase64: string;
  readonly epoch1UserEncryptionSecretKeyBase64?: string | null;
  readonly identityTrustDomain?: string | null;
  /** Map from relative genesis asset path (e.g. `manifest.json`, `tearleads/seed.json`) to canonical base64 bytes. */
  readonly assets: Readonly<Record<string, string>>;
  readonly blobKeyBase64?: string;
  readonly blobNamespace?: string;
}

export interface EngineSeedLocalContinuityInput
  extends EngineSeedLocalCommonInput {
  readonly organizationId: string;
  readonly referenceDate?: string;
  readonly applyMemberAdditions?: boolean;
}

export interface EngineSeedLocalContinuityResult {
  readonly datasetSha256: string;
  readonly contactsContainerId: string;
  readonly documentsCreated: number;
  readonly documentsSkippedExisting: number;
  readonly documentsSkippedPurged: number;
  readonly foldersCreated: number;
  readonly foldersExisting: number;
  readonly foldersLeft: number;
  readonly attachmentsWritten: number;
  readonly noteAdditionsApplied: number;
  readonly fileAdditionsApplied: number;
}

export interface EngineSeedLocalSyncRefusalsInput {
  readonly organizationId: string;
  readonly rootId: string;
  readonly targetFolderId?: string;
  readonly signingPrivateKeyBase64: string;
  readonly includeLocalSyncNotice?: boolean;
}

export type EngineSyncRefusalDocumentKey =
  | "activeOrphan"
  | "detachedOrphan"
  | "incomingQuarantined"
  | "moveAccessDenied"
  | "moveDestinationDeleted"
  | "movePartiallyApplied"
  | "rekeyExhausted"
  | "remotelyPurged"
  | "requestTooLarge"
  | "twoFactorRequired"
  | "writeAccessDenied";

export interface EngineSeedLocalSyncRefusalsResult {
  readonly blockedContainerCreateIds: Readonly<
    Record<"foreignParent" | "pathTooDeep", string>
  >;
  readonly detachedOrganizationId: string;
  readonly detachedPendingFolderMoveId: string;
  readonly detachedRetainedFolderId: string;
  readonly documentLocalIds: Readonly<
    Record<EngineSyncRefusalDocumentKey, string>
  >;
  readonly fixtureCount: number;
  readonly noticeId: string | null;
}

export interface EngineSeedVerifyLocalInput extends EngineSeedLocalCommonInput {
  readonly verifyFoldersReferenceDate?: string;
  readonly expectMemberAdditions?: boolean;
}

export interface EngineSeedVerifyLocalResult {
  readonly verified: boolean;
  readonly documentsVerified: number;
  readonly foldersVerified: number;
  readonly attachmentsVerified: number;
  readonly plaintextBytesVerified: number;
}

export interface EngineMutationMethods {
  createChildContainer(
    params: EngineCreateChildContainerInput,
  ): EngineCreateChildContainerResult;
  ensureSystemContainer(
    params: EngineEnsureSystemContainerInput,
  ): EngineEnsureSystemContainerResult;
  renameContainer(
    params: EngineRenameContainerInput,
  ): EngineContainerNodeResult;
  setContainerIcon(
    params: EngineSetContainerIconInput,
  ): EngineContainerNodeResult;
  moveContainer(
    containerId: string,
    targetParentId: string,
  ): EngineMoveContainerResult;
  cancelContainerMove(containerId: string): EngineCancelContainerMoveResult;
  discardBlockedContainerCreate(
    containerId: string,
  ): EngineDiscardBlockedContainerCreateResult;
  deleteContainer(
    containerId: string,
    requiredAncestorId?: string,
  ): EngineDeleteContainerResult;
  /** `continuation` is what the last run of the same deletion did not reach. */
  purgeContainer(
    containerId: string,
    continuation?: string,
  ): EnginePurgeContainerResult;
  emptyTrash(
    trashContainerId: string,
    continuation?: string,
  ): EnginePurgeContainerResult;
  purgeDocument(
    localId: string,
    documentId?: string,
    options?: EnginePurgeDocumentOptions,
  ): EnginePurgeDocumentResult;
  copyDocument(params: EngineCopyDocumentInput): EngineCopyDocumentResult;
  relinkDocument(params: EngineRelinkDocumentInput): EngineRelinkDocumentResult;
  restoreDocumentContent(
    params: EngineRestoreDocumentContentInput,
  ): EngineRestoreDocumentContentResult;
  seedLocalContinuity(
    params: EngineSeedLocalContinuityInput,
  ): EngineSeedLocalContinuityResult;
  seedLocalSyncRefusals(
    params: EngineSeedLocalSyncRefusalsInput,
  ): EngineSeedLocalSyncRefusalsResult;
  seedVerifyLocal(
    params: EngineSeedVerifyLocalInput,
  ): EngineSeedVerifyLocalResult;
}
