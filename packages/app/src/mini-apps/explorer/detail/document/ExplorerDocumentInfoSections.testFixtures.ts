import type {
  DocumentAttributionRangesPage,
  DocumentInfo,
} from "@tearleads/client-sdk";

type DocumentInfoAttachment = DocumentInfo["attachments"][number];
type DocumentInfoRemote = NonNullable<DocumentInfo["remoteInfo"]>;
type DocumentInfoAttributionSegment =
  DocumentInfoRemote["attributionSegments"][number];
type DocumentInfoCharacterBlame = DocumentInfoRemote["characterBlame"];
type DocumentInfoBlameRanges = DocumentInfoRemote["blameRanges"];
type DocumentInfoFieldBlame = DocumentInfoRemote["fieldBlame"];

/**
 * One upload's attribution: a compact segment, with the times an edit range
 * also carries (when the server stored the upload, and when its writer
 * signed it).
 */
export const compactAttributionSegment = {
  authorityKind: "direct",
  createdAt: "2030-01-01T10:00:00.000Z",
  endCounter: 1,
  peerId: "peer-1",
  signedAt: "2030-01-01T09:59:59.000Z",
  startCounter: 0,
  writerKeyFingerprint: "fingerprint-1",
  writerUserId: "writer-1",
} as const;

export function createRemoteInfoWith(
  overrides: Partial<DocumentInfoRemote> = {},
): DocumentInfoRemote {
  return {
    activeAttachmentBindings: [],
    attributionRevision: 7,
    attributionSegments: [],
    attributionStatus: "available",
    authorizingContainerPaths: [],
    blameRanges: [],
    characterBlame: {
      writers: [],
      totalCharacterCount: 0,
      unattributedCharacterCount: 0,
    },
    fieldBlame: [],
    contentKeyEpoch: 1,
    contentKeyTargetCount: 1,
    contentKeyTargetHash: "content-key-target-hash",
    contributors: [],
    currentManifestHash: "document-manifest-hash",
    documentContainerManifestHistoryCount: 0,
    documentKekTargetCount: 1,
    documentKeyTargetHash: "document-key-target-hash",
    documentManifestContainerPathCount: 0,
    documentManifestHistoryCount: 0,
    linkedContainerKeyEpochCount: 0,
    linkedContainerManifestCount: 0,
    linkSetManifestHash: "link-set-manifest-hash",
    manifestEpoch: 1,
    previousManifestHash: null,
    referencedPrincipalCount: 1,
    ...overrides,
  };
}

export function createRemoteInfo(
  activeAttachmentBindings: DocumentInfoRemote["activeAttachmentBindings"],
  attributionSegments: ReadonlyArray<DocumentInfoAttributionSegment> = [],
  characterBlame: DocumentInfoCharacterBlame = {
    writers: [],
    totalCharacterCount: 0,
    unattributedCharacterCount: 0,
  },
  blameRanges: DocumentInfoBlameRanges = [],
  fieldBlame: DocumentInfoFieldBlame = [],
): DocumentInfoRemote {
  return createRemoteInfoWith({
    activeAttachmentBindings,
    attributionSegments: [...attributionSegments],
    blameRanges,
    characterBlame,
    fieldBlame,
  });
}

export function createLocalAttachment(
  overrides: Partial<DocumentInfoAttachment> = {},
): DocumentInfoAttachment {
  return {
    attachmentKind: "local",
    blobId: "blob-1",
    byteLength: 12,
    createdAt: null,
    localId: "local-document-1",
    mimeType: "image/png",
    name: null,
    slotId: "slot-1",
    storageKey: "storage-1",
    updatedAt: "2026-06-20T10:00:00.000Z",
    ...overrides,
  };
}

export function createAttributionRangesPage(
  items: DocumentAttributionRangesPage["items"],
  overrides: Partial<DocumentAttributionRangesPage> = {},
): DocumentAttributionRangesPage {
  return {
    attributionRevision: 7,
    documentId: "document-1",
    hasMore: false,
    items,
    nextCursor: null,
    voidUpdateIds: [],
    ...overrides,
  };
}

export function createDocumentInfo(input: {
  attachments?: DocumentInfo["attachments"];
  local?: Partial<DocumentInfo["local"]>;
  remoteInfo: DocumentInfo["remoteInfo"];
}): DocumentInfo {
  return {
    attachments: input.attachments ?? [],
    local: {
      accessEpoch: 1,
      accessStateHash: "access-state-hash",
      containerId: "container-1",
      documentId: "document-1",
      documentKind: "note",
      lastCommitLsn: "commit-1",
      localId: "local-document-1",
      peerPreemptionCount: 0,
      pendingAttachmentByteLength: 0,
      pendingAttachmentCount: 0,
      pendingUpdateCount: 0,
      syncFailureAttemptedAt: null,
      syncFailureCode: null,
      syncFailureMessage: null,
      syncStatus: "synced",
      title: "Note",
      updatedAt: "2026-06-20T10:00:00.000Z",
      voidUpdateCount: 0,
      ...input.local,
    },
    remoteInfo: input.remoteInfo,
  };
}
