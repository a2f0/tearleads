import { createEngineDomainMethods } from "./engineCommands";
import type { EngineWasmHost } from "./engineSliceTypes";
import { EngineWasmHostImpl } from "./engineWasmHostImpl";
import { createEngineWasmSyncMethods } from "./engineWasmSyncMethods";
import type { CreateEngineWasmHostOptions } from "./engineWasmTypes";

export type {
  AsyncEngineCallJson,
  AsyncEngineHost,
  AsyncEngineSliceMethods,
} from "./engineAsyncMethods";
export { createAsyncEngineHost } from "./engineAsyncMethods";
export type {
  EngineContactSummary,
  EngineContainerTombstoneResult,
  EngineDeleteDocumentResult,
  EngineDeviceEnrollmentSummary,
  EngineDocumentHistoryItem,
  EngineDomainMethods,
  EngineLocalIntentSummary,
  EngineLocalSyncNoticeSummary,
  EngineOrgContainerGrantSummary,
  EngineOrgDataUsageSummary,
  EngineOrgDirectoryUserSummary,
  EngineOrgGroupMemberSummary,
  EngineOrgGroupSummary,
  EngineOrgReadModelResult,
  EngineOrgStateSummary,
  EngineOrgSyncPausesResult,
  EngineSecurityIncidentSummary,
} from "./engineCommandTypes";
export type {
  EngineCancelContainerMoveResult,
  EngineContainerNodeResult,
  EngineCreateChildContainerInput,
  EngineCreateChildContainerResult,
  EngineDeleteContainerResult,
  EngineDiscardBlockedContainerCreateResult,
  EngineEnsureSystemContainerInput,
  EngineEnsureSystemContainerResult,
  EngineMoveContainerResult,
  EngineMutationMethods,
  EnginePurgeContainerResult,
  EngineRelinkDocumentInput,
  EngineRelinkDocumentResult,
  EngineRenameContainerInput,
  EngineRestoreDocumentAttachmentInput,
  EngineRestoreDocumentContentInput,
  EngineRestoreDocumentContentResult,
  EngineRestoreDocumentPayloadInput,
  EngineRestoreDocumentRowInput,
  EngineSeedLocalContinuityInput,
  EngineSeedLocalContinuityResult,
  EngineSeedLocalSyncRefusalsInput,
  EngineSeedLocalSyncRefusalsResult,
  EngineSeedVerifyLocalInput,
  EngineSeedVerifyLocalResult,
  EngineSetContainerIconInput,
} from "./engineMutationTypes";
export type {
  EngineBlobsNeedingThumbnailsResult,
  EngineBlobThumbnailCandidate,
  EngineBlobThumbnailRecord,
  EngineBlobThumbnailStatus,
  EngineBootstrapLocalRootResult,
  EngineCalendarSourceSummary,
  EngineContactIdentityCandidate,
  EngineDatabaseCharacteristicsResult,
  EngineDatabaseTableCharacteristic,
  EngineDismissLocalSyncNoticeResult,
  EngineIdentityAccountBindingResult,
  EngineListAllDocumentsOptions,
  EngineListAllDocumentsResult,
  EngineListAllDocumentsSort,
  EngineListCalendarSourcesInput,
  EngineListCalendarSourcesResult,
  EngineListContactIdentityCandidatesOptions,
  EngineLocalOrganizationSummary,
  EnginePendingAttachmentUploadItem,
  EnginePendingQueuedUpdateItem,
  EnginePendingWritesResult,
  EngineQueryCalendarDetailedInput,
  EngineQueryCalendarDetailedResult,
  EngineQueryMethods,
  EngineQueryScopeInput,
  EngineSearchDocumentsDetailedInput,
  EngineSearchDocumentsDetailedResult,
  EngineSearchResultItem,
  EngineSetIdentityAccountBindingInput,
} from "./engineQueryTypes";
export type {
  EngineRemoteCurrentPrincipalSnapshotInput,
  EngineRemoteJournalSubmissionInput,
  EngineRemoteMemberEncryptionTargetInput,
  EngineRemoteOrgWorkflowInput,
  EngineRemotePolicyHistorySignerInput,
  EngineRemotePrincipalGrantEntryInput,
  EngineRemotePrincipalHeadRefInput,
  EngineRemotePrincipalMemberEnvelopeInput,
  EngineRemotePrincipalProjectionEntryInput,
  EngineRemotePrincipalSignerInput,
} from "./engineRemoteOrgWorkflowTypes";
export type {
  EngineRemoteAuthWorkflowInput,
  EngineRemoteContainerMutationAuthorInput,
  EngineRemoteContainerMutationBaseInput,
  EngineRemoteContainerMutationInput,
  EngineRemoteDeviceActorInput,
  EngineRemoteDeviceDescriptorInput,
  EngineRemoteRootAdminInput,
  EngineRemoteRootKeysInput,
  EngineRemoteTwoFactorInput,
} from "./engineRemoteWorkflowTypes";
export type {
  EngineApplyDocumentSessionEditInput,
  EngineCloseDocumentSessionOptions,
  EngineCloseDocumentSessionResult,
  EngineDocumentAttributionInterval,
  EngineDocumentBlameReport,
  EngineDocumentFieldBlame,
  EngineDocumentFoundingUpdate,
  EngineDocumentHistoryChange,
  EngineDocumentHistoryStop,
  EngineDocumentHistoryView,
  EngineDocumentSessionAttachment,
  EngineDocumentSessionAttachmentInput,
  EngineDocumentSessionCommitMode,
  EngineDocumentSessionEdit,
  EngineDocumentSessionRow,
  EngineDocumentSessionSnapshot,
  EngineDocumentSessionWriteAccess,
  EngineDocumentValidationIssue,
  EngineIndexBackfillBatchResult,
  EngineInspectDocumentHistoryInput,
  EngineInspectDocumentHistoryResult,
  EngineOpenDocumentSessionInput,
  EnginePeerWriterAttribution,
  EngineSessionMethods,
} from "./engineSessionTypes";
export type {
  DirtySliceSaveHints,
  EngineGetSliceSnapshotInput,
} from "./engineSliceHelpers";
export {
  buildEngineSliceSnapshotInput,
  createEngineSliceMapTable,
  diffEngineSliceRevisions,
  dirtyEngineSlicesForMethod,
  dispatchAsyncEngineSliceSnapshot,
  dispatchEngineSliceSnapshot,
  expandEngineSliceInvalidationKeys,
  indexEngineSliceRevisions,
  initialLoadingEngineSliceView,
  narrowEngineSliceSnapshot,
} from "./engineSliceHelpers";
export type {
  EngineCalendarSliceParams,
  EngineCalendarSliceState,
  EngineContactsSliceParams,
  EngineContactsSliceState,
  EngineDocumentHistorySliceParams,
  EngineDocumentHistorySliceState,
  EngineDocumentSessionSliceParams,
  EngineDocumentSessionSliceState,
  EngineExplorerSliceParams,
  EngineExplorerSliceState,
  EngineFavoritesSliceParams,
  EngineFavoritesSliceState,
  EngineOrgManagerSliceParams,
  EngineOrgManagerSliceState,
  EngineRuntimeSliceState,
  EngineSliceId,
  EngineSliceMethods,
  EngineSliceParamsMap,
  EngineSliceRevisionEntry,
  EngineSliceSnapshot,
  EngineSliceStateMap,
  EngineSliceView,
  EngineSyncQueuesSliceParams,
  EngineSyncQueuesSliceState,
  EngineSystemMonitorSliceParams,
  EngineSystemMonitorSliceState,
  EngineWasmHost,
} from "./engineSliceTypes";
export { ENGINE_SLICE_IDS, isEngineSliceId } from "./engineSliceTypes";
export type {
  EngineWasmBlobStore,
  EngineWasmSqliteDatabase,
} from "./engineWasmCodec";
export { unwrapEnvelope as unwrapEngineResponseEnvelope } from "./engineWasmDecoders";
export type {
  EngineWasmHostEvent,
  EngineWasmHostState,
  TearleadsEngineWasmExports,
} from "./engineWasmState";
export {
  EngineWasmTrappedError,
  INITIAL_ENGINE_WASM_HOST_STATE,
  MAX_ENGINE_WASM_REQUEST_JSON_BYTES,
  transitionEngineWasmHostState,
} from "./engineWasmState";
export type {
  EngineWasmContainerProjectionItem,
  EngineWasmDocumentPullResponse,
  EngineWasmHostEffect,
  EngineWasmPendingDocumentSync,
  EngineWasmProjectionFailure,
  EngineWasmPullDocumentPageInput,
  EngineWasmPullPageSummary,
  EngineWasmRealtimeState,
  EngineWasmRefreshRootLaneOptions,
  EngineWasmRemoteWorkflowKind,
  EngineWasmSyncConfig,
  EngineWasmSyncCredentialsInput,
  EngineWasmSyncHttpHeader,
  EngineWasmSyncHttpResponse,
  EngineWasmSyncLifecycle,
  EngineWasmSyncLoginWsTicket,
  EngineWasmSyncMethods,
  EngineWasmSyncSessionInput,
  EngineWasmSyncStatus,
  EngineWasmSyncWorkflowResult,
} from "./engineWasmSyncTypes";
export type {
  CreateEngineWasmHostOptions,
  EngineWasmAttachmentInput,
  EngineWasmBackupExportCommonOptions,
  EngineWasmBackupExportOptions,
  EngineWasmBackupExportResult,
  EngineWasmBackupInspectResult,
  EngineWasmBackupRestoreOptions,
  EngineWasmBackupRestoreResult,
  EngineWasmBlobEncryption,
  EngineWasmCalendarItem,
  EngineWasmContainerInput,
  EngineWasmContainerSummary,
  EngineWasmContainerSyncState,
  EngineWasmDocumentAvatar,
  EngineWasmDocumentSummary,
  EngineWasmMigrateResult,
  EngineWasmReadDocumentResult,
  EngineWasmSaveDocumentInput,
  EngineWasmSaveDocumentResult,
  EngineWasmVersionInfo,
} from "./engineWasmTypes";
export type {
  EngineAbandonPolicyJournalInput,
  EngineAuthoredPrincipalMutation,
  EngineBackupStreamAbortResult,
  EngineBackupStreamAppendChunkResult,
  EngineBackupStreamBeginExportOptions,
  EngineBackupStreamBeginExportResult,
  EngineBackupStreamBeginRestoreOptions,
  EngineBackupStreamBeginRestoreResult,
  EngineBackupStreamFinishExportResult,
  EngineBackupStreamReadChunkResult,
  EngineDiscardRecoveryFolderResult,
  EngineDiscardUnreadablePolicyJournalInput,
  EngineInspectDocumentBlameInput,
  EngineInspectDocumentBlameResult,
  EngineOrgDeviceDataUsageResult,
  EngineOrgDeviceDocumentUsageBreakdown,
  EnginePendingDownloadItem,
  EnginePolicyJournalDeviceSignerScope,
  EnginePolicyJournalScope,
  EnginePolicyJournalStatusResult,
  EngineProjectionContainerNode,
  EngineRecoveryFolderSummary,
  EngineRemoteWorkflowClaimResult,
  EngineSetContainerPrimaryDocumentInput,
  EngineSetContainerPrimaryDocumentResult,
  EngineWorkflowMethods,
} from "./engineWorkflowTypes";

/**
 * Instantiates `tearleads_engine_wasm.wasm` synchronously inside a browser
 * Dedicated Worker (or Bun test host) over a co-located SQLite database and
 * synchronous blob store.
 */
export function createEngineWasmHost(
  options: CreateEngineWasmHostOptions,
): EngineWasmHost {
  const core = new EngineWasmHostImpl(options);
  const callJson = (
    method: string,
    params: Record<string, unknown>,
  ): Record<string, unknown> => core.callJson(method, params);
  const domain = createEngineDomainMethods(callJson, core.peerSeed);
  const sync = createEngineWasmSyncMethods(callJson, core.peerSeed);
  return {
    ...domain,
    ...sync,
    dispose: () => core.dispose(),
    get state() {
      return core.state;
    },
  };
}
