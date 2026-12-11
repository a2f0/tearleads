import type { EngineClientCommand } from "./engineClientTypes";

/**
 * Engine methods that never mutate SQLite or in-memory ViewModel state and
 * therefore skip slice-revision diffing in direct and remote transports.
 */
export const ENGINE_READ_ONLY_METHODS: ReadonlySet<
  EngineClientCommand["method"]
> = new Set<EngineClientCommand["method"]>([
  "version",
  "listContainers",
  "getContainer",
  "listChildContainers",
  "searchContainers",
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
  "inspectDocumentBlame",
  "measureOrgDeviceDataUsage",
  "getPolicyJournalStatus",
  "listDocumentContainerLinks",
  "listDocumentHistory",
  "listContacts",
  "getOrgReadModel",
  "listOrgSyncPauses",
  "listLocalIntents",
  "listLocalSyncNotices",
  "listSecurityIncidents",
  "getDeviceEnrollment",
  "listSliceRevisions",
  "getSliceSnapshot",
  "syncStatus",
  "takeRemoteWorkflowResult",
]);
