import { afterEach, expect, test } from "bun:test";
import type { BlobInfo, BlobInfoList } from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import {
  type BlobInfoListState,
  createBlobRowKeyResolver,
  getNextBlobInfoSort,
  reconcileBlobInfoListState,
  useBlobBrowserData,
} from "./blobListState";

afterEach(cleanup);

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

test("createBlobRowKeyResolver keeps pending-to-synced row keys stable when storageKey is unique", () => {
  const pending = createBlob({
    blobId: null,
    key: "storage:storage-1",
    storageKey: "storage-1",
  });
  const synced = createBlob({
    blobId: "blob-1",
    key: "blob:blob-1",
    storageKey: "storage-1",
  });

  expect(createBlobRowKeyResolver([pending])(pending)).toBe(
    "storage:storage-1",
  );
  expect(createBlobRowKeyResolver([synced])(synced)).toBe("storage:storage-1");

  // Two rows sharing a storageKey simultaneously fall back to their distinct keys.
  const collisionResolver = createBlobRowKeyResolver([pending, synced]);
  expect(collisionResolver(pending)).toBe("storage:storage-1");
  expect(collisionResolver(synced)).toBe("blob:blob-1");
});

test("useBlobBrowserData keeps an empty list settled across background refreshes without flashing loading", async () => {
  const initialLoad = async (): Promise<BlobInfoList> => ({
    rows: [],
    totalCount: 0,
  });
  const view = renderHook(
    ({ loadBlobInfo }: { loadBlobInfo: () => Promise<BlobInfoList> }) =>
      useBlobBrowserData({
        loadBlobInfo,
        route: { blobId: null, storageKey: null },
      }),
    { initialProps: { loadBlobInfo: initialLoad } },
  );

  await waitFor(() =>
    expect(view.result.current.blobInfo.isLoading).toBe(false),
  );
  const settledState = view.result.current.blobInfo;

  // Rotating loadBlobInfo for the same empty query must not flash isLoading.
  const pendingRefresh = Promise.withResolvers<BlobInfoList>();
  view.rerender({ loadBlobInfo: () => pendingRefresh.promise });
  expect(view.result.current.blobInfo.isLoading).toBe(false);
  expect(view.result.current.blobInfo).toBe(settledState);

  await act(async () => {
    pendingRefresh.resolve({ rows: [], totalCount: 0 });
    await Promise.resolve();
  });
  expect(view.result.current.blobInfo).toBe(settledState);

  // Changing the search query on an empty list still enters loading.
  const pendingSearch = Promise.withResolvers<BlobInfoList>();
  view.rerender({ loadBlobInfo: () => pendingSearch.promise });
  act(() => {
    view.result.current.handleQueryChange("invoice");
  });
  await waitFor(() =>
    expect(view.result.current.blobInfo.isLoading).toBe(true),
  );

  await act(async () => {
    pendingSearch.resolve({ rows: [], totalCount: 0 });
    await Promise.resolve();
  });
  expect(view.result.current.blobInfo.isLoading).toBe(false);
});

test("useBlobBrowserData follows a selected pending blob when sync assigns its blobId", async () => {
  const pending = createBlob({
    blobId: null,
    key: "storage:storage-pending",
    storageKey: "storage-pending",
  });
  const synced = createBlob({
    blobId: "blob-uploaded",
    key: "blob:blob-uploaded",
    storageKey: "storage-pending",
  });

  const view = renderHook(
    ({ rows }: { rows: BlobInfo[] }) =>
      useBlobBrowserData({
        loadBlobInfo: async () => ({ rows, totalCount: rows.length }),
        route: { blobId: null, storageKey: null },
      }),
    { initialProps: { rows: [pending] } },
  );

  await waitFor(() => expect(view.result.current.rows).toHaveLength(1));
  act(() => {
    view.result.current.handleSelectBlob(pending);
  });
  expect(view.result.current.selectedBlob?.blobId).toBeNull();

  view.rerender({ rows: [synced] });
  await waitFor(() =>
    expect(view.result.current.selectedBlob?.blobId).toBe("blob-uploaded"),
  );
  expect(view.result.current.selectedBlob?.key).toBe("blob:blob-uploaded");
});
