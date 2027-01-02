import { expect, test } from "bun:test";
import type {
  EngineClient,
  EngineClientCommand,
  EngineClientCommandResult,
} from "../../engine";
import {
  listEngineDocumentFinalVoidUpdateIds,
  parseEngineDocumentHistoryVerifiedRanges,
  parseEngineHistoryVersion,
} from "./engineDocumentHistory";
import {
  createEngineDocumentQueries,
  loadEngineDocumentSummary,
} from "./engineDocumentQueries";

type Intent = Extract<
  EngineClientCommandResult,
  { readonly kind: "localIntents" }
>["intents"][number];

function folderMove(
  folderId: string,
  syncStatus: Intent["syncStatus"],
): Intent {
  const time = "2026-01-01T00:00:00.000Z";
  return {
    createdAt: time,
    failureCode: null,
    holdKind: null,
    holdSince: null,
    id: `move-${folderId}`,
    intentType: "container.move",
    lane: "container.move",
    lastAttemptedAt: null,
    lastError: null,
    localId: null,
    sourceContainerId: "root",
    subjectId: folderId,
    syncStatus,
    targetContainerId: "target",
    updatedAt: time,
  };
}

/** Queries an engine that returns one document sync state. */
function queriesWithSyncState(status: "local-only" | "synced" | null) {
  const client = {
    dispatch: async () =>
      status
        ? {
            kind: "documentSyncState",
            state: {
              category: null,
              lastError: null,
              pendingAttachmentBytes: 0,
              pendingAttachmentCount: 0,
              pendingUpdateCount: 0,
              refusalCode: null,
              status,
              syncFailureAttemptedAt: null,
            },
          }
        : { kind: "ok" },
  } as unknown as EngineClient;
  return createEngineDocumentQueries(client);
}

test("lists every unsettled folder move once, also one refused meanwhile", async () => {
  // The move of "both" is refused between two questions. The engine parks a
  // move as denied after a 403, and as unavailable without its destination.
  const listed: Record<string, Intent[]> = {
    blocked: [folderMove("both", "blocked"), folderMove("refused", "blocked")],
    denied: [folderMove("forbidden", "denied")],
    pending: [folderMove("waiting", "pending"), folderMove("both", "pending")],
    synced: [folderMove("settled", "synced")],
    unavailable: [folderMove("astray", "unavailable")],
  };
  const dispatch = async (
    command: EngineClientCommand,
  ): Promise<EngineClientCommandResult> => {
    if (command.method !== "listLocalIntents") {
      throw new Error(`Unexpected command ${command.method}`);
    }
    expect(command.lane).toBe("container.move");
    return {
      intents: listed[command.status ?? ""] ?? [],
      kind: "localIntents",
    };
  };
  const client = { dispatch } as Partial<EngineClient> as EngineClient;
  const queries = createEngineDocumentQueries(client);

  expect(
    await queries.listRecoveryFolderMoveIds({ currentOrganizationId: null }),
  ).toEqual(["waiting", "both", "refused", "forbidden", "astray"]);
});

test("a document sync state forwards engine status and defaults unexpected responses to synced", async () => {
  const held = queriesWithSyncState("local-only");
  expect((await held.loadDocumentSyncState("doc-import"))?.status).toBe(
    "local-only",
  );
  const sent = queriesWithSyncState("synced");
  expect((await sent.loadDocumentSyncState("doc-import"))?.status).toBe(
    "synced",
  );
  const unknown = queriesWithSyncState(null);
  expect((await unknown.loadDocumentSyncState("doc-import"))?.status).toBe(
    "synced",
  );
});

test("one document is loaded with the security values that the engine sent", async () => {
  const security = {
    accessEpoch: 3,
    lastCommitLsn: "0/7",
    peerPreemptionCount: 2,
  };
  const client = {
    dispatch: async () => ({
      document: {
        documentId: "document-1",
        localId: "local-1",
        security,
        title: "Note",
        updatedAt: "2026-04-01T00:00:00Z",
      },
      kind: "documentSummary",
    }),
  } as unknown as EngineClient;
  expect(await loadEngineDocumentSummary(client, "local-1")).toMatchObject({
    documentId: "document-1",
    security,
  });
});

test("only the write queue asks what each folder waits for", async () => {
  const dispatched: EngineClientCommand[] = [];
  const client = {
    async dispatch(command: EngineClientCommand) {
      dispatched.push(command);
      return { kind: "localSyncNotices", notices: [] };
    },
  } as unknown as EngineClient;
  const queries = createEngineDocumentQueries(client);

  await queries.listPendingWrites({ withLeavers: true });
  await queries.listPendingWrites();
  await queries.hasOrphanedDocuments({ currentOrganizationId: null });
  await queries.loadDocumentSyncState("doc-1");

  const method = "listPendingWrites";
  expect(dispatched).toEqual([
    { method, withLeavers: true },
    { method },
    { method },
    { localId: "doc-1", method: "loadDocumentSyncState" },
  ]);
});

test("logs when working out folder move blockers fails without failing the list", async () => {
  const logged: Array<readonly [string, unknown]> = [];
  let currentError: string | null = "sqlite: no such table";
  const client = {
    async dispatch() {
      return {
        kind: "pendingWrites",
        result: {
          items: [],
          leaversError: currentError,
          orphanedDocumentCount: 0,
          orphanedDocumentIds: [],
          retainedRecoveryFolderCount: 0,
          retainedRecoveryFolderIds: [],
          totalCount: 0,
        },
      };
    },
  } as unknown as EngineClient;
  const queries = createEngineDocumentQueries(client, (message, cause) =>
    logged.push([message, cause]),
  );

  // Persistent identical errors log once; a non-detailed read does not clear
  // the suppression; recovery clears it so a later recurrence logs again.
  expect(await queries.listPendingWrites({ withLeavers: true })).toEqual([]);
  expect(await queries.listPendingWrites({ withLeavers: true })).toEqual([]);
  currentError = null;
  expect(await queries.listPendingWrites()).toEqual([]);
  currentError = "sqlite: no such table";
  expect(await queries.listPendingWrites({ withLeavers: true })).toEqual([]);
  currentError = null;
  expect(await queries.listPendingWrites({ withLeavers: true })).toEqual([]);
  currentError = "sqlite: no such table";
  expect(await queries.listPendingWrites({ withLeavers: true })).toEqual([]);
  expect(logged).toEqual([
    ["Failed to resolve pending folder move blockers", "sqlite: no such table"],
    ["Failed to resolve pending folder move blockers", "sqlite: no such table"],
  ]);
});

test("retrying a queued item names that item to the engine", async () => {
  const dispatched: EngineClientCommand[] = [];
  const client = {
    dispatch(command: EngineClientCommand) {
      dispatched.push(command);
      return Promise.reject(new Error("offline"));
    },
  } as unknown as EngineClient;
  const queries = createEngineDocumentQueries(client);

  // A failed dispatch is not the caller's problem: the next sync covers it.
  await queries.retryPendingWriteItem({
    localId: "folder-1",
    namespace: null,
    objectKind: "container",
  });

  expect(dispatched).toEqual([{ method: "syncNow", retryItemId: "folder-1" }]);
});

test("listEngineDocumentFinalVoidUpdateIds returns updateIds and throws on unexpected response kind", async () => {
  const validClient = {
    dispatch: async () => ({
      kind: "documentFinalVoidUpdateIds",
      updateIds: ["upd-void-1", "upd-void-2"],
    }),
  } as unknown as EngineClient;
  expect(
    await listEngineDocumentFinalVoidUpdateIds(validClient, "doc-1"),
  ).toEqual(["upd-void-1", "upd-void-2"]);

  const wrongKindClient = {
    dispatch: async () => ({
      kind: "ok",
    }),
  } as unknown as EngineClient;
  await expect(
    listEngineDocumentFinalVoidUpdateIds(wrongKindClient, "doc-1"),
  ).rejects.toThrow("Unexpected engine response kind");
});

test("parseEngineHistoryVersion accepts valid frontiers and rejects malformed entries", () => {
  expect(
    parseEngineHistoryVersion([
      { counter: 4, peerId: "101" },
      { counter: 12, peerId: "202" },
    ]),
  ).toEqual([
    { counter: 4, peerId: "101" },
    { counter: 12, peerId: "202" },
  ]);
  expect(parseEngineHistoryVersion([])).toEqual([]);
  expect(parseEngineHistoryVersion("not-an-array")).toBeNull();
  expect(parseEngineHistoryVersion([null])).toBeNull();
  expect(
    parseEngineHistoryVersion([{ counter: "4", peerId: "101" }]),
  ).toBeNull();
  expect(parseEngineHistoryVersion([{ counter: 4, peerId: 101 }])).toBeNull();
});

test("parseEngineDocumentHistoryVerifiedRanges validates authorityKind, optional author fields, and malformed items", () => {
  const baseRange = {
    authorityKind: "direct" as const,
    createdAt: "2026-04-10T00:00:00.000Z",
    endCounter: 5,
    peerId: "11",
    signedAt: "2026-04-10T00:00:00.000Z",
    startCounter: 0,
    updateId: "upd-1",
    writerKeyFingerprint: "fp-1",
    writerUserId: "user-1",
  };
  const relayedRange = {
    ...baseRange,
    authorDeviceId: "device:d1:h1",
    authorKeyFingerprint: "fp-author",
    authorUserId: "user-author",
    authorityKind: "relayed" as const,
    writerDeviceId: "device:d2:h2",
  };
  expect(
    parseEngineDocumentHistoryVerifiedRanges([baseRange, relayedRange]),
  ).toEqual([baseRange, relayedRange]);
  expect(parseEngineDocumentHistoryVerifiedRanges("bad")).toBeNull();
  expect(parseEngineDocumentHistoryVerifiedRanges([null])).toBeNull();
  expect(
    parseEngineDocumentHistoryVerifiedRanges([
      { ...baseRange, authorityKind: "local_uncommitted" },
    ]),
  ).toBeNull();
  expect(
    parseEngineDocumentHistoryVerifiedRanges([
      { ...baseRange, endCounter: "5" },
    ]),
  ).toBeNull();
  // Non-string optional fields are omitted rather than leaking raw values.
  const stripped = parseEngineDocumentHistoryVerifiedRanges([
    { ...baseRange, authorUserId: 123, writerDeviceId: null },
  ]);
  expect(stripped).toEqual([baseRange]);
  expect(stripped?.[0]).not.toHaveProperty("authorUserId");
  expect(stripped?.[0]).not.toHaveProperty("writerDeviceId");
});

test("the recovery list and its summary ask for the same organizations", async () => {
  const asked: EngineClientCommand[] = [];
  const queries = createEngineDocumentQueries({
    dispatch: async (command: EngineClientCommand) => {
      if (command.method === "listRecoveryFolders") asked.push(command);
      return { kind: "recoveryFolders", recoveryFolders: [] };
    },
  } as unknown as EngineClient);
  const input = {
    accessibleOrganizationIds: ["org-1", "org-2"],
    currentOrganizationId: "org-1",
  };

  await queries.listRecoveryFolders(input);
  await queries.getRecoverySummary(input);
  const command = { ...input, method: "listRecoveryFolders" } as const;
  expect(asked).toEqual([command, command]);

  // Without organizations the command does not name them at all.
  await queries.listRecoveryFolders({ currentOrganizationId: null });
  expect(Object.keys(asked[2] ?? {})).toEqual(["method"]);
});
