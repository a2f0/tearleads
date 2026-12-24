import { expect, test } from "bun:test";
import type { EnginePendingWritesResult } from "@tearleads/core/engine-wasm";
import type { EngineClient } from "../../engine";
import { listEngineContainerItemWindow } from "./engineContainerItemWindow";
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
    heldPlaces: [],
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
  lastTry: null,
  localId: "note",
  newestCreatedAt: CREATED_AT,
  oldestCreatedAt: CREATED_AT,
  organizationId: "org",
  syncFailureAttemptedAt: null,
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
  lastTry: null,
  localId: "note",
  mimeType: null,
  name: "file.txt",
  organizationId: "org",
  requeued: false,
  slotId: "slot",
  syncFailureCode: REASON,
  title: "Note",
};

const movedFolder: EnginePendingWritesResult["localIntents"][number] = {
  createdAt: CREATED_AT,
  failureCode: REASON,
  holdKind: null,
  holdSince: null,
  id: "entry",
  intentType: "container.move",
  lane: "container.move",
  lastAttemptedAt: null,
  lastError: null,
  lastTry: null,
  leaver: null,
  localId: null,
  organizationId: "org",
  sourceContainerId: "drafts",
  subjectId: "moved-folder",
  syncStatus: "pending",
  targetContainerId: "folder",
  updatedAt: CREATED_AT,
};

test("an entry names its organization and when each write was tried", () => {
  const attempted = (at: string | null) => ({ lastAttemptedAt: at });
  const entries = mapEnginePendingWrites({
    ...pendingWrites({
      pendingAttachments: [{ ...file, organizationId: "later" }],
      queuedUpdates: [
        { ...text, documentId: null, syncFailureAttemptedAt: "failed-at" },
      ],
    }),
    localIntents: [
      { ...movedFolder, lastAttemptedAt: "tried-at", organizationId: "other" },
    ],
  });
  expect(entries).toMatchObject([
    {
      operations: [
        { kind: "create", ...attempted("failed-at") },
        { kind: "update", ...attempted("failed-at") },
        { kind: "attachment", ...attempted(null) },
      ],
      organizationId: "org",
    },
    {
      operations: [{ kind: "move", ...attempted("tried-at") }],
      organizationId: "other",
    },
  ]);
});

test("a write that is simply tried again is no failure", () => {
  const lastTry = { error: "HTTP 500", failedAt: "failed-at" };
  const entries = mapEnginePendingWrites({
    ...pendingWrites({
      pendingAttachments: [{ ...file, lastTry, syncFailureCode: null }],
      queuedUpdates: [{ ...text, lastTry, syncFailureCode: null }],
    }),
    localIntents: [{ ...movedFolder, failureCode: null, lastTry }],
  });
  const operation = {
    lastAttemptedAt: "failed-at",
    lastError: null,
    lastTryError: "HTTP 500",
    status: "pending",
  };
  expect(entries).toMatchObject([
    { operations: [operation, operation], status: "pending" },
    { operations: [{ ...operation, kind: "move" }], status: "pending" },
  ]);
});

test("a file that waits says when it was added, and no time of a change", () => {
  const [entry] = mapEnginePendingWrites(
    pendingWrites({ pendingAttachments: [file], queuedUpdates: [] }),
  );
  const times = { createdAt: CREATED_AT, updatedAt: null };
  expect(entry).toMatchObject({ ...times, operations: [times] });
});

test("a later write gives the time of a change that a file does not have", () => {
  const entryOf = (queuedUpdates: EnginePendingWritesResult["queuedUpdates"]) =>
    mapEnginePendingWrites({
      ...pendingWrites({ pendingAttachments: [file], queuedUpdates }),
      localIntents: [{ ...movedNote, updatedAt: "moved-at" }],
    })[0];
  expect(entryOf([])?.updatedAt).toBe("moved-at");
  expect(entryOf([text])?.updatedAt).toBe(CREATED_AT);
});

test("a later write names the organization that an earlier one did not", () => {
  const [entry] = mapEnginePendingWrites(
    pendingWrites({
      pendingAttachments: [file],
      queuedUpdates: [{ ...text, organizationId: null }],
    }),
  );
  expect(entry?.organizationId).toBe("org");
});

test("a folder moved into a refused folder keeps waiting and says why", () => {
  const result = pendingWrites({ pendingAttachments: [], queuedUpdates: [] });
  const entries = mapEnginePendingWrites({
    ...result,
    localIntents: [movedFolder],
  });
  expect(entries).toMatchObject([
    {
      category: "waiting",
      objectKind: "container",
      operations: [{ kind: "move", refusalCode: REASON, status: "pending" }],
      primaryRefusalCode: REASON,
      status: "pending",
    },
  ]);
});

test("a move that is tried again shows why it was refused", () => {
  const failureCode = "ancestor_repair_inaccessible";
  const result = pendingWrites({ pendingAttachments: [], queuedUpdates: [] });
  for (const [moved, objectKind] of [
    [movedFolder, "container"],
    [movedNote, "document"],
  ] as const) {
    const localIntents = [
      { ...moved, failureCode, syncStatus: "pending" as const },
    ];
    expect(mapEnginePendingWrites({ ...result, localIntents })).toMatchObject([
      {
        objectKind,
        operations: [
          { kind: "move", refusalCode: failureCode, status: "blocked" },
        ],
        primaryRefusalCode: failureCode,
        status: "blocked",
      },
    ]);
  }
});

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

const movedNote: EnginePendingWritesResult["localIntents"][number] = {
  ...movedFolder,
  failureCode: "write_access_denied",
  holdKind: "placement_reconciled",
  intentType: "document.move",
  lane: "document.placement",
  localId: "note",
  subjectId: "server-note",
  syncStatus: "denied",
};

async function stateOfNote(
  waiting: Parameters<typeof pendingWrites>[0],
  intent: typeof movedNote,
) {
  const result = { ...pendingWrites(waiting), localIntents: [intent] };
  const client = {
    dispatch: async ({ method }: { method: string }) =>
      method === "loadDocumentSummary"
        ? {
            document: { containerId: "shown", documentId: "server-note" },
            kind: "documentSummary",
          }
        : { kind: "pendingWrites", result },
  } as unknown as EngineClient;
  const fallback = {} as Parameters<typeof createEngineDocumentQueries>[1];
  return createEngineDocumentQueries(client, fallback).loadDocumentSyncState(
    "note",
  );
}

test("a note says that its own move was refused, also before anything is written", async () => {
  const nothing = { pendingAttachments: [], queuedUpdates: [] };
  const refused = {
    refusedMove: { returnContainerId: "shown" },
    status: "blocked",
  };
  // Not "write_access_denied", which would make the note read-only.
  expect(await stateOfNote(nothing, movedNote)).toMatchObject({
    ...refused,
    pendingUpdateCount: 0,
    refusalCode: "move_access_denied",
  });
  const queued = {
    pendingAttachments: [file],
    queuedUpdates: [{ ...text, syncFailureCode: null }],
  };
  expect(await stateOfNote(queued, movedNote)).toMatchObject({
    ...refused,
    pendingAttachmentCount: 1,
    pendingUpdateCount: 1,
    refusalCode: "move_access_denied",
  });
  for (const failureCode of ["server_rejected", "two_factor_required"]) {
    expect(
      await stateOfNote(nothing, { ...movedNote, failureCode }),
    ).toMatchObject({ ...refused, refusalCode: failureCode });
  }
  // A move that needs a key from somebody else is tried again, so it stays pending.
  const stuck = "ancestor_repair_inaccessible";
  const tried = {
    ...movedNote,
    failureCode: stuck,
    syncStatus: "pending" as const,
  };
  expect(await stateOfNote(nothing, tried)).toMatchObject({
    ...refused,
    refusalCode: stuck,
  });
  // The note's own refusal comes first, and its move is still named.
  const readOnly = { ...text, syncFailureCode: "write_access_denied" };
  expect(
    await stateOfNote(
      { pendingAttachments: [], queuedUpdates: [readOnly] },
      movedNote,
    ),
  ).toMatchObject({ ...refused, refusalCode: "write_access_denied" });
});

test("a move that only waits, and a refused second folder, are not refused moves", async () => {
  const nothing = { pendingAttachments: [], queuedUpdates: [] };
  const ignored: ReadonlyArray<typeof movedNote> = [
    { ...movedNote, failureCode: null, holdKind: null, syncStatus: "pending" },
    { ...movedNote, failureCode: "parent_not_synced", syncStatus: "blocked" },
    { ...movedNote, intentType: "document.link" },
    { ...movedNote, localId: "other-note" },
  ];
  for (const intent of ignored) {
    const state = await stateOfNote(nothing, intent);
    expect(state).toMatchObject({ refusalCode: null, status: "synced" });
    expect(state?.refusedMove).toBeUndefined();
  }
});

test("a cancelled move names the folder only if it is certain", async () => {
  const nothing = { pendingAttachments: [], queuedUpdates: [] };
  // Not shown in its folder again yet. It may have been moved twice.
  const open = { ...movedNote, holdKind: null };
  expect((await stateOfNote(nothing, open))?.refusedMove).toEqual({
    returnContainerId: null,
  });

  const returns = (
    waiting: Parameters<typeof pendingWrites>[0],
    intent: typeof movedNote,
  ) => {
    const result = { ...pendingWrites(waiting), localIntents: [intent] };
    const operations = mapEnginePendingWrites(result)[0]?.operations ?? [];
    return operations.find(({ kind }) => kind === "move")?.returnContainerId;
  };
  const queued = { pendingAttachments: [], queuedUpdates: [text] };
  expect(returns(queued, movedNote)).toBe("folder");
  expect(returns(queued, open)).toBeNull();
  // Without waiting text, the entry knows only the refused folder.
  expect(returns(nothing, movedNote)).toBeNull();
  expect(returns(nothing, movedFolder)).toBe("drafts");
});

test("an item's own refusal is shown before the one that it waits for", async () => {
  const own = "move_access_denied";
  const waiting = pendingWrites({
    pendingAttachments: [file],
    queuedUpdates: [
      text,
      { ...text, appKind: "container-metadata", localId: "moved-folder" },
    ],
  });
  const result: EnginePendingWritesResult = {
    ...waiting,
    localIntents: [
      { ...movedFolder, failureCode: own },
      {
        ...movedFolder,
        failureCode: own,
        intentType: "document.placement",
        lane: "document.placement",
        localId: "note",
        subjectId: "server-note",
      },
    ],
  };
  const entries = mapEnginePendingWrites(result);
  expect(entries.map((entry) => entry.primaryRefusalCode)).toEqual([own, own]);

  const folder = {
    displayName: "Moved",
    id: "moved-folder",
    metadataDocumentId: "meta",
    organizationId: "",
    parentId: "folder",
    serverCreatedAt: CREATED_AT,
    syncState: "pending",
    systemSlot: null,
  };
  const note = { documentId: "server-note", localId: "note", title: "Note" };
  const answers: Record<string, unknown> = {
    listAllDocuments: { kind: "allDocuments", result: { documents: [note] } },
    listContainers: { containers: [folder], kind: "containers" },
    listPendingWrites: { kind: "pendingWrites", result },
  };
  const client = {
    dispatch: async ({ method }: { method: string }) => answers[method],
  } as unknown as EngineClient;
  const { rows } = await listEngineContainerItemWindow(client, {
    containerId: "folder",
    limit: 10,
    offset: 0,
    sort: { direction: "asc", key: "name" },
  });
  expect(rows.map((row) => row.syncState.refusalCode)).toEqual([own, own]);
});

test("held places surface folder_place_changed, attach verified path, and confirm via confirmHeldPlace", async () => {
  const heldPlace = {
    appKind: "documents",
    containerIds: ["shared", "plans"],
    containerNames: ["", "Plans"],
    heldPath: "plans/shared//",
    localId: "note",
  };
  const result: EnginePendingWritesResult = {
    ...pendingWrites({
      pendingAttachments: [],
      queuedUpdates: [{ ...text, syncFailureCode: "folder_place_changed" }],
    }),
    heldPlaces: [heldPlace],
  };

  const entries = mapEnginePendingWrites(result);
  expect(entries).toMatchObject([
    {
      category: "sync-problem",
      heldPlace: {
        containerIds: ["shared", "plans"],
        containerNames: ["", "Plans"],
        heldPath: "plans/shared//",
      },
      localId: "note",
      operations: [
        {
          kind: "update",
          refusalCode: "folder_place_changed",
          status: "blocked",
        },
      ],
      primaryRefusalCode: "folder_place_changed",
      status: "blocked",
    },
  ]);

  const dispatched: Array<{ readonly method: string; [key: string]: unknown }> =
    [];
  const client = {
    dispatch: async (cmd: {
      readonly method: string;
      [key: string]: unknown;
    }) => {
      dispatched.push(cmd);
      if (cmd.method === "listPendingWrites") {
        return { kind: "pendingWrites", result };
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
  const syncState = await queries.loadDocumentSyncState("note");
  expect(syncState).toMatchObject({
    category: "sync-problem",
    heldPlace: {
      containerIds: ["shared", "plans"],
      containerNames: ["", "Plans"],
      heldPath: "plans/shared//",
    },
    refusalCode: "folder_place_changed",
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
