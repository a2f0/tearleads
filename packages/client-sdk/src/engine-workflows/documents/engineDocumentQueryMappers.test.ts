import { expect, test } from "bun:test";
import type { EnginePendingWritesResult } from "@tearleads/core";
import type { EngineClient } from "../../engine/engineClient";
import { createEngineDocumentQueries } from "./engineDocumentQueries";
import { mapEnginePendingWrites } from "./engineDocumentQueryMappers";

const REASON = "folder_move_refused";
const CREATED_AT = "2026-04-08T00:00:00.000Z";

function pendingWrites(
  waiting: Pick<
    EnginePendingWritesResult,
    "pendingAttachments" | "queuedUpdates"
  >,
): EnginePendingWritesResult {
  return {
    ...waiting,
    localIntents: [],
    orphanedDocumentCount: 0,
    orphanedDocumentIds: [],
    retainedRecoveryFolderCount: 0,
    retainedRecoveryFolderIds: [],
    totalCount: 1,
  };
}

const text: EnginePendingWritesResult["queuedUpdates"][number] = {
  appKind: "documents",
  containerId: "folder",
  documentId: "server-note",
  documentKind: "note",
  localId: "note",
  newestCreatedAt: CREATED_AT,
  oldestCreatedAt: CREATED_AT,
  syncFailureCode: REASON,
  syncFailureMessage: null,
  title: "Note",
  updateCount: 1,
};
const file: EnginePendingWritesResult["pendingAttachments"][number] = {
  byteLength: 3,
  containerId: "folder",
  createdAt: CREATED_AT,
  documentId: "server-note",
  localId: "note",
  mimeType: null,
  name: "file.txt",
  requeued: false,
  slotId: "slot",
  syncFailureCode: REASON,
  title: "Note",
};

for (const [name, waiting] of [
  ["text", { pendingAttachments: [], queuedUpdates: [text] }],
  ["a file alone", { pendingAttachments: [file], queuedUpdates: [] }],
] as const) {
  test(`${name} behind a refused folder move keeps waiting and says why`, async () => {
    const result = pendingWrites(waiting);
    expect(mapEnginePendingWrites(result)).toMatchObject([
      {
        category: "waiting",
        operations: [{ lastError: null, refusalCode: REASON }],
        primaryRefusalCode: REASON,
        status: "pending",
      },
    ]);

    const client = {
      dispatch: async () => ({ kind: "pendingWrites", result }),
    } as unknown as EngineClient;
    const queries = createEngineDocumentQueries(
      client,
      {} as Parameters<typeof createEngineDocumentQueries>[1],
    );
    expect(await queries.loadDocumentSyncState("note")).toMatchObject({
      category: "waiting",
      refusalCode: REASON,
      status: "blocked",
    });
  });
}
