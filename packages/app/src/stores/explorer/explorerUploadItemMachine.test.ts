import { expect, test } from "bun:test";
import {
  type ExplorerUploadItem,
  isOutstandingUploadItem,
  isUnfinishedUploadItem,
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
// (`slices/tests_explorer.rs`). This test exercises all 7 statuses, all 7 event
// variants, null/string fields, and helper selectors end-to-end through Rust.
test("explorerUploadItemMachine adapter covers all statuses, events, metadata, and predicates", () => {
  const importing = transitionExplorerUploadItem(QUEUED, {
    type: "import-started",
  });
  expect(importing.status).toBe("importing");
  expect(isOutstandingUploadItem(importing)).toBe(true);
  expect(isUnfinishedUploadItem(importing)).toBe(true);

  const imported = transitionExplorerUploadItem(importing, {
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
  expect(isOutstandingUploadItem(imported)).toBe(false);
  expect(isUnfinishedUploadItem(imported)).toBe(true);

  // selection-failed spares imported (no-op identity) but fails queued.
  expect(
    transitionExplorerUploadItem(imported, {
      error: "refused",
      type: "selection-failed",
    }),
  ).toBe(imported);
  const selectionFailed = transitionExplorerUploadItem(QUEUED, {
    error: "refused",
    type: "selection-failed",
  });
  expect(selectionFailed).toMatchObject({ error: "refused", status: "failed" });

  // file-failed transitions imported -> failed while preserving localId/storageKeys.
  const fileFailed = transitionExplorerUploadItem(imported, {
    error: "disk full",
    type: "file-failed",
  });
  expect(fileFailed).toMatchObject({
    error: "disk full",
    localId: "local-1",
    status: "failed",
    storageKeys: ["blob-1"],
  });

  // cancelled transitions queued -> cancelled; terminal statuses ignore events.
  const cancelled = transitionExplorerUploadItem(QUEUED, { type: "cancelled" });
  expect(cancelled.status).toBe("cancelled");
  expect(isUnfinishedUploadItem(cancelled)).toBe(false);

  // upload-confirmed -> uploaded; document-missing -> removed.
  const uploaded = transitionExplorerUploadItem(imported, {
    type: "upload-confirmed",
  });
  expect(uploaded.status).toBe("uploaded");
  expect(transitionExplorerUploadItem(uploaded, { type: "cancelled" })).toBe(
    uploaded,
  );
  const removed = transitionExplorerUploadItem(imported, {
    type: "document-missing",
  });
  expect(removed.status).toBe("removed");
  expect(
    transitionExplorerUploadItem(removed, { type: "upload-confirmed" }),
  ).toBe(removed);
});
