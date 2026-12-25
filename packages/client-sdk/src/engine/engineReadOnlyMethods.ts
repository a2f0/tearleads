import type { EngineClientCommand } from "./engineClientTypes";

/**
 * Engine methods that never mutate SQLite ViewModel slices (including staging
 * backup-stream commands that only touch temporary stream sessions and
 * `takeRemoteWorkflowResult`, which pops an in-memory sensitive workflow
 * payload without touching SQLite) and therefore skip `listSliceRevisions()`
 * diffing in direct and remote transports.
 */
export const ENGINE_READ_ONLY_METHODS: ReadonlySet<
  EngineClientCommand["method"]
> = new Set<EngineClientCommand["method"]>([
  "version",
  "listContainers",
  "getContainer",
  "readDocument",
  "listDocuments",
  "searchDocuments",
  "queryCalendar",
  "readBlob",
  "exportBackup",
  "inspectBackup",
  "beginBackupExport",
  "readBackupExportChunk",
  "finishBackupExport",
  "beginBackupRestore",
  "appendBackupRestoreChunk",
  "abortBackupSession",
  "listRecoveryFolders",
  "listPendingDownloads",
  "listDownloadHistory",
  "listBlobInfo",
  "inspectDocumentBlame",
  "measureOrgDeviceDataUsage",
  "getPolicyJournalStatus",
  "listDocumentContainerLinks",
  "listDocumentHistory",
  "closeDocumentSession",
  "inspectDocumentHistory",
  "listContacts",
  "getOrgReadModel",
  "listOrgSyncPauses",
  "listLocalIntents",
  "listLocalSyncNotices",
  "listSecurityIncidents",
  "getDeviceEnrollment",
  "getBoundUserId",
  "getOrganizationRoot",
  "getDatabaseCharacteristics",
  "listLocalOrganizations",
  "listAllDocuments",
  "digestDocuments",
  "digestDocumentFolders",
  "loadDocumentSummary",
  "findDocumentSummary",
  "listDocumentFinalVoidUpdateIds",
  "searchDocumentsDetailed",
  "queryCalendarDetailed",
  "listCalendarSources",
  "listPendingWrites",
  "getBlobThumbnail",
  "listBlobsNeedingThumbnails",
  "listContactIdentityCandidates",
  "listSliceRevisions",
  "getSliceSnapshot",
  "syncStatus",
  "takeRemoteWorkflowResult",
  "seedVerifyLocal",
]);
