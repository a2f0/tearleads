// The SQLite tables each client SDK subsystem owns, by the name of their
// `sqliteTable` export, and the ones it lets other subsystems read. Only the
// owner writes a table; see `subsystem-uses-own-tables` in subsystemTables.ts.

export const documentStoreTables = [
  "blobThumbnails",
  "containerDocumentTombstoneHolds",
  "documentAttachmentBlobProjection",
  "documentAvatarProjection",
  "documentCalendarIndex",
  "documentCalendarItems",
  "documentDiscoveryHeads",
  "documentDiscoverySequence",
  "documentHistoryCheckpoints",
  "documentHistoryUpdates",
  "documentListingRevalidations",
  "documentLoroIsolation",
  "documentLoroWindows",
  "documentOrphanBlobReclaims",
  "documentPeerPreemptions",
  "documentPendingAttachments",
  "documentProjection",
  "documentProjectionText",
  "documentRecordedAttachmentSlots",
  "documentSearchContent",
  "documentSyncProgress",
  "documentVoidUpdates",
  "documents",
  "pendingDocumentDiscoveries",
];

export const containerContentsTables = [
  "containerHydrationTombstones",
  "containerMetadataRevalidations",
  "containerSearchContent",
  "containerSyncWatermarks",
  "containers",
  "documentContainerProjection",
  "documentIntentLinkTargets",
  "documentLaneRevalidations",
  "dormantContainerMetadata",
  "dormantMetadataSweepRequests",
  "localIntents",
  "localSyncNotices",
  "supersededContainerBindings",
  "verifiedSessionRoots",
];

export const organizationReadModelTables = [
  "organizationDataUsageSnapshots",
  "organizationPresentationDenials",
  "organizationProvisioningAttempts",
  "organizationReadModelContainerGrants",
  "organizationReadModelDirectoryUsers",
  "organizationReadModelGroupMembers",
  "organizationReadModelGroups",
  "organizationReadModelRequesters",
  "organizationReadModelState",
];

export const principalPolicyTables = [
  "principalHistoryEntries",
  "principalHistoryNodes",
  "principalHistoryPrefixes",
  "principalHistoryStages",
  "principalKeyEnvelopeArchive",
  "principalMutationJournal",
  "principalPolicyBundleReferences",
  "principalPolicyBundles",
];

export const principalPolicyContractsTables = ["principalGrantRetirements"];

export const identityTables = [
  "pendingPersonalOrgRotations",
  "trustedUserIdentityPins",
  "userDeviceChainCheckpoints",
  "userDeviceEnrollments",
];

export const syncCoordinationTables = [
  "organizationSyncPauses",
  "organizationSyncResumeResets",
];

export const keyingVerificationTables = [
  "accessManifestCheckpoints",
  "documentPurgeCheckpoints",
  "organizationFounders",
  "principalPolicyCheckpoints",
  "verifiedAccessManifestBundles",
];

export const securityIncidentTables = ["securityIncidents"];

// Container Contents is a read model over documents and their placements; its
// listing, pending-write, and priming queries join the document tables, and it
// loads each folder's metadata document from its history checkpoint. Keying
// reads discovery evidence to choose which verified bundles a request cites.
// Organization Read Models sums the stored bytes of an organization's
// documents and files, projected text included, for on-device data usage.
export const documentStoreReadableTables = [
  "containerDocumentTombstoneHolds",
  "documentAttachmentBlobProjection",
  "documentAvatarProjection",
  "documentCalendarIndex",
  "documentCalendarItems",
  "documentDiscoveryHeads",
  "documentHistoryCheckpoints",
  "documentHistoryUpdates",
  "documentPeerPreemptions",
  "documentPendingAttachments",
  "documentProjection",
  "documentProjectionText",
  "documentSearchContent",
  "documentVoidUpdates",
  "documents",
  "pendingDocumentDiscoveries",
];

// The folder tree, document placements, and queued intents: Document Store
// reads them to delete and report on documents, and Keying to walk a folder's
// lineage when choosing which verified bundles to cite. Organization Read
// Models attributes folder metadata to an organization, including metadata
// kept dormant after access loss, to measure on-device data usage.
export const containerContentsReadableTables = [
  "containers",
  "documentContainerProjection",
  "dormantContainerMetadata",
  "localIntents",
];
