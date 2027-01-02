import type { EngineDocumentSessionSnapshot } from "@tearleads/core/engine-wasm";

/** What an engine answers for a stored note that holds "hello". */
export function makeSessionSnapshot(
  localId: string,
): EngineDocumentSessionSnapshot {
  return {
    attachments: [],
    calendarChanged: false,
    canWrite: true,
    contactChanged: false,
    containerId: "c-1",
    created: false,
    deferInitialUpdate: false,
    documentId: null,
    documentKind: "note",
    effectiveAccessLevel: "admin",
    fieldValidationIssues: [],
    hasPendingLocalWrites: false,
    icon: null,
    localId,
    pendingBaseVersion: "{}",
    queuedUpdateId: null,
    relinkedElsewhere: false,
    rows: [],
    seedTag: null,
    structuredFields: {},
    text: "hello",
    title: "hello",
    unsavedLocalEdits: false,
    versionVector: "{}",
    writeAccess: "writable",
  };
}
