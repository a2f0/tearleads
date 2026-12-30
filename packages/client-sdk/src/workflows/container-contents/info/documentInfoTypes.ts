import type {
  EngineBlobVerifiedAttributionEvent,
  EngineDocumentAttributionAuthorityKind,
  EngineDocumentVerifiedAttributionSpan,
  EnginePeerWriterAttribution,
  EngineVerifiedAccessEventAttribution,
} from "@tearleads/core/engine-wasm";
import type { StoredDocumentKind } from "../../../data/documents/documentKindTypes";
import type { DocumentListAvatar } from "../../../data/documents/documentSummary";
import type { SyncRefusalCode } from "../../../data/sync/syncAttention";
import type { ContainerDocumentObjectSyncStatus } from "../syncState";

export type DocumentAttributionAuthorityKind =
  EngineDocumentAttributionAuthorityKind;
export type DocumentVerifiedAttributionSpan =
  EngineDocumentVerifiedAttributionSpan;
export type DocumentPeerWriterAttribution = EnginePeerWriterAttribution;

export interface DocumentContributor {
  readonly opCount: number;
  readonly writerKeyFingerprint: string;
  readonly writerUserId: string;
}

export interface DocumentCharacterBlame {
  readonly characterCount: number;
  readonly writerKeyFingerprint: string;
  readonly writerUserId: string;
}

export interface DocumentCharacterBlameSummary {
  readonly totalCharacterCount: number;
  readonly unattributedCharacterCount: number;
  readonly writers: DocumentCharacterBlame[];
}

export interface DocumentBlameRange {
  readonly authorityKind: DocumentAttributionAuthorityKind | null;
  readonly endIndex: number;
  readonly startIndex: number;
  readonly text: string;
  readonly writerKeyFingerprint: string | null;
  readonly writerUserId: string | null;
}

export interface DocumentFieldBlame {
  readonly fieldKey: string;
  readonly writerKeyFingerprint: string | null;
  readonly writerUserId: string | null;
}

export interface DocumentRowBlame {
  readonly createdBy: DocumentPeerWriterAttribution | null;
  readonly fieldBlame: DocumentFieldBlame[];
  readonly rowId: string;
  readonly updatedBy: DocumentPeerWriterAttribution | null;
}

/**
 * Local-first verified attribution and blame computed by the Rust engine from
 * SQLite `document_verified_attribution` plus any unsynced own-peer edits.
 */
export interface DocumentInfoAttributionDetails {
  /** Verified attachment bind/detach events for this document. */
  attachmentEvents?:
    | ReadonlyArray<EngineBlobVerifiedAttributionEvent>
    | undefined;
  /**
   * Contiguous per-writer runs of the current prose, or `null` when blame
   * could not be computed (no local snapshot or unreadable).
   */
  blameRanges: DocumentBlameRange[] | null;
  /**
   * Per-writer live-character blame, or `null` when blame could not be computed.
   */
  characterBlame: DocumentCharacterBlameSummary | null;
  /** Per-signing-identity total operation counters across the ledger. */
  contributors: DocumentContributor[];
  /** Per-field blame for structured documents, or `null` when unavailable. */
  fieldBlame: DocumentFieldBlame[] | null;
  /** Verified document link/unlink/purge access events for this document. */
  linkEvents?: ReadonlyArray<EngineVerifiedAccessEventAttribution> | undefined;
  /** Per-row and per-cell verified blame for row-based documents, or `null`. */
  rowBlame?: DocumentRowBlame[] | null | undefined;
  /** Earliest-accepted verified write-header spans and local uncommitted spans. */
  spans: DocumentVerifiedAttributionSpan[];
}

export interface DocumentInfoLocalDetails {
  /** Null until the hash of the signed state is known. */
  accessEpoch: number | null;
  /** The document's avatar once its bytes are on this device; absent without one. */
  avatar?: DocumentListAvatar;
  accessStateHash: string | null;
  containerId: string | null;
  documentId: string | null;
  documentKind: StoredDocumentKind | null;
  icon?: string | null | undefined;
  lastCommitLsn: string | null;
  localId: string;
  /** How many updates have reused operation IDs of this device. */
  peerPreemptionCount: number;
  pendingAttachmentByteLength: number;
  pendingAttachmentCount: number;
  pendingUpdateCount: number;
  syncFailureAttemptedAt: string | null;
  syncFailureCode: SyncRefusalCode | null;
  syncFailureMessage: string | null;
  syncStatus: ContainerDocumentObjectSyncStatus;
  title: string | null;
  updatedAt: string | null;
  voidUpdateCount: number;
}

export interface DocumentInfoAttachment {
  attachmentKind: "local" | "pending";
  binderDeviceId?: string | null | undefined;
  binderDeviceLabel?: string | null | undefined;
  binderKeyFingerprint?: string | null | undefined;
  binderSignedAt?: string | null | undefined;
  binderUserId?: string | null | undefined;
  bindingId?: string | null | undefined;
  blobId: string | null;
  byteLength: number;
  createdAt: string | null;
  localId: string;
  mimeType: string | null;
  name: string | null;
  previousBindingId?: string | null | undefined;
  slotId: string;
  storageKey: string;
  updatedAt: string | null;
  uploaderDeviceId?: string | null | undefined;
  uploaderDeviceLabel?: string | null | undefined;
  uploaderKeyFingerprint?: string | null | undefined;
  uploaderSignedAt?: string | null | undefined;
  uploaderUserId?: string | null | undefined;
}

export interface DocumentInfoRemoteAttachmentBinding {
  binderDeviceId?: string | null | undefined;
  binderKeyFingerprint?: string | null | undefined;
  binderSignedAt?: string | null | undefined;
  binderUserId?: string | null | undefined;
  bindingId: string;
  blobId: string;
  previousBindingId?: string | null | undefined;
  slotId: string;
  uploaderDeviceId?: string | null | undefined;
  uploaderKeyFingerprint?: string | null | undefined;
  uploaderSignedAt?: string | null | undefined;
  uploaderUserId?: string | null | undefined;
}

export interface DocumentInfoAuthorizingContainerPath {
  containerId: string;
  containerKeyEpoch: number | null;
  containerKeyEpochId: string | null;
  leafManifestHash: string | null;
  organizationId: string;
  pathLength: number;
}

export interface DocumentInfoRemoteDetails {
  activeAttachmentBindings: DocumentInfoRemoteAttachmentBinding[];
  authorizingContainerPaths: DocumentInfoAuthorizingContainerPath[];
  contentKeyEpoch: number;
  contentKeyTargetCount: number;
  contentKeyTargetHash: string;
  currentManifestHash: string;
  documentContainerManifestHistoryCount: number;
  documentKekTargetCount: number;
  /** Null when a read-only reader cannot verify every co-linked folder's head. */
  documentKeyTargetHash: string | null;
  documentManifestContainerPathCount: number;
  documentManifestHistoryCount: number;
  linkedContainerKeyEpochCount: number;
  linkedContainerManifestCount: number;
  linkSetManifestHash: string;
  manifestEpoch: number | null;
  previousManifestHash: string | null;
  referencedPrincipalCount: number | null;
}

export interface DocumentInfo {
  attachments: DocumentInfoAttachment[];
  attribution: DocumentInfoAttributionDetails | null;
  local: DocumentInfoLocalDetails;
  remoteInfo: DocumentInfoRemoteDetails | null;
}
