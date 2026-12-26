import { afterEach, expect, test } from "bun:test";
import type { BlobInfo } from "@tearleads/client-sdk";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import {
  createSequentialBlobRows,
  createWindowedBlobBrowserTree,
  DEFAULT_BLOB_PICK_TARGET,
} from "../../../../../test/helpers/explorer/blobBrowserRenderFixtures";
import type { BlobPickTarget } from "../../../shared/blob-pick/BlobPickProvider";

afterEach(cleanup);

function renderPickPanel(
  overrides: {
    loadBlobInfo?: () => Promise<{ rows: BlobInfo[]; totalCount: number }>;
    onCancelBlobPick?: () => void;
    onPickBlob?: (blob: BlobInfo) => void;
    pickTarget?: BlobPickTarget;
    rows?: BlobInfo[];
  } = {},
) {
  return render(
    createWindowedBlobBrowserTree({
      ...(overrides.loadBlobInfo !== undefined
        ? { loadBlobInfo: overrides.loadBlobInfo }
        : {}),
      ...(overrides.onCancelBlobPick !== undefined
        ? { onCancelBlobPick: overrides.onCancelBlobPick }
        : {}),
      onPickBlob: overrides.onPickBlob ?? (() => undefined),
      pickTarget: overrides.pickTarget ?? DEFAULT_BLOB_PICK_TARGET,
      rows: overrides.rows ?? createSequentialBlobRows(2),
      withBackProbe: true,
    }),
  );
}

test("pick mode names the slot and picks an image row instead of opening detail", async () => {
  const picked: BlobInfo[] = [];
  const view = renderPickPanel({
    onPickBlob: (blob) => {
      picked.push(blob);
    },
  });

  // The header reflects the slot being filled, not the blob-browser title.
  await waitFor(() => {
    expect(
      view.getByText("Choose an image blob for Front Image."),
    ).toBeTruthy();
  });

  const imageRow = view.getByRole("button", { name: "blob-2" });
  fireEvent.click(imageRow);

  // A pick resolves the chosen blob rather than navigating to blob detail.
  expect(picked.map((blob) => blob.blobId)).toEqual(["blob-2"]);
  expect(view.queryByText("Blob Metadata")).toBeNull();
});

test("pick mode disables non-image rows", async () => {
  const picked: BlobInfo[] = [];
  const view = renderPickPanel({
    onPickBlob: (blob) => {
      picked.push(blob);
    },
  });

  const textRow = await view.findByRole("button", { name: "blob-1" });
  expect((textRow as HTMLButtonElement).disabled).toBe(true);

  fireEvent.click(textRow);
  expect(picked).toEqual([]);
});

test("a file slot picks PDFs as well as images and disables other files", async () => {
  const picked: BlobInfo[] = [];
  const [textBlob, imageBlob] = createSequentialBlobRows(2);
  if (!textBlob || !imageBlob) throw new Error("missing blob rows");
  const pdfBlob: BlobInfo = {
    ...textBlob,
    blobId: "blob-3",
    key: "blob:blob-3",
    mimeType: "application/pdf",
    storageKey: "storage-3",
  };
  const view = renderPickPanel({
    onPickBlob: (blob) => {
      picked.push(blob);
    },
    pickTarget: {
      ...DEFAULT_BLOB_PICK_TARGET,
      slotAccept: "image-or-pdf",
      slotLabel: "Policy Documents",
    },
    rows: [textBlob, imageBlob, pdfBlob],
  });

  await waitFor(() => {
    expect(
      view.getByText("Choose an image or PDF blob for Policy Documents."),
    ).toBeTruthy();
  });
  const textRow = await view.findByRole("button", { name: "blob-1" });
  expect((textRow as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(textRow);
  fireEvent.click(view.getByRole("button", { name: "blob-3" }));
  expect(picked.map((blob) => blob.blobId)).toEqual(["blob-3"]);
});

test("pick mode cancel abandons the pick", async () => {
  let cancelled = 0;
  const view = renderPickPanel({
    onCancelBlobPick: () => {
      cancelled += 1;
    },
  });

  fireEvent.click(await view.findByRole("button", { name: "Cancel" }));
  expect(cancelled).toBe(1);
});

test("pick mode toolbar Back abandons the pick", async () => {
  let cancelled = 0;
  const view = renderPickPanel({
    onCancelBlobPick: () => {
      cancelled += 1;
    },
  });

  fireEvent.click(await view.findByRole("button", { name: "Back" }));
  expect(cancelled).toBe(1);
});

test("pick mode loads blob info once instead of running a duplicate browse-mode loader", async () => {
  const rows = createSequentialBlobRows(2);
  let calls = 0;
  const view = renderPickPanel({
    loadBlobInfo: async () => {
      calls += 1;
      return { rows, totalCount: rows.length };
    },
  });

  await view.findByRole("button", { name: "blob-2" });
  expect(calls).toBe(1);
});
