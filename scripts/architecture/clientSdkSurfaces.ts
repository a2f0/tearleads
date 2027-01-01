import { packageSourcePath } from "./dependencySourceRoots";

// The files each client SDK subsystem lets other subsystems import; see
// `subsystem-imports-use-declared-surface` in subsystemSurfaces.ts.
const sdk = packageSourcePath.clientSdk;

export const clientSdkDocumentDataFiles = [
  "data/documents/documentAttachment.ts",
  "data/documents/documentCalendarProjection.ts",
  "data/documents/documentConstants.ts",
  "data/documents/documentKindRegistry.ts",
  "data/documents/documentKindTypes.ts",
  "data/documents/documentRestore.ts",
  "data/documents/documentRowTypes.ts",
  "data/documents/documentSearchProjection.ts",
  "data/documents/documentSummary.ts",
  "data/documents/envFile.ts",
] as const;

const clientSdkSurfaceRelativePaths: Readonly<
  Record<string, readonly string[]>
> = {
  "Document Store Client": ["client/documents/index.ts"],
  "Document Projection Contracts": [
    "data/documents/shared/stableDocumentId.ts",
  ],
  "Document Store & Sync": [
    ...clientSdkDocumentDataFiles,
    "stores/documents/types.ts",
    "workflows/documents/attachments/thumbnailDrawLog.ts",
    "workflows/documents/history/documentHistoryChange.ts",
    "workflows/documents/history/documentHistoryTypes.ts",
    "workflows/documents/sync/syncTrace.ts",
    "workflows/documents/syncPlan/documentRawHistoryError.ts",
  ],
  "Container Contents Client": ["client/containerContents/index.ts"],
  "Container Contents": [
    "stores/container-contents/types.ts",
    "workflows/container-contents/calendar/calendarTypes.ts",
    "workflows/container-contents/documentQueries/types.ts",
    "workflows/container-contents/info/blobInfoTypes.ts",
    "workflows/container-contents/info/containerInfoTypes.ts",
    "workflows/container-contents/info/documentInfoTypes.ts",
    "workflows/container-contents/pendingWrites/pendingWritesTypes.ts",
    "workflows/container-contents/search/searchTypes.ts",
    "workflows/container-contents/syncState.ts",
    "workflows/container-contents/systemSlot.ts",
  ],
  "Container Data": ["data/containers/shared/containerPathLimits.ts"],
  "Local Backup": [
    "data/backup/backupConstants.ts",
    "data/backup/backupFileHeader.ts",
    "data/backup/backupRestoreConflict.ts",
    "data/backup/backupTypes.ts",
  ],
  "Blob Storage Client": ["client/blobs/index.ts"],
  "Client Blob Storage": [
    "data/blobs/blobContracts.ts",
    "data/blobs/blobThumbnails.ts",
    "data/blobs/coLocatedRustBlobStore.ts",
    "data/blobs/createBlobStore.ts",
    "data/blobs/encryptedBlobStore.ts",
    "data/blobs/memoryBlobStore.ts",
    "data/blobs/opfsBlobStore.ts",
    "workflows/blobs/upload/bindTrace.ts",
  ],
  "Organization Client": ["client/organizations/index.ts"],
  "Organization Read Models": [
    "workflows/organizations/billing.ts",
    "workflows/organizations/profiles/organizationProfileMetadata.ts",
    "workflows/organizations/profiles/rosterProfileMetadata.ts",
    "workflows/organizations/readModel/types.ts",
  ],
  "Root Console Client": ["client/root/index.ts", "workflows/root/index.ts"],
  "Principal Policy (client)": [
    "data/principals/principalMutationJournalRecord.ts",
    "data/principals/principalMutationJournalShape.ts",
  ],
  "Client Registration": [
    "workflows/registration/legalTermsOutdatedError.ts",
    "workflows/registration/registrationIds.ts",
  ],
  "Device-First Sync Client": ["client/deviceFirst/index.ts"],
  "Sync Coordination": [
    "data/shared/domainScope.ts",
    "data/sync/crdtPeerSeed.ts",
    "data/sync/downloadHistory.ts",
    "data/sync/syncAttention.ts",
    "data/sync/syncTelemetry.ts",
  ],
  "Identity & Session": [
    "data/trustedUserIdentity/admission.ts",
    "data/trustedUserIdentity/identityLink.ts",
    "data/trustedUserIdentity/trustDomain.ts",
    "data/trustedUserIdentity/validation.ts",
  ],
  "Identity & Session Client": [
    "client/identity/index.ts",
    "client/identity/keyPackage.ts",
    "client/identity/userIdentities.ts",
    "client/session/accountDeletion.ts",
    "client/session/engineShellSession.ts",
    "client/session/installDevice.ts",
    "client/session/sessionLifetime.ts",
    "client/session/sessionRecoveryErrors.ts",
    "client/session/sessionRootAuthority.ts",
    "client/session/sessionTypes.ts",
    "client/twoFactor/index.ts",
    "client/twoFactor/twoFactorTypes.ts",
  ],
  "Local Keyring": [
    "client/localKeyring/index.ts",
    "client/localKeyring/localKeyringPinCode.ts",
  ],
  "Client Purchases": [
    "client/billing/directCheckout.ts",
    "client/billing/purchases.ts",
  ],
  "Keying Verification": [
    "data/keying/",
    "data/keyingProjectionVerification/cancellation.ts",
  ],
  "Security Incident Client": ["client/securityIncidents/index.ts"],
  "Security Incident Detection": ["data/shared/securityIncidents.ts"],
  "Rust Engine Client": ["engine/index.ts"],
  "Rust Engine Workflows": [
    "engine-workflows/index.ts",
    "engine-workflows/org/defaultProvisionedSystemContainers.ts",
  ],
  "SDK Runtime & Composition Root": [
    "client/index.ts",
    "Tearleads.ts",
    "TearleadsOptions.ts",
    "client/host/",
    "client/runtime/database.ts",
    "index.ts",
  ],
};

export const clientSdkSurfaces: Readonly<Record<string, readonly string[]>> =
  Object.fromEntries(
    Object.entries(clientSdkSurfaceRelativePaths).map(([name, paths]) => [
      name,
      paths.map((relativePath) => `${sdk}/${relativePath}`),
    ]),
  );
