import type {
  EngineCancelContainerMoveResult,
  EngineContainerNodeResult,
  EngineCopyDocumentInput,
  EngineCopyDocumentResult,
  EngineCreateChildContainerInput,
  EngineCreateChildContainerResult,
  EngineDeleteContainerResult,
  EngineDiscardBlockedContainerCreateResult,
  EngineEnsureSystemContainerInput,
  EngineEnsureSystemContainerResult,
  EngineMoveContainerResult,
  EnginePurgeContainerResult,
  EnginePurgeDocumentResult,
  EngineRelinkDocumentInput,
  EngineRelinkDocumentResult,
  EngineRenameContainerInput,
  EngineRestoreDocumentContentInput,
  EngineRestoreDocumentContentResult,
  EngineSeedLocalContinuityInput,
  EngineSeedLocalContinuityResult,
  EngineSeedLocalSyncRefusalsInput,
  EngineSeedLocalSyncRefusalsResult,
  EngineSeedVerifyLocalInput,
  EngineSeedVerifyLocalResult,
  EngineSetContainerIconInput,
  EngineWasmRefreshRootLaneOptions,
} from "@tearleads/core/engine-wasm";
import type {
  EngineCommandOf,
  EngineRequestOf,
  EngineResultOf,
  WithoutRequestId,
} from "./engineMessageTypes";

/** Changes of documents, and the commands that seed a store. */
interface DocumentMutationFields {
  readonly copyDocument: { readonly params: EngineCopyDocumentInput };
  readonly relinkDocument: { readonly params: EngineRelinkDocumentInput };
  readonly restoreDocumentContent: {
    readonly params: Omit<EngineRestoreDocumentContentInput, "runtimePeerSeed">;
  };
  readonly syncRefreshRootLane: {
    readonly options?: EngineWasmRefreshRootLaneOptions;
  };
  readonly seedLocalContinuity: {
    readonly params: EngineSeedLocalContinuityInput;
  };
  readonly seedLocalSyncRefusals: {
    readonly params: EngineSeedLocalSyncRefusalsInput;
  };
  readonly seedVerifyLocal: { readonly params: EngineSeedVerifyLocalInput };
}

/** Changes of folders. */
interface ContainerMutationFields {
  readonly createChildContainer: {
    readonly params: Omit<EngineCreateChildContainerInput, "runtimePeerSeed">;
  };
  readonly ensureSystemContainer: {
    readonly params: Omit<EngineEnsureSystemContainerInput, "runtimePeerSeed">;
  };
  readonly renameContainer: {
    readonly params: Omit<EngineRenameContainerInput, "runtimePeerSeed">;
  };
  readonly setContainerIcon: {
    readonly params: Omit<EngineSetContainerIconInput, "runtimePeerSeed">;
  };
  readonly moveContainer: {
    readonly containerId: string;
    readonly targetParentId: string;
  };
  readonly cancelContainerMove: { readonly containerId: string };
  readonly discardBlockedContainerCreate: { readonly containerId: string };
}

/** Deletions, which the server may have to confirm. */
interface DeletionFields {
  readonly deleteContainer: {
    readonly containerId: string;
    readonly requiredAncestorId?: string;
  };
  readonly purgeContainer: {
    readonly containerId: string;
    readonly continuation?: string;
  };
  readonly emptyTrash: {
    readonly trashContainerId: string;
    readonly continuation?: string;
  };
  readonly purgeDocument: {
    readonly localId: string;
    readonly documentId?: string;
    readonly expectedContainerId?: string;
    readonly expectedTrashId?: string;
  };
}

export type CoLocatedRustEngineMutationRequest =
  | EngineRequestOf<DocumentMutationFields>
  | EngineRequestOf<ContainerMutationFields>
  | EngineRequestOf<DeletionFields>;

export type CoLocatedRustEngineMutationCommand =
  WithoutRequestId<CoLocatedRustEngineMutationRequest>;

interface MutationResultFields {
  readonly childContainerCreated: {
    readonly result: EngineCreateChildContainerResult;
  };
  readonly systemContainerEnsured: {
    readonly result: EngineEnsureSystemContainerResult;
  };
  readonly containerMetadataUpdated: {
    readonly result: EngineContainerNodeResult;
  };
  readonly containerMoved: { readonly result: EngineMoveContainerResult };
  readonly containerMoveCancelled: {
    readonly result: EngineCancelContainerMoveResult;
  };
  readonly blockedContainerCreateDiscarded: {
    readonly result: EngineDiscardBlockedContainerCreateResult;
  };
  readonly containerDeleted: { readonly result: EngineDeleteContainerResult };
  readonly containerPurged: { readonly result: EnginePurgeContainerResult };
  readonly documentPurged: { readonly result: EnginePurgeDocumentResult };
  readonly documentCopied: { readonly result: EngineCopyDocumentResult };
  readonly documentRelinked: { readonly result: EngineRelinkDocumentResult };
  readonly documentContentRestored: {
    readonly result: EngineRestoreDocumentContentResult;
  };
  readonly localContinuitySeeded: {
    readonly result: EngineSeedLocalContinuityResult;
  };
  readonly localSyncRefusalsSeeded: {
    readonly result: EngineSeedLocalSyncRefusalsResult;
  };
  readonly localSeedVerified: { readonly result: EngineSeedVerifyLocalResult };
}

export type CoLocatedRustEngineMutationResultPayload =
  EngineResultOf<MutationResultFields>;

export type ContainerMutationCommand = EngineCommandOf<ContainerMutationFields>;
export type DeletionCommand = EngineCommandOf<DeletionFields>;
