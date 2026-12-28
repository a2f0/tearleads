import { expect, test } from "bun:test";
import * as rootEntrypoint from "./index";
import {
  type BlobInfoInput,
  blobByteSourceInputLength,
  type ContainerDocumentObjectSyncState,
  createBlobByteSource,
  createBrowserLocalKeyring,
  createContainerDocumentObjectSyncState,
  createDocumentProjectorRegistry,
  createEncryptedBlobStore,
  createEngineRuntimeShell,
  createIndexedDbWrappingKeyKeystore,
  createLocalKeyring,
  createLocalStorageLocalKeyringManifestStore,
  createMemoryBlobStore,
  createMemoryLocalKeyringManifestStore,
  createMemoryWrappingKeyKeystore,
  createNativeBridgeLocalKeyringManifestStore,
  createNativeBridgeWrappingKeyKeystore,
  createPinCodeBrowserLocalKeyring,
  createPinCodeWrappingKeyKeystore,
  createWebViewLocalKeyring,
  DEFAULT_DOCUMENT_KIND,
  type DocumentAttachmentUpload,
  isPinCodeWrappedLocalSecretEnvelope,
  localKeyringManifestScopeHash,
  readBlobByteSource,
  syncedContainerDocumentObjectSyncState,
} from "./index";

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
  expect(createEngineRuntimeShell).toBeFunction();
  expect(createBlobByteSource).toBeFunction();
  expect(createEncryptedBlobStore).toBeFunction();
  expect(createBrowserLocalKeyring).toBeFunction();
  expect(createIndexedDbWrappingKeyKeystore).toBeFunction();
  expect(createLocalKeyring).toBeFunction();
  expect(createLocalStorageLocalKeyringManifestStore).toBeFunction();
  expect(createMemoryLocalKeyringManifestStore).toBeFunction();
  expect(createMemoryWrappingKeyKeystore).toBeFunction();
  expect(createNativeBridgeLocalKeyringManifestStore).toBeFunction();
  expect(createNativeBridgeWrappingKeyKeystore).toBeFunction();
  expect(createPinCodeBrowserLocalKeyring).toBeFunction();
  expect(createPinCodeWrappingKeyKeystore).toBeFunction();
  expect(createWebViewLocalKeyring).toBeFunction();
  expect(isPinCodeWrappedLocalSecretEnvelope).toBeFunction();
  expect(localKeyringManifestScopeHash).toBeFunction();
  expect(readBlobByteSource).toBeFunction();
  expect(createMemoryBlobStore).toBeFunction();
  expect(syncState.status).toBe("pending");
  expect(syncedContainerDocumentObjectSyncState.status).toBe("synced");
});

// The deliberate public runtime (value) surface of the root entry point. Any
// added or removed value export fails here, forcing an intentional contract
// review.
const EXPECTED_ROOT_VALUE_EXPORTS = [
  "AccountDeletedError",
  "AccountDeletionRequestError",
  "ApiRequestMetrics",
  "BACKUP_HEADER_SIZE",
  "BACKUP_MIME_TYPE",
  "BLOB_BIND_TRACE_FRAGMENT",
  "BLOB_THUMBNAIL_EDGES",
  "BLOB_THUMBNAIL_MAX_SOURCE_BYTES",
  "BackupRestoreConflictError",
  "Blobs",
  "ContainerPathTooDeepError",
  "DEFAULT_DOCUMENT_ID",
  "DEFAULT_DOCUMENT_KIND",
  "DEFAULT_PERSONAL_ORGANIZATION_PROFILE_NAME",
  "DOCUMENTS_APP_KIND",
  "DOCUMENT_CALENDAR_CATEGORIES",
  "DOCUMENT_SYNC_TRACE_FRAGMENT",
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
  "PurchaseAbortedError",
  "PurchaseAlreadyOwnedError",
  "PurchaseCancelledError",
  "PurchaseIdentityPendingError",
  "PurchaseProviderStalledError",
  "PurchasesUnavailableError",
  "PurgedOrganizationRecoveryBillingRequiredError",
  "SELF_CONTACT_DOCUMENT_ID_PREFIX",
  "SyncBillingGate",
  "Thumbnails",
  "TwoFactorLoginError",
  "TwoFactorRequestError",
  "UnreadablePrincipalMutationError",
  "UnverifiedUserIdentityError",
  "WRAPPED_LOCAL_SECRET_FORMAT",
  "backupFileRequiresPassword",
  "blobByteSourceInputLength",
  "blobThumbnailNamespace",
  "blobThumbnailSourceType",
  "buildOrganizationProfileDocumentPatch",
  "buildRosterProfileDocumentPatch",
  "createBlobByteSource",
  "createBlobStore",
  "createBrowserEngineIdentityKeys",
  "createBrowserLocalKeyring",
  "createBrowserLocalKeyringManifestStore",
  "createBrowserNetworkStatusSource",
  "createBrowserRustEngineClient",
  "createCoLocatedRustBlobStore",
  "createContainerDocumentObjectSyncState",
  "createDirectEngineTransport",
  "createDocumentProjectorRegistry",
  "createDocumentSignerDeviceId",
  "createDomainScope",
  "createEncryptedBlobStore",
  "createEngineClient",
  "createEngineIdentityKeys",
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
  "createNativeBridgeLocalKeyringManifestStore",
  "createNativeBridgeWrappingKeyKeystore",
  "createNativeEngineIdentityKeys",
  "createPinCodeBrowserLocalKeyring",
  "createPinCodeWrappingKeyKeystore",
  "createRemoteEngineTransport",
  "createRevenueCatPurchases",
  "createUnavailableDirectCheckout",
  "createUnavailablePurchases",
  "createWebViewLocalKeyring",
  "createWorkerEngineTransport",
  "decodeLocalKeyringSqliteKey",
  "deleteAccount",
  "deriveContainerSystemSlot",
  "deriveOrganizationMetadataContainerSystemSlot",
  "deriveOrganizationRosterProfileContainerSystemSlot",
  "deriveRegistrationOrganizationId",
  "deriveStableDocumentId",
  "deriveStoredDocumentTitle",
  "encodeLocalKeyringSqliteKey",
  "getAccountDeletionStatus",
  "getOrganizationProfileDocumentLocalId",
  "getRosterProfileDocumentLocalId",
  "getRuntimePeerSeed",
  "getStoredDocumentTypeLabel",
  "getUntitledDocumentTitle",
  "isBlobThumbnailSourceType",
  "isDatabaseUnavailableError",
  "isDocumentCalendarRecurrence",
  "isEmptyDocumentHistoryChange",
  "isPinCodeWrappedLocalSecretEnvelope",
  "isProjectionVerificationCancelledError",
  "isStorageFullError",
  "isValidCalendarClockTime",
  "isValidEnvFileVariableName",
  "isValidIsoCalendarDate",
  "localKeyringManifestScopeHash",
  "localKeyringScopeKey",
  "normalizeLocalKeyringScope",
  "parseEnvFileText",
  "parseLocalKeyringManifest",
  "parseNativeSyncPushBatch",
  "parseNativeSyncPushPayload",
  "purgeOpfsBlobStore",
  "readBackupFileHeader",
  "readBlobByteSource",
  "readOrganizationProfileName",
  "remoteEngineOpenParams",
  "reportedThumbnailRefusal",
  "reportedThumbnailSourceType",
  "resolveOrganizationBillingView",
  "rotateRuntimePeerSeed",
  "saveFileStreamToSaver",
  "serializeLocalKeyringManifest",
  "syncedContainerDocumentObjectSyncState",
  "wrapEncryptedBlobStore",
  "writerByPeerId",
] as const;

test("root entrypoint value surface matches the deliberate public contract", () => {
  const actual = Object.keys(rootEntrypoint).sort();
  expect(actual).toEqual([...EXPECTED_ROOT_VALUE_EXPORTS]);
});
