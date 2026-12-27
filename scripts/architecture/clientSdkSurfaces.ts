import { packageSourcePath } from "./dependencySourceRoots";

// The files each client SDK subsystem lets other subsystems import; see
// `subsystem-imports-use-declared-surface` in subsystemSurfaces.ts.
const sdk = packageSourcePath.clientSdk;

function sdkFiles(...relativePaths: readonly string[]): string[] {
  return relativePaths.map((relativePath) => `${sdk}/${relativePath}`);
}

export const documentStoreClientSurface = [`${sdk}/client/documents/index.ts`];

export const documentProjectionContractsSurface = [
  `${sdk}/data/documents/shared/stableDocumentId.ts`,
];

export const documentStoreSurface = [
  `${sdk}/data/documents/documentAttachment.ts`,
  `${sdk}/data/documents/documentCalendarProjection.ts`,
  `${sdk}/data/documents/documentConstants.ts`,
  `${sdk}/data/documents/documentKindRegistry.ts`,
  `${sdk}/data/documents/documentKindTypes.ts`,
  `${sdk}/data/documents/documentRestore.ts`,
  `${sdk}/data/documents/documentRowTypes.ts`,
  `${sdk}/data/documents/documentSearchProjection.ts`,
  `${sdk}/data/documents/documentSummary.ts`,
  `${sdk}/data/documents/editAttribution.ts`,
  `${sdk}/data/documents/envFile.ts`,
  `${sdk}/stores/documents/types.ts`,
  `${sdk}/workflows/documents/attachments/thumbnailDrawLog.ts`,
  `${sdk}/workflows/documents/history/documentHistoryChange.ts`,
  `${sdk}/workflows/documents/history/documentHistoryTypes.ts`,
  `${sdk}/workflows/documents/sync/syncTrace.ts`,
  `${sdk}/workflows/documents/syncPlan/documentRawHistoryError.ts`,
];

export const containerContentsClientSurface = [
  `${sdk}/client/containerContents/index.ts`,
];

export const containerContentsSurface = [
  `${sdk}/stores/container-contents/types.ts`,
  `${sdk}/workflows/container-contents/calendar/calendarTypes.ts`,
  `${sdk}/workflows/container-contents/documentQueries/types.ts`,
  `${sdk}/workflows/container-contents/info/blobInfoTypes.ts`,
  `${sdk}/workflows/container-contents/info/containerInfoTypes.ts`,
  `${sdk}/workflows/container-contents/info/documentInfoRemote.ts`,
  `${sdk}/workflows/container-contents/info/documentInfoTypes.ts`,
  `${sdk}/workflows/container-contents/pendingWrites/pendingWritesTypes.ts`,
  `${sdk}/workflows/container-contents/search/searchTypes.ts`,
  `${sdk}/workflows/container-contents/syncState.ts`,
  `${sdk}/workflows/container-contents/systemSlot.ts`,
];

export const containerDataSurface = [
  `${sdk}/data/containers/shared/containerPathLimits.ts`,
];

export const localBackupSurface = [
  `${sdk}/data/backup/backupConstants.ts`,
  `${sdk}/data/backup/backupFileHeader.ts`,
  `${sdk}/data/backup/backupRestoreConflict.ts`,
  `${sdk}/data/backup/backupTypes.ts`,
];

export const blobStorageClientSurface = [`${sdk}/client/blobs/index.ts`];

export const blobStorageSurface = [
  `${sdk}/data/blobs/blobContracts.ts`,
  `${sdk}/data/blobs/blobThumbnails.ts`,
  `${sdk}/data/blobs/coLocatedRustBlobStore.ts`,
  `${sdk}/data/blobs/createBlobStore.ts`,
  `${sdk}/data/blobs/encryptedBlobStore.ts`,
  `${sdk}/data/blobs/memoryBlobStore.ts`,
  `${sdk}/data/blobs/opfsBlobStore.ts`,
  `${sdk}/workflows/blobs/upload/bindTrace.ts`,
];

export const organizationClientSurface = [
  `${sdk}/client/organizations/index.ts`,
];

export const organizationReadModelSurface = [
  `${sdk}/workflows/organizations/billing.ts`,
  `${sdk}/workflows/organizations/profiles/organizationProfileMetadata.ts`,
  `${sdk}/workflows/organizations/profiles/rosterProfileMetadata.ts`,
  `${sdk}/workflows/organizations/readModel/types.ts`,
];

export const rootConsoleSurface = [
  `${sdk}/client/root/index.ts`,
  `${sdk}/workflows/root/index.ts`,
];

export const principalPolicySurface = sdkFiles(
  "data/principals/principalMutationJournalRecord.ts",
  "data/principals/principalMutationJournalShape.ts",
);

export const registrationSurface = sdkFiles(
  "workflows/registration/legalTermsOutdatedError.ts",
  "workflows/registration/registrationIds.ts",
);

export const deviceFirstClientSurface = [`${sdk}/client/deviceFirst/index.ts`];

export const syncCoordinationSurface = [
  `${sdk}/data/shared/domainScope.ts`,
  `${sdk}/data/sync/crdtPeerSeed.ts`,
  `${sdk}/data/sync/downloadHistory.ts`,
  `${sdk}/data/sync/syncAttention.ts`,
  `${sdk}/data/sync/syncTelemetry.ts`,
];

export const identitySurface = [
  `${sdk}/data/trustedUserIdentity/admission.ts`,
  `${sdk}/data/trustedUserIdentity/identityLink.ts`,
  `${sdk}/data/trustedUserIdentity/trustDomain.ts`,
  `${sdk}/data/trustedUserIdentity/validation.ts`,
];

export const identitySessionClientSurface = [
  `${sdk}/client/identity/index.ts`,
  `${sdk}/client/identity/keyPackage.ts`,
  `${sdk}/client/identity/userIdentities.ts`,
  `${sdk}/client/session/accountDeletion.ts`,
  `${sdk}/client/session/engineShellSession.ts`,
  `${sdk}/client/session/installDevice.ts`,
  `${sdk}/client/session/sessionLifetime.ts`,
  `${sdk}/client/session/sessionRecoveryErrors.ts`,
  `${sdk}/client/session/sessionRootAuthority.ts`,
  `${sdk}/client/session/sessionTypes.ts`,
  `${sdk}/client/twoFactor/index.ts`,
  `${sdk}/client/twoFactor/twoFactorTypes.ts`,
];

export const localKeyringSurface = [
  `${sdk}/client/localKeyring/index.ts`,
  `${sdk}/client/localKeyring/localKeyringPinCode.ts`,
];

export const purchasesSurface = [
  `${sdk}/client/billing/directCheckout.ts`,
  `${sdk}/client/billing/purchases.ts`,
];

export const keyingVerificationSurface = [
  `${sdk}/data/keying/`,
  `${sdk}/data/keyingProjectionVerification/cancellation.ts`,
];

export const securityIncidentClientSurface = [
  `${sdk}/client/securityIncidents/index.ts`,
];

export const securityIncidentSurface = [
  `${sdk}/data/shared/securityIncidents.ts`,
];

export const rustEngineClientSurface = [`${sdk}/engine/index.ts`];
export const rustEngineWorkflowsSurface = [
  `${sdk}/engine-workflows/index.ts`,
  `${sdk}/engine-workflows/org/defaultProvisionedSystemContainers.ts`,
];

export const runtimeRootSurface = [
  `${sdk}/client/index.ts`,
  `${sdk}/Tearleads.ts`,
  `${sdk}/TearleadsOptions.ts`,
  `${sdk}/client/host/`,
  `${sdk}/client/runtime/database.ts`,
  `${sdk}/index.ts`,
];
