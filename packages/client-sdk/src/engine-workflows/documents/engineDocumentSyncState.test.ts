import { expect, test } from "bun:test";
import type { EnginePendingWritesResult } from "@tearleads/core/engine-wasm";
import type { EngineClient } from "../../engine";
import { loadEngineDocumentSyncState } from "./engineDocumentSyncState";

type QueuedUpdate = EnginePendingWritesResult["queuedUpdates"][number];
type LocalIntent = EnginePendingWritesResult["localIntents"][number];

const AT = "2026-04-08T00:00:00.000Z";
const EDIT_ERROR = "The edit was refused.";
const MOVE_ERROR = "The move was refused.";
const TOO_LARGE = {
  syncFailureCode: "request_too_large",
  syncFailureMessage: EDIT_ERROR,
};

const NOTE_EDIT: QueuedUpdate = {
  appKind: "documents",
  containerId: "folder",
  documentId: "server-note",
  documentKind: "note",
  lastTry: null,
  localId: "note",
  newestCreatedAt: AT,
  oldestCreatedAt: AT,
  organizationId: "org",
  syncFailureAttemptedAt: null,
  syncFailureCode: null,
  syncFailureMessage: null,
  title: "Note",
  updateCount: 1,
};
const NOTE_FILE: EnginePendingWritesResult["pendingAttachments"][number] = {
  byteLength: 3,
  containerId: "folder",
  createdAt: AT,
  documentId: "server-note",
  lastTry: null,
  localId: "note",
  mimeType: null,
  name: "file.txt",
  organizationId: "org",
  requeued: false,
  slotId: "slot",
  syncFailureCode: null,
  title: "Note",
};
const REFUSED_NOTE_MOVE: LocalIntent = {
  createdAt: AT,
  failureCode: "move_access_denied",
  holdKind: null,
  holdSince: null,
  id: "note-move",
  intentType: "document.placement.move",
  lane: "document.placement",
  lastAttemptedAt: null,
  lastError: MOVE_ERROR,
  lastTry: null,
  leaver: null,
  localId: "note",
  organizationId: "org",
  sourceContainerId: "drafts",
  subjectId: "server-note",
  syncStatus: "denied",
  targetContainerId: "folder",
  updatedAt: AT,
};
const HELD_NOTE = {
  appKind: "documents",
  containerIds: ["folder"],
  containerNames: ["Plans"],
  heldPath: "folder/",
  localId: "note",
};

function engineWith(waiting: Partial<EnginePendingWritesResult>): EngineClient {
  const answers: Record<string, unknown> = {
    listPendingWrites: {
      kind: "pendingWrites",
      result: {
        heldPlaces: [],
        localIntents: [],
        orphanedDocumentCount: 0,
        orphanedDocumentIds: [],
        pendingAttachments: [],
        queuedUpdates: [],
        retainedRecoveryFolderCount: 0,
        retainedRecoveryFolderIds: [],
        totalCount: 1,
        ...waiting,
      },
    },
  };
  return {
    dispatch: async ({ method }: { method: string }) => answers[method],
  } as unknown as EngineClient;
}

async function onPage(waiting: Partial<EnginePendingWritesResult>) {
  const state = await loadEngineDocumentSyncState(
    engineWith(waiting),
    "note",
    async () => ({ containerId: "folder", documentId: "server-note" }),
  );
  return [state.refusalCode, state.lastError];
}

const noteCases: ReadonlyArray<
  readonly [
    situation: string,
    waiting: Partial<EnginePendingWritesResult>,
    refusalCode: string,
    lastError: string | null,
  ]
> = [
  [
    "its edit was refused",
    { queuedUpdates: [{ ...NOTE_EDIT, ...TOO_LARGE }] },
    "request_too_large",
    EDIT_ERROR,
  ],
  [
    "its edit and its move were refused",
    {
      localIntents: [REFUSED_NOTE_MOVE],
      queuedUpdates: [{ ...NOTE_EDIT, ...TOO_LARGE }],
    },
    "request_too_large",
    EDIT_ERROR,
  ],
  [
    "only its move was refused",
    { localIntents: [REFUSED_NOTE_MOVE], queuedUpdates: [NOTE_EDIT] },
    "move_access_denied",
    MOVE_ERROR,
  ],
  [
    "its move was refused, and its edit has an error without a reason",
    {
      localIntents: [REFUSED_NOTE_MOVE],
      queuedUpdates: [{ ...NOTE_EDIT, syncFailureMessage: EDIT_ERROR }],
    },
    "move_access_denied",
    MOVE_ERROR,
  ],
  [
    "its move was refused, and its edit waits for two-factor authentication",
    {
      localIntents: [REFUSED_NOTE_MOVE],
      queuedUpdates: [{ ...NOTE_EDIT, syncFailureCode: "two_factor_required" }],
    },
    "two_factor_required",
    null,
  ],
  [
    "its move and its edit both wait for two-factor authentication",
    {
      localIntents: [
        { ...REFUSED_NOTE_MOVE, failureCode: "two_factor_required" },
      ],
      queuedUpdates: [{ ...NOTE_EDIT, syncFailureCode: "two_factor_required" }],
    },
    "two_factor_required",
    MOVE_ERROR,
  ],
  [
    "its move was refused, and its file may not be written",
    {
      localIntents: [REFUSED_NOTE_MOVE],
      pendingAttachments: [
        { ...NOTE_FILE, syncFailureCode: "write_access_denied" },
      ],
    },
    "write_access_denied",
    null,
  ],
  [
    "its move was refused, and its folder is at another place",
    {
      heldPlaces: [HELD_NOTE],
      localIntents: [REFUSED_NOTE_MOVE],
      queuedUpdates: [
        { ...NOTE_EDIT, syncFailureCode: "folder_place_changed" },
      ],
    },
    "folder_place_changed",
    null,
  ],
];

for (const [situation, waiting, refusalCode, lastError] of noteCases) {
  test(`a note shows the error of the reason that it names: ${situation}`, async () => {
    expect(await onPage(waiting)).toEqual([refusalCode, lastError]);
  });
}

test("a held place that leads on the page does not take the error of the edit", async () => {
  const waiting = {
    heldPlaces: [HELD_NOTE],
    queuedUpdates: [{ ...NOTE_EDIT, ...TOO_LARGE }],
  };
  expect(await onPage(waiting)).toEqual(["folder_place_changed", null]);
});

test("an error without a reason is still shown", async () => {
  const waiting = {
    queuedUpdates: [{ ...NOTE_EDIT, syncFailureMessage: EDIT_ERROR }],
  };
  expect(await onPage(waiting)).toEqual([null, EDIT_ERROR]);
});
