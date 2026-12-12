import { defineSqlTableSchema, type SqlTableSchema } from "../sqlTableSchema";
import { blobThumbnails, blobThumbnailTables } from "./blobThumbnailSchema";
import { containerDocumentTombstoneHolds } from "./containerDocumentTombstoneHoldSchema";
import {
  containerSQLiteSchema,
  containerTableSchemas,
} from "./containerSchema";
import {
  containerSearchContent,
  containerSearchTables,
} from "./containerSearchSchema";
import {
  containerSyncWatermarks,
  containerSyncWatermarkTables,
} from "./containerSyncWatermarkSchema";
import {
  documentAttachmentBlobProjection,
  documentPendingAttachments,
} from "./documentAttachmentSchema";
import {
  documentCalendarIndex,
  documentCalendarItems,
  documentCalendarTables,
} from "./documentCalendarSchema";
import { documentOrphanBlobReclaims } from "./documentOrphanBlobReclaimSchema";
import { documentIntentLinkTargets } from "./documentPlacementIntentSchema";
import {
  documentContainerProjection,
  documentContainerProjectionTables,
  documentProjection,
  documentProjectionTables,
} from "./documentProjectionSchema";
import { documents, documentTables } from "./documentRecordSchema";
import {
  documentSearchContent,
  documentSearchTables,
} from "./documentSearchSchema";
import {
  accessManifestCheckpoints,
  documentPurgeCheckpoints,
  keyingCheckpointTables,
} from "./keyingCheckpointSchema";
import { localIntents } from "./localIntentSchema";
import {
  localSyncNotices,
  localSyncNoticeTables,
} from "./localSyncNoticeSchema";
import * as organizationDataUsage from "./organizationDataUsageSchema";
import { organizationFounders } from "./organizationFounderSchema";
import * as provisioningAttempt from "./organizationProvisioningAttemptSchema";
import {
  organizationReadModelSQLiteSchema,
  organizationReadModelTables,
} from "./organizationReadModelTableRegistry";
import * as organizationSyncPause from "./organizationSyncPauseSchema";
import { principalGrantRetirements } from "./principalGrantRetirementSchema";
import {
  principalHistoryEntries,
  principalHistoryNodes,
  principalHistoryPrefixes,
} from "./principalHistoryEvidenceSchema";
import { principalKeyEnvelopeArchive } from "./principalHistoryRetentionSchema";
import { principalHistoryStages } from "./principalHistoryStageSchema";
import {
  principalMutationJournal,
  principalMutationJournalTables,
} from "./principalMutationJournalSchema";
import {
  principalPolicyBundleReferences,
  principalPolicyBundles,
  principalPolicyCheckpoints,
  principalPolicyCheckpointTable,
  principalPolicyTables,
} from "./principalPolicySchema";
import {
  securityIncidents,
  securityIncidentTable,
} from "./securityIncidentSchema";
import {
  trustedUserIdentityPins,
  trustedUserIdentityPinTables,
  userDeviceChainCheckpoints,
} from "./trustedUserIdentityPinSchema";
import {
  userDeviceEnrollments,
  userDeviceEnrollmentTables,
} from "./userDeviceEnrollmentSchema";
import {
  verifiedAccessManifestBundles,
  verifiedManifestBundleTables,
} from "./verifiedManifestBundleSchema";

export {
  containerHydrationTombstones,
  containerMetadataRevalidations,
  containers,
  dormantContainerMetadata,
  dormantMetadataSweepRequests,
  supersededContainerBindings,
  verifiedSessionRoots,
  verifiedSessionRootTables,
} from "./containerSchema";
export {
  documentAttachmentBlobProjection,
  documentPendingAttachments,
} from "./documentAttachmentSchema";
export {
  CONTAINER_CREATE_INTENT_TYPE,
  inContainerIntentLanes,
  inLocalIntentLane,
  LOCAL_INTENT_LANES,
  LOCAL_INTENT_SUBJECT,
  localIntents,
} from "./localIntentSchema";
export {
  localSyncNotices,
  localSyncNoticeTables,
} from "./localSyncNoticeSchema";
export {
  principalPolicyBundleReferences,
  principalPolicyBundles,
  principalPolicyCheckpoints,
} from "./principalPolicySchema";
export { securityIncidents } from "./securityIncidentSchema";
export { containerDocumentTombstoneHolds, organizationReadModelTables };

const securityIncidentTables: ReadonlyArray<SqlTableSchema> = [
  securityIncidentTable,
];

export const containerTables = containerTableSchemas;

export const localIntentTables: ReadonlyArray<SqlTableSchema> = [
  {
    ...defineSqlTableSchema(localIntents),
    requiredColumns: ["failure_code"],
  },
];

export const documentPlacementIntentTables: ReadonlyArray<SqlTableSchema> = [
  ...localIntentTables,
  defineSqlTableSchema(documentIntentLinkTargets),
];

export const clientSqlTables: ReadonlyArray<SqlTableSchema> = [
  ...principalMutationJournalTables,
  ...documentTables,
  ...principalPolicyTables,
  ...keyingCheckpointTables.filter((t) => t !== principalPolicyCheckpointTable),
  ...verifiedManifestBundleTables,
  ...trustedUserIdentityPinTables,
  ...userDeviceEnrollmentTables,
  ...securityIncidentTables,
  ...containerTables,
  ...localSyncNoticeTables,
  ...documentContainerProjectionTables,
  ...documentPlacementIntentTables,
  ...documentProjectionTables,
  ...blobThumbnailTables,
  ...documentCalendarTables,
  ...documentSearchTables,
  ...containerSearchTables,
  ...containerSyncWatermarkTables,
  ...organizationReadModelTables,
  ...organizationDataUsage.organizationDataUsageTables,
  ...provisioningAttempt.organizationProvisioningAttemptTables,
  ...organizationSyncPause.organizationSyncPauseTables,
];

export const clientSQLiteSchema = {
  principalKeyEnvelopeArchive,
  principalMutationJournal,
  principalHistoryEntries,
  principalHistoryNodes,
  principalHistoryPrefixes,
  principalHistoryStages,
  organizationFounders,
  principalGrantRetirements,
  documents,
  principalPolicyBundles,
  principalPolicyBundleReferences,
  accessManifestCheckpoints,
  documentPurgeCheckpoints,
  principalPolicyCheckpoints,
  verifiedAccessManifestBundles,
  trustedUserIdentityPins,
  userDeviceChainCheckpoints,
  userDeviceEnrollments,
  securityIncidents,
  ...containerSQLiteSchema,
  localSyncNotices,
  documentContainerProjection,
  localIntents,
  documentIntentLinkTargets,
  documentProjection,
  documentCalendarIndex,
  documentCalendarItems,
  documentSearchContent,
  containerSearchContent,
  documentPendingAttachments,
  documentAttachmentBlobProjection,
  documentOrphanBlobReclaims: documentOrphanBlobReclaims,
  blobThumbnails,
  containerSyncWatermarks,
  ...organizationReadModelSQLiteSchema,
  ...organizationDataUsage.organizationDataUsageSQLiteSchema,
  ...provisioningAttempt.organizationProvisioningAttemptSQLiteSchema,
  ...organizationSyncPause.organizationSyncPauseSQLiteSchema,
};
