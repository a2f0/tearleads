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

export type CoLocatedRustEngineMutationRequest =
  | {
      readonly id: number;
      readonly method: "createChildContainer";
      readonly params: Omit<EngineCreateChildContainerInput, "runtimePeerSeed">;
    }
  | {
      readonly id: number;
      readonly method: "ensureSystemContainer";
      readonly params: Omit<
        EngineEnsureSystemContainerInput,
        "runtimePeerSeed"
      >;
    }
  | {
      readonly id: number;
      readonly method: "renameContainer";
      readonly params: Omit<EngineRenameContainerInput, "runtimePeerSeed">;
    }
  | {
      readonly id: number;
      readonly method: "setContainerIcon";
      readonly params: Omit<EngineSetContainerIconInput, "runtimePeerSeed">;
    }
  | {
      readonly id: number;
      readonly method: "moveContainer";
      readonly containerId: string;
      readonly targetParentId: string;
    }
  | {
      readonly id: number;
      readonly method: "cancelContainerMove";
      readonly containerId: string;
    }
  | {
      readonly id: number;
      readonly method: "discardBlockedContainerCreate";
      readonly containerId: string;
    }
  | {
      readonly id: number;
      readonly method: "deleteContainer";
      readonly containerId: string;
      readonly requiredAncestorId?: string;
    }
  | {
      readonly id: number;
      readonly method: "purgeContainer";
      readonly containerId: string;
      readonly continuation?: string;
    }
  | {
      readonly id: number;
      readonly method: "emptyTrash";
      readonly trashContainerId: string;
      readonly continuation?: string;
    }
  | {
      readonly id: number;
      readonly method: "purgeDocument";
      readonly localId: string;
      readonly documentId?: string;
      readonly expectedContainerId?: string;
      readonly expectedTrashId?: string;
    }
  | {
      readonly id: number;
      readonly method: "copyDocument";
      readonly params: EngineCopyDocumentInput;
    }
  | {
      readonly id: number;
      readonly method: "relinkDocument";
      readonly params: EngineRelinkDocumentInput;
    }
  | {
      readonly id: number;
      readonly method: "restoreDocumentContent";
      readonly params: Omit<
        EngineRestoreDocumentContentInput,
        "runtimePeerSeed"
      >;
    }
  | {
      readonly id: number;
      readonly method: "syncRefreshRootLane";
      readonly options?: EngineWasmRefreshRootLaneOptions;
    }
  | {
      readonly id: number;
      readonly method: "seedLocalContinuity";
      readonly params: EngineSeedLocalContinuityInput;
    }
  | {
      readonly id: number;
      readonly method: "seedLocalSyncRefusals";
      readonly params: EngineSeedLocalSyncRefusalsInput;
    }
  | {
      readonly id: number;
      readonly method: "seedVerifyLocal";
      readonly params: EngineSeedVerifyLocalInput;
    };

type OmitMutationRequestId<T> = T extends { readonly id: number }
  ? Omit<T, "id">
  : never;

export type CoLocatedRustEngineMutationCommand =
  OmitMutationRequestId<CoLocatedRustEngineMutationRequest>;

export type CoLocatedRustEngineMutationResultPayload =
  | {
      readonly kind: "childContainerCreated";
      readonly result: EngineCreateChildContainerResult;
    }
  | {
      readonly kind: "systemContainerEnsured";
      readonly result: EngineEnsureSystemContainerResult;
    }
  | {
      readonly kind: "containerMetadataUpdated";
      readonly result: EngineContainerNodeResult;
    }
  | {
      readonly kind: "containerMoved";
      readonly result: EngineMoveContainerResult;
    }
  | {
      readonly kind: "containerMoveCancelled";
      readonly result: EngineCancelContainerMoveResult;
    }
  | {
      readonly kind: "blockedContainerCreateDiscarded";
      readonly result: EngineDiscardBlockedContainerCreateResult;
    }
  | {
      readonly kind: "containerDeleted";
      readonly result: EngineDeleteContainerResult;
    }
  | {
      readonly kind: "containerPurged";
      readonly result: EnginePurgeContainerResult;
    }
  | {
      readonly kind: "documentPurged";
      readonly result: EnginePurgeDocumentResult;
    }
  | {
      readonly kind: "documentCopied";
      readonly result: EngineCopyDocumentResult;
    }
  | {
      readonly kind: "documentRelinked";
      readonly result: EngineRelinkDocumentResult;
    }
  | {
      readonly kind: "documentContentRestored";
      readonly result: EngineRestoreDocumentContentResult;
    }
  | {
      readonly kind: "localContinuitySeeded";
      readonly result: EngineSeedLocalContinuityResult;
    }
  | {
      readonly kind: "localSyncRefusalsSeeded";
      readonly result: EngineSeedLocalSyncRefusalsResult;
    }
  | {
      readonly kind: "localSeedVerified";
      readonly result: EngineSeedVerifyLocalResult;
    };
