import type {
  EngineLocalPolicyHistoryPage,
  EngineLocalPolicyHistoryPageInput,
} from "../engine-proto/engineProtoPolicyHistoryMappers";
import type { EngineWasmHostState } from "../engine-wasm/engineWasmState";
import type { EngineWasmSyncMethods } from "../engine-wasm/engineWasmSyncTypes";
import type {
  EngineLocalIntentSummary,
  EngineWasmBackupExportOptions,
  EngineWasmBackupExportResult,
  EngineWasmBackupInspectResult,
  EngineWasmBackupRestoreOptions,
  EngineWasmBackupRestoreResult,
  EngineWasmCalendarItem,
  EngineWasmContainerInput,
  EngineWasmContainerSummary,
  EngineWasmDocumentAvatar,
  EngineWasmDocumentSummary,
  EngineWasmMigrateResult,
  EngineWasmReadDocumentResult,
  EngineWasmSaveDocumentInput,
  EngineWasmSaveDocumentResult,
  EngineWasmVersionInfo,
} from "../engine-wasm/engineWasmTypes";
import type { CoreWasmTransport } from "../transport";
import type { EngineListLocalIntentsOptions } from "./engineLocalIntents";
import type { EngineMutationMethods } from "./engineMutationTypes";
import type { EngineQueryMethods } from "./engineQueryTypes";
import type { EngineSessionMethods } from "./engineSessionTypes";
import type { EngineWorkflowMethods } from "./engineWorkflowTypes";

export interface EngineDeleteDocumentResult {
  readonly localId: string;
  readonly deleted: boolean;
  readonly purgedBlobCount: number;
  readonly failedBlobKeys: ReadonlyArray<string>;
}

/** What a local copy still has to be when `deleteDocument` deletes it: without a copy on the server, or shown in no folder. */
export type EngineLocalCopyCondition = "never-sent" | "without-folder";

/** A file by the slot that names it and by its content. */
export interface EngineDocumentFileRef {
  readonly slotId: string;
  readonly contentSha256: string;
}

/**
 * Whether this device has a file. `lost`: the slot has a file on record, and that
 * is gone. `not-yet-here`: the sync still has to download it. `unreadable`: it
 * could not be opened, which says nothing about whether it is lost.
 */
export type EngineCheckedDocumentFile =
  | {
      readonly slotId: string;
      readonly state: "held";
      readonly storageKey: string;
    }
  | {
      readonly slotId: string;
      readonly state: "lost" | "not-yet-here" | "unreadable";
    };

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
  readonly avatar?: EngineWasmDocumentAvatar | null;
  readonly localId: string;
  readonly documentId: string | null;
  readonly containerId: string | null;
  readonly effectiveAccessLevel: string | null;
  readonly firstName: string;
  readonly lastName: string;
  readonly nickname: string;
  readonly birthday: string;
  readonly userId: string | null;
  readonly encapsulationPublicKey: string | null;
  readonly isSelf: boolean;
  readonly updatedAt: string;
}

export interface EngineOrgSyncPausesResult {
  readonly pausedOrganizationIds: ReadonlyArray<string>;
  readonly resumeResets: Readonly<Record<string, string>>;
}

export interface EngineOrgStateSummary {
  readonly organizationId: string;
  readonly cursor: string | null;
  readonly profileDocumentId: string | null;
  readonly memberGroupId: string | null;
  readonly memberGroupStateHash: string | null;
  readonly organizationStateHash: string | null;
  readonly organizationStateVersion: number | null;
  readonly organizationKeyEpoch: number | null;
  readonly organizationKeyFingerprint: string | null;
  readonly organizationMemberCount: number | null;
  readonly updatedAt: string;
}

export interface EngineOrgDirectoryUserSummary {
  readonly userId: string;
  readonly signingKeyFingerprint: string | null;
  readonly encapsulationKeyFingerprint: string | null;
  readonly isPersonalOrganizationOwner: boolean;
  readonly status: string;
  readonly profileDocumentId: string | null;
  /** Locally projected roster-profile display name, if decrypted on this device. */
  readonly displayName: string | null;
  readonly joinedAt: string | null;
  readonly updatedAt: string;
  readonly disabledAt: string | null;
  readonly disabledByUserId: string | null;
  readonly leaveRequest: string | null;
  readonly twoFactorRequired: boolean;
  readonly createdAt: string;
}

export interface EngineResolveDisplayIdentitiesInput {
  readonly organizationId?: string | null | undefined;
  readonly identityTrustDomain?: string | null | undefined;
  readonly requesterUserId?: string | null | undefined;
  readonly userIds?: ReadonlyArray<string> | undefined;
  readonly deviceIds?: ReadonlyArray<string> | undefined;
}

export interface EngineDisplayUserIdentity {
  readonly userId: string;
  readonly displayName: string | null;
  readonly fallbackLabel: string;
  readonly isSelf: boolean;
  readonly rosterStatus: string | null;
  readonly profileDocumentId: string | null;
}

export interface EngineDisplayDeviceIdentity {
  readonly deviceId: string;
  readonly deviceLabel: string | null;
  readonly fallbackLabel: string;
  readonly isCurrentDevice: boolean;
}

export interface EngineResolveDisplayIdentitiesResult {
  readonly users: ReadonlyArray<EngineDisplayUserIdentity>;
  readonly devices: ReadonlyArray<EngineDisplayDeviceIdentity>;
}

export interface EngineOrgGroupSummary {
  readonly groupId: string;
  /** Empty as long as this device has not read the name. */
  readonly name: string;
  /** Whether nobody can read the name in the group's current state. */
  readonly nameUnreadable: boolean;
  readonly isBuiltin: boolean;
  readonly stateHash: string | null;
  readonly stateVersion: number | null;
  readonly keyEpoch: number | null;
  readonly keyFingerprint: string | null;
  readonly memberCount: number | null;
  readonly membersStateHash: string | null;
  readonly createdAt: string;
}

export interface EngineOrgGroupMemberSummary {
  readonly groupId: string;
  readonly userId: string;
  readonly stateHash: string | null;
  readonly role: string;
}

export interface EngineOrgContainerGrantSummary {
  readonly containerId: string;
  /** Null while this device has not read the name of the folder. */
  readonly containerDisplayName: string | null;
  /** The name of the group that has the grant. Null for a person's. */
  readonly groupName: string | null;
  readonly subjectType: string;
  readonly subjectId: string;
  readonly signingKeyFingerprint: string | null;
  readonly accessLevel: string;
  readonly depth: number;
  readonly isBuiltin: boolean;
  readonly parentId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly metadataAccessEpoch: number;
  readonly metadataAccessStateHash: string;
  readonly metadataDocumentId: string | null;
}

export interface EngineOrgDataUsageCategoryBreakdown {
  readonly category:
    | "containerMetadata"
    | "rosterProfiles"
    | "organizationMetadata"
    | "user";
  readonly byteLength: number;
  readonly documentCount: number;
  readonly updateCount: number;
}

export interface EngineOrgDataUsageSummary {
  readonly projectionVersion: number;
  readonly blobCount: number;
  readonly blobByteLength: number;
  readonly documentByteLength: number;
  readonly documentCount: number;
  readonly documentUpdateCount: number;
  readonly totalByteLength: number;
  readonly categoryBreakdown: ReadonlyArray<EngineOrgDataUsageCategoryBreakdown>;
  readonly refreshedAt: string;
}

/** The people, groups and grants are in the order to show them. */
export interface EngineOrgReadModelResult {
  readonly organizationId: string;
  /** Whether the user who asks is one of the Admins, or owns this personal organization. */
  readonly requesterIsAdmin: boolean;
  readonly paused: boolean;
  readonly appliedCursor: string | null;
  readonly state: EngineOrgStateSummary | null;
  readonly directoryUsers: ReadonlyArray<EngineOrgDirectoryUserSummary>;
  readonly groups: ReadonlyArray<EngineOrgGroupSummary>;
  readonly groupMembers: ReadonlyArray<EngineOrgGroupMemberSummary>;
  readonly grants: ReadonlyArray<EngineOrgContainerGrantSummary>;
  readonly dataUsage: EngineOrgDataUsageSummary | null;
}

export type { EngineListLocalIntentsOptions, EngineLocalIntentSummary };

export interface EngineLocalSyncNoticeSummary {
  readonly id: string;
  readonly kind: string;
  readonly organizationId: string | null;
  readonly objectId: string;
  readonly refusalCode: string;
  readonly message: string;
  readonly createdAt: string;
}

export interface EngineRecordSecurityIncidentInput {
  readonly code: string;
  readonly operation: string;
  readonly objectKind: string;
  readonly objectId?: string | null | undefined;
  readonly organizationId?: string | null | undefined;
  readonly trustDomain?: string | null | undefined;
  readonly evidenceHashes?: Readonly<Record<string, string>> | undefined;
  readonly detectedAt?: string | undefined;
  readonly lastDetectedAt?: string | undefined;
  readonly occurrenceCount?: number | undefined;
}

export interface EngineSecurityIncidentSummary {
  readonly id: string;
  readonly trustDomain: string | null;
  readonly code: string;
  readonly operation: string;
  readonly objectKind: string;
  readonly objectId: string | null;
  readonly organizationId: string | null;
  readonly evidenceHashes: Readonly<Record<string, string>>;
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
  readonly keyEpochCount?: number;
  readonly contactsSystemSlotV2?: string | null;
  /** Whether a key rotation of this install still has to be followed up. */
  readonly keyRotationMarked?: boolean;
  readonly updatedAt: string;
}

export interface EngineDomainMethods
  extends EngineSessionMethods,
    EngineWorkflowMethods,
    EngineMutationMethods,
    EngineQueryMethods {
  version(): EngineWasmVersionInfo;
  migrateSchema(): EngineWasmMigrateResult;
  upsertContainer(params: EngineWasmContainerInput): { readonly id: string };
  getContainer(id: string): EngineWasmContainerSummary | null;
  listContainers(
    organizationId?: string,
  ): ReadonlyArray<EngineWasmContainerSummary>;
  saveDocument(
    params: EngineWasmSaveDocumentInput,
  ): EngineWasmSaveDocumentResult;
  readDocument(localId: string): EngineWasmReadDocumentResult;
  /** Local-only document purge (refuses unsynced local updates or pending intents unless `force: true`; does not queue a server delete). With `onlyIf`, a copy that has changed since the caller read it stays, and counts as not deleted. */
  deleteDocument(
    localId: string,
    options?: {
      readonly force?: boolean;
      readonly onlyIf?: EngineLocalCopyCondition;
      readonly purgeBlobs?: boolean;
    },
  ): EngineDeleteDocumentResult;
  /** Which of a document's files this device has. Reads none of them. */
  checkDocumentFiles(
    localId: string,
    files: ReadonlyArray<EngineDocumentFileRef>,
  ): ReadonlyArray<EngineCheckedDocumentFile>;
  listDocumentContainerLinks(localId: string): ReadonlyArray<string>;
  listDocumentHistory(
    localId: string,
    options?: {
      readonly includePayloads?: boolean;
      readonly limit?: number;
    },
  ): ReadonlyArray<EngineDocumentHistoryItem>;
  listDocuments(containerId: string): ReadonlyArray<EngineWasmDocumentSummary>;
  searchDocuments(query: string, limit?: number): ReadonlyArray<string>;
  queryCalendar(
    startDate: string,
    endDate: string,
  ): ReadonlyArray<EngineWasmCalendarItem>;
  listContacts(
    containerId?: string,
    limit?: number,
  ): ReadonlyArray<EngineContactSummary>;
  getOrgReadModel(
    organizationId: string,
    requesterUserId?: string,
  ): EngineOrgReadModelResult;
  resolveDisplayIdentities(
    input: EngineResolveDisplayIdentitiesInput,
  ): EngineResolveDisplayIdentitiesResult;
  getLocalPolicyHistoryPage(
    input: EngineLocalPolicyHistoryPageInput,
  ): EngineLocalPolicyHistoryPage | null;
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
  listLocalIntents(
    options?: EngineListLocalIntentsOptions,
  ): ReadonlyArray<EngineLocalIntentSummary>;
  listLocalSyncNotices(): ReadonlyArray<EngineLocalSyncNoticeSummary>;
  listSecurityIncidents(
    limit?: number,
  ): ReadonlyArray<EngineSecurityIncidentSummary>;
  recordSecurityIncident(
    input: EngineRecordSecurityIncidentInput,
  ): EngineSecurityIncidentSummary | null;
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

export interface EngineWasmHostBase
  extends EngineDomainMethods,
    EngineWasmSyncMethods {
  readonly state: EngineWasmHostState;
  callRawProto(requestBytes: Uint8Array): Uint8Array;
  protoTransport(): CoreWasmTransport;
  dispose(): void;
}
