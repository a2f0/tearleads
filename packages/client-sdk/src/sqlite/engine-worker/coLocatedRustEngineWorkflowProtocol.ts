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
  EngineInspectDeletedRegionsInput,
  EngineInspectDeletedRegionsResult,
  EngineInspectDeletedRowsInput,
  EngineInspectDeletedRowsResult,
  EngineInspectDocumentBlameInput,
  EngineInspectDocumentBlameResult,
  EngineInspectFieldHistoryInput,
  EngineInspectFieldHistoryResult,
  EngineInspectRowHistoryInput,
  EngineInspectRowHistoryResult,
  EngineListBlobAttributionInput,
  EngineListBlobAttributionResult,
  EngineListContainerAttributionInput,
  EngineListContainerAttributionResult,
  EngineListDocumentAttributionInput,
  EngineListDocumentAttributionResult,
  EngineOpenIdentityKeyPairsInput,
  EngineOpenIdentityResult,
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
  EngineVerifyProvenanceBundleInput,
  EngineVerifyProvenanceBundleResult,
  EngineWasmBackupRestoreResult,
} from "@tearleads/core/engine-wasm";
import type {
  EngineCommandOf,
  EngineRequestOf,
  EngineResultOf,
  WithoutRequestId,
} from "./protocol/engineMessageTypes";

/** Backups that are written or read in parts. */
interface BackupStreamFields {
  readonly beginBackupExport: {
    readonly options: EngineBackupStreamBeginExportOptions;
  };
  readonly readBackupExportChunk: {
    readonly sessionId: string;
    readonly chunkIndex?: number;
  };
  readonly finishBackupExport: { readonly sessionId: string };
  readonly beginBackupRestore: {
    readonly options?: EngineBackupStreamBeginRestoreOptions;
  };
  readonly appendBackupRestoreChunk: {
    readonly sessionId: string;
    readonly bytes: Uint8Array;
    readonly chunkIndex?: number;
  };
  readonly finishBackupRestore: { readonly sessionId: string };
  readonly abortBackupSession: { readonly sessionId: string };
}

/** The open identity, and the workflows that ask the server. */
interface RemoteWorkflowFields {
  readonly openIdentity: { readonly keyPairs: EngineOpenIdentityKeyPairsInput };
  readonly closeIdentity: unknown;
  readonly remoteContainerMutation: {
    readonly input: EngineRemoteContainerMutationInput;
  };
  readonly remoteAuthWorkflow: {
    readonly input: EngineRemoteAuthWorkflowInput;
  };
  readonly remoteOrgWorkflow: { readonly input: EngineRemoteOrgWorkflowInput };
  readonly remoteRootAdmin: { readonly input: EngineRemoteRootAdminInput };
  readonly remoteBillingWorkflow: {
    readonly input: EngineRemoteBillingWorkflowInput;
  };
  readonly remoteRootBillingAdmin: {
    readonly input: EngineRemoteRootBillingAdminInput;
  };
  readonly takeRemoteWorkflowResult: {
    readonly workflowId: number;
    readonly claimToken: string;
  };
}

/** What the store knows of downloads, files, authors and history. */
interface InspectionFields {
  readonly listPendingDownloads: unknown;
  readonly listDownloadHistory: unknown;
  readonly clearDownloadHistory: unknown;
  readonly listBlobInfo: { readonly input?: EngineBlobInfoInput | undefined };
  readonly listBlobAttribution: {
    readonly params: EngineListBlobAttributionInput;
  };
  readonly listContainerAttribution: {
    readonly params: EngineListContainerAttributionInput;
  };
  readonly listDocumentAttribution: {
    readonly params: EngineListDocumentAttributionInput;
  };
  readonly inspectDocumentBlame: {
    readonly params: EngineInspectDocumentBlameInput;
  };
  readonly inspectFieldHistory: {
    readonly params: EngineInspectFieldHistoryInput;
  };
  readonly inspectRowHistory: { readonly params: EngineInspectRowHistoryInput };
  readonly inspectDeletedRegions: {
    readonly params: EngineInspectDeletedRegionsInput;
  };
  readonly inspectDeletedRows: {
    readonly params: EngineInspectDeletedRowsInput;
  };
  readonly verifyProvenanceBundle: {
    readonly params: EngineVerifyProvenanceBundleInput;
  };
}

/** Recovery and upkeep of the store. */
interface LocalWorkflowFields {
  readonly setContainerPrimaryDocument: {
    readonly params: Omit<
      EngineSetContainerPrimaryDocumentInput,
      "runtimePeerSeed"
    >;
  };
  readonly listRecoveryFolders: {
    readonly currentOrganizationId?: string;
    readonly accessibleOrganizationIds?: ReadonlyArray<string>;
  };
  readonly discardRecoveryFolder: {
    readonly containerId: string;
    readonly organizationId: string;
    readonly expectedRevision: string;
  };
  readonly measureOrgDeviceDataUsage: { readonly organizationId: string };
  readonly clearRemoteSyncState: {
    readonly params: EngineClearRemoteSyncStateInput;
  };
  readonly getPolicyJournalStatus: {
    readonly scope: EnginePolicyJournalScope;
    readonly signingPublicKeyBase64: string;
  };
  readonly abandonPolicyJournal: {
    readonly params: EngineAbandonPolicyJournalInput;
  };
  readonly discardUnreadablePolicyJournal: {
    readonly params: EngineDiscardUnreadablePolicyJournalInput;
  };
}

export type CoLocatedRustEngineWorkflowRequest =
  | EngineRequestOf<BackupStreamFields>
  | EngineRequestOf<RemoteWorkflowFields>
  | EngineRequestOf<InspectionFields>
  | EngineRequestOf<LocalWorkflowFields>;

export type CoLocatedRustEngineWorkflowCommand =
  WithoutRequestId<CoLocatedRustEngineWorkflowRequest>;

interface WorkflowResultFields {
  readonly identityOpened: { readonly result: EngineOpenIdentityResult };
  readonly identityClosed: unknown;
  readonly backupExportStarted: {
    readonly result: EngineBackupStreamBeginExportResult;
  };
  readonly backupExportChunk: {
    readonly result: EngineBackupStreamReadChunkResult;
  };
  readonly backupExportFinished: {
    readonly result: EngineBackupStreamFinishExportResult;
  };
  readonly backupRestoreStarted: {
    readonly result: EngineBackupStreamBeginRestoreResult;
  };
  readonly backupRestoreChunkAppended: {
    readonly result: EngineBackupStreamAppendChunkResult;
  };
  readonly backupRestored: { readonly result: EngineWasmBackupRestoreResult };
  readonly backupSessionAborted: {
    readonly result: EngineBackupStreamAbortResult;
  };
  readonly containerPrimaryDocumentUpdated: {
    readonly result: EngineSetContainerPrimaryDocumentResult;
  };
  readonly recoveryFolders: {
    readonly recoveryFolders: ReadonlyArray<EngineRecoveryFolderSummary>;
  };
  readonly recoveryFolderDiscarded: {
    readonly result: EngineDiscardRecoveryFolderResult;
  };
  readonly pendingDownloads: {
    readonly items: ReadonlyArray<EnginePendingDownloadItem>;
  };
  readonly downloadHistory: {
    readonly items: ReadonlyArray<EngineCompletedDownloadItem>;
  };
  readonly downloadHistoryCleared: { readonly cleared: boolean };
  readonly blobInfoList: { readonly result: EngineBlobInfoListResult };
  readonly blobAttribution: {
    readonly result: EngineListBlobAttributionResult;
  };
  readonly containerAttribution: {
    readonly result: EngineListContainerAttributionResult;
  };
  readonly documentAttribution: {
    readonly result: EngineListDocumentAttributionResult;
  };
  readonly documentBlame: { readonly result: EngineInspectDocumentBlameResult };
  readonly fieldHistory: { readonly result: EngineInspectFieldHistoryResult };
  readonly rowHistory: { readonly result: EngineInspectRowHistoryResult };
  readonly deletedRegions: {
    readonly result: EngineInspectDeletedRegionsResult;
  };
  readonly deletedRows: { readonly result: EngineInspectDeletedRowsResult };
  readonly provenanceBundleVerified: {
    readonly result: EngineVerifyProvenanceBundleResult;
  };
  readonly orgDeviceDataUsage: {
    readonly usage: EngineOrgDeviceDataUsageResult;
  };
  readonly remoteSyncStateCleared: {
    readonly result: EngineClearRemoteSyncStateResult;
  };
  readonly policyJournalStatus: {
    readonly status: EnginePolicyJournalStatusResult;
  };
  readonly policyJournalAbandoned: { readonly abandoned: boolean };
  readonly policyJournalDiscarded: { readonly discarded: boolean };
  readonly remoteWorkflowResult: {
    readonly result: EngineRemoteWorkflowClaimResult;
  };
}

export type CoLocatedRustEngineWorkflowResultPayload =
  EngineResultOf<WorkflowResultFields>;

export type RemoteWorkflowCommand = EngineCommandOf<RemoteWorkflowFields>;
export type InspectionCommand = EngineCommandOf<InspectionFields>;
export type LocalWorkflowCommand = EngineCommandOf<LocalWorkflowFields>;
