import type {
  EngineWasmBackupExportOptions,
  EngineWasmBackupRestoreOptions,
  EngineWasmBackupRestoreResult,
} from "../engine-wasm/engineWasmTypes";
import type {
  EngineBlobVerifiedAttributionEvent,
  EngineListBlobAttributionInput,
  EngineListBlobAttributionResult,
  EngineListContainerAttributionInput,
  EngineListContainerAttributionResult,
  EngineVerifiedAccessEventAttribution,
} from "../provenance/engineProvenanceTypes";
import type {
  EngineInspectDeletedRegionsInput,
  EngineInspectDeletedRegionsResult,
  EngineInspectDeletedRowsInput,
  EngineInspectDeletedRowsResult,
  EngineInspectFieldHistoryInput,
  EngineInspectFieldHistoryResult,
  EngineInspectRowHistoryInput,
  EngineInspectRowHistoryResult,
  EngineVerifyProvenanceBundleInput,
  EngineVerifyProvenanceBundleResult,
} from "./engineDocumentOplogTypes";
import type {
  EngineDocumentBlameReport,
  EngineDocumentVerifiedAttributionSpan,
  EnginePeerWriterAttribution,
} from "./engineSessionTypes";

export type EngineBackupStreamBeginExportOptions =
  EngineWasmBackupExportOptions & {
    readonly chunkSizeBytes?: number;
  };

export interface EngineBackupStreamBeginExportResult {
  readonly sessionId: string;
  readonly fileName: string;
  readonly totalBytes: number;
  readonly chunkSizeBytes: number;
  readonly chunkCount: number;
  readonly tableCount: number;
  readonly rowCount: number;
  readonly blobCount: number;
  readonly blobBytes: number;
}

export interface EngineBackupStreamReadChunkResult {
  readonly sessionId: string;
  readonly chunkIndex: number;
  readonly bytes: Uint8Array;
  readonly byteLength: number;
  readonly bytesRead: number;
  readonly totalBytes: number;
  readonly done: boolean;
}

export interface EngineBackupStreamFinishExportResult {
  readonly sessionId: string;
  readonly fileName: string;
  readonly totalBytes: number;
  readonly bytesRead: number;
  readonly completed: boolean;
}

export interface EngineBackupStreamBeginRestoreOptions
  extends EngineWasmBackupRestoreOptions {
  readonly totalBytes?: number;
}

export interface EngineBackupStreamBeginRestoreResult {
  readonly sessionId: string;
}

export interface EngineBackupStreamAppendChunkResult {
  readonly sessionId: string;
  readonly chunkIndex: number;
  readonly byteLength: number;
  readonly totalBytesReceived: number;
}

export interface EngineBackupStreamAbortResult {
  readonly sessionId: string;
  readonly aborted: boolean;
}

export interface EngineProjectionContainerNode {
  readonly id: string;
  readonly organizationId: string;
  readonly parentId: string | null;
  readonly metadataDocumentId: string | null;
  readonly systemSlot: string | null;
  readonly name: string | null;
  readonly icon: string | null;
  readonly primaryDocumentId: string | null;
  readonly effectiveAccessLevel: string;
  readonly rootLaneMember: boolean;
  readonly metadataReady: boolean;
}

export interface EngineSetContainerPrimaryDocumentInput {
  readonly containerId: string;
  readonly documentId?: string | null;
  /** Ignored by engine hosts; the host's configured `runtimePeerSeed` always wins. */
  readonly runtimePeerSeed?: string;
  readonly userId?: string;
}

export interface EngineSetContainerPrimaryDocumentResult {
  readonly container: EngineProjectionContainerNode;
}

export interface EngineRecoveryFolderSummary {
  readonly containerId: string;
  readonly organizationId: string;
  readonly name: string | null;
  readonly icon: string | null;
  readonly primaryDocumentId: string | null;
  readonly pendingUpdateCount: number;
  readonly hasStructuralIntent: boolean;
  readonly revision: string;
}

export interface EngineDiscardRecoveryFolderResult {
  readonly containerId: string;
  readonly discarded: boolean;
}

export type EnginePendingDownloadItem =
  | {
      readonly kind: "content";
      readonly localId: string;
      readonly documentId: string;
      readonly objectKind: "document" | "container";
      readonly title: string | null;
      readonly reason: "initial" | "continuation";
      readonly lastError: string | null;
    }
  | {
      readonly kind: "attachment";
      readonly localId: string;
      readonly documentId: string;
      readonly title: string | null;
      readonly lastError: string | null;
      readonly slotId: string;
      readonly fileName: string;
    };

export type EngineCompletedDownloadItem =
  | {
      readonly localId: string;
      readonly documentId: string;
      readonly objectKind: "document";
      readonly title: string | null;
      readonly containerId: string | null;
    }
  | {
      readonly localId: string;
      readonly documentId: string;
      readonly objectKind: "container";
      readonly title: string | null;
    }
  | {
      readonly localId: string;
      readonly documentId: string;
      readonly objectKind: "attachment";
      readonly slotId: string;
      readonly fileName: string;
      readonly title: string;
      readonly containerId: string | null;
      readonly storageKey: string;
      readonly blobId: string | null;
    };

export interface EngineInspectDocumentBlameInput {
  readonly localId: string;
  readonly appKind?: string;
  readonly maxCharacters?: number;
  readonly stopIndex?: number;
}

export interface EngineInspectDocumentBlameResult {
  readonly localId: string;
  readonly stopCount: number;
  readonly stopIndex: number;
  readonly blame: EngineDocumentBlameReport;
}

export interface EngineListDocumentAttributionInput {
  readonly localId: string;
  readonly appKind?: string;
}

export interface EngineListDocumentAttributionResult {
  readonly localId: string;
  readonly spans: ReadonlyArray<EngineDocumentVerifiedAttributionSpan>;
  readonly contributors: ReadonlyArray<
    EnginePeerWriterAttribution & { readonly opCount: number }
  >;
  readonly peerWriters: Readonly<Record<string, EnginePeerWriterAttribution>>;
  readonly linkEvents: ReadonlyArray<EngineVerifiedAccessEventAttribution>;
  readonly attachmentEvents: ReadonlyArray<EngineBlobVerifiedAttributionEvent>;
}

export interface EngineOrgDeviceDocumentUsageBreakdown {
  readonly category:
    | "containerMetadata"
    | "rosterProfiles"
    | "organizationMetadata"
    | "user";
  readonly byteLength: number;
  readonly documentCount: number;
}

export interface EngineOrgDeviceDataUsageResult {
  readonly organizationId: string;
  readonly documents: {
    readonly breakdown: ReadonlyArray<EngineOrgDeviceDocumentUsageBreakdown>;
    readonly byteLength: number;
    readonly documentCount: number;
  };
  readonly blobs: {
    readonly blobCount: number;
    readonly byteLength: number;
  };
  readonly totalByteLength: number;
}

export interface EnginePolicyJournalDeviceSignerScope {
  readonly deviceId: string;
  readonly fingerprint: string;
}

export interface EnginePolicyJournalScope {
  readonly identityTrustDomain: string;
  readonly organizationId: string;
  readonly userId: string;
  readonly signingFingerprint: string;
  readonly deviceSigner?: EnginePolicyJournalDeviceSignerScope | null;
}

export interface EngineAuthoredPrincipalMutation {
  readonly kind: "compound" | "group-create" | "group-delete";
  readonly groupId: string;
  readonly request: Readonly<Record<string, unknown>>;
}

export type EnginePolicyJournalStatusResult =
  | { readonly status: "empty" }
  | {
      readonly status: "pending";
      readonly mutation: EngineAuthoredPrincipalMutation;
    }
  | {
      readonly status: "unreadable";
      readonly recordId: string;
      readonly reason: "authentication" | "format";
    };

export interface EngineAbandonPolicyJournalInput {
  readonly scope: EnginePolicyJournalScope;
  readonly signingPublicKeyBase64: string;
  readonly expectedMutation: EngineAuthoredPrincipalMutation;
  readonly acknowledgeUnknownOutcome: boolean;
}

export interface EngineDiscardUnreadablePolicyJournalInput {
  readonly scope: EnginePolicyJournalScope;
  readonly signingPublicKeyBase64: string;
  readonly expectedRecordId: string;
  readonly acknowledgeUnknownOutcome: boolean;
}

export type EngineWasmRemoteWorkflowKind =
  | "remoteContainerMutation"
  | "remoteAuthWorkflow"
  | "remoteOrgWorkflow"
  | "remoteRootAdmin"
  | "containerDeletePurge";

export type EngineRemoteWorkflowClaimResult =
  | {
      readonly found: false;
      readonly workflowId: number;
    }
  | {
      readonly found: true;
      readonly workflowId: number;
      readonly kind: EngineWasmRemoteWorkflowKind;
      readonly operation: string;
      readonly data: Readonly<Record<string, unknown>>;
    };

export interface EngineBlobInfoSortInput {
  readonly direction: "asc" | "desc";
  readonly key: "byteLength" | "mimeType" | "updated";
}

export interface EngineBlobInfoInput {
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
  readonly query?: string | undefined;
  readonly sort?: EngineBlobInfoSortInput | undefined;
}

export interface EngineBlobInfoDocumentReference {
  readonly attachmentKind: "local" | "pending";
  readonly blobId: string | null;
  readonly byteLength: number;
  readonly containerId: string | null;
  readonly createdAt: string | null;
  readonly documentIcon: string | null;
  readonly documentId: string | null;
  readonly documentKind: string | null;
  readonly documentTitle: string | null;
  readonly localId: string;
  readonly mimeType: string | null;
  readonly name: string | null;
  readonly slotId: string;
  readonly storageKey: string;
  readonly updatedAt: string | null;
  readonly bindingId?: string | null;
  readonly previousBindingId?: string | null;
  readonly binderUserId?: string | null;
  readonly binderDeviceId?: string | null;
  readonly binderDeviceLabel?: string | null;
  readonly binderKeyFingerprint?: string | null;
  readonly binderSignedAt?: string | null;
  readonly uploaderUserId?: string | null;
  readonly uploaderDeviceId?: string | null;
  readonly uploaderDeviceLabel?: string | null;
  readonly uploaderKeyFingerprint?: string | null;
  readonly uploaderSignedAt?: string | null;
}

export interface EngineBlobInfoItem {
  readonly blobId: string | null;
  readonly byteLength: number;
  readonly createdAt: string | null;
  readonly documentCount: number;
  readonly key: string;
  readonly mimeType: string | null;
  readonly name: string | null;
  readonly organizationId: string | null;
  readonly referenceCount: number;
  readonly references: ReadonlyArray<EngineBlobInfoDocumentReference>;
  readonly storageKey: string;
  readonly updatedAt: string | null;
  readonly uploaderUserId?: string | null;
  readonly uploaderDeviceId?: string | null;
  readonly uploaderDeviceLabel?: string | null;
  readonly uploaderKeyFingerprint?: string | null;
  readonly uploaderSignedAt?: string | null;
  readonly attributionEvents?: ReadonlyArray<EngineBlobVerifiedAttributionEvent>;
}

export interface EngineBlobInfoListResult {
  readonly rows: ReadonlyArray<EngineBlobInfoItem>;
  readonly totalCount: number;
}

export interface EngineClearRemoteSyncStateReplacementInput {
  readonly organizationId: string;
  readonly rootContainerId: string;
  readonly userId: string;
  readonly identityTrustDomain?: string;
}

export interface EngineClearRemoteSyncStateInput {
  readonly organizationId: string;
  readonly replacement?: EngineClearRemoteSyncStateReplacementInput;
  readonly nowIso?: string;
}

export interface EngineClearRemoteSyncStateResult {
  readonly clearedContainerCreateIntentCount: number;
  readonly clearedContainerMoveIntentCount: number;
  readonly clearedDocumentMoveIntentCount: number;
  readonly clearedPrincipalPolicyCount: number;
  readonly clearedSyncCursorCount: number;
  readonly queuedAttachmentUploadCount: number;
  readonly queuedContainerCreateCount: number;
  readonly queuedDocumentUpdateCount: number;
  readonly resetContainerCount: number;
  readonly resetDocumentCount: number;
}

export interface EngineWorkflowMethods {
  /**
   * Installs the open identity's root key pairs into the active engine
   * instance so `login`, `register`, device management, and
   * `flushPersonalOrgRotation` name the identity by fingerprint instead of
   * passing root secret keys.
   */
  openIdentity(
    keyPairs: EngineOpenIdentityKeyPairsInput,
  ): EngineOpenIdentityResult;
  /** Zeroizes and drops any root key pairs held by the active engine. */
  closeIdentity(): void;
  beginBackupExport(
    options: EngineBackupStreamBeginExportOptions,
  ): EngineBackupStreamBeginExportResult;
  readBackupExportChunk(
    sessionId: string,
    chunkIndex?: number,
  ): EngineBackupStreamReadChunkResult;
  finishBackupExport(sessionId: string): EngineBackupStreamFinishExportResult;
  beginBackupRestore(
    options?: EngineBackupStreamBeginRestoreOptions,
  ): EngineBackupStreamBeginRestoreResult;
  appendBackupRestoreChunk(
    sessionId: string,
    bytes: Uint8Array,
    chunkIndex?: number,
  ): EngineBackupStreamAppendChunkResult;
  finishBackupRestore(sessionId: string): EngineWasmBackupRestoreResult;
  abortBackupSession(sessionId: string): EngineBackupStreamAbortResult;
  setContainerPrimaryDocument(
    params: EngineSetContainerPrimaryDocumentInput,
  ): EngineSetContainerPrimaryDocumentResult;
  listRecoveryFolders(options?: {
    readonly currentOrganizationId?: string;
    readonly accessibleOrganizationIds?: ReadonlyArray<string>;
  }): ReadonlyArray<EngineRecoveryFolderSummary>;
  discardRecoveryFolder(
    containerId: string,
    organizationId: string,
    expectedRevision: string,
  ): EngineDiscardRecoveryFolderResult;
  listPendingDownloads(): ReadonlyArray<EnginePendingDownloadItem>;
  listDownloadHistory(): ReadonlyArray<EngineCompletedDownloadItem>;
  clearDownloadHistory(): { readonly cleared: boolean };
  listBlobInfo(input?: EngineBlobInfoInput): EngineBlobInfoListResult;
  listBlobAttribution(
    input: EngineListBlobAttributionInput,
  ): EngineListBlobAttributionResult;
  listContainerAttribution(
    input: EngineListContainerAttributionInput,
  ): EngineListContainerAttributionResult;
  inspectDocumentBlame(
    params: EngineInspectDocumentBlameInput,
  ): EngineInspectDocumentBlameResult;
  listDocumentAttribution(
    params: EngineListDocumentAttributionInput,
  ): EngineListDocumentAttributionResult;
  inspectFieldHistory(
    params: EngineInspectFieldHistoryInput,
  ): EngineInspectFieldHistoryResult;
  inspectRowHistory(
    params: EngineInspectRowHistoryInput,
  ): EngineInspectRowHistoryResult;
  inspectDeletedRegions(
    params: EngineInspectDeletedRegionsInput,
  ): EngineInspectDeletedRegionsResult;
  inspectDeletedRows(
    params: EngineInspectDeletedRowsInput,
  ): EngineInspectDeletedRowsResult;
  verifyProvenanceBundle(
    params: EngineVerifyProvenanceBundleInput,
  ): EngineVerifyProvenanceBundleResult;
  measureOrgDeviceDataUsage(
    organizationId: string,
  ): EngineOrgDeviceDataUsageResult;
  clearRemoteSyncState(
    params: EngineClearRemoteSyncStateInput,
  ): EngineClearRemoteSyncStateResult;
  getPolicyJournalStatus(
    scope: EnginePolicyJournalScope,
    signingPublicKeyBase64: string,
  ): EnginePolicyJournalStatusResult;
  abandonPolicyJournal(params: EngineAbandonPolicyJournalInput): {
    readonly abandoned: boolean;
  };
  discardUnreadablePolicyJournal(
    params: EngineDiscardUnreadablePolicyJournalInput,
  ): { readonly discarded: boolean };
  /**
   * Claims and zeroizes the unredacted sensitive result for a completed remote
   * workflow (`sensitiveResultAvailable: true`) using the initiator's
   * `claimToken` nonce, without broadcasting secrets on `syncStatus`.
   */
  takeRemoteWorkflowResult(
    workflowId: number,
    claimToken: string,
  ): EngineRemoteWorkflowClaimResult;
}

export interface EngineOpenIdentityKeyPairsInput {
  readonly signingPublicKey: Uint8Array;
  readonly signingSecretKey: Uint8Array;
  readonly encapsulationPublicKey: Uint8Array;
  readonly encapsulationSecretKey: Uint8Array;
}

export interface EngineOpenIdentityResult {
  readonly signingFingerprint: string;
  readonly encapsulationFingerprint: string;
}
