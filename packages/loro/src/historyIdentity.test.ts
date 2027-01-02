import { afterEach, expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  encodeVersionVector,
  exportFullHistoryIdentity,
  exportFullHistorySnapshot,
  exportUpdatesSince,
  importSnapshot,
  importUpdates,
  versionVectorsEqual,
} from "./document";
import {
  commitText,
  freeTestDocuments,
  testDocument,
} from "./documents.testFixtures";
import { updateMatchesDocumentHistory } from "./updateIdentity";

afterEach(freeTestDocuments);

/** Two histories of the same length that were written under one peer id. */
async function genuineAndForged(...texts: string[]) {
  const write = (kind: string) =>
    testDocument("claimed-peer", ...texts.map((text) => `${kind} ${text}`));
  return { forged: await write("forged!"), genuine: await write("genuine") };
}

test("full-history identity is stable after snapshot import", async () => {
  const source = await testDocument(
    "history-identity-source",
    "first",
    "first second",
  );
  const restored = await testDocument("history-identity-restored");
  importSnapshot(restored, exportFullHistorySnapshot(source));

  expect(exportFullHistoryIdentity(restored)).toBe(
    exportFullHistoryIdentity(source),
  );
});

test("snapshot identity matches replay of separately exported commits", async () => {
  const source = await testDocument("segmented-history-source");
  const restored = await testDocument("segmented-history-restored");
  const replayed = await testDocument("segmented-history-replayed");
  commitText(source, "survives key");
  const first = exportUpdatesSince(source);
  const firstVersion = encodeVersionVector(source);
  commitText(source, "survives key rotation");
  const second = exportUpdatesSince(source, firstVersion);

  importSnapshot(restored, exportFullHistorySnapshot(source));
  importUpdates(replayed, [first, second]);
  const version = encodeVersionVector(restored);
  expect(versionVectorsEqual(encodeVersionVector(replayed), version)).toBe(
    true,
  );
  expect(restored.getText("text").toString()).toBe("survives key rotation");
  expect(replayed.getText("text").toString()).toBe("survives key rotation");
  // Equal text and frontier are not sufficient for rotation provenance.
  expect(exportFullHistoryIdentity(replayed, version)).toBe(
    exportFullHistoryIdentity(restored),
  );
});

// A reader that held the seed before a checkpoint arrived and a rotation
// rebuild that imported the checkpoint first hold the same operations, split
// at different places. Rotation proved its rebuild against the reader's
// document and failed on every attempt.
test("full-history identity ignores how imports split the same operations", async () => {
  const author = await testDocument("segmentation-author");
  const live = await testDocument("segmentation-live");
  const rebuilt = await testDocument("segmentation-rebuilt");
  commitText(author, "seed\n");
  const seed = exportUpdatesSince(author);
  const seedVersion = encodeVersionVector(author);
  commitText(author, "seed\nalice\n");
  const checkpoint = exportFullHistorySnapshot(author);
  const checkpointVersion = encodeVersionVector(author);
  commitText(author, "seed\nalice\nchild\n");
  const child = exportUpdatesSince(author, checkpointVersion);
  expect(seedVersion).not.toBe(checkpointVersion);

  importUpdates(live, [seed]);
  importSnapshot(live, checkpoint);
  importUpdates(live, [child]);
  importSnapshot(rebuilt, checkpoint);
  importUpdates(rebuilt, [seed, child]);
  const split = (document: typeof live) =>
    document
      .exportJsonUpdates(undefined, undefined, false)
      .changes.flatMap((change) => change.ops.map((op) => op.content));
  expect(split(live)).not.toEqual(split(rebuilt));
  expect(exportFullHistoryIdentity(rebuilt)).toBe(
    exportFullHistoryIdentity(live),
  );
  expect(exportFullHistoryIdentity(live)).toBe(
    exportFullHistoryIdentity(author),
  );
});

test("full-history identity detects forged operations at the same frontier", async () => {
  const { forged, genuine } = await genuineAndForged("first", "second");

  expect(encodeVersionVector(forged)).toBe(encodeVersionVector(genuine));
  expect(exportFullHistoryIdentity(forged)).not.toBe(
    exportFullHistoryIdentity(genuine),
  );
});

test("full-history identity distinguishes binary data from the same base64 string", async () => {
  const binary = await testDocument("history-identity-binary-string");
  const bytes = new TextEncoder().encode("same visible representation");
  binary.getMap("fields").set("value", bytes);
  binary.commit();
  const text = await testDocument("history-identity-binary-string");
  text.getMap("fields").set("value", bytesToBase64(bytes));
  text.commit();

  expect(encodeVersionVector(text)).toBe(encodeVersionVector(binary));
  expect(exportFullHistoryIdentity(text)).not.toBe(
    exportFullHistoryIdentity(binary),
  );
});

test("full-history identity can compare a retained prefix", async () => {
  const source = await testDocument(
    "history-identity-prefix-source",
    "retained prefix",
  );
  const sourceVersion = encodeVersionVector(source);
  const ahead = await testDocument("history-identity-prefix-ahead");
  importSnapshot(ahead, exportFullHistorySnapshot(source));
  commitText(ahead, "retained prefix plus concurrent work");

  expect(exportFullHistoryIdentity(ahead, sourceVersion)).toBe(
    exportFullHistoryIdentity(source),
  );
});

test("full-history identity is stable across opposite multi-peer import order", async () => {
  const alice = await testDocument(
    "history-identity-concurrent-alice",
    "alice",
  );
  const bob = await testDocument("history-identity-concurrent-bob", "bob");
  const aliceUpdate = exportUpdatesSince(alice);
  const bobUpdate = exportUpdatesSince(bob);
  const aliceFirst = await testDocument("history-identity-alice-first");
  const bobFirst = await testDocument("history-identity-bob-first");
  importUpdates(aliceFirst, [aliceUpdate, bobUpdate]);
  importUpdates(bobFirst, [bobUpdate, aliceUpdate]);

  expect(
    versionVectorsEqual(
      encodeVersionVector(aliceFirst),
      encodeVersionVector(bobFirst),
    ),
  ).toBe(true);
  expect(exportFullHistoryIdentity(aliceFirst)).toBe(
    exportFullHistoryIdentity(bobFirst),
  );
});

test("multi-peer prefix identity ignores later concurrent operations", async () => {
  const alice = await testDocument("history-prefix-concurrent-alice", "alice");
  const bob = await testDocument("history-prefix-concurrent-bob", "bob");
  const merged = await testDocument("history-prefix-merged");
  importUpdates(merged, [exportUpdatesSince(bob), exportUpdatesSince(alice)]);
  const retainedVersion = encodeVersionVector(merged);
  const retainedIdentity = exportFullHistoryIdentity(merged);
  commitText(merged, "later concurrent edit");

  expect(exportFullHistoryIdentity(merged, retainedVersion)).toBe(
    retainedIdentity,
  );
});

test("update identity matches only the document's exact operation range", async () => {
  const genuine = await testDocument(
    "history-update-identity",
    "retained prefix",
  );
  const startVersion = encodeVersionVector(genuine);
  commitText(genuine, "genuine suffix");
  const genuineUpdate = exportUpdatesSince(genuine, startVersion);

  const forged = await testDocument(
    "history-update-identity",
    "retained prefix",
    "forged! suffix",
  );
  const forgedUpdate = exportUpdatesSince(forged, startVersion);

  expect(updateMatchesDocumentHistory(genuine, genuineUpdate)).toBe(true);
  expect(updateMatchesDocumentHistory(genuine, forgedUpdate)).toBe(false);
});

// A reader that pulled the first half of a change on its own splits it where
// a snapshot carrying the whole change does not. The sync judge voided such a
// checkpoint, and with it every update built on the operations it carried.
test("update identity accepts a snapshot that completes a change the document holds part of", async () => {
  const author = await testDocument("partial-change-author");
  const reader = await testDocument("partial-change-reader");
  commitText(author, "seed\n");
  const seed = exportUpdatesSince(author);
  commitText(author, "seed\nalice\n");
  const checkpoint = exportFullHistorySnapshot(author);

  importUpdates(reader, [seed]);
  importSnapshot(reader, checkpoint);
  expect(updateMatchesDocumentHistory(reader, checkpoint)).toBe(true);

  const forged = await testDocument("partial-change-author", "seed\nalicE\n");
  expect(
    updateMatchesDocumentHistory(reader, exportFullHistorySnapshot(forged)),
  ).toBe(false);
});

test("update identity rejects malformed bytes", async () => {
  const document = await testDocument(
    "malformed-history-update",
    "retained history",
  );

  expect(
    updateMatchesDocumentHistory(document, new Uint8Array([0xff, 0x00, 0xff])),
  ).toBe(false);
});

test("update identity retains dependencies outside its declared peer range", async () => {
  const remote = await testDocument(
    "history-update-dependency-remote",
    "remote base",
  );
  const local = await testDocument("history-update-dependency-local");
  importSnapshot(local, exportFullHistorySnapshot(remote));
  const baseVersion = encodeVersionVector(local);
  local.getMap("fields").set("value", "genuine");
  local.commit();
  const forged = await testDocument("history-update-dependency-local");
  importSnapshot(forged, exportFullHistorySnapshot(remote));
  forged.getMap("fields").set("value", "forged!");
  forged.commit();

  expect(
    updateMatchesDocumentHistory(local, exportUpdatesSince(local, baseVersion)),
  ).toBe(true);
  expect(encodeVersionVector(forged)).toBe(encodeVersionVector(local));
  expect(
    updateMatchesDocumentHistory(
      local,
      exportUpdatesSince(forged, baseVersion),
    ),
  ).toBe(false);
});

test("history artifact identity accepts snapshots without trusting their frontier", async () => {
  const { forged, genuine } = await genuineAndForged("snapshot history");
  const genuineSnapshot = exportFullHistorySnapshot(genuine);
  const forgedSnapshot = exportFullHistorySnapshot(forged);

  expect(encodeVersionVector(forged)).toBe(encodeVersionVector(genuine));
  expect(updateMatchesDocumentHistory(genuine, genuineSnapshot)).toBe(true);
  expect(updateMatchesDocumentHistory(genuine, forgedSnapshot)).toBe(false);
});
