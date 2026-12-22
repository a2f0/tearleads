import { expect, test } from "bun:test";
import { serverCopyOf } from "./serverCopy";

const SYNCED = {
  documentId: "doc-1",
  hasPendingLocalWrites: false,
  syncing: false,
};

test("a server copy is complete when nothing is on its way", () => {
  expect(serverCopyOf(SYNCED)).toBe("complete");
});

test.each([
  { hasPendingLocalWrites: true },
  { syncing: true },
  { hasPendingLocalWrites: undefined },
  { syncing: undefined },
  { documentId: undefined },
])("a server copy is unsettled with %o", (state) => {
  expect(serverCopyOf({ ...SYNCED, ...state })).toBe("unsettled");
});

test("a document without an id was never sent", () => {
  expect(
    serverCopyOf({ ...SYNCED, documentId: null, hasPendingLocalWrites: true }),
  ).toBe("none");
});
