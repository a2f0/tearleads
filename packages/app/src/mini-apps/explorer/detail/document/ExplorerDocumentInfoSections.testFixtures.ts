import type {
  DocumentInfo,
  DocumentInfoAttributionDetails,
  DocumentVerifiedAttributionSpan,
} from "@tearleads/client-sdk";

type DocumentInfoAttachment = DocumentInfo["attachments"][number];
type DocumentInfoRemote = NonNullable<DocumentInfo["remoteInfo"]>;

/**
 * One upload's verified SQLite attribution span with server receipt time and
 * writer signed time.
 */
export const verifiedAttributionSpan: DocumentVerifiedAttributionSpan = {
  authorityKind: "direct",
  endCounter: 1,
  peerId: "peer-1",
  receiveOrder: 1,
  serverCreatedAt: "2030-01-01T10:00:00.000Z",
  signedAt: "2030-01-01T09:59:59.000Z",
  startCounter: 0,
  transparencyLeafIndex: null,
  transparencyLogId: null,
  transparencyTreeSize: null,
  updateId: "update-1",
  writerDeviceId: "device-1",
  writerKeyFingerprint: "fingerprint-1",
  writerUserId: "writer-1",
};

export function createAttributionDetails(
  overrides: Partial<DocumentInfoAttributionDetails> = {},
): DocumentInfoAttributionDetails {
  return {
    blameRanges: [],
    characterBlame: {
      totalCharacterCount: 0,
      unattributedCharacterCount: 0,
      writers: [],
    },
    contributors: [],
    fieldBlame: [],
    rowBlame: [],
    spans: [],
    ...overrides,
  };
}

export function createRemoteInfoWith(
  overrides: Partial<DocumentInfoRemote> = {},
): DocumentInfoRemote {
  return {
    activeAttachmentBindings: [],
    authorizingContainerPaths: [],
    contentKeyEpoch: 1,
    contentKeyTargetCount: 1,
    contentKeyTargetHash: "content-key-target-hash",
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
): DocumentInfoRemote {
  return createRemoteInfoWith({ activeAttachmentBindings });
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

export function createDocumentInfo(input: {
  attachments?: DocumentInfo["attachments"];
  attribution?: DocumentInfo["attribution"];
  local?: Partial<DocumentInfo["local"]>;
  remoteInfo: DocumentInfo["remoteInfo"];
}): DocumentInfo {
  return {
    attachments: input.attachments ?? [],
    attribution:
      input.attribution !== undefined
        ? input.attribution
        : createAttributionDetails(),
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
