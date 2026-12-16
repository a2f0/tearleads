export {
  unwrapContainerKekPath,
  unwrapDocumentContentKeyTarget,
} from "../../data/documents/shared/projection";
export { persistedDocumentCreateStateFromResponse } from "../../data/documents/shared/responses";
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
export { RecordedAttachmentSlotRepository } from "../../data/persistence/documents/records/recordedAttachmentSlotRepository";
export {
  classifyDatabaseFailure,
  retryWhileDatabaseBusy,
} from "../../data/sqlite/availability/databaseBusyRetry";
export type { ClientSQLiteTransactionScope } from "../../data/sqlite/sqlitePersistenceRuntime";
export type { ExecSql } from "../../data/sqlite/sqlSchema";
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
export { createDocumentWriterPublicKeyResolver } from "./writerKeys";
