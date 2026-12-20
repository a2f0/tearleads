import { expect, test } from "bun:test";
import type { EngineDocumentSessionSnapshot } from "@tearleads/core/engine-wasm";
import { shouldKickSyncAfterSessionOpen } from "./coLocatedRustEngineExtraDispatch";

function opened(
  state: Pick<
    EngineDocumentSessionSnapshot,
    "deferInitialUpdate" | "queuedUpdateId"
  >,
): EngineDocumentSessionSnapshot {
  return {
    attachments: [],
    calendarChanged: false,
    canWrite: true,
    contactChanged: false,
    containerId: "folder-1",
    documentId: null,
    documentKind: "pdf",
    effectiveAccessLevel: "admin",
    fieldValidationIssues: [],
    hasPendingLocalWrites: true,
    icon: null,
    localId: "doc-1",
    pendingBaseVersion: "",
    relinkedElsewhere: false,
    rows: [],
    seedTag: null,
    structuredFields: {},
    text: "",
    title: "",
    unsavedLocalEdits: false,
    versionVector: "",
    writeAccess: "writable",
    ...state,
  };
}

test("opening a document steps sync when it is queued or held back", () => {
  const held = { deferInitialUpdate: true, queuedUpdateId: null };
  const queued = { deferInitialUpdate: false, queuedUpdateId: "update-1" };
  const synced = { deferInitialUpdate: false, queuedUpdateId: null };
  const importing = { deferInitialUpdate: true, localId: "doc-1" };
  const reading = { localId: "doc-1" };

  // The host sets the timer that ends the wait only when sync is stepped.
  expect(shouldKickSyncAfterSessionOpen(importing, opened(held))).toBe(true);
  // An existing document ignores the option and waits for nothing.
  expect(shouldKickSyncAfterSessionOpen(importing, opened(synced))).toBe(false);
  expect(shouldKickSyncAfterSessionOpen(reading, opened(queued))).toBe(true);
  expect(shouldKickSyncAfterSessionOpen(reading, opened(synced))).toBe(false);
});
