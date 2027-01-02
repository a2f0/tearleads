import { afterEach, expect, test } from "bun:test";
import {
  encodeVersionVector,
  exportFullHistoryIdentity,
  exportFullHistorySnapshot,
  exportUpdatesSince,
  importSnapshot,
  importUpdates,
} from "./document";
import { freeTestDocuments, testDocument } from "./documents.testFixtures";
import { updateMatchesDocumentHistory } from "./updateIdentity";

afterEach(freeTestDocuments);

/** A text, and two copies of it that are edited under the same peer id. */
async function copiesOfOneWriter(text: string) {
  const original = await testDocument("deletion-base");
  const genuine = await testDocument("deletion-writer");
  const conflicting = await testDocument("deletion-writer");
  original.getText("text").update(text);
  const snapshot = exportFullHistorySnapshot(original);
  importSnapshot(genuine, snapshot);
  importSnapshot(conflicting, snapshot);
  return { conflicting, genuine, original };
}

for (const kind of ["text", "list", "movable-list"] as const) {
  for (const backward of [true, false]) {
    test(`${kind} deletion identity survives ${backward ? "backward" : "forward"} coalescing`, async () => {
      const original = await testDocument("deletion-original-device");
      const writer = await testDocument("deletion-restored-device");
      const reloaded = await testDocument("deletion-reloaded-device");
      if (kind === "text") original.getText("text").update("abcd");
      else {
        const list =
          kind === "list"
            ? original.getList("list")
            : original.getMovableList("list");
        for (const value of ["a", "b", "c", "d"]) list.push(value);
      }
      importSnapshot(writer, exportFullHistorySnapshot(original));
      const sequence =
        kind === "text"
          ? writer.getText("text")
          : kind === "list"
            ? writer.getList("list")
            : writer.getMovableList("list");
      const base = encodeVersionVector(writer);
      sequence.delete(backward ? 3 : 0, 1);
      const first = exportUpdatesSince(writer, base);
      const prefixVersion = encodeVersionVector(writer);
      const prefixIdentity = exportFullHistoryIdentity(writer);
      sequence.delete(backward ? 2 : 0, 1);
      const second = exportUpdatesSince(writer, prefixVersion);

      expect(exportFullHistoryIdentity(writer, prefixVersion)).toBe(
        prefixIdentity,
      );
      importUpdates(original, [first, second]);
      importSnapshot(reloaded, exportFullHistorySnapshot(original));
      for (const document of [original, reloaded]) {
        expect(updateMatchesDocumentHistory(document, first)).toBe(true);
        expect(updateMatchesDocumentHistory(document, second)).toBe(true);
      }
    });
  }
}

test("deletions of different characters remain different at the same frontier", async () => {
  const { conflicting, genuine } = await copiesOfOneWriter("aaaa");
  const base = encodeVersionVector(genuine);
  genuine.getText("text").delete(3, 1);
  conflicting.getText("text").delete(0, 1);
  const genuineUpdate = exportUpdatesSince(genuine, base);
  const conflictingUpdate = exportUpdatesSince(conflicting, base);

  expect(genuine.toJSON()).toEqual(conflicting.toJSON());
  expect(encodeVersionVector(genuine)).toBe(encodeVersionVector(conflicting));
  expect(updateMatchesDocumentHistory(genuine, genuineUpdate)).toBe(true);
  expect(updateMatchesDocumentHistory(genuine, conflictingUpdate)).toBe(false);
});

test("deletion-shaped application values retain their exact identity", async () => {
  const negative = await testDocument("deletion-shaped-value");
  const positive = await testDocument("deletion-shaped-value");
  negative.getMap("fields").set("value", { type: "delete", len: -1 });
  positive.getMap("fields").set("value", { type: "delete", len: 1 });
  negative.commit();
  positive.commit();
  expect(encodeVersionVector(negative)).toBe(encodeVersionVector(positive));
  expect(exportFullHistoryIdentity(negative)).not.toBe(
    exportFullHistoryIdentity(positive),
  );
  expect(
    updateMatchesDocumentHistory(negative, exportUpdatesSince(positive)),
  ).toBe(false);
});

test("coalesced backspaces still reject a conflicting same-peer deletion", async () => {
  const { conflicting, genuine, original } = await copiesOfOneWriter("abcdef");
  const genuineUpdates: Uint8Array[] = [];
  const conflictingUpdates: Uint8Array[] = [];
  for (const position of [5, 4, 3]) {
    const base = encodeVersionVector(genuine);
    genuine.getText("text").delete(position, 1);
    conflicting.getText("text").delete(position - 1, 1);
    genuineUpdates.push(exportUpdatesSince(genuine, base));
    conflictingUpdates.push(exportUpdatesSince(conflicting, base));
  }
  importUpdates(original, genuineUpdates);
  expect(encodeVersionVector(genuine)).toBe(encodeVersionVector(conflicting));
  for (const update of genuineUpdates) {
    expect(updateMatchesDocumentHistory(original, update)).toBe(true);
  }
  for (const update of conflictingUpdates) {
    expect(updateMatchesDocumentHistory(original, update)).toBe(false);
  }
});

test("direction remains part of multi-element deletion identity", async () => {
  const { conflicting: forward, genuine: backward } =
    await copiesOfOneWriter("aaaaaa");
  const base = encodeVersionVector(backward);
  backward.getText("text").delete(3, 1);
  backward.getText("text").delete(2, 1);
  forward.getText("text").delete(2, 2);

  expect(backward.toJSON()).toEqual(forward.toJSON());
  expect(encodeVersionVector(backward)).toBe(encodeVersionVector(forward));
  expect(exportFullHistoryIdentity(backward)).not.toBe(
    exportFullHistoryIdentity(forward),
  );
  expect(
    updateMatchesDocumentHistory(backward, exportUpdatesSince(forward, base)),
  ).toBe(false);
});
