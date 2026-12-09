import { afterEach, expect, test } from "bun:test";
import type { BlobInfo, BlobStore } from "@tearleads/client-sdk";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { BlobInfoGrid } from "./BlobInfoGrid";
import { BlobInfoTable } from "./BlobInfoTable";

afterEach(cleanup);

const BLOB_STORE: BlobStore = {
  deleteBytes: async () => undefined,
  openByteSource: async () => null,
  readBytes: async () => null,
  writeByteSource: async () => undefined,
  writeBytes: async () => undefined,
};

function makeBlob(id: string, name: string): BlobInfo {
  return {
    blobId: id,
    byteLength: 64,
    createdAt: null,
    documentCount: 1,
    key: `blob:${id}`,
    mimeType: "text/plain",
    name,
    organizationId: null,
    referenceCount: 1,
    references: [],
    storageKey: `storage-${id}`,
    updatedAt: "2026-05-17T00:00:00.000Z",
  };
}

const BLOBS: ReadonlyArray<BlobInfo> = [
  makeBlob("1", "alpha.txt"),
  makeBlob("2", "blocked.txt"),
  makeBlob("3", "gamma.txt"),
];

test("BlobInfoTable skips unselectable rows with arrows and activates selectable rows on Enter", () => {
  const selected: string[] = [];
  const view = render(
    <BlobInfoTable
      activeBlob={null}
      blobStore={BLOB_STORE}
      compact={false}
      error={null}
      frameRef={() => undefined}
      isLoading={false}
      isRowSelectable={(blob) => blob.blobId !== "2"}
      largeRows={false}
      online
      onSelectBlob={(blob) => selected.push(blob.key)}
      onSort={() => undefined}
      renderSyncCell={() => <span>Synced</span>}
      rowHeight={36}
      rowOffset={0}
      rows={BLOBS}
      sort={{ direction: "desc", key: "updated" }}
      totalCount={BLOBS.length}
    />,
  );

  const alpha = view.container.querySelector<HTMLElement>(
    '[data-keyboard-item-key="storage:storage-1"]',
  );
  const blocked = view.container.querySelector<HTMLElement>(
    '[data-keyboard-item-key="storage:storage-2"]',
  );
  const gamma = view.container.querySelector<HTMLElement>(
    '[data-keyboard-item-key="storage:storage-3"]',
  );
  if (!alpha || !gamma) {
    throw new Error("Expected selectable blob row controls.");
  }
  expect(blocked).toBeNull();
  expect(alpha.tabIndex).toBe(0);
  expect(gamma.tabIndex).toBe(-1);

  alpha.focus();
  fireEvent.keyDown(alpha, { key: "ArrowDown" });
  expect(document.activeElement).toBe(gamma);

  fireEvent.keyDown(gamma, { key: "Enter" });
  expect(selected).toEqual(["blob:3"]);
});

test("BlobInfoGrid skips unselectable tiles in 2D navigation and activates selectable tiles on Enter", () => {
  const selected: string[] = [];
  const view = render(
    <BlobInfoGrid
      blobStore={BLOB_STORE}
      columns={2}
      error={null}
      frameRef={() => undefined}
      isLoading={false}
      isRowSelectable={(blob) => blob.blobId !== "2"}
      onSelectBlob={(blob) => selected.push(blob.key)}
      onSort={() => undefined}
      rowHeight={136}
      rowOffset={0}
      rows={BLOBS}
      sort={{ direction: "desc", key: "updated" }}
      totalCount={BLOBS.length}
    />,
  );

  const alpha = view.getByRole("button", { name: "alpha.txt" });
  const gamma = view.getByRole("button", { name: "gamma.txt" });
  expect(alpha.tabIndex).toBe(0);
  expect(gamma.tabIndex).toBe(-1);

  alpha.focus();
  fireEvent.keyDown(alpha, { key: "ArrowRight" });
  expect(document.activeElement).toBe(gamma);

  fireEvent.keyDown(gamma, { key: "Enter" });
  expect(selected).toEqual(["blob:3"]);
});

test("BlobInfoTable keeps row node and focus mounted when a pending blob transitions to synced", () => {
  const pending: BlobInfo = {
    ...makeBlob("1", "photo.png"),
    blobId: null,
    key: "storage:storage-1",
  };
  const synced: BlobInfo = makeBlob("1", "photo.png");

  const renderTable = (rows: ReadonlyArray<BlobInfo>) => (
    <BlobInfoTable
      activeBlob={null}
      blobStore={BLOB_STORE}
      compact={false}
      error={null}
      frameRef={() => undefined}
      isLoading={false}
      largeRows={false}
      online
      onSelectBlob={() => undefined}
      onSort={() => undefined}
      renderSyncCell={() => <span>Synced</span>}
      rowHeight={36}
      rowOffset={0}
      rows={rows}
      sort={{ direction: "desc", key: "updated" }}
      totalCount={rows.length}
    />
  );

  const view = render(renderTable([pending]));
  const button = view.container.querySelector<HTMLElement>(
    '[data-keyboard-item-key="storage:storage-1"]',
  );
  if (!button) {
    throw new Error("Expected pending blob row control.");
  }
  button.focus();
  expect(document.activeElement).toBe(button);

  view.rerender(renderTable([synced]));
  expect(
    view.container.querySelector<HTMLElement>(
      '[data-keyboard-item-key="storage:storage-1"]',
    ),
  ).toBe(button);
  expect(document.activeElement).toBe(button);
});

test("BlobInfoGrid keeps tile node and focus mounted when a pending blob transitions to synced", () => {
  const pending: BlobInfo = {
    ...makeBlob("1", "photo.png"),
    blobId: null,
    key: "storage:storage-1",
  };
  const synced: BlobInfo = makeBlob("1", "photo.png");

  const renderGrid = (rows: ReadonlyArray<BlobInfo>) => (
    <BlobInfoGrid
      blobStore={BLOB_STORE}
      columns={2}
      error={null}
      frameRef={() => undefined}
      isLoading={false}
      onSelectBlob={() => undefined}
      onSort={() => undefined}
      rowHeight={136}
      rowOffset={0}
      rows={rows}
      sort={{ direction: "desc", key: "updated" }}
      totalCount={rows.length}
    />
  );

  const view = render(renderGrid([pending]));
  const tile = view.getByRole("button", { name: "photo.png" });
  tile.focus();
  expect(document.activeElement).toBe(tile);

  view.rerender(renderGrid([synced]));
  expect(view.getByRole("button", { name: "photo.png" })).toBe(tile);
  expect(document.activeElement).toBe(tile);
});
