import { expect, test } from "bun:test";
import {
  type ContainerDocumentObjectSyncState,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import {
  type DocumentAttentionInput,
  resolveDocumentAttentionBanner,
} from "./syncAttentionPresentation";

type Conditions = Partial<Omit<DocumentAttentionInput, "syncState">>;

const NOTHING_POSSIBLE = {
  canMove: false,
  canSaveCopy: false,
  hasDiscardableLocalEdits: false,
  hasPendingMove: false,
  inTrash: false,
  isDetachedOrganization: false,
  isOrphaned: false,
} satisfies Conditions;

const EVERYTHING_POSSIBLE = {
  ...NOTHING_POSSIBLE,
  canMove: true,
  canSaveCopy: true,
  hasDiscardableLocalEdits: true,
  hasPendingMove: true,
} satisfies Conditions;

function offered(
  conditions: Conditions,
  syncState: Partial<ContainerDocumentObjectSyncState> = {},
) {
  return resolveDocumentAttentionBanner({
    ...NOTHING_POSSIBLE,
    ...conditions,
    syncState: { ...syncedContainerDocumentObjectSyncState, ...syncState },
  })?.actions;
}

const heldPlace = {
  containerIds: ["folder-1"],
  containerNames: ["Travel"],
  heldPath: "signed-path",
};

test("a document that lost its write access offers only what is possible", () => {
  const denied = { refusalCode: "write_access_denied" } as const;

  expect(offered({}, denied)).toEqual(["retry-sync", "inspect-outgoing"]);
  expect(offered(EVERYTHING_POSSIBLE, denied)).toEqual([
    "save-copy",
    "retry-sync",
    "cancel-move",
    "discard-local-edits",
    "inspect-outgoing",
  ]);
});

test("a document in Trash can be restored only where it can be moved", () => {
  expect(offered({ inTrash: true })).toEqual([]);
  expect(offered({ canMove: true, inTrash: true })).toEqual(["restore"]);
});

test("a changed folder asks for a decision about the held place", () => {
  const changed = { refusalCode: "folder_place_changed" } as const;

  expect(offered({}, changed)).toEqual(["inspect-outgoing"]);
  expect(offered({ canMove: true }, { ...changed, heldPlace })).toEqual([
    "confirm-held-place",
    "move-to-folder",
    "inspect-outgoing",
  ]);
  // A move is already queued, so it can be cancelled but not started again.
  expect(offered(EVERYTHING_POSSIBLE, { ...changed, heldPlace })).toEqual([
    "confirm-held-place",
    "cancel-move",
    "save-copy",
    "discard-local-edits",
    "inspect-outgoing",
  ]);
});

test("the whole copy can be discarded only if this device has the only one", () => {
  const changed = { refusalCode: "folder_place_changed" } as const;

  expect(offered({ isLocalOnly: true }, changed)).toEqual([
    "discard-local-copy",
    "inspect-outgoing",
  ]);
  expect(offered({ isLocalOnly: false }, changed)).toEqual([
    "inspect-outgoing",
  ]);
});
