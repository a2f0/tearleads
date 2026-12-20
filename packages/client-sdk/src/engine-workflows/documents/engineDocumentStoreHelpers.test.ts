import { expect, test } from "bun:test";
import type { EngineDocumentSessionSnapshot } from "@tearleads/core/engine-wasm";
import {
  createInitialEngineDocumentSnapshot,
  mapEngineSessionToDocumentSnapshot,
} from "./engineDocumentStoreHelpers";

const session: EngineDocumentSessionSnapshot = {
  attachments: [],
  calendarChanged: false,
  canWrite: true,
  contactChanged: false,
  containerId: "c-1",
  created: true,
  deferInitialUpdate: true,
  documentId: null,
  documentKind: "file",
  effectiveAccessLevel: "admin",
  fieldValidationIssues: [],
  hasPendingLocalWrites: false,
  icon: null,
  localId: "doc-import",
  pendingBaseVersion: "{}",
  queuedUpdateId: null,
  relinkedElsewhere: false,
  rows: [],
  seedTag: null,
  structuredFields: {},
  text: "",
  title: "report.pdf",
  unsavedLocalEdits: false,
  versionVector: "{}",
  writeAccess: "writable",
};

test("a snapshot says that its document waits for its file, and stops once it does not", () => {
  const extras = {
    attachmentStatusBySlotId: {},
    attachmentStorageKeyBySlotId: {},
    currentAuthorId: "user-1",
    syncing: false,
  };
  const before = createInitialEngineDocumentSnapshot({
    documentId: null,
    documentKind: "file",
    userId: "user-1",
  });

  const waiting = mapEngineSessionToDocumentSnapshot(session, before, extras);
  const released = mapEngineSessionToDocumentSnapshot(
    { ...session, deferInitialUpdate: false },
    waiting,
    extras,
  );

  expect(waiting.waitsForFile).toBe(true);
  expect(released.waitsForFile).toBeUndefined();
});
