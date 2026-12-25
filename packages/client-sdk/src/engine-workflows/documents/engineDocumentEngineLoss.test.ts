import { afterEach, describe, expect, jest, test } from "bun:test";
import { sha256Hex } from "@tearleads/crypto";
import { readEngineUnsavedDocuments } from "../engineDocumentWritesRegistry";
import { getOrCreateEngineDocumentStore } from "./engineDocumentStore";
import { localAttachmentStorageKey } from "./engineDocumentStoreHelpers";
import {
  makeDocumentsRuntime,
  ReplaceableEngine,
} from "./replaceableEngine.testUtils";
import { UNKNOWN_WRITER } from "./replaceableEngineDoc.testUtils";

const NOTE = "note-1";
const OLDER = {
  rows: [{ fields: { done: "no" }, id: "row-1" }],
  structuredFields: { place: "Bern" },
  text: "As it was",
};

const MOVE = {
  accessEpoch: 1,
  containerId: "c-2",
  documentId: null,
  localId: NOTE,
};

afterEach(() => {
  jest.useRealTimers();
});

function makeAttachment(slotId: string, bytes: Uint8Array, name: string) {
  return {
    byteLength: bytes.byteLength,
    contentSha256: sha256Hex(bytes),
    mimeType: "text/plain",
    name,
    slotId,
  };
}

async function advanceFakeSeconds(seconds: number) {
  for (let second = 0; second < seconds; second += 1) {
    for (let turn = 0; turn < 30; turn += 1) await Promise.resolve();
    jest.advanceTimersByTime(1_000);
    for (let turn = 0; turn < 30; turn += 1) await Promise.resolve();
  }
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

for (const [fate, commands] of [
  ["lost-after", 1],
  ["lost-before", 2],
] as const) {
  describe(`an engine that stops, ${fate}`, () => {
    test("restores an older structured document once", async () => {
      const { engine, store } = await openNote(true, {
        documentKind: "contact",
      });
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

    test("restores a note once even when payload carries structured fields", async () => {
      const { engine, store } = await openNote();
      engine.nextSteps.push(fate);
      expect(await store.restoreContent(OLDER)).toBe(true);
      expect(engine.steps).toEqual(
        Array(commands).fill("restoreDocumentContent"),
      );
      expect(store.getSnapshot()).toMatchObject({
        structuredFields: {},
        text: "As it was",
      });
    });

    test("moves a document once", async () => {
      const { engine, store } = await openNote();
      engine.nextSteps.push(fate);
      const moved = await store.relink(MOVE);
      expect(moved).toMatchObject({ containerId: "c-2", id: NOTE });
      expect(engine.steps).toEqual(Array(commands).fill("relinkDocument"));
    });

    test("replaces extra links on a synced document even when target is primary", async () => {
      const serverDocId = "server-doc-1";
      const { engine, store } = await openNote(true, {
        documentId: serverDocId,
      });
      engine.linkedFolders.set(serverDocId, ["c-2", "c-1"]);
      engine.nextSteps.push(fate);
      const moved = await store.relink({ ...MOVE, documentId: serverDocId });
      expect(moved).toMatchObject({
        containerId: "c-2",
        documentId: serverDocId,
        id: NOTE,
      });
      expect(engine.linkedFolders.get(serverDocId)).toEqual(["c-2"]);
      expect(engine.steps).toEqual(Array(commands).fill("relinkDocument"));
    });

    test("restores a row whose fields match a live row under a different id", async () => {
      const { engine, store } = await openNote(true, {
        documentKind: "contact",
        rows: [
          {
            ...UNKNOWN_WRITER,
            fields: { done: "no" },
            id: "live-row-1",
          },
        ],
        structuredFields: { place: "Bern" },
        text: "As it was",
      });
      engine.nextSteps.push(fate);
      expect(await store.restoreContent(OLDER)).toBe(true);
      expect(engine.steps).toEqual(
        Array(commands).fill("restoreDocumentContent"),
      );
      expect(store.getSnapshot().rows).toHaveLength(1);
      expect(store.getSnapshot().rows[0]?.id).not.toBe("live-row-1");
      expect(store.getSnapshot().rows[0]?.fields).toEqual({ done: "no" });
    });

    test("saves fields once when engine preserves an existing document kind", async () => {
      const { engine, store } = await openNote();
      engine.preservesExistingKind = true;
      engine.nextSteps.push(fate);
      await store.setStructuredFields("contact", { name: "Ada" });
      expect(engine.steps).toEqual(Array(commands).fill("saveDocument"));
      expect(engine.edits).toEqual([]);
      expect(engine.disk.get(NOTE)).toMatchObject({
        documentKind: "note",
        structuredFields: { name: "Ada" },
        text: "As it is",
      });
      expect(store.getSnapshot().unsaved).toBeUndefined();
      expect(readEngineUnsavedDocuments(engine.client)).toBe("none");
    });

    test("clears a raw field once when engine preserves an existing note kind", async () => {
      const { engine, store } = await openNote(true, {
        structuredFields: { name: "Ada" },
      });
      engine.preservesExistingKind = true;
      engine.nextSteps.push(fate);
      await store.setStructuredFields("contact", { name: undefined });
      expect(engine.steps).toEqual(Array(commands).fill("saveDocument"));
      expect(engine.disk.get(NOTE)?.structuredFields).toEqual({});
      expect(store.getSnapshot().unsaved).toBeUndefined();
    });

    test("retries a parked move to the same target until the intent clears", async () => {
      const serverDocId = "server-doc-2";
      const { engine, store } = await openNote(true, {
        documentId: serverDocId,
      });
      engine.folders.set(NOTE, "c-2");
      engine.linkedFolders.set(serverDocId, ["c-2"]);
      engine.parkedIntents.set(serverDocId, {
        createdAt: "2026-01-01T00:00:00.000Z",
        failureCode: "access_denied",
        holdKind: null,
        holdSince: null,
        id: "intent-1",
        intentType: "relink",
        lane: "document.placement",
        lastAttemptedAt: null,
        lastError: "forbidden",
        localId: NOTE,
        sourceContainerId: "c-1",
        subjectId: serverDocId,
        syncStatus: "denied",
        targetContainerId: "c-2",
        updatedAt: "2026-01-01T00:00:00.000Z",
      });
      engine.nextSteps.push(fate);
      const moved = await store.relink({ ...MOVE, documentId: serverDocId });
      expect(moved).toMatchObject({ containerId: "c-2", id: NOTE });
      expect(engine.parkedIntents.size).toBe(0);
      expect(engine.steps).toEqual(Array(commands).fill("relinkDocument"));
    });

    test("saves a document as another kind once", async () => {
      const { engine, store } = await openNote();
      engine.nextSteps.push(fate);
      await store.setStructuredFields("contact", { name: "Ada" });
      expect(engine.steps).toEqual(Array(commands).fill("saveDocument"));
      expect(engine.edits).toEqual([]);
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

    test("restores against engine state regardless of unsaved typed overlay", async () => {
      const { engine, store } = await openNote(true, {
        documentKind: "contact",
      });
      // For lost-before, unsaved text matches OLDER; for lost-after, it differs.
      const overlay = fate === "lost-before" ? OLDER.text : "Unsaved draft";
      engine.nextEdits.push("refused");
      await expect(store.setText(overlay)).rejects.toThrow("disk full");
      engine.nextSteps.push(fate);
      expect(
        await store.restoreContent({
          rows: [],
          structuredFields: {},
          text: OLDER.text,
        }),
      ).toBe(true);
      expect(engine.steps).toEqual(
        Array(commands).fill("restoreDocumentContent"),
      );
      expect(engine.text(NOTE)).toBe(OLDER.text);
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

async function waitForReplacement<T>(
  engine: ReplaceableEngine,
  stepName: string,
  run: () => Promise<T>,
): Promise<T> {
  jest.useFakeTimers();
  let settled = false;
  const pending = run().then((result) => {
    settled = true;
    return result;
  });
  await advanceFakeSeconds(5);
  expect(settled).toBe(false);
  expect(engine.steps).toEqual([stepName]);
  expect(readEngineUnsavedDocuments(engine.client)).toBe("waiting");
  engine.replace();
  const result = await pending;
  expect(readEngineUnsavedDocuments(engine.client)).toBe("none");
  return result;
}

for (const [fate, commands] of [
  ["stopped-after", 1],
  ["stopped-before", 2],
] as const) {
  describe(`an engine that stays down until replaced, ${fate}`, () => {
    test("waits before verifying and finishing a restore", async () => {
      const { engine, store } = await openNote(true, {
        documentKind: "contact",
      });
      engine.nextSteps.push(fate);
      const ok = await waitForReplacement(
        engine,
        "restoreDocumentContent",
        () => store.restoreContent(OLDER),
      );
      expect(ok).toBe(true);
      expect(engine.steps).toEqual(
        Array(commands).fill("restoreDocumentContent"),
      );
      expect(store.getSnapshot()).toMatchObject({
        structuredFields: { place: "Bern" },
        text: "As it was",
      });
    });

    test("waits before verifying and finishing a move", async () => {
      const { engine, store } = await openNote();
      engine.nextSteps.push(fate);
      const moved = await waitForReplacement(engine, "relinkDocument", () =>
        store.relink(MOVE),
      );
      expect(moved).toMatchObject({ containerId: "c-2", id: NOTE });
      expect(engine.steps).toEqual(Array(commands).fill("relinkDocument"));
    });
  });
}

test("transient open failures after a lost-after restore do not repeat it", async () => {
  const { engine, store } = await openNote(true, { documentKind: "contact" });
  jest.useFakeTimers();
  engine.nextSteps.push("lost-after");
  engine.lostOpenings = 2;
  const restoring = store.restoreContent(OLDER);
  await advanceFakeSeconds(2);
  expect(await restoring).toBe(true);
  expect(engine.steps).toEqual(["restoreDocumentContent"]);
  expect(store.getSnapshot()).toMatchObject({
    structuredFields: { place: "Bern" },
    text: "As it was",
  });
});

test("a restore for a document deleted before retry stops without repeating", async () => {
  const { engine, store } = await openNote(true, { documentKind: "contact" });
  engine.nextSteps.push("lost-before");
  engine.onStepLost = () => {
    engine.disk.delete(NOTE);
  };
  expect(await store.restoreContent(OLDER)).toBe(false);
  expect(engine.steps).toEqual(["restoreDocumentContent"]);
  expect(engine.disk.has(NOTE)).toBe(false);
});

test("a move nobody wants stops waiting while no engine answers", async () => {
  const { engine, store } = await openNote();
  jest.useFakeTimers();
  engine.nextSteps.push("stopped-before");
  let wanted = true;
  let settled = false;
  const moving = store
    .relink({ ...MOVE, stillCurrent: () => wanted })
    .then((result) => {
      settled = true;
      return result;
    });
  await advanceFakeSeconds(2);
  expect(settled).toBe(false);
  wanted = false;
  await advanceFakeSeconds(9);
  expect(await moving).toBeNull();
  expect(engine.steps).toEqual(["relinkDocument"]);
  expect(readEngineUnsavedDocuments(engine.client)).toBe("none");
});

test("a lost-after restore does not repeat when a replaced file is missing, unreadable, or not under its own key", async () => {
  const oldBytes = new TextEncoder().encode("old-file");
  const newBytes = new TextEncoder().encode("new-file");
  const oldAtt = makeAttachment("slot-1", oldBytes, "old.txt");
  const newAtt = makeAttachment("slot-1", newBytes, "new.txt");
  for (const fileState of [
    null,
    { state: "unreadable" },
    { state: "held", storageKey: "downloaded" },
  ] as const) {
    const { engine, store } = await openNote(true, {
      attachments: [{ ...newAtt, storageKey: null }],
    });
    engine.fileState = fileState;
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
  }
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

test("a move that nobody wants any more is not sent again or finalized", async () => {
  for (const fate of ["lost-before", "lost-after"] as const) {
    const { engine, store } = await openNote();
    engine.nextSteps.push(fate);
    const moved = await store.relink({
      ...MOVE,
      stillCurrent: () => engine.steps.length === 0,
    });
    expect(moved).toBeNull();
    expect(engine.steps).toHaveLength(1);
    expect(engine.folders.size).toBe(fate === "lost-after" ? 1 : 0);
  }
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
  expect(store.getSnapshot()).toMatchObject({
    documentKind: "contact",
    structuredFields: { name: "Ada" },
  });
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
