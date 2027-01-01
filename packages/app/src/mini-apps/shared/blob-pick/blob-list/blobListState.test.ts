import { afterEach, expect, test } from "bun:test";
import type {
  BlobInfo,
  BlobInfoList,
  BlobInfoSortKey,
} from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import {
  createTestBlobReference,
  createTestBlobRow,
} from "../../../../../test/helpers/explorer/blobBrowserFixtures";
import {
  type BlobInfoListState,
  createBlobRowKeyResolver,
  getNextBlobInfoSort,
  reconcileBlobInfoListState,
  useBlobList,
} from "./blobListState";

afterEach(cleanup);

function createBlob(
  rowNumber: number,
  overrides: Partial<BlobInfo> = {},
): BlobInfo {
  return createTestBlobRow({
    blobId: `blob-${rowNumber}`,
    references: [createTestBlobReference()],
    storageKey: `storage-${rowNumber}`,
    ...overrides,
  });
}

function listState(...rows: BlobInfo[]): BlobInfoListState {
  return {
    error: null,
    isLoading: false,
    offset: 0,
    rows,
    totalCount: rows.length,
  };
}

const asc = (key: BlobInfoSortKey) => ({ direction: "asc", key }) as const;
const desc = (key: BlobInfoSortKey) => ({ direction: "desc", key }) as const;

test("blob info sort toggles the active column and initializes MIME ascending", () => {
  expect(getNextBlobInfoSort(desc("updated"), "mimeType")).toEqual(
    asc("mimeType"),
  );

  expect(getNextBlobInfoSort(asc("mimeType"), "mimeType")).toEqual(
    desc("mimeType"),
  );

  expect(getNextBlobInfoSort(asc("mimeType"), "updated")).toEqual(
    desc("updated"),
  );
});

test("blob info sort initializes byte length descending and toggles", () => {
  expect(getNextBlobInfoSort(desc("updated"), "byteLength")).toEqual(
    desc("byteLength"),
  );

  expect(getNextBlobInfoSort(desc("byteLength"), "byteLength")).toEqual(
    asc("byteLength"),
  );
});

test("reconcileBlobInfoListState preserves state identity when a refresh returns identical rows", () => {
  const current = listState(createBlob(1));

  const next = reconcileBlobInfoListState(current, {
    offset: 0,
    rows: [createBlob(1)],
    totalCount: 1,
  });

  expect(next).toBe(current);
});

test("reconcileBlobInfoListState reuses unchanged rows while updating changed ones", () => {
  const unchanged = createBlob(1);
  const updatedBefore = createBlob(2, { referenceCount: 1 });
  const current = listState(unchanged, updatedBefore);

  const next = reconcileBlobInfoListState(current, {
    offset: 0,
    rows: [createBlob(1), createBlob(2, { referenceCount: 2 })],
    totalCount: 2,
  });

  expect(next).not.toBe(current);
  expect(next.rows[0]).toBe(unchanged);
  expect(next.rows[1]).not.toBe(updatedBefore);
  expect(next.rows[1]?.referenceCount).toBe(2);
});

test("createBlobRowKeyResolver keeps pending-to-synced row keys stable when storageKey is unique", () => {
  const pending = createBlob(1, { blobId: null, key: "storage:storage-1" });
  const synced = createBlob(1);

  expect(createBlobRowKeyResolver([pending])(pending)).toBe(
    "storage:storage-1",
  );
  expect(createBlobRowKeyResolver([synced])(synced)).toBe("storage:storage-1");

  // Two rows sharing a storageKey simultaneously fall back to their distinct keys.
  const collisionResolver = createBlobRowKeyResolver([pending, synced]);
  expect(collisionResolver(pending)).toBe("storage:storage-1");
  expect(collisionResolver(synced)).toBe("blob:blob-1");
});

test("useBlobList keeps an empty list settled across background refreshes without flashing loading", async () => {
  const initialLoad = async (): Promise<BlobInfoList> => ({
    rows: [],
    totalCount: 0,
  });
  const view = renderHook(
    ({ loadBlobInfo }: { loadBlobInfo: () => Promise<BlobInfoList> }) =>
      useBlobList({ loadBlobInfo }),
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
