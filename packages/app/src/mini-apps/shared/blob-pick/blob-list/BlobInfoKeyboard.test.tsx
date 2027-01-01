import { afterEach, expect, test } from "bun:test";
import type { BlobInfo } from "@tearleads/client-sdk";
import {
  cleanup,
  fireEvent,
  type RenderResult,
  render,
} from "@testing-library/react";
import { createTestBlobRow } from "../../../../../test/helpers/explorer/blobBrowserFixtures";
import {
  makeBlobInfoGridProps,
  makeBlobInfoTableProps,
} from "../../../../../test/helpers/explorer/blobListFixtures";
import { BlobInfoGrid } from "./BlobInfoGrid";
import { BlobInfoTable } from "./BlobInfoTable";

afterEach(cleanup);

function makeBlob(id: string, name: string): BlobInfo {
  return createTestBlobRow({
    blobId: id,
    name,
    storageKey: `storage-${id}`,
  });
}

const BLOBS: ReadonlyArray<BlobInfo> = [
  makeBlob("1", "alpha.txt"),
  makeBlob("2", "blocked.txt"),
  makeBlob("3", "gamma.txt"),
];

const isNotBlocked = (blob: BlobInfo) => blob.blobId !== "2";

/** One photo before its upload, known by storage key alone, and after it. */
const SYNCED_PHOTO = makeBlob("1", "photo.png");
const PENDING_PHOTO: BlobInfo = {
  ...SYNCED_PHOTO,
  blobId: null,
  key: "storage:storage-1",
};

/** The three blobs in a table, and the keys of those it has opened. */
function renderPickTable() {
  const selected: string[] = [];
  const view = render(
    <BlobInfoTable
      {...makeBlobInfoTableProps({
        isRowSelectable: isNotBlocked,
        onSelectBlob: (blob) => selected.push(blob.key),
        rows: BLOBS,
      })}
    />,
  );
  return { selected, view };
}

function rowControl(view: RenderResult, id: string): HTMLElement | null {
  return view.container.querySelector<HTMLElement>(
    `[data-keyboard-item-key="storage:storage-${id}"]`,
  );
}

/** Steps with `key` from the first selectable blob to the next, and opens it. */
function stepToNextAndOpen(
  alpha: HTMLElement,
  gamma: HTMLElement,
  key: string,
) {
  expect(alpha.tabIndex).toBe(0);
  expect(gamma.tabIndex).toBe(-1);

  alpha.focus();
  fireEvent.keyDown(alpha, { key });
  expect(document.activeElement).toBe(gamma);

  fireEvent.keyDown(gamma, { key: "Enter" });
}

test("BlobInfoTable skips unselectable rows with arrows and activates selectable rows on Enter", () => {
  const { selected, view } = renderPickTable();

  const alpha = rowControl(view, "1");
  const gamma = rowControl(view, "3");
  if (!alpha || !gamma) {
    throw new Error("Expected selectable blob row controls.");
  }
  expect(rowControl(view, "2")).toBeNull();
  stepToNextAndOpen(alpha, gamma, "ArrowDown");
  expect(selected).toEqual(["blob:3"]);
});

test("clicking a BlobInfoTable row opens its blob unless it cannot be picked", () => {
  const { selected, view } = renderPickTable();

  fireEvent.click(view.getByText("blocked.txt"));
  expect(selected).toEqual([]);
  fireEvent.click(view.getByText("gamma.txt"));
  expect(selected).toEqual(["blob:3"]);
});

test("BlobInfoGrid skips unselectable tiles in 2D navigation and activates selectable tiles on Enter", () => {
  const selected: string[] = [];
  const view = render(
    <BlobInfoGrid
      {...makeBlobInfoGridProps({
        isRowSelectable: isNotBlocked,
        onSelectBlob: (blob) => selected.push(blob.key),
        rows: BLOBS,
      })}
    />,
  );

  stepToNextAndOpen(
    view.getByRole("button", { name: "alpha.txt" }),
    view.getByRole("button", { name: "gamma.txt" }),
    "ArrowRight",
  );
  expect(selected).toEqual(["blob:3"]);
});

test("BlobInfoTable keeps row node and focus mounted when a pending blob transitions to synced", () => {
  const renderTable = (blob: BlobInfo) => (
    <BlobInfoTable {...makeBlobInfoTableProps({ rows: [blob] })} />
  );

  const view = render(renderTable(PENDING_PHOTO));
  const button = rowControl(view, "1");
  if (!button) {
    throw new Error("Expected pending blob row control.");
  }
  button.focus();
  expect(document.activeElement).toBe(button);

  view.rerender(renderTable(SYNCED_PHOTO));
  expect(rowControl(view, "1")).toBe(button);
  expect(document.activeElement).toBe(button);
});

test("BlobInfoGrid keeps tile node and focus mounted when a pending blob transitions to synced", () => {
  const renderGrid = (blob: BlobInfo) => (
    <BlobInfoGrid {...makeBlobInfoGridProps({ rows: [blob] })} />
  );

  const view = render(renderGrid(PENDING_PHOTO));
  const tile = view.getByRole("button", { name: "photo.png" });
  tile.focus();
  expect(document.activeElement).toBe(tile);

  view.rerender(renderGrid(SYNCED_PHOTO));
  expect(view.getByRole("button", { name: "photo.png" })).toBe(tile);
  expect(document.activeElement).toBe(tile);
});
