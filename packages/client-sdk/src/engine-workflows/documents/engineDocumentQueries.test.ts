import { expect, test } from "bun:test";
import type { ContainerDocumentQueries } from "../../client";
import type {
  EngineClient,
  EngineClientCommand,
  EngineClientCommandResult,
} from "../../engine";
import { listEngineDocumentFinalVoidUpdateIds } from "./engineDocumentHistory";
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

/** Queries an engine with an empty queue that holds one document, or none. */
function queriesOver(document: { readonly documentId: string | null } | null) {
  const client = {
    dispatch: async ({ method }: { readonly method: string }) =>
      method === "listPendingWrites"
        ? {
            kind: "pendingWrites",
            result: {
              heldPlaces: [],
              localIntents: [],
              orphanedDocumentIds: [],
              pendingAttachments: [],
              queuedUpdates: [],
            },
          }
        : {
            document: document && {
              ...document,
              localId: "doc-import",
              title: "report",
              updatedAt: "2026-04-01T00:00:00Z",
            },
            kind: "documentSummary",
          },
  } as unknown as EngineClient;
  return createEngineDocumentQueries(client, {} as ContainerDocumentQueries);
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
  const queries = createEngineDocumentQueries(
    client,
    {} as ContainerDocumentQueries,
  );

  expect(
    await queries.listRecoveryFolderMoveIds({ currentOrganizationId: null }),
  ).toEqual(["waiting", "both", "refused", "forbidden", "astray"]);
});

test("a document that nothing has queued is synced only if the server has it", async () => {
  const held = queriesOver({ documentId: null });
  expect((await held.loadDocumentSyncState("doc-import"))?.status).toBe(
    "local-only",
  );
  const sent = queriesOver({ documentId: "document-1" });
  expect((await sent.loadDocumentSyncState("doc-import"))?.status).toBe(
    "synced",
  );
  const unknown = queriesOver(null);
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
  const queries = createEngineDocumentQueries(
    client,
    {} as ContainerDocumentQueries,
  );

  await queries.listPendingWrites({ withLeavers: true });
  await queries.listPendingWrites();
  await queries.hasOrphanedDocuments({ currentOrganizationId: null });
  await queries.loadDocumentSyncState("doc-1");

  const method = "listPendingWrites";
  expect(dispatched).toEqual([
    { method, withLeavers: true },
    { method },
    { method },
    { method },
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
          heldPlaces: [],
          leaversError: currentError,
          localIntents: [],
          orphanedDocumentCount: 0,
          orphanedDocumentIds: [],
          pendingAttachments: [],
          queuedUpdates: [],
          retainedRecoveryFolderCount: 0,
          retainedRecoveryFolderIds: [],
          totalCount: 0,
        },
      };
    },
  } as unknown as EngineClient;
  const queries = createEngineDocumentQueries(
    client,
    {} as ContainerDocumentQueries,
    (message, cause) => logged.push([message, cause]),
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
  const queries = createEngineDocumentQueries(
    client,
    {} as ContainerDocumentQueries,
  );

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
