import type {
  EngineRemoteBillingWorkflowInput,
  EngineRemoteRootBillingAdminInput,
} from "@tearleads/core/engine-billing";
import type {
  EngineAbandonPolicyJournalInput,
  EngineBackupStreamAbortResult,
  EngineBackupStreamAppendChunkResult,
  EngineBackupStreamBeginExportOptions,
  EngineBackupStreamBeginExportResult,
  EngineBackupStreamBeginRestoreOptions,
  EngineBackupStreamBeginRestoreResult,
  EngineBackupStreamFinishExportResult,
  EngineBackupStreamReadChunkResult,
  EngineBlobInfoInput,
  EngineBlobInfoListResult,
  EngineClearRemoteSyncStateInput,
  EngineClearRemoteSyncStateResult,
  EngineCompletedDownloadItem,
  EngineDiscardRecoveryFolderResult,
  EngineDiscardUnreadablePolicyJournalInput,
  EngineInspectDocumentBlameInput,
  EngineInspectDocumentBlameResult,
  EngineOrgDeviceDataUsageResult,
  EnginePendingDownloadItem,
  EnginePolicyJournalScope,
  EnginePolicyJournalStatusResult,
  EngineRecoveryFolderSummary,
  EngineRemoteAuthWorkflowInput,
  EngineRemoteContainerMutationInput,
  EngineRemoteOrgWorkflowInput,
  EngineRemoteRootAdminInput,
  EngineRemoteWorkflowClaimResult,
  EngineSetContainerPrimaryDocumentInput,
  EngineSetContainerPrimaryDocumentResult,
  EngineWasmBackupRestoreResult,
} from "@tearleads/core/engine-wasm";

export type CoLocatedRustEngineWorkflowRequest =
  | {
      readonly id: number;
      readonly method: "beginBackupExport";
      readonly options: EngineBackupStreamBeginExportOptions;
    }
  | {
      readonly id: number;
      readonly method: "readBackupExportChunk";
      readonly sessionId: string;
      readonly chunkIndex?: number;
    }
  | {
      readonly id: number;
      readonly method: "finishBackupExport";
      readonly sessionId: string;
    }
  | {
      readonly id: number;
      readonly method: "beginBackupRestore";
      readonly options?: EngineBackupStreamBeginRestoreOptions;
    }
  | {
      readonly id: number;
      readonly method: "appendBackupRestoreChunk";
      readonly sessionId: string;
      readonly bytes: Uint8Array;
      readonly chunkIndex?: number;
    }
  | {
      readonly id: number;
      readonly method: "finishBackupRestore";
      readonly sessionId: string;
    }
  | {
      readonly id: number;
      readonly method: "abortBackupSession";
      readonly sessionId: string;
    }
  | {
      readonly id: number;
      readonly method: "setContainerPrimaryDocument";
      readonly params: Omit<
        EngineSetContainerPrimaryDocumentInput,
        "runtimePeerSeed"
      >;
    }
  | {
      readonly id: number;
      readonly method: "listRecoveryFolders";
      readonly currentOrganizationId?: string;
      readonly accessibleOrganizationIds?: ReadonlyArray<string>;
    }
  | {
      readonly id: number;
      readonly method: "discardRecoveryFolder";
      readonly containerId: string;
      readonly organizationId: string;
      readonly expectedRevision: string;
    }
  | { readonly id: number; readonly method: "listPendingDownloads" }
  | { readonly id: number; readonly method: "listDownloadHistory" }
  | { readonly id: number; readonly method: "clearDownloadHistory" }
  | {
      readonly id: number;
      readonly method: "listBlobInfo";
      readonly input?: EngineBlobInfoInput | undefined;
    }
  | {
      readonly id: number;
      readonly method: "inspectDocumentBlame";
      readonly params: EngineInspectDocumentBlameInput;
    }
  | {
      readonly id: number;
      readonly method: "measureOrgDeviceDataUsage";
      readonly organizationId: string;
    }
  | {
      readonly id: number;
      readonly method: "clearRemoteSyncState";
      readonly params: EngineClearRemoteSyncStateInput;
    }
  | {
      readonly id: number;
      readonly method: "getPolicyJournalStatus";
      readonly scope: EnginePolicyJournalScope;
      readonly signingPublicKeyBase64: string;
    }
  | {
      readonly id: number;
      readonly method: "abandonPolicyJournal";
      readonly params: EngineAbandonPolicyJournalInput;
    }
  | {
      readonly id: number;
      readonly method: "discardUnreadablePolicyJournal";
      readonly params: EngineDiscardUnreadablePolicyJournalInput;
    }
  | {
      readonly id: number;
      readonly method: "remoteContainerMutation";
      readonly input: EngineRemoteContainerMutationInput;
    }
  | {
      readonly id: number;
      readonly method: "remoteAuthWorkflow";
      readonly input: EngineRemoteAuthWorkflowInput;
    }
  | {
      readonly id: number;
      readonly method: "remoteOrgWorkflow";
      readonly input: EngineRemoteOrgWorkflowInput;
    }
  | {
      readonly id: number;
      readonly method: "remoteRootAdmin";
      readonly input: EngineRemoteRootAdminInput;
    }
  | {
      readonly id: number;
      readonly method: "remoteBillingWorkflow";
      readonly input: EngineRemoteBillingWorkflowInput;
    }
  | {
      readonly id: number;
      readonly method: "remoteRootBillingAdmin";
      readonly input: EngineRemoteRootBillingAdminInput;
    }
  | {
      readonly id: number;
      readonly method: "takeRemoteWorkflowResult";
      readonly workflowId: number;
      readonly claimToken: string;
    }
  | {
      readonly id: number;
      readonly method: "unwrapContainerKeks";
      readonly params: {
        readonly projection: Readonly<Record<string, unknown>>;
        readonly callerKeys?: {
          readonly userSecretKeysByFingerprint?: Readonly<
            Record<string, string>
          >;
          readonly groupSecretKeysByEpochId?: Readonly<Record<string, string>>;
        };
      };
    };

type OmitWorkflowRequestId<T> = T extends { readonly id: number }
  ? Omit<T, "id">
  : never;

export type CoLocatedRustEngineWorkflowCommand =
  OmitWorkflowRequestId<CoLocatedRustEngineWorkflowRequest>;

export type CoLocatedRustEngineWorkflowResultPayload =
  | {
      readonly kind: "backupExportStarted";
      readonly result: EngineBackupStreamBeginExportResult;
    }
  | {
      readonly kind: "backupExportChunk";
      readonly result: EngineBackupStreamReadChunkResult;
    }
  | {
      readonly kind: "backupExportFinished";
      readonly result: EngineBackupStreamFinishExportResult;
    }
  | {
      readonly kind: "backupRestoreStarted";
      readonly result: EngineBackupStreamBeginRestoreResult;
    }
  | {
      readonly kind: "backupRestoreChunkAppended";
      readonly result: EngineBackupStreamAppendChunkResult;
    }
  | {
      readonly kind: "backupRestored";
      readonly result: EngineWasmBackupRestoreResult;
    }
  | {
      readonly kind: "backupSessionAborted";
      readonly result: EngineBackupStreamAbortResult;
    }
  | {
      readonly kind: "containerPrimaryDocumentUpdated";
      readonly result: EngineSetContainerPrimaryDocumentResult;
    }
  | {
      readonly kind: "recoveryFolders";
      readonly recoveryFolders: ReadonlyArray<EngineRecoveryFolderSummary>;
    }
  | {
      readonly kind: "recoveryFolderDiscarded";
      readonly result: EngineDiscardRecoveryFolderResult;
    }
  | {
      readonly kind: "pendingDownloads";
      readonly items: ReadonlyArray<EnginePendingDownloadItem>;
    }
  | {
      readonly kind: "downloadHistory";
      readonly items: ReadonlyArray<EngineCompletedDownloadItem>;
    }
  | {
      readonly kind: "downloadHistoryCleared";
      readonly cleared: boolean;
    }
  | {
      readonly kind: "blobInfoList";
      readonly result: EngineBlobInfoListResult;
    }
  | {
      readonly kind: "documentBlame";
      readonly result: EngineInspectDocumentBlameResult;
    }
  | {
      readonly kind: "orgDeviceDataUsage";
      readonly usage: EngineOrgDeviceDataUsageResult;
    }
  | {
      readonly kind: "remoteSyncStateCleared";
      readonly result: EngineClearRemoteSyncStateResult;
    }
  | {
      readonly kind: "policyJournalStatus";
      readonly status: EnginePolicyJournalStatusResult;
    }
  | {
      readonly kind: "policyJournalAbandoned";
      readonly abandoned: boolean;
    }
  | {
      readonly kind: "policyJournalDiscarded";
      readonly discarded: boolean;
    }
  | {
      readonly kind: "remoteWorkflowResult";
      readonly result: EngineRemoteWorkflowClaimResult;
    }
  | {
      readonly kind: "containerKeksUnwrapped";
      readonly keysByEpochId: Readonly<Record<string, string>>;
    };
