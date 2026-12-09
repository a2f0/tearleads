import { expect, test } from "bun:test";
import type { BlobInfo } from "@tearleads/client-sdk";
import {
  type BlobInfoListState,
  getNextBlobInfoSort,
  reconcileBlobInfoListState,
} from "./blobListState";

function createBlob(overrides: Partial<BlobInfo> = {}): BlobInfo {
  return {
    blobId: "blob-1",
    byteLength: 128,
    createdAt: "2026-05-17T00:00:00.000Z",
    documentCount: 1,
    key: "blob:blob-1",
    mimeType: "image/png",
    name: "photo.png",
    organizationId: null,
    referenceCount: 1,
    references: [
      {
        attachmentKind: "local",
        blobId: "blob-1",
        byteLength: 128,
        containerId: "container-1",
        createdAt: null,
        documentIcon: null,
        documentId: "doc-1",
        documentKind: "note",
        documentTitle: "Trip",
        localId: "local-1",
        mimeType: "image/png",
        name: "photo.png",
        slotId: "slot-1",
        storageKey: "storage-1",
        updatedAt: "2026-05-17T00:00:00.000Z",
      },
    ],
    storageKey: "storage-1",
    updatedAt: "2026-05-17T00:00:00.000Z",
    ...overrides,
  };
}

test("blob info sort toggles the active column and initializes MIME ascending", () => {
  expect(
    getNextBlobInfoSort({ direction: "desc", key: "updated" }, "mimeType"),
  ).toEqual({
    direction: "asc",
    key: "mimeType",
  });

  expect(
    getNextBlobInfoSort({ direction: "asc", key: "mimeType" }, "mimeType"),
  ).toEqual({
    direction: "desc",
    key: "mimeType",
  });

  expect(
    getNextBlobInfoSort({ direction: "asc", key: "mimeType" }, "updated"),
  ).toEqual({
    direction: "desc",
    key: "updated",
  });
});

test("blob info sort initializes byte length descending and toggles", () => {
  expect(
    getNextBlobInfoSort({ direction: "desc", key: "updated" }, "byteLength"),
  ).toEqual({
    direction: "desc",
    key: "byteLength",
  });

  expect(
    getNextBlobInfoSort({ direction: "desc", key: "byteLength" }, "byteLength"),
  ).toEqual({
    direction: "asc",
    key: "byteLength",
  });
});

test("reconcileBlobInfoListState preserves state identity when a refresh returns identical rows", () => {
  const first = createBlob();
  const current: BlobInfoListState = {
    error: null,
    isLoading: false,
    offset: 0,
    rows: [first],
    totalCount: 1,
  };

  const next = reconcileBlobInfoListState(current, {
    offset: 0,
    rows: [createBlob()],
    totalCount: 1,
  });

  expect(next).toBe(current);
});

test("reconcileBlobInfoListState reuses unchanged rows while updating changed ones", () => {
  const unchanged = createBlob({
    blobId: "blob-1",
    key: "blob:blob-1",
    storageKey: "storage-1",
  });
  const updatedBefore = createBlob({
    blobId: "blob-2",
    key: "blob:blob-2",
    referenceCount: 1,
    storageKey: "storage-2",
  });
  const current: BlobInfoListState = {
    error: null,
    isLoading: false,
    offset: 0,
    rows: [unchanged, updatedBefore],
    totalCount: 2,
  };

  const next = reconcileBlobInfoListState(current, {
    offset: 0,
    rows: [
      createBlob({
        blobId: "blob-1",
        key: "blob:blob-1",
        storageKey: "storage-1",
      }),
      createBlob({
        blobId: "blob-2",
        key: "blob:blob-2",
        referenceCount: 2,
        storageKey: "storage-2",
      }),
    ],
    totalCount: 2,
  });

  expect(next).not.toBe(current);
  expect(next.rows[0]).toBe(unchanged);
  expect(next.rows[1]).not.toBe(updatedBefore);
  expect(next.rows[1]?.referenceCount).toBe(2);
});
