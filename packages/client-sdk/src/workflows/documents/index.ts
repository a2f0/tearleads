export { DOCUMENTS_APP_KIND } from "../../data/documents/documentConstants";
export {
  unwrapContainerKekPath,
  unwrapDocumentContentKeyTarget,
} from "../../data/documents/shared/projection";
export { persistedDocumentCreateStateFromResponse } from "../../data/documents/shared/responses";
export {
  deriveStableDocumentId,
  SELF_CONTACT_DOCUMENT_ID_PREFIX,
} from "../../data/documents/shared/stableDocumentId";
export { validateDocumentSyncUpdateImports } from "../../data/documents/shared/sync/documentSyncImportVerdicts";
export { selectDocumentSyncOutgoingBatch } from "../../data/documents/shared/sync/documentSyncOutgoingBatch";
export type {
  IncomingDocumentSyncUpdateValidator,
  SyncRemoteDocumentResult,
} from "../../data/documents/shared/sync/documentSyncTypes";
export {
  type DocumentSyncUpdateIsolationError,
  isDocumentSyncUpdateIsolationError,
} from "../../data/documents/shared/sync/documentSyncUpdateIsolation";
export {
  assertNoVoidedDocumentSyncUpdates,
  type DocumentSyncImportVerdicts,
  type VoidedDocumentSyncUpdate,
} from "../../data/documents/shared/sync/documentUpdateVerdict";
export { processLoroRuntimeFailures } from "../../data/documents/shared/sync/loroRuntimeFailureLedger";
export type {
  PeerRefusal,
  PeerRefusalKind,
} from "../../data/documents/shared/sync/peerRefusalRecovery";
export {
  type DocumentSyncPullContinuation,
  documentSyncPullContinuationsEqual,
  readPullContinuation,
} from "../../data/documents/shared/sync/syncPagination";
export type {
  CreateRemoteDocumentResult,
  DocumentCreateAuthor,
  DocumentLinkSetFailureHandler,
  DocumentLinkSetMutationFailure,
  RelinkRemoteDocumentResult,
} from "../../data/documents/shared/types";
export { releaseDeferredDocumentDiscoveries } from "../../data/persistence/documents/deferredDocumentDiscoveries";
export {
  type DocumentReadPersistence,
  documentReadPersistence,
} from "../../data/persistence/documents/documentReadPersistence";
export { DocumentRecordRepository } from "../../data/persistence/documents/records";
export {
  DOCUMENT_HISTORY_COMPACTION_MAX_BYTES,
  DOCUMENT_HISTORY_COMPACTION_MAX_ROWS,
} from "../../data/persistence/documents/records/documentHistoryPersistence";
export type { DocumentSyncVerdictOutcome } from "../../data/persistence/documents/records/documentSyncVerdictPersistence";
export { RecordedAttachmentSlotRepository } from "../../data/persistence/documents/records/recordedAttachmentSlotRepository";
export {
  classifyDatabaseFailure,
  retryWhileDatabaseBusy,
} from "../../data/sqlite/availability/databaseBusyRetry";
export type { ClientSQLiteTransactionScope } from "../../data/sqlite/sqlitePersistenceRuntime";
export type { ExecSql } from "../../data/sqlite/sqlSchema";
export { settleOutgoingPassAndDecideReArm } from "../../data/sync/outgoingUpdateSettlement";
export {
  classifySyncSubmitRefusal,
  type SyncRefusalCode,
} from "../../data/sync/syncAttention";
export {
  didRegainSyncPrerequisites,
  isDatabaseUnavailableError,
} from "../../data/sync/syncCoordinator";
export { backfillDocumentAttachmentNames } from "./attachments/attachmentFilenameBackfill";
export {
  deletePendingDocumentAttachment,
  markLocalDocumentAttachmentDetached,
  saveLocalDocumentAttachments,
  savePendingDocumentAttachment,
  settleDocumentAttachmentRemovalMarker,
} from "./attachments/attachmentPersistence";
export { backfillAttachmentThumbnails } from "./attachments/attachmentThumbnailBackfill";
export {
  type AttachmentThumbnail,
  drawHeldAttachmentThumbnails,
  readAttachmentThumbnail,
} from "./attachments/attachmentThumbnails";
export { runSerializedDocumentBlobMutation } from "./attachments/blobMutationLock";
export { reclaimDocumentOrphanBlobs } from "./attachments/orphanBlobReclaims";
export {
  createThumbnailDrawRun,
  type ThumbnailDrawSink,
} from "./attachments/thumbnailDrawLog";
export { resolveDocumentCreateAuthor } from "./author";
export {
  backfillDocumentCalendarIndex,
  type DocumentCalendarBackfillOptions,
  type DocumentCalendarBackfillProgress,
  type DocumentCalendarBackfillStatus,
  ensureDocumentCalendarSchema,
} from "./calendar/documentCalendarBackfill";
export {
  type DocumentCopyAttachmentUpload,
  type PersistedDocumentCopyPayload,
  readPersistedDocumentCopyPayload,
} from "./copySource";
export {
  buildMaterializedDocumentCreatePlan,
  documentWriterProjectionFromCreateResponse,
} from "./create";
export {
  emitReleasedDocumentListings,
  subscribeToReleasedDocumentListings,
} from "./create/releasedListings";
export type { CreateRemoteDocumentRequest } from "./create/remoteDocumentCreateRequest";
export {
  type DocumentFoundingUpdate,
  readDocumentFoundingUpdate,
} from "./history/documentFoundingUpdate";
export {
  type DocumentHistory,
  type DocumentHistoryStop,
  type DocumentHistoryVersion,
  type DocumentHistoryVersionEntry,
  type DocumentHistoryView,
  openDocumentHistory,
} from "./history/documentHistory";
export {
  type DocumentHistoryChange,
  type DocumentHistoryRowChange,
  type DocumentHistoryTextChange,
  isEmptyDocumentHistoryChange,
} from "./history/documentHistoryChange";
export type {
  CreditedHistoryUpdate,
  DocumentHistoryVerifiedRange,
} from "./history/documentHistoryProvenance";
export type {
  DocumentHistoryVerificationProgress,
  DocumentHistoryVerificationUnavailable,
} from "./history/documentHistoryRawPull";
export {
  type DocumentHistoryVerification,
  type DocumentHistoryVerificationOptions,
  type DocumentHistoryVerificationReport,
  verifyDocumentHistory,
  verifyDocumentHistorySnapshots,
} from "./history/documentHistoryVerification";
export {
  importDocumentHistoryTailUpdates,
  loadPersistedDocumentContent,
  mergePersistedDocumentHistory,
} from "./historyContent";
export { buildMaterializedDocumentLinkSetMutationPlan } from "./linkSet";
export {
  createLinkSetAttachmentReuse,
  type LinkSetAttachmentReuse,
} from "./linkSet/linkSetBlobRewraps";
export {
  enqueuePendingDocumentUpdate,
  listPendingDocumentUpdates,
} from "./pendingUpdatePersistence";
export {
  type AttachmentRemovalMarkerObservation,
  type AttachmentRemovalMarkerSettlement,
  type AttachmentRemovalRows,
  type AttachmentStagingRows,
  type DocumentBirthResult,
  type DocumentPeerRebaseInstall,
  type DocumentPeerRebaseRecord,
  type DocumentRecord,
  type DocumentsPersistence,
  defaultDocumentsPersistence,
  type LocalAttachmentRecord,
  loadPersistedDocumentStoreState,
  type PendingAttachmentRecord,
  type PendingAttachmentUploadIdentity,
  type PendingUpdateInsert,
  type PendingUpdateRecord,
  persistDocumentState,
  type QueuedPendingUpdateRecord,
  type RelinkPersistedDocumentInput,
  runSerializedSqlMutation,
  type SettleAttachmentRemovalMarkerInput,
} from "./persistence";
export {
  createDocumentProjectionUserKeyResolver,
  type DocumentProjectionKeyRuntime,
  type DocumentProjectionUserKeyResolver,
  didDocumentProjectionKeyRuntimeChange,
} from "./projectionKeys";
export { buildDocumentPurgeRequest } from "./purge";
export {
  type ActiveDocumentLinksChecker,
  deleteLocalDocumentCopyIfEligible,
  type LocalDocumentDiscardMode,
  type LocalDocumentDiscardTarget,
} from "./purge/localDocumentDiscard";
export {
  type DiscardedDocumentShellResult,
  deletePersistedDocument,
  discardPersistedDocumentToShell,
  hasDocumentPurgeCheckpoint,
  settleVerifiedRemotePurgeForPersistedDocument,
} from "./purge/persistedDocumentRemoval";
export type { RemoteDocumentServiceApi } from "./remote/remoteDocumentCollaborators";
export { RemoteDocumentService } from "./remote/remoteDocumentService";
export {
  createDocumentsWorkflowRuntime,
  createDocumentsWorkflowRuntimeFromSnapshot,
  type DocumentsWorkflowRuntime,
  type DocumentsWorkflowRuntimeGroups,
  type DocumentsWorkflowRuntimeInfra,
  type DocumentsWorkflowRuntimeInput,
  type DocumentsWorkflowRuntimeInputGroups,
  type DocumentsWorkflowRuntimeSnapshot,
} from "./runtime";
export {
  backfillDocumentSearchIndex,
  type DocumentSearchBackfillOptions,
  type DocumentSearchBackfillProgress,
  type DocumentSearchBackfillStatus,
  ensureDocumentSearchSchema,
} from "./search/documentSearchBackfill";
export { documentCreateSeedCandidate } from "./sync/initialSync";
export {
  type DocumentListingRevalidation,
  findOwedDocumentListingRead,
  forgetUnheldDocumentListingReads,
  isDocumentProcessedCursorWithheld,
  type ListedDocumentHead,
  type LoadedDocumentRecord,
  listLoadedRecordsSavedElsewhere,
  listOwedDocumentListingReads,
  type OwedDocumentRecord,
  oweListedDocumentReadsBehindListing,
  oweListedRecordReads,
  settleCoveredDocumentListingRead,
} from "./sync/listingRevalidation";
export {
  closeDocumentSyncLoroWindowInTransaction,
  createDocumentSyncLoroWindow,
  type DocumentSyncLoroWindow,
  noteDocumentSyncLoroWorkFailed,
  runDocumentSyncLoroWork,
  settleDocumentSyncLoroWindow,
} from "./sync/loroPassWindow";
export {
  claimDocumentSyncOrphanWindows,
  claimThenReadDocumentSyncPageLimit,
  readDocumentSyncPageLimit,
} from "./sync/loroWindows";
export {
  judgeDocumentSyncImports,
  readProcessedCursorForSync,
  readRecordedDocumentSyncVoids,
  recordCommittedDocumentSeedProgress,
  recordDocumentSyncVerdicts,
  recordUncursoredDocumentSyncVerdicts,
  reportDocumentSyncVoids,
} from "./sync/processedCursor";
export type {
  DocumentPeerRebaseOutcome,
  DocumentPeerRebaser,
  SyncRemoteDocumentRequest,
} from "./sync/remoteDocumentSyncPass";
export {
  getRuntimeHealth,
  prepareRuntimeRestart,
  type RuntimeHealthStatus,
  subscribeRuntimeHealth,
} from "./sync/runtimeRestart";
export type { DocumentSyncContainerRekeyBuilder } from "./sync/syncAttemptState";
export {
  committedUpdateVersions,
  documentSyncCommittedVersions,
} from "./sync/syncCommittedVersions";
export {
  type DocumentSyncLane,
  registerDocumentSyncLane,
  requestDocumentSyncLaneAndWait,
} from "./sync/syncLane";
export {
  peerRebaseChangedQueue,
  queuedRecoveryUpdates,
} from "./sync/syncPeerRebase";
export {
  DOCUMENT_SYNC_TRACE_FRAGMENT,
  DOCUMENT_SYNC_TRACE_PATTERN,
} from "./sync/syncTrace";
export { judgeUnrecordedDocumentSyncImports } from "./sync/unrecordedImports";
export {
  describeDocumentRevalidationFailure,
  describeDocumentSyncSubmitFailure,
  type TerminalSubmitFailureHandler,
} from "./syncFailures/syncFailureClassification";
export { shouldClearDocumentSyncFailureAfterPass } from "./syncFailures/syncFailureClearance";
export { DocumentRawHistoryUnavailableError } from "./syncPlan/documentRawHistoryError";
export type { RekeyPendingUpdate } from "./syncRekeys/syncRecoveryRekey";
export { createDocumentWriterPublicKeyResolver } from "./writerKeys";
