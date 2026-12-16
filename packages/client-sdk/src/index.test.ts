import { expect, test } from "bun:test";
import * as rootEntrypoint from "./index";
import {
  type AttachmentRemovalMarkerSettlement,
  type BlobInfoInput,
  blobByteSourceInputLength,
  type ContainerDocumentObjectSyncState,
  createBlobByteSource,
  createBrowserLocalKeyring,
  createContainerDocumentObjectSyncState,
  createDocumentProjectorRegistry,
  createEncryptedBlobStore,
  createIndexedDbWrappingKeyKeystore,
  createLocalKeyring,
  createLocalStorageLocalKeyringManifestStore,
  createMemoryBlobStore,
  createMemoryLocalKeyringManifestStore,
  createMemoryWrappingKeyKeystore,
  createNativeBridgeWrappingKeyKeystore,
  createPinCodeBrowserLocalKeyring,
  createPinCodeWrappingKeyKeystore,
  createWebViewLocalKeyring,
  DEFAULT_DOCUMENT_KIND,
  type DocumentAttachmentUpload,
  getDocumentClientProjectionTables,
  isPinCodeWrappedLocalSecretEnvelope,
  readBlobByteSource,
  type SettleAttachmentRemovalMarkerInput,
  syncedContainerDocumentObjectSyncState,
} from "./index";

test("root entrypoint names the removal-marker settle contract", () => {
  const dropped: AttachmentRemovalMarkerSettlement = {
    marker: { status: "dropped" },
    pending: null,
    row: null,
    write: "delete",
  };
  const input: SettleAttachmentRemovalMarkerInput = {
    localId: "document-1",
    settle: ({ committed, row }) =>
      committed === undefined && row === null
        ? { ...dropped, marker: { status: "superseded" }, write: "none" }
        : dropped,
    slotId: "slot-1",
    stillCurrent: () => true,
  };

  expect(input.settle({ committed: undefined, row: null }).write).toBe("none");
  expect(input.stillCurrent()).toBe(true);
});

test("root entrypoint exposes public facade symbols", () => {
  const upload: DocumentAttachmentUpload = {
    bytes: new Uint8Array([1]),
    mimeType: null,
    name: "example.txt",
  };
  const syncState: ContainerDocumentObjectSyncState =
    createContainerDocumentObjectSyncState({
      pendingUpdateCount: 1,
    });
  const blobInfoInput: BlobInfoInput = { query: "blob-1" };

  expect(upload.bytes).toBeInstanceOf(Uint8Array);
  expect(blobByteSourceInputLength(upload.bytes)).toBe(1);
  expect(blobInfoInput.query).toBe("blob-1");
  expect(DEFAULT_DOCUMENT_KIND).toBe("note");
  expect(createDocumentProjectorRegistry).toBeFunction();
  expect(createBlobByteSource).toBeFunction();
  expect(createEncryptedBlobStore).toBeFunction();
  expect(createBrowserLocalKeyring).toBeFunction();
  expect(createIndexedDbWrappingKeyKeystore).toBeFunction();
  expect(createLocalKeyring).toBeFunction();
  expect(createLocalStorageLocalKeyringManifestStore).toBeFunction();
  expect(createMemoryLocalKeyringManifestStore).toBeFunction();
  expect(createMemoryWrappingKeyKeystore).toBeFunction();
  expect(createNativeBridgeWrappingKeyKeystore).toBeFunction();
  expect(createPinCodeBrowserLocalKeyring).toBeFunction();
  expect(createPinCodeWrappingKeyKeystore).toBeFunction();
  expect(createWebViewLocalKeyring).toBeFunction();
  expect(isPinCodeWrappedLocalSecretEnvelope).toBeFunction();
  expect(readBlobByteSource).toBeFunction();
  expect(getDocumentClientProjectionTables).toBeFunction();
  expect(createMemoryBlobStore).toBeFunction();
  expect(syncState.status).toBe("pending");
  expect(syncedContainerDocumentObjectSyncState.status).toBe("synced");
});

// The deliberate public runtime (value) surface of the root entry point. The
// architecture lint guarantees the root barrel only re-exports from approved
// facade modules, and knip treats this file as a package entry, so neither
// catches a NEW symbol added to an already-approved facade barrel silently
// widening the public API. This inventory does: any added/removed value export
// fails here, forcing a reviewed, intentional contract change. When you mean to
// change the public surface, update this list in the same PR.
const EXPECTED_ROOT_VALUE_EXPORTS = [
  "ApiRequestMetrics",
  "BACKUP_HEADER_SIZE",
  "BACKUP_MIME_TYPE",
  "BLOB_BIND_TRACE_FRAGMENT",
  "BLOB_BIND_TRACE_PATTERN",
  "BLOB_THUMBNAIL_EDGES",
  "BackupRestoreConflictError",
  "BlobAttachmentService",
  "Blobs",
  "ContainerAuthorAccessError",
  "ContainerCarriedRekeyLimitError",
  "ContainerKekRepairInaccessibleError",
  "ContainerKekRepairRequiredError",
  "ContainerKeyringOverrideStaleError",
  "ContainerMutationService",
  "ContainerPathTooDeepError",
  "DEFAULT_DOCUMENT_ACCESS_EPOCH",
  "DEFAULT_DOCUMENT_ID",
  "DEFAULT_DOCUMENT_KIND",
  "DEFAULT_PERSONAL_ORGANIZATION_PROFILE_NAME",
  "DOCUMENTS_APP_KIND",
  "DOCUMENT_CALENDAR_CATEGORIES",
  "DOCUMENT_CALENDAR_RECURRENCES",
  "DOCUMENT_SEARCH_MAX_ATTACHMENT_CHARS",
  "DOCUMENT_SEARCH_MAX_BODY_CHARS",
  "DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS",
  "DOCUMENT_SEARCH_MAX_TITLE_CHARS",
  "DOCUMENT_SEARCH_MAX_TYPE_CHARS",
  "DOCUMENT_SYNC_TRACE_FRAGMENT",
  "DOCUMENT_SYNC_TRACE_PATTERN",
  "Database",
  "DirectCheckoutUnavailableError",
  "DocumentPurgeCheckpointConflictError",
  "DocumentRawHistoryUnavailableError",
  "ENV_FILE_DOCUMENT_KIND",
  "ENV_FILE_NAME_FIELD",
  "ENV_FILE_VARIABLE_KEY_FIELD",
  "ENV_FILE_VARIABLE_NAME_PATTERN",
  "ENV_FILE_VARIABLE_VALUE_FIELD",
  "Events",
  "GroupShareNameMismatchError",
  "HistoricalWrapUnavailableError",
  "IDENTITY_KEY_PACKAGE_FORMAT",
  "LEGAL_DOCUMENT_URLS",
  "LEGAL_TERMS_VERSION",
  "LOCAL_KEYRING_MANIFEST_FORMAT",
  "LegalTermsOutdatedError",
  "Network",
  "ORGANIZATION_METADATA_CONTAINER_NAME",
  "ORGANIZATION_PROFILE_DOCUMENT_KIND",
  "ORGANIZATION_ROSTER_PROFILE_CONTAINER_NAME",
  "PendingPrincipalMutationError",
  "PrincipalMutationOutcomeUnknownError",
  "PrincipalPolicyHistoryReadError",
  "PurchaseAbortedError",
  "PurchaseAlreadyOwnedError",
  "PurchaseCancelledError",
  "PurchaseIdentityPendingError",
  "PurchaseProviderStalledError",
  "PurchasesUnavailableError",
  "PurgedOrganizationRecoveryBillingRequiredError",
  "RemoteDocumentService",
  "SELF_CONTACT_DOCUMENT_ID_PREFIX",
  "SyncBillingGate",
  "Thumbnails",
  "TwoFactorLoginError",
  "TwoFactorRequestError",
  "UnreadablePrincipalMutationError",
  "UnverifiedUserIdentityError",
  "WRAPPED_LOCAL_SECRET_FORMAT",
  "addDocumentAttachments",
  "assertNoVoidedDocumentSyncUpdates",
  "backfillDocumentCalendarIndex",
  "backfillDocumentSearchIndex",
  "backupFileRequiresPassword",
  "blobByteSourceInputLength",
  "blobThumbnailNamespace",
  "buildInitialGroupPolicyRequest",
  "buildMaterializedContainerRekeyPlan",
  "buildMaterializedDocumentCreatePlan",
  "buildOrganizationProfileDocumentPatch",
  "buildRootContainerCreatePlan",
  "buildRosterProfileDocumentPatch",
  "cacheReferencedPrincipalPolicies",
  "captureAcknowledgedPrincipalPredecessor",
  "classifyContainerWriteRefusal",
  "containerWriterProjectionFromRekeyPlan",
  "createBlobByteSource",
  "createBlobStore",
  "createBrowserLocalKeyring",
  "createBrowserLocalKeyringManifestStore",
  "createBrowserNetworkStatusSource",
  "createBrowserRustEngineClient",
  "createCoLocatedRustBlobStore",
  "createContainerDocumentObjectSyncState",
  "createDirectEngineTransport",
  "createDocumentProjectionUserKeyResolver",
  "createDocumentProjectorRegistry",
  "createDocumentSignerDeviceId",
  "createDomainScope",
  "createEncryptedBlobStore",
  "createEngineClient",
  "createEngineRuntimeShell",
  "createIdentityKeyPackage",
  "createIndexedDbLocalKeyringManifestStore",
  "createIndexedDbWrappingKeyKeystore",
  "createLazyEncryptedBlobStore",
  "createLocalKeyring",
  "createLocalStorageLocalKeyringManifestStore",
  "createMemoryBlobStore",
  "createMemoryLocalKeyringManifestStore",
  "createMemoryWrappingKeyKeystore",
  "createNativeBridgeWrappingKeyKeystore",
  "createPinCodeBrowserLocalKeyring",
  "createPinCodeWrappingKeyKeystore",
  "createRemoteEngineTransport",
  "createRevenueCatPurchases",
  "createUnavailableDirectCheckout",
  "createUnavailablePurchases",
  "createWebViewLocalKeyring",
  "createWorkerEngineTransport",
  "decodeLocalKeyringSqliteKey",
  "defaultDocumentProjectorRegistry",
  "defaultDocumentsPersistence",
  "deletePersistedDocument",
  "deriveContainerSystemSlot",
  "deriveOrganizationMetadataContainerSystemSlot",
  "deriveOrganizationRosterProfileContainerSystemSlot",
  "deriveRegistrationOrganizationId",
  "deriveRemoteEngineBlobKey",
  "deriveStableDocumentId",
  "deriveStoredDocumentTitle",
  "documentReadPersistence",
  "encodeLocalKeyringSqliteKey",
  "ensureDocumentAttachmentStructure",
  "ensureDocumentCalendarSchema",
  "ensureDocumentSearchSchema",
  "extractStoredDocumentCalendarProjection",
  "extractStoredDocumentSearchProjection",
  "fetchContainerKekLog",
  "getDocumentAttachments",
  "getDocumentClientProjectionTables",
  "getOrganizationProfileDocumentLocalId",
  "getRosterProfileDocumentLocalId",
  "getRuntimeHealth",
  "getRuntimePeerSeed",
  "getStoredDocumentTypeLabel",
  "getUntitledDocumentTitle",
  "initializeStoredDocumentKind",
  "isBlobThumbnailSourceType",
  "isDatabaseUnavailableError",
  "isDocumentCalendarCategory",
  "isDocumentCalendarRecurrence",
  "isDocumentSyncUpdateIsolationError",
  "isEmptyDocumentHistoryChange",
  "isPinCodeWrappedLocalSecretEnvelope",
  "isProjectionVerificationCancelledError",
  "isValidCalendarClockTime",
  "isValidEnvFileVariableName",
  "isValidIsoCalendarDate",
  "joinDocumentSearchParts",
  "liftRootIdentitySuspension",
  "listRootAuditEvents",
  "listRootDataUsageReport",
  "listRootIdentities",
  "listRootIdentityOrganizations",
  "listRootJobRuns",
  "listRootJobs",
  "listRootOrganizationIdentities",
  "listRootOrganizationRevenuecatEvents",
  "listRootOrganizations",
  "listRootRevenuecatEventsReport",
  "loadPersistedDocumentContent",
  "loadRootIdentity",
  "loadRootJobRun",
  "loadRootOpsHealthReport",
  "loadRootOrganization",
  "loadRootOrganizationDataUsage",
  "localKeyringScopeKey",
  "normalizeDocumentCalendarProjection",
  "normalizeDocumentSearchText",
  "normalizeLocalKeyringScope",
  "parseEnvFileText",
  "parseIdentityKeyPackage",
  "parseLocalKeyringManifest",
  "persistedDocumentCreateStateFromResponse",
  "prepareRuntimeRestart",
  "projectStoredDocumentState",
  "purgeOpfsBlobStore",
  "readBackupFileHeader",
  "readBlobByteSource",
  "readOrganizationProfileName",
  "readPullContinuation",
  "readStoredDocumentState",
  "readStringDocumentField",
  "rebuildKeyringEntriesFromLog",
  "recoverKeyringEntryFromWraps",
  "recoverPrincipalPolicyHistory",
  "recoverProjectionPolicyHistory",
  "recoverScopedPrincipalPolicyHistory",
  "resolveDocumentCreateAuthor",
  "resolveOpIdAttribution",
  "resolveOrganizationBillingView",
  "rootContainerWriterProjectionFromCreatePlan",
  "rotateRuntimePeerSeed",
  "sameDocumentAttachments",
  "serializeLocalKeyringManifest",
  "subscribeRuntimeHealth",
  "summarizeDocumentContributors",
  "suspendRootIdentity",
  "syncedContainerDocumentObjectSyncState",
  "unwrapContainerKekPath",
  "unwrapDocumentContentKeyTarget",
  "validateDocumentSyncUpdateImports",
  "verifyDocumentHistorySnapshots",
  "wrapEncryptedBlobStore",
  "writeStoredDocumentFields",
  "writerByPeerId",
] as const;

test("root entrypoint value surface matches the deliberate public contract", () => {
  const actual = Object.keys(rootEntrypoint).sort();
  expect(actual).toEqual([...EXPECTED_ROOT_VALUE_EXPORTS]);
});
