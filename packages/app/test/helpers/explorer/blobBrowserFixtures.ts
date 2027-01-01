import type {
  BlobInfo,
  BlobInfoDocumentReference,
  BlobStore,
} from "@tearleads/client-sdk";

/** A blob store that holds no bytes and ignores writes. */
export const EMPTY_BLOB_STORE: BlobStore = {
  deleteBytes: async () => undefined,
  openByteSource: async () => null,
  readBytes: async () => null,
  writeByteSource: async () => undefined,
  writeBytes: async () => undefined,
};

export function createTestBlobRow(
  overrides: Partial<BlobInfo> & { blobId?: string | null } = {},
): BlobInfo {
  const blobId = overrides.blobId === undefined ? "blob-1" : overrides.blobId;
  return {
    blobId,
    byteLength: 1,
    createdAt: null,
    documentCount: 1,
    key: blobId ? `blob:${blobId}` : "storage:storage-1",
    mimeType: "text/plain",
    name: null,
    organizationId: null,
    referenceCount: 0,
    references: [],
    storageKey: "storage-1",
    updatedAt: null,
    ...overrides,
  };
}

export function createTestBlobReference(
  overrides: Partial<BlobInfoDocumentReference> = {},
): BlobInfoDocumentReference {
  return {
    attachmentKind: "local",
    blobId: "blob-1",
    byteLength: 1,
    containerId: "container-1",
    createdAt: null,
    documentId: "document-1",
    documentKind: "note",
    documentTitle: "Linked Note",
    localId: "local-document-1",
    mimeType: "text/plain",
    name: "linked-note.txt",
    slotId: "slot-1",
    storageKey: "storage-1",
    updatedAt: null,
    ...overrides,
  };
}

/** `count` blobs, `blob-1` on: even ones are images, odd ones text. */
export function createBlobRows(count: number): BlobInfo[] {
  return Array.from({ length: count }, (_, index) => {
    const rowNumber = index + 1;
    return createTestBlobRow({
      blobId: `blob-${rowNumber}`,
      byteLength: rowNumber,
      mimeType: rowNumber % 2 === 0 ? "image/png" : "text/plain",
      name: `file-${rowNumber}`,
      storageKey: `storage-${rowNumber}`,
      updatedAt: "2026-05-17T00:00:00.000Z",
    });
  });
}
