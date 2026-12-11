import { expect, test } from "bun:test";
import {
  type ExplorerUploadItem,
  transitionExplorerUploadItem,
} from "./explorerUploadItemMachine";

const QUEUED: ExplorerUploadItem = {
  containerId: "folder",
  error: null,
  fileName: "a.txt",
  fileSize: 1,
  id: "upload-1",
  localId: null,
  status: "queued",
  storageKeys: [],
};

// Exhaustive transition edge cases live in `cargo test -p tearleads-viewmodels`
// (`slices/tests_explorer.rs`). This test checks JS metadata preservation and identity.
test("explorerUploadItemMachine adapter preserves item metadata and reference on no-op", () => {
  const imported = transitionExplorerUploadItem(QUEUED, {
    localId: "local-1",
    storageKeys: ["blob-1"],
    type: "imported",
  });
  expect(imported).toEqual({
    ...QUEUED,
    localId: "local-1",
    status: "imported",
    storageKeys: ["blob-1"],
  });

  // Selection failure spares imported item and returns exact same reference.
  expect(
    transitionExplorerUploadItem(imported, {
      error: "refused",
      type: "selection-failed",
    }),
  ).toBe(imported);

  const uploaded = transitionExplorerUploadItem(imported, {
    type: "upload-confirmed",
  });
  expect(uploaded.status).toBe("uploaded");
  expect(transitionExplorerUploadItem(uploaded, { type: "cancelled" })).toBe(
    uploaded,
  );
});
