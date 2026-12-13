import type { EngineWasmSyncStatus } from "./engineWasmSyncTypes";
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
  readonly name: string;
  readonly icon?: string | null;
  readonly deferRemoteSync?: boolean;
  readonly promoteLocalOnly?: boolean;
  readonly awaitParentListing?: boolean;
  readonly runtimePeerSeed?: string;
  readonly userId?: string;
}

export interface EngineEnsureSystemContainerResult {
  readonly container: EngineProjectionContainerNode;
  readonly created: boolean;
  readonly promoted: boolean;
  readonly intentEnqueued: boolean;
}

export interface EngineRenameContainerInput {
  readonly containerId: string;
  readonly name: string;
  readonly runtimePeerSeed?: string;
  readonly userId?: string;
}

export interface EngineSetContainerIconInput {
  readonly containerId: string;
  readonly icon?: string | null;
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

export interface EngineSeedLocalContinuityInput {
  readonly organizationId: string;
  readonly rootId: string;
  readonly writerUserId: string;
  readonly signingPrivateKeyBase64: string;
  readonly epoch1UserEncryptionSecretKeyBase64?: string | null;
  readonly referenceDate?: string;
  readonly applyMemberAdditions?: boolean;
  /** Map from relative genesis asset path (e.g. `manifest.json`, `tearleads/seed.json`) to canonical base64 bytes. */
  readonly assets: Readonly<Record<string, string>>;
  readonly blobKeyBase64?: string;
  readonly blobNamespace?: string;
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

export interface EngineSeedLocalSyncRefusalsResult {
  readonly blockedContainerCreateIds: {
    readonly foreignParent: string;
    readonly pathTooDeep: string;
  };
  readonly detachedOrganizationId: string;
  readonly detachedPendingFolderMoveId: string;
  readonly detachedRetainedFolderId: string;
  readonly documentLocalIds: {
    readonly activeOrphan: string;
    readonly detachedOrphan: string;
    readonly incomingQuarantined: string;
    readonly moveAccessDenied: string;
    readonly moveDestinationDeleted: string;
    readonly movePartiallyApplied: string;
    readonly rekeyExhausted: string;
    readonly remotelyPurged: string;
    readonly requestTooLarge: string;
    readonly twoFactorRequired: string;
    readonly writeAccessDenied: string;
  };
  readonly fixtureCount: number;
  readonly noticeId: string | null;
}

export interface EngineSeedVerifyLocalInput {
  readonly rootId: string;
  readonly writerUserId: string;
  readonly signingPrivateKeyBase64: string;
  readonly epoch1UserEncryptionSecretKeyBase64?: string | null;
  readonly verifyFoldersReferenceDate?: string;
  readonly expectMemberAdditions?: boolean;
  readonly assets: Readonly<Record<string, string>>;
  readonly blobKeyBase64?: string;
  readonly blobNamespace?: string;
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
  purgeContainer(containerId: string): EnginePurgeContainerResult;
  emptyTrash(trashContainerId: string): EnginePurgeContainerResult;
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
