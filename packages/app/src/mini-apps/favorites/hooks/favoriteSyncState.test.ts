import { expect, test } from "bun:test";
import {
  type PendingWriteQueueItem,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import {
  operation,
  item as queued,
} from "../../../../test/helpers/explorer/syncPanelFixtures";
import type { FavoriteDocumentRow } from "../model/favoritesItemModel";
import { withQueuedSyncStates } from "./favoriteSyncState";

const NOTE: FavoriteDocumentRow = {
  avatar: null,
  containerId: "folder",
  createdAt: null,
  documentId: "document-remote-id",
  documentKind: "note",
  icon: null,
  itemKind: "document",
  localId: "document-local-id",
  name: "Note",
  syncState: syncedContainerDocumentObjectSyncState,
  updatedAt: null,
};

function stateOf(
  queue: ReadonlyArray<PendingWriteQueueItem>,
  note: FavoriteDocumentRow = NOTE,
) {
  return withQueuedSyncStates(new Map([[note.localId, note]]), queue).get(
    note.localId,
  )?.syncState;
}

test("a note with unsent work says what waits", () => {
  expect(
    stateOf([
      queued({
        operations: [
          operation({ count: 3 }),
          operation({ byteLength: 40, kind: "attachment" }),
          operation({ byteLength: 2, kind: "attachment" }),
        ],
      }),
    ]),
  ).toMatchObject({
    pendingAttachmentBytes: 42,
    pendingAttachmentCount: 2,
    pendingUpdateCount: 3,
    refusalCode: null,
    status: "pending",
  });
});

test("a refusal shows whichever id the queue has for the note", () => {
  const refusal = {
    operations: [operation({ kind: "move", lastError: "refused" })],
    primaryRefusalCode: "write_access_denied",
    status: "blocked",
  } as const;
  const blocked = {
    lastError: "refused",
    refusalCode: "write_access_denied",
    status: "blocked",
  };
  expect(stateOf([queued(refusal)])).toMatchObject(blocked);
  expect(
    stateOf([queued({ ...refusal, localId: "document-remote-id" })]),
  ).toMatchObject(blocked);
  // The note's own edits and its refused move can be two entries.
  expect(
    stateOf([
      queued({}),
      queued({ ...refusal, localId: "document-remote-id" }),
    ]),
  ).toMatchObject({ ...blocked, pendingUpdateCount: 1 });
});

test("work of anything else leaves a note as it was", () => {
  const local = { ...NOTE, documentId: null };
  for (const note of [NOTE, local]) {
    expect(
      stateOf(
        [
          queued({ localId: "other", remoteId: null }),
          queued({ localId: "other", remoteId: "remote-other" }),
          queued({ objectKind: "container" }),
        ],
        note,
      ),
    ).toBe(NOTE.syncState);
  }
});

test("a new note stays local while its first upload waits", () => {
  expect(
    stateOf([queued({ remoteId: null })], { ...NOTE, documentId: null }),
  ).toMatchObject({ pendingUpdateCount: 1, status: "local-only" });
});
