import { expect, test } from "bun:test";
import type { EnginePendingWritesResult } from "@tearleads/core/engine-wasm";
import { mapEnginePendingWrites } from "./engineDocumentQueryMappers";

const CREATED_AT = "2026-12-24T00:00:00.000Z";
const leaver = { isFolder: false, name: "Budget", others: 1 };

type LocalIntent = EnginePendingWritesResult["localIntents"][number];

function operationIn(lane: LocalIntent["lane"]) {
  const intent: LocalIntent = {
    createdAt: CREATED_AT,
    failureCode: null,
    holdKind: null,
    holdSince: null,
    id: "entry",
    intentType: lane,
    lane,
    lastAttemptedAt: null,
    lastError: null,
    lastTry: null,
    leaver,
    localId: null,
    organizationId: "org",
    sourceContainerId: "drafts",
    subjectId: "folder",
    syncStatus: "pending",
    targetContainerId: "archive",
    updatedAt: CREATED_AT,
  };
  const [entry] = mapEnginePendingWrites({
    heldPlaces: [],
    localIntents: [intent],
    orphanedDocumentCount: 0,
    orphanedDocumentIds: [],
    pendingAttachments: [],
    queuedUpdates: [],
    retainedRecoveryFolderCount: 0,
    retainedRecoveryFolderIds: [],
    totalCount: 1,
  });
  return entry?.operations[0];
}

test("only a move says what has to leave its folder first", () => {
  expect(operationIn("container.move")).toMatchObject({
    kind: "move",
    leaver,
    status: "pending",
  });
  const created = operationIn("container.create");
  expect(created?.kind).toBe("create");
  expect(created?.leaver).toBeUndefined();
});
