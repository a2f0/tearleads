import type { ComponentProps } from "react";
import type { BlobInfoGrid } from "../../../src/mini-apps/shared/blob-pick/blob-list/BlobInfoGrid";
import type { BlobInfoTable } from "../../../src/mini-apps/shared/blob-pick/blob-list/BlobInfoTable";
import { createTestBlobRow, EMPTY_BLOB_STORE } from "./blobBrowserFixtures";

const noop = () => undefined;

/** A text file's row, `example.txt`, that one document refers to. */
export const EXAMPLE_BLOB = createTestBlobRow({
  byteLength: 12,
  name: "example.txt",
  referenceCount: 1,
  updatedAt: "2026-05-17T00:00:00.000Z",
});

/** A wide table, at rest, of every blob in `rows`. */
export function makeBlobInfoTableProps(
  overrides: Partial<ComponentProps<typeof BlobInfoTable>> = {},
): ComponentProps<typeof BlobInfoTable> {
  const { rows = [EXAMPLE_BLOB] } = overrides;
  return {
    activeBlob: null,
    blobStore: EMPTY_BLOB_STORE,
    compact: false,
    error: null,
    frameRef: noop,
    isLoading: false,
    largeRows: false,
    online: true,
    onSelectBlob: noop,
    onSort: noop,
    rowHeight: 36,
    rowOffset: 0,
    rows,
    sort: { direction: "desc", key: "updated" },
    totalCount: rows.length,
    ...overrides,
  };
}

/** A two-column grid, at rest, of every blob in `rows`. */
export function makeBlobInfoGridProps(
  overrides: Partial<ComponentProps<typeof BlobInfoGrid>> = {},
): ComponentProps<typeof BlobInfoGrid> {
  const { rows = [EXAMPLE_BLOB] } = overrides;
  return {
    blobStore: EMPTY_BLOB_STORE,
    columns: 2,
    error: null,
    frameRef: noop,
    isLoading: false,
    onSelectBlob: noop,
    onSort: noop,
    rowHeight: 136,
    rowOffset: 0,
    rows,
    sort: { direction: "desc", key: "updated" },
    totalCount: rows.length,
    ...overrides,
  };
}
