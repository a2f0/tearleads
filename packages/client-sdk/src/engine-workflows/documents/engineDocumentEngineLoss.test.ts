import { describe, expect, test } from "bun:test";
import { sha256Hex } from "@tearleads/crypto";
import { readEngineUnsavedDocuments } from "../engineDocumentWritesRegistry";
import { getOrCreateEngineDocumentStore } from "./engineDocumentStore";
import { localAttachmentStorageKey } from "./engineDocumentStoreHelpers";
import {
  makeDocumentsRuntime,
  ReplaceableEngine,
} from "./replaceableEngine.testUtils";

const NOTE = "note-1";
const OLDER = {
  rows: [{ fields: { done: "no" }, id: "row-1" }],
  structuredFields: { place: "Bern" },
  text: "As it was",
};

function makeAttachment(slotId: string, bytes: Uint8Array, name: string) {
  return {
    byteLength: bytes.byteLength,
    contentSha256: sha256Hex(bytes),
    mimeType: "text/plain",
    name,
    slotId,
  };
}

async function openNote(
  isRetained = true,
  initial?: Parameters<ReplaceableEngine["store"]>[1],
) {
  const engine = new ReplaceableEngine();
  engine.store(NOTE, { text: "As it is", ...initial });
  const store = getOrCreateEngineDocumentStore(
    engine.client,
    NOTE,
    makeDocumentsRuntime(),
  );
  if (isRetained) store.retainSession();
  expect(await store.ensureInitialized()).toBe(true);
  return { engine, store };
}

const MOVE = {
  accessEpoch: 1,
  containerId: "c-2",
  documentId: null,
  localId: NOTE,
};

for (const [fate, commands] of [
  ["lost-after", 1],
  ["lost-before", 2],
] as const) {
  describe(`an engine that stops, ${fate}`, () => {
    test("restores an older version once", async () => {
      const { engine, store } = await openNote();
      engine.nextSteps.push(fate);
      expect(await store.restoreContent(OLDER)).toBe(true);
      expect(engine.steps).toEqual(
        Array(commands).fill("restoreDocumentContent"),
      );
      expect(store.getSnapshot()).toMatchObject({
        structuredFields: { place: "Bern" },
        text: "As it was",
      });
      // A re-added row gets a fresh id from the engine and is still recognized.
      expect(store.getSnapshot().rows).toHaveLength(1);
      expect(store.getSnapshot().rows[0]?.fields).toEqual({ done: "no" });
    });

    test("moves a document once", async () => {
      const { engine, store } = await openNote();
      engine.nextSteps.push(fate);
      const moved = await store.relink(MOVE);
      expect(moved?.containerId).toBe("c-2");
      expect(engine.steps).toEqual(Array(commands).fill("relinkDocument"));
    });

    test("saves a document as another kind once", async () => {
      const { engine, store } = await openNote();
      engine.nextSteps.push(fate);
      await store.setStructuredFields("contact", { name: "Ada" });
      expect(engine.steps).toEqual(Array(commands).fill("saveDocument"));
      expect(engine.disk.get(NOTE)).toMatchObject({
        documentKind: "contact",
        structuredFields: { name: "Ada" },
        text: "As it is",
      });
      expect(store.getSnapshot()).toMatchObject({
        documentKind: "contact",
        structuredFields: { name: "Ada" },
      });
      expect(store.getSnapshot().unsaved).toBeUndefined();
      expect(readEngineUnsavedDocuments(engine.client)).toBe("none");
    });

    test("restores an older attachment when a newer slot exists too", async () => {
      const oldBytes = new TextEncoder().encode("old-file");
      const newBytes = new TextEncoder().encode("new-file");
      const extraBytes = new TextEncoder().encode("extra-file");
      const oldAtt = makeAttachment("slot-1", oldBytes, "old.txt");
      const newAtt = makeAttachment("slot-1", newBytes, "new.txt");
      const extraAtt = makeAttachment("slot-2", extraBytes, "extra.txt");
      const { engine, store } = await openNote(true, {
        attachments: [
          { ...newAtt, storageKey: null },
          { ...extraAtt, storageKey: null },
        ],
      });
      engine.blobs.set(
        localAttachmentStorageKey(oldAtt.contentSha256),
        oldBytes,
      );
      engine.nextSteps.push(fate);
      expect(
        await store.restoreContent({
          attachments: [oldAtt],
          rows: [],
          structuredFields: {},
          text: "As it is",
        }),
      ).toBe(true);
      expect(engine.steps).toEqual(
        Array(commands).fill("restoreDocumentContent"),
      );
      expect(
        store.getSnapshot().attachments.map((att) => ({
          contentSha256: att.contentSha256,
          slotId: att.slotId,
        })),
      ).toEqual([
        { contentSha256: oldAtt.contentSha256, slotId: "slot-1" },
        { contentSha256: extraAtt.contentSha256, slotId: "slot-2" },
      ]);
    });
  });
}

test("a lost-after restore does not repeat when a replaced file is missing locally", async () => {
  const oldBytes = new TextEncoder().encode("old-file");
  const newBytes = new TextEncoder().encode("new-file");
  const oldAtt = makeAttachment("slot-1", oldBytes, "old.txt");
  const newAtt = makeAttachment("slot-1", newBytes, "new.txt");
  const { engine, store } = await openNote(true, {
    attachments: [{ ...newAtt, storageKey: null }],
  });
  engine.nextSteps.push("lost-after");
  expect(
    await store.restoreContent({
      attachments: [oldAtt],
      rows: [],
      structuredFields: {},
      text: "As it was",
    }),
  ).toBe(true);
  expect(engine.steps).toEqual(["restoreDocumentContent"]);
  expect(store.getSnapshot().text).toBe("As it was");
  expect(store.getSnapshot().attachments[0]?.contentSha256).toBe(
    newAtt.contentSha256,
  );
});

test("a restore that nobody wants any more is not sent again", async () => {
  const { engine, store } = await openNote();
  engine.nextSteps.push("lost-before");
  const restored = await store.restoreContent(OLDER, {
    stillCurrent: () => engine.steps.length === 0,
  });
  expect(restored).toBe(false);
  expect(engine.steps).toHaveLength(1);
  expect(engine.text(NOTE)).toBe("As it is");
});

test("a move that nobody wants any more is not sent again", async () => {
  const { engine, store } = await openNote();
  engine.nextSteps.push("lost-before");
  const moved = await store.relink({
    ...MOVE,
    stillCurrent: () => engine.steps.length === 0,
  });
  expect(moved).toBeNull();
  expect(engine.steps).toHaveLength(1);
  expect(engine.folders.size).toBe(0);
});

test("engines that keep stopping end a move as failed", async () => {
  const { engine, store } = await openNote();
  engine.nextSteps.push("lost-before", "lost-before", "lost-before");
  expect(await store.relink(MOVE)).toBeNull();
  expect(engine.steps).toHaveLength(3);
  expect(engine.folders.size).toBe(0);
});

test("a refused field is no longer called unsaved once another kind has it", async () => {
  const { engine, store } = await openNote(false);
  engine.nextEdits.push("refused");
  await expect(
    store.setStructuredFields("contact", { name: "Ada" }),
  ).rejects.toThrow("disk full");
  expect(store.getSnapshot().unsaved).toBe("refused");
  const changes: unknown[] = [];
  store.subscribe(() => changes.push(store.getSnapshot().unsaved));
  await store.setStructuredFields("contact", { name: "Ada" });
  expect(changes.at(-1)).toBeUndefined();
  expect(store.getSnapshot().unsaved).toBeUndefined();
  expect(readEngineUnsavedDocuments(engine.client)).toBe("none");
});

test("the snapshot tells cleared text and fields from untouched ones", async () => {
  const { engine, store } = await openNote();
  expect(store.getSnapshot().unsavedInput).toBeUndefined();
  engine.nextEdits.push("refused");
  await expect(store.setText("")).rejects.toThrow("disk full");
  expect(store.getSnapshot().unsavedInput).toEqual({
    structuredFields: {},
    text: "",
  });
  await store.setText("Written again");
  expect(store.getSnapshot().unsavedInput).toBeUndefined();
  await store.setStructuredFields("contact", { name: "Ada" });
  engine.nextEdits.push("refused");
  await expect(
    store.setStructuredFields("contact", { name: undefined }),
  ).rejects.toThrow("disk full");
  expect(store.getSnapshot().unsavedInput).toEqual({
    structuredFields: { name: null },
    text: null,
  });
  await store.setStructuredFields("contact", { name: "Grace" });
  expect(store.getSnapshot().unsavedInput).toBeUndefined();
});
