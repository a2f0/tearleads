import { expect, test } from "bun:test";
import { serverCopyOf } from "./serverCopy";

const SYNCED = {
  documentId: "doc-1",
  hasPendingLocalWrites: false,
  ready: true,
  syncing: false,
};

test("a server copy is complete when nothing is on its way", () => {
  expect(serverCopyOf(SYNCED)).toEqual({
    documentId: "doc-1",
    status: "complete",
  });
});

test.each([
  { hasPendingLocalWrites: true },
  { syncing: true },
  { hasPendingLocalWrites: undefined },
  { syncing: undefined },
  { ready: false },
])("a server copy is unsettled with %o", (state) => {
  expect(serverCopyOf({ ...SYNCED, ...state })).toEqual({
    documentId: "doc-1",
    status: "unsettled",
    syncing: state.syncing === true,
  });
});

test("an opened document without an id was never sent", () => {
  expect(
    serverCopyOf({ ...SYNCED, documentId: null, hasPendingLocalWrites: true }),
  ).toEqual({ status: "none" });
});

test.each([
  { documentId: undefined },
  { documentId: "" },
  { documentId: "", hasPendingLocalWrites: true },
  { documentId: null, ready: false },
  { documentId: null, hasPendingLocalWrites: undefined },
])("a missing id says nothing of a document with %o", (state) => {
  expect(serverCopyOf({ ...SYNCED, ...state })).toEqual({
    documentId: null,
    status: "unsettled",
    syncing: false,
  });
});
