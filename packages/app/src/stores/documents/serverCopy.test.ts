import { expect, test } from "bun:test";
import { completeVersionOf, sameServerCopy, serverCopyOf } from "./serverCopy";

const SYNCED = {
  documentId: "doc-1",
  hasPendingLocalWrites: false,
  ready: true,
  syncing: false,
  versionVector: "version-1",
};
const COMPLETE = serverCopyOf(SYNCED);

test("a server copy is complete when nothing is on its way", () => {
  expect(COMPLETE).toEqual({
    documentId: "doc-1",
    status: "complete",
    version: "version-1",
  });
  expect(completeVersionOf(COMPLETE)).toBe("version-1");
});

test.each([
  { hasPendingLocalWrites: true },
  { syncing: true },
  { hasPendingLocalWrites: undefined },
  { syncing: undefined },
  { ready: false },
  { versionVector: undefined },
])("a server copy is unsettled with %o", (state) => {
  const unsettled = serverCopyOf({ ...SYNCED, ...state });
  expect(unsettled).toEqual({ documentId: "doc-1", status: "unsettled" });
  expect(completeVersionOf(unsettled)).toBeNull();
  expect(sameServerCopy(COMPLETE, unsettled)).toBe(false);
});

test("two server copies differ in their document and their version", () => {
  expect(sameServerCopy(COMPLETE, serverCopyOf(SYNCED))).toBe(true);
  for (const other of [{ documentId: "doc-2" }, { versionVector: "later" }]) {
    expect(
      sameServerCopy(COMPLETE, serverCopyOf({ ...SYNCED, ...other })),
    ).toBe(false);
  }
});

test("the server has no copy of an opened document without an id", () => {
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
  });
});
