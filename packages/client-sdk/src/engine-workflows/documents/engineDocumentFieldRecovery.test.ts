import { expect, test } from "bun:test";
import { readEngineUnsavedDocuments } from "../engineDocumentWritesRegistry";
import { getOrCreateEngineDocumentStore } from "./engineDocumentStore";
import {
  makeDocumentsRuntime,
  ReplaceableEngine,
} from "./replaceableEngine.testUtils";

const CARD = "card-1";

async function openCard() {
  const engine = new ReplaceableEngine();
  engine.store(CARD, {
    documentKind: "contact",
    structuredFields: { city: "Bern", name: "Ada" },
  });
  const store = getOrCreateEngineDocumentStore(
    engine.client,
    CARD,
    makeDocumentsRuntime(),
  );
  store.retainSession();
  expect(await store.ensureInitialized()).toBe(true);
  return { engine, store };
}

async function refuseCity() {
  const opened = await openCard();
  opened.engine.nextEdits.push("refused");
  await expect(
    opened.store.setStructuredFields("contact", { city: "Basel" }),
  ).rejects.toThrow("disk full");
  return opened;
}

test("field values that could not be stored go along with the next ones", async () => {
  const { engine, store } = await refuseCity();
  expect(store.getSnapshot()).toMatchObject({
    structuredFields: { city: "Basel", name: "Ada" },
    unsaved: "refused",
  });

  // Another device adds a field before the next try.
  engine.store(CARD, {
    structuredFields: { city: "Bern", name: "Ada", phone: "1" },
  });
  await store.setStructuredFields("contact", { name: "Eve" });
  const stored = { city: "Basel", name: "Eve", phone: "1" };
  expect(engine.disk.get(CARD)?.structuredFields).toEqual(stored);
  expect(store.getSnapshot().structuredFields).toEqual(stored);
  expect(store.getSnapshot().unsaved).toBeUndefined();
  expect(readEngineUnsavedDocuments(engine.client)).toBe("none");
});

test("a newer value that nobody wants any more leaves the unsaved one", async () => {
  const { engine, store } = await refuseCity();
  let isWanted = true;
  const typed = store.setStructuredFields(
    "contact",
    { city: "Chur" },
    { stillCurrent: () => isWanted },
  );
  expect(store.getSnapshot().structuredFields).toMatchObject({ city: "Chur" });
  isWanted = false;
  await typed;
  expect(store.getSnapshot()).toMatchObject({
    structuredFields: { city: "Basel", name: "Ada" },
    unsaved: "refused",
  });

  await store.setStructuredFields("contact", { name: "Eve" });
  expect(engine.disk.get(CARD)?.structuredFields).toEqual({
    city: "Basel",
    name: "Eve",
  });
});

test("field values that could not be stored are saved with another kind", async () => {
  const { engine, store } = await refuseCity();
  await store.setStructuredFields("photo", { name: "Eve" });
  const stored = { city: "Basel", name: "Eve" };
  expect(engine.disk.get(CARD)).toMatchObject({
    documentKind: "photo",
    structuredFields: stored,
  });
  expect(store.getSnapshot()).toMatchObject({
    documentKind: "photo",
    structuredFields: stored,
  });
  expect(store.getSnapshot().unsaved).toBeUndefined();
});

test("a deleted document is not made again by a save that failed", async () => {
  const { engine, store } = await openCard();
  engine.disk.delete(CARD);
  engine.nextEdits.push("refused");
  await expect(
    store.setStructuredFields("photo", { name: "Eve" }),
  ).rejects.toThrow("disk full");
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
  expect(engine.openings).toEqual([true, false]);
  expect(engine.disk.has(CARD)).toBe(false);
});

test("field values wait for an engine when the document could not be opened again", async () => {
  const { engine, store } = await openCard();
  engine.lostOpenings = 1;
  engine.replace();
  while (engine.lostOpenings > 0) await Promise.resolve();
  // The document is closed now, and no edit of it is on its way.
  for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
  engine.isRunning = false;
  const typed = store.setStructuredFields("contact", { city: "Basel" });
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
  expect(store.getSnapshot()).toMatchObject({
    structuredFields: { city: "Basel", name: "Ada" },
  });
  expect(store.getSnapshot().unsaved).toBeUndefined();
  engine.replace();
  await typed;
  expect(engine.disk.get(CARD)).toMatchObject({
    structuredFields: { city: "Basel" },
  });
});

test("field values nobody wants any more leave the view", async () => {
  const { engine, store } = await openCard();
  let wanted = true;
  const typed = store.setStructuredFields(
    "contact",
    { city: "Basel" },
    { stillCurrent: () => wanted },
  );
  expect(store.getSnapshot()).toMatchObject({
    structuredFields: { city: "Basel" },
  });
  wanted = false;
  await typed;
  expect(store.getSnapshot()).toMatchObject({
    structuredFields: { city: "Bern", name: "Ada" },
  });
  expect(store.getSnapshot().unsaved).toBeUndefined();
  expect(engine.edits).toEqual([]);
});

test("field values typed before the document was open are not lost when they are refused", async () => {
  const engine = new ReplaceableEngine();
  engine.store(CARD, {
    documentKind: "contact",
    structuredFields: { city: "Bern" },
  });
  const store = getOrCreateEngineDocumentStore(
    engine.client,
    CARD,
    makeDocumentsRuntime(),
  );
  store.retainSession();
  engine.nextEdits.push("refused");
  const typed = store.setStructuredFields("contact", { city: "Basel" });
  expect(store.getSnapshot().structuredFields).toEqual({});
  await expect(typed).rejects.toThrow("disk full");
  expect(store.getSnapshot()).toMatchObject({
    structuredFields: { city: "Basel" },
    unsaved: "refused",
  });
  await store.setStructuredFields("contact", { name: "Ada" });
  expect(engine.disk.get(CARD)?.structuredFields).toEqual({
    city: "Basel",
    name: "Ada",
  });
  expect(store.getSnapshot().unsaved).toBeUndefined();
});

test("field values for a document that opens as read-only are not shown as typed", async () => {
  const engine = new ReplaceableEngine();
  engine.store(CARD, {
    canWrite: false,
    documentKind: "contact",
    structuredFields: { city: "Bern" },
  });
  const store = getOrCreateEngineDocumentStore(
    engine.client,
    CARD,
    makeDocumentsRuntime(),
  );
  store.retainSession();
  await store.setStructuredFields("contact", { city: "Basel" });
  expect(store.getSnapshot()).toMatchObject({
    structuredFields: { city: "Bern" },
  });
  expect(store.getSnapshot().unsaved).toBeUndefined();
});

test("field values that are refused when nobody wants them any more leave the view", async () => {
  const { engine, store } = await openCard();
  engine.nextEdits.push("refused");
  const typed = store.setStructuredFields(
    "contact",
    { city: "Basel" },
    { stillCurrent: () => engine.nextEdits.length > 0 },
  );
  await expect(typed).rejects.toThrow("disk full");
  expect(store.getSnapshot()).toMatchObject({
    structuredFields: { city: "Bern", name: "Ada" },
  });
  expect(store.getSnapshot().unsaved).toBeUndefined();
});

test("field values are not lost when the document cannot be saved as another kind", async () => {
  const { engine, store } = await openCard();
  engine.nextEdits.push("refused");
  await expect(
    store.setStructuredFields("photo", { name: "Eve" }),
  ).rejects.toThrow("disk full");
  expect(store.getSnapshot()).toMatchObject({
    documentKind: "contact",
    structuredFields: { city: "Bern", name: "Eve" },
    unsaved: "refused",
  });
  await store.setStructuredFields("photo", { city: "Basel" });
  expect(engine.disk.get(CARD)).toMatchObject({
    documentKind: "photo",
    structuredFields: { city: "Basel", name: "Eve" },
  });
});
