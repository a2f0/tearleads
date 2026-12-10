import type { EngineWasmHostState } from "./engineWasmState";
import type { EngineWasmSyncMethods } from "./engineWasmSyncTypes";
import type {
  EngineWasmBackupExportOptions,
  EngineWasmBackupExportResult,
  EngineWasmBackupInspectResult,
  EngineWasmBackupRestoreOptions,
  EngineWasmBackupRestoreResult,
  EngineWasmCalendarItem,
  EngineWasmContainerInput,
  EngineWasmContainerSummary,
  EngineWasmDocumentSummary,
  EngineWasmMigrateResult,
  EngineWasmReadDocumentResult,
  EngineWasmSaveDocumentInput,
  EngineWasmSaveDocumentResult,
  EngineWasmVersionInfo,
} from "./engineWasmTypes";

export interface EngineDeleteDocumentResult {
  readonly localId: string;
  readonly deleted: boolean;
  readonly purgedBlobCount: number;
}

export interface EngineDocumentHistoryItem {
  readonly id: string;
  readonly status: string;
  readonly origin: string | null;
  readonly updateId: string | null;
  readonly rekeyCount: number;
  readonly createdAt: string;
  readonly updateData?: string;
}

export interface EngineContactSummary {
  readonly localId: string;
  readonly documentId: string | null;
  readonly containerId: string | null;
  readonly firstName: string;
  readonly lastName: string;
  readonly nickname: string;
  readonly birthday: string;
  readonly userId: string | null;
  readonly encapsulationPublicKey: string | null;
  readonly isSelf: boolean;
  readonly updatedAt: string;
}

export interface EngineContainerTombstoneResult {
  readonly containerId: string;
  readonly reason: "deleted" | "access_revoked";
  readonly generation: number;
  readonly cleared: boolean;
  readonly updatedAt: string;
}

export interface EngineOrgSyncPausesResult {
  readonly pausedOrganizationIds: ReadonlyArray<string>;
  readonly resumeResets: Readonly<Record<string, string>>;
}

export interface EngineOrgReadModelResult {
  readonly organizationId: string;
  readonly paused: boolean;
  readonly appliedCursor: string | null;
  readonly state: Readonly<Record<string, unknown>> | null;
  readonly directoryUsers: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly groups: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly groupMembers: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly grants: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly dataUsage: Readonly<Record<string, unknown>> | null;
}

export interface EngineLocalIntentSummary {
  readonly id: string;
  readonly lane: string;
  readonly intentType: string;
  readonly subjectId: string;
  readonly localId: string | null;
  readonly targetContainerId: string;
  readonly sourceContainerId: string | null;
  readonly syncStatus: string;
  readonly holdKind: string | null;
  readonly holdSince: string | null;
  readonly failureCode: string | null;
  readonly lastError: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface EngineLocalSyncNoticeSummary {
  readonly id: string;
  readonly kind: string;
  readonly organizationId: string | null;
  readonly objectId: string;
  readonly refusalCode: string;
  readonly message: string;
  readonly createdAt: string;
}

export interface EngineSecurityIncidentSummary {
  readonly id: string;
  readonly trustDomain: string | null;
  readonly code: string;
  readonly operation: string;
  readonly objectKind: string;
  readonly objectId: string | null;
  readonly organizationId: string | null;
  readonly evidenceHashesJson: string;
  readonly detectedAt: string;
  readonly lastDetectedAt: string;
  readonly occurrenceCount: number;
}

export interface EngineDeviceEnrollmentSummary {
  readonly identityTrustDomain: string;
  readonly userId: string;
  readonly status: string;
  readonly deviceId: string;
  readonly signingPublicKey: string;
  readonly encapsulationPublicKey: string;
  readonly chainVersion: number;
  readonly chainStateHash: string;
  readonly updatedAt: string;
}

export interface EngineDomainMethods {
  version(): EngineWasmVersionInfo;
  migrateSchema(): EngineWasmMigrateResult;
  upsertContainer(params: EngineWasmContainerInput): { readonly id: string };
  getContainer(id: string): EngineWasmContainerSummary | null;
  listContainers(
    organizationId?: string,
  ): ReadonlyArray<EngineWasmContainerSummary>;
  listChildContainers(
    parentId: string,
  ): ReadonlyArray<EngineWasmContainerSummary>;
  deleteContainers(ids: ReadonlyArray<string>): {
    readonly deletedCount: number;
  };
  searchContainers(query: string, limit?: number): ReadonlyArray<string>;
  recordContainerTombstone(
    containerId: string,
    reason: "deleted" | "access_revoked",
    updatedAt?: string,
  ): EngineContainerTombstoneResult;
  saveDocument(
    params: EngineWasmSaveDocumentInput,
  ): EngineWasmSaveDocumentResult;
  readDocument(localId: string): EngineWasmReadDocumentResult;
  deleteDocument(
    localId: string,
    options?: { readonly force?: boolean; readonly purgeBlobs?: boolean },
  ): EngineDeleteDocumentResult;
  setDocumentContainerLinks(
    localId: string,
    containerIds: ReadonlyArray<string>,
  ): ReadonlyArray<string>;
  listDocumentContainerLinks(localId: string): ReadonlyArray<string>;
  listDocumentHistory(
    localId: string,
    options?: { readonly includePayloads?: boolean },
  ): ReadonlyArray<EngineDocumentHistoryItem>;
  listDocuments(containerId: string): ReadonlyArray<EngineWasmDocumentSummary>;
  searchDocuments(query: string, limit?: number): ReadonlyArray<string>;
  queryCalendar(
    startDate: string,
    endDate: string,
  ): ReadonlyArray<EngineWasmCalendarItem>;
  listContacts(containerId?: string): ReadonlyArray<EngineContactSummary>;
  getOrgReadModel(
    organizationId: string,
    requesterUserId?: string,
  ): EngineOrgReadModelResult;
  listOrgSyncPauses(): EngineOrgSyncPausesResult;
  setOrgSyncPause(
    organizationId: string,
    paused: boolean,
    resumeNonce?: string,
  ): {
    readonly organizationId: string;
    readonly paused: boolean;
    readonly pausedCount: number;
  };
  listLocalIntents(options?: {
    readonly lane?: string;
    readonly status?: string;
    readonly limit?: number;
  }): ReadonlyArray<EngineLocalIntentSummary>;
  listLocalSyncNotices(): ReadonlyArray<EngineLocalSyncNoticeSummary>;
  listSecurityIncidents(
    limit?: number,
  ): ReadonlyArray<EngineSecurityIncidentSummary>;
  getDeviceEnrollment(
    identityTrustDomain: string,
    userId: string,
  ): EngineDeviceEnrollmentSummary | null;
  writeBlob(
    storageKey: string,
    bytes: Uint8Array,
  ): { readonly byteLength: number };
  readBlob(storageKey: string): Uint8Array | null;
  deleteBlob(storageKey: string): void;
  exportBackup(
    options: EngineWasmBackupExportOptions,
  ): EngineWasmBackupExportResult;
  inspectBackup(
    archiveBytes: Uint8Array,
    password?: string,
  ): EngineWasmBackupInspectResult;
  restoreBackup(
    archiveBytes: Uint8Array,
    options?: EngineWasmBackupRestoreOptions,
  ): EngineWasmBackupRestoreResult;
}

export interface EngineWasmHost
  extends EngineDomainMethods,
    EngineWasmSyncMethods {
  readonly state: EngineWasmHostState;
  dispose(): void;
}
