import { expect, test } from "bun:test";
import { getOrCreateEngineDocumentStore } from "./engineDocumentStore";
import {
  makeDocumentsRuntime,
  ReplaceableEngine,
} from "./replaceableEngine.testUtils";

const NOTE = "note-1";

async function openNote(text: string) {
  const engine = new ReplaceableEngine();
  engine.store(NOTE, { structuredFields: { city: "Chur" }, text });
  const store = getOrCreateEngineDocumentStore(
    engine.client,
    NOTE,
    makeDocumentsRuntime(),
  );
  store.retainSession();
  expect(await store.ensureInitialized()).toBe(true);
  return { engine, store };
}

// In each of these the engine has a change that it has not told the page about.

test("typing keeps a change that the page has not seen", async () => {
  const { engine, store } = await openNote("Milk.");
  engine.store(NOTE, { text: "Monday. Milk." });
  await store.setText("Milk. Bread.");
  expect(engine.text(NOTE)).toBe("Monday. Milk. Bread.");
  expect(store.getSnapshot().text).toBe("Monday. Milk. Bread.");
  expect({ asked: engine.overtaken, stored: engine.edits.length }).toEqual({
    asked: 1,
    stored: 1,
  });
});

test("a change that resembles the typed one does not replace it", async () => {
  const { engine, store } = await openNote("Milk.");
  engine.store(NOTE, { text: "Milk. Broth." });
  await store.setText("Milk. Bread.");
  expect(engine.text(NOTE)).toContain("Bread.");
  expect(engine.text(NOTE)).toContain("Broth.");
});

test("typing goes on while one change after the other arrives", async () => {
  const { engine, store } = await openNote("Milk.");
  const typed = [" Bread", " Bread.", " Bread. Eggs", " Bread. Eggs."];
  const writes = typed.map(async (rest, n) => {
    const write = store.setText(`Milk.${rest}`);
    for (let turn = 0; turn < n * 3; turn += 1) await Promise.resolve();
    engine.store(NOTE, { text: `<${n}>${engine.text(NOTE)}` });
    await write;
  });
  await Promise.all(writes);
  await store.setText(`${store.getSnapshot().text} Salt.`);
  const text = engine.text(NOTE) ?? "";
  for (const n of typed.keys()) expect(text).toContain(`<${n}>`);
  expect(text).toEndWith("Milk. Bread. Eggs. Salt.");
  expect(store.getSnapshot().text).toBe(text);
});

test("typing that is refused after it was overtaken stays in view", async () => {
  const { engine, store } = await openNote("Milk.");
  engine.store(NOTE, { text: "Monday. Milk." });
  engine.nextEdits.push("refused");
  await expect(store.setText("Milk. Bread.")).rejects.toThrow("disk full");
  expect(engine.text(NOTE)).toBe("Monday. Milk.");
  expect(store.getSnapshot()).toMatchObject({
    text: "Milk. Bread.",
    unsaved: "refused",
  });
  await store.setText("Milk. Bread. Eggs.");
  expect(engine.text(NOTE)).toBe("Monday. Milk. Bread. Eggs.");
});

test("a field is stored without asking again, since it replaces no other", async () => {
  const { engine, store } = await openNote("Milk.");
  engine.store(NOTE, { structuredFields: { city: "Chur", zip: "7000" } });
  await store.setStructuredFields("note", { city: "Basel" });
  expect(engine.disk.get(NOTE)?.structuredFields).toEqual({
    city: "Basel",
    zip: "7000",
  });
  expect(engine.overtaken).toBe(0);
});
