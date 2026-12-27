import { expect, test } from "bun:test";
import type {
  EngineDocumentSyncState,
  EnginePendingWritesResult,
} from "@tearleads/core/engine-wasm";
import type { EngineClient } from "../../engine";
import { createEngineDocumentQueries } from "./engineDocumentQueries";
import { mapEnginePendingWrites } from "./engineDocumentQueryMappers";

const CREATED_AT = "2026-04-08T00:00:00.000Z";

test("mapEnginePendingWrites narrows engine items and drops unknown refusal/category strings", () => {
  const result: EnginePendingWritesResult = {
    items: [
      {
        category: "sync-problem",
        containerId: "plans",
        createdAt: CREATED_AT,
        heldPlace: {
          containerIds: ["shared", "plans"],
          containerNames: ["", "Plans"],
          heldPath: "plans/shared//",
        },
        localId: "note",
        name: "Note",
        namespace: null,
        objectKind: "document",
        operations: [
          {
            byteLength: 0,
            category: "sync-problem",
            count: 2,
            createdAt: CREATED_AT,
            kind: "update",
            lastAttemptedAt: "2026-04-08T01:00:00.000Z",
            lastError: null,
            lastTryError: "HTTP 500",
            refusalCode: "folder_place_changed",
            status: "blocked",
            targetContainerId: "plans",
            updatedAt: CREATED_AT,
          },
          {
            byteLength: 0,
            category: "unknown-category",
            count: 1,
            createdAt: CREATED_AT,
            kind: "move",
            lastAttemptedAt: null,
            lastError: null,
            leaver: { isFolder: false, name: "Budget", others: 1 },
            refusalCode: "unknown-code",
            returnContainerId: "drafts",
            status: "pending",
            targetContainerId: "plans",
            updatedAt: CREATED_AT,
          },
        ],
        organizationId: "org",
        primaryRefusalCode: "folder_place_changed",
        remoteId: "server-note",
        status: "blocked",
        updatedAt: CREATED_AT,
      },
    ],
    orphanedDocumentCount: 0,
    orphanedDocumentIds: [],
    retainedRecoveryFolderCount: 0,
    retainedRecoveryFolderIds: [],
    totalCount: 1,
  };

  expect(mapEnginePendingWrites(result)).toEqual([
    {
      category: "sync-problem",
      containerId: "plans",
      createdAt: CREATED_AT,
      heldPlace: {
        containerIds: ["shared", "plans"],
        containerNames: ["", "Plans"],
        heldPath: "plans/shared//",
      },
      localId: "note",
      name: "Note",
      namespace: null,
      objectKind: "document",
      operations: [
        {
          byteLength: 0,
          category: "sync-problem",
          count: 2,
          createdAt: CREATED_AT,
          kind: "update",
          lastAttemptedAt: "2026-04-08T01:00:00.000Z",
          lastError: null,
          lastTryError: "HTTP 500",
          refusalCode: "folder_place_changed",
          status: "blocked",
          targetContainerId: "plans",
          updatedAt: CREATED_AT,
        },
        {
          byteLength: 0,
          category: null,
          count: 1,
          createdAt: CREATED_AT,
          kind: "move",
          lastAttemptedAt: null,
          lastError: null,
          leaver: { isFolder: false, name: "Budget", others: 1 },
          refusalCode: null,
          returnContainerId: "drafts",
          status: "pending",
          targetContainerId: "plans",
          updatedAt: CREATED_AT,
        },
      ],
      organizationId: "org",
      primaryRefusalCode: "folder_place_changed",
      remoteId: "server-note",
      status: "blocked",
      updatedAt: CREATED_AT,
    },
  ]);
});

test("loadDocumentSyncState dispatches to engine and confirmHeldPlace triggers syncNow", async () => {
  const state: EngineDocumentSyncState = {
    category: "sync-problem",
    heldPlace: {
      containerIds: ["shared", "plans"],
      containerNames: ["", "Plans"],
      heldPath: "plans/shared//",
    },
    lastError: null,
    pendingAttachmentBytes: 0,
    pendingAttachmentCount: 0,
    pendingUpdateCount: 1,
    refusalCode: "folder_place_changed",
    refusedMove: { returnContainerId: "drafts" },
    status: "blocked",
    syncFailureAttemptedAt: null,
  };
  const dispatched: Array<{ readonly method: string; [key: string]: unknown }> =
    [];
  const client = {
    dispatch: async (cmd: {
      readonly method: string;
      [key: string]: unknown;
    }) => {
      dispatched.push(cmd);
      if (cmd.method === "loadDocumentSyncState") {
        return { kind: "documentSyncState", state };
      }
      if (cmd.method === "confirmHeldPlace") {
        return { kind: "heldPlaceConfirmed", result: { confirmed: true } };
      }
      return { kind: "syncStatus", status: {} };
    },
  } as unknown as EngineClient;
  const queries = createEngineDocumentQueries(
    client,
    {} as Parameters<typeof createEngineDocumentQueries>[1],
  );

  expect(await queries.loadDocumentSyncState("note")).toEqual({
    category: "sync-problem",
    heldPlace: state.heldPlace,
    lastError: null,
    pendingAttachmentBytes: 0,
    pendingAttachmentCount: 0,
    pendingUpdateCount: 1,
    refusalCode: "folder_place_changed",
    refusedMove: { returnContainerId: "drafts" },
    status: "blocked",
  });

  expect(
    await queries.confirmHeldPlace({
      heldPath: "plans/shared//",
      localId: "note",
      objectKind: "document",
    }),
  ).toBe(true);
  expect(dispatched).toContainEqual({
    localId: "note",
    method: "loadDocumentSyncState",
  });
  expect(dispatched).toContainEqual({
    input: {
      appKind: "documents",
      heldPath: "plans/shared//",
      localId: "note",
    },
    method: "confirmHeldPlace",
  });
  expect(dispatched).toContainEqual({
    method: "syncNow",
    resetBackoff: true,
  });
});
