import type { BlobInfo, BlobStore } from "@tearleads/client-sdk";

/** A blob store that holds no bytes and ignores writes. */
export const EMPTY_BLOB_STORE: BlobStore = {
  deleteBytes: async () => undefined,
  openByteSource: async () => null,
  readBytes: async () => null,
  writeByteSource: async () => undefined,
  writeBytes: async () => undefined,
};

/** `count` blobs, `blob-1` on: even ones are images, odd ones text. */
export function createBlobRows(count: number): BlobInfo[] {
  return Array.from({ length: count }, (_, index) => {
    const rowNumber = index + 1;
    return {
      blobId: `blob-${rowNumber}`,
      byteLength: rowNumber,
      createdAt: null,
      documentCount: 1,
      key: `blob:blob-${rowNumber}`,
      mimeType: rowNumber % 2 === 0 ? "image/png" : "text/plain",
      name: `file-${rowNumber}`,
      organizationId: null,
      referenceCount: 0,
      references: [],
      storageKey: `storage-${rowNumber}`,
      updatedAt: "2026-05-17T00:00:00.000Z",
    };
  });
}
