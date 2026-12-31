import { expect, test } from "bun:test";
import type { EngineDocumentSessionSnapshot } from "@tearleads/core/engine-wasm";
import {
  shouldKickSyncAfterSessionEdit,
  shouldKickSyncAfterSessionOpen,
} from "./coLocatedRustAsyncSessionDispatch";

function opened(
  state: Partial<
    Pick<
      EngineDocumentSessionSnapshot,
      "deferInitialUpdate" | "overtaken" | "persisted" | "queuedUpdateId"
    >
  >,
): EngineDocumentSessionSnapshot {
  return {
    attachments: [],
    calendarChanged: false,
    canWrite: true,
    contactChanged: false,
    containerId: "folder-1",
    deferInitialUpdate: state.deferInitialUpdate ?? false,
    documentId: null,
    documentKind: "pdf",
    effectiveAccessLevel: "admin",
    fieldValidationIssues: [],
    hasPendingLocalWrites: true,
    icon: null,
    localId: "doc-1",
    ...(state.overtaken !== undefined ? { overtaken: state.overtaken } : {}),
    pendingBaseVersion: "",
    ...(state.persisted !== undefined ? { persisted: state.persisted } : {}),
    queuedUpdateId: state.queuedUpdateId ?? null,
    relinkedElsewhere: false,
    rows: [],
    seedTag: null,
    structuredFields: {},
    text: "",
    title: "",
    unsavedLocalEdits: false,
    versionVector: "",
    writeAccess: "writable",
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

test("an overtaken session edit does not kick sync", () => {
  const edit = {
    baseVersion: "AA==",
    edit: { kind: "setText" as const, text: "hello" },
    localId: "doc-1",
  };
  expect(
    shouldKickSyncAfterSessionEdit(
      edit,
      opened({ overtaken: true, persisted: false }),
    ),
  ).toBe(false);
  expect(
    shouldKickSyncAfterSessionEdit(edit, opened({ persisted: true })),
  ).toBe(true);
});
