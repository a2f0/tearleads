import { afterEach, expect, jest, test } from "bun:test";
import {
  hasPendingEngineDocumentWrites,
  readEngineUnsavedDocuments,
  subscribeEngineUnsavedDocuments,
} from "../engineDocumentWritesRegistry";
import { getOrCreateEngineDocumentStore } from "./engineDocumentStore";
import {
  makeDocumentsRuntime,
  ReplaceableEngine,
} from "./replaceableEngine.testUtils";

const NOTE = "note-1";

afterEach(() => {
  jest.useRealTimers();
});

async function openNote(text = "Shopping: milk.") {
  const engine = new ReplaceableEngine();
  engine.store(NOTE, { text });
  const store = getOrCreateEngineDocumentStore(
    engine.client,
    NOTE,
    makeDocumentsRuntime(),
  );
  const release = store.retainSession();
  expect(await store.ensureInitialized()).toBe(true);
  return { engine, release, store };
}

test("text typed after a new engine took over is stored once", async () => {
  const { engine, store } = await openNote();
  engine.replace();
  await store.setText("Shopping: milk. Bread.");
  expect(engine.text(NOTE)).toBe("Shopping: milk. Bread.");
  expect(store.getSnapshot()).toMatchObject({ text: "Shopping: milk. Bread." });
  expect(engine.edits).toHaveLength(1);
});

test("an edit for a session the engine does not know opens the document again", async () => {
  const { engine, store } = await openNote();
  // The new engine is there before this client hears about it.
  engine.forgetSessions();
  await store.setText("Shopping: milk. Bread.");
  expect(engine.text(NOTE)).toBe("Shopping: milk. Bread.");
});

test("an edit that was stored before its engine stopped is not repeated", async () => {
  const { engine, store } = await openNote();
  engine.nextEdits.push("lost-after");
  await store.setText("Shopping: milk. Bread.");
  expect(engine.text(NOTE)).toBe("Shopping: milk. Bread.");
  expect(engine.edits).toHaveLength(1);
});

test("typing that went on while a stored edit lost its answer appears once", async () => {
  const { engine, store } = await openNote();
  engine.nextEdits.push("lost-after");
  const first = store.setText("Shopping: milk. Bread.");
  const second = store.setText("Shopping: milk. Bread. Eggs.");
  await Promise.all([first, second]);
  expect(engine.text(NOTE)).toBe("Shopping: milk. Bread. Eggs.");
});

test("every edit that the old engine did not take is stored, in order", async () => {
  const { engine, store } = await openNote();
  engine.nextEdits.push("lost-before");
  await Promise.all([
    store.setText("Shopping: milk. Bread."),
    store.updateRowFields("gone", { title: "x" }),
    store.setText("Shopping: milk. Bread. Eggs."),
    store.addRow({ title: "new" }),
  ]);
  expect(engine.text(NOTE)).toBe("Shopping: milk. Bread. Eggs.");
  expect(engine.disk.get(NOTE)?.rows.at(-1)?.fields).toEqual({ title: "new" });
});

test.each(["lost-before", "lost-after"] as const)(
  "a change from another device is kept when an edit was %s its engine stopped",
  async (fate) => {
    const { engine, store } = await openNote();
    engine.nextEdits.push(fate);
    const edit = store.setText("Shopping: milk. Bread.");
    // The other device's change is on disk before the document opens again.
    while (engine.nextEdits.length > 0) await Promise.resolve();
    engine.store(NOTE, { text: `Monday. ${engine.text(NOTE)}` });
    await edit;
    expect(engine.text(NOTE)).toBe("Monday. Shopping: milk. Bread.");
    expect(store.getSnapshot().text).toBe("Monday. Shopping: milk. Bread.");
  },
);

test("an edit survives a new engine at whatever moment it takes over", async () => {
  // Counted in turns of the event loop's microtasks, up to the answer.
  for (let turn = 0; turn < 24; turn += 1) {
    const { engine, store } = await openNote();
    const edits = [store.setText("Shopping: bread."), store.addRow({ a: "1" })];
    for (let n = 0; n < turn; n += 1) await Promise.resolve();
    engine.replace();
    const [, row] = await Promise.all(edits);
    const { rows, text } = engine.disk.get(NOTE) ?? {};
    expect({ rows: rows?.map(({ id }) => id), text, turn }).toEqual({
      rows: [String(row)],
      text: "Shopping: bread.",
      turn,
    });
    expect(store.getSnapshot().unsaved).toBeUndefined();
  }
});

test("a row that was deleted meanwhile is not created again", async () => {
  const { engine, store } = await openNote();
  const id = await store.addRow({ title: "old" });
  engine.nextEdits.push("lost-before");
  const edit = store.updateRowFields(String(id), { title: "changed" });
  while (engine.nextEdits.length > 0) await Promise.resolve();
  engine.store(NOTE, { rows: [] });
  await edit;
  expect(engine.disk.get(NOTE)?.rows).toEqual([]);
});

test("a note that was deleted meanwhile is not created again and keeps the text in view", async () => {
  const { engine, release, store } = await openNote();
  engine.disk.delete(NOTE);
  engine.replace();
  await store.setText("Shopping: milk. Bread.");
  await store.setText("Shopping: milk. Bread. Eggs.");
  expect(await store.ensureInitialized()).toBe(false);
  expect(engine.disk.has(NOTE)).toBe(false);
  expect(store.getSnapshot()).toMatchObject({
    text: "Shopping: milk. Bread. Eggs.",
    unsaved: "deleted",
  });
  expect(readEngineUnsavedDocuments(engine.client)).toBe("failed");
  // Nothing can be done about it any more once the document is closed.
  release();
  await Promise.resolve();
  expect(readEngineUnsavedDocuments(engine.client)).toBe("none");
});

test("a note that can only be read in the new engine shows the typed text as not saved", async () => {
  const { engine, release, store } = await openNote();
  engine.store(NOTE, { canWrite: false });
  const typed = store.setText("Shopping: milk. Bread.");
  engine.replace();
  await typed;
  expect(engine.text(NOTE)).toBe("Shopping: milk.");
  expect(store.getSnapshot()).toMatchObject({
    text: "Shopping: milk. Bread.",
    unsaved: "read-only",
  });
  expect(readEngineUnsavedDocuments(engine.client)).toBe("failed");
  // No later edit can take it along, so it must not be reported for ever.
  release();
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
  expect(readEngineUnsavedDocuments(engine.client)).toBe("none");
});

test("a refused edit stays in view, and the next one takes it along", async () => {
  const { engine, store } = await openNote();
  const reports: string[] = [];
  subscribeEngineUnsavedDocuments(engine.client, () =>
    reports.push(readEngineUnsavedDocuments(engine.client)),
  );
  engine.nextEdits.push("refused");
  await expect(store.setText("Shopping: milk. Bread.")).rejects.toThrow(
    "disk full",
  );
  expect(store.getSnapshot()).toMatchObject({
    text: "Shopping: milk. Bread.",
    unsaved: "refused",
  });
  expect(hasPendingEngineDocumentWrites(engine.client)).toBe(true);

  // Another device's change arrives before the next try.
  engine.store(NOTE, { text: "Monday. Shopping: milk." });
  engine.replace();
  await store.setText("Shopping: milk. Bread. Eggs.");
  expect(engine.text(NOTE)).toBe("Monday. Shopping: milk. Bread. Eggs.");
  expect(store.getSnapshot().unsaved).toBeUndefined();
  expect(reports).toEqual(["failed", "none"]);
  expect(hasPendingEngineDocumentWrites(engine.client)).toBe(false);
});

test("refused text is still there when the note is opened again", async () => {
  const { engine, release, store } = await openNote();
  engine.nextEdits.push("refused");
  await store.setText("Shopping: milk. Bread.").catch(() => undefined);
  release();
  await new Promise((resolve) => setTimeout(resolve, 5));
  const again = getOrCreateEngineDocumentStore(
    engine.client,
    NOTE,
    makeDocumentsRuntime(),
  );
  again.retainSession();
  await again.ensureInitialized();
  expect(again.getSnapshot()).toMatchObject({
    text: "Shopping: milk. Bread.",
    unsaved: "refused",
  });
});

test("an edit that keeps losing its engine is given up and shown", async () => {
  const { engine, store } = await openNote();
  engine.nextEdits.push("lost-before", "lost-before", "lost-before");
  await expect(store.setText("Shopping: milk. Bread.")).rejects.toThrow(
    "The engine stopped.",
  );
  expect(store.getSnapshot().unsaved).toBe("refused");
});

test("an edit waits for an engine, and the wait is reported", async () => {
  const { engine, store } = await openNote();
  jest.useFakeTimers();
  engine.isRunning = false;
  let settled = false;
  const typed = store.setText("Shopping: milk. Bread.").then(() => {
    settled = true;
  });
  expect(readEngineUnsavedDocuments(engine.client)).toBe("none");
  for (let second = 0; second < 30; second += 1) {
    jest.advanceTimersByTime(1_000);
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
  }
  expect(settled).toBe(false);
  expect(readEngineUnsavedDocuments(engine.client)).toBe("waiting");
  expect(store.getSnapshot().text).toBe("Shopping: milk. Bread.");
  engine.replace();
  await typed;
  expect(engine.text(NOTE)).toBe("Shopping: milk. Bread.");
  expect(readEngineUnsavedDocuments(engine.client)).toBe("none");
});

test("a note that could not be opened at once is still not created again", async () => {
  const { engine, store } = await openNote();
  engine.disk.delete(NOTE);
  engine.lostOpenings = 2;
  engine.replace();
  await store.setText("Shopping: milk. Bread.");
  expect(engine.disk.has(NOTE)).toBe(false);
  expect(engine.openings).toEqual([true, false, false, false]);
  expect(store.getSnapshot().unsaved).toBe("deleted");
});

test("a note closed before it was open is not opened by the next engine", async () => {
  const engine = new ReplaceableEngine();
  engine.store(NOTE, { text: "Shopping: milk." });
  const open = () =>
    getOrCreateEngineDocumentStore(engine.client, NOTE, makeDocumentsRuntime());
  const store = open();
  store.retainSession()();
  engine.replace();
  for (let turn = 0; turn < 24; turn += 1) await Promise.resolve();
  expect(engine.openings).toHaveLength(1);
  expect(open()).not.toBe(store);
});

test("an edit nobody wants any more stops waiting for an engine", async () => {
  const { engine, store } = await openNote();
  jest.useFakeTimers();
  engine.isRunning = false;
  let wanted = true;
  let settled = false;
  const added = store
    .addRow({ title: "new" }, { stillCurrent: () => wanted })
    .then((id) => {
      settled = true;
      return id;
    });
  const pass = async (seconds: number) => {
    for (let second = 0; second < seconds; second += 1) {
      jest.advanceTimersByTime(1_000);
      for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
    }
  };
  await pass(20);
  expect(settled).toBe(false);
  wanted = false;
  await pass(9);
  expect(await added).toBeNull();
  expect(readEngineUnsavedDocuments(engine.client)).toBe("none");
});

function unopenedNote(engine: ReplaceableEngine) {
  const store = getOrCreateEngineDocumentStore(
    engine.client,
    NOTE,
    makeDocumentsRuntime(),
    { createIfMissing: false },
  );
  store.retainSession();
  return store;
}

test("the last text for a note that is not open yet is the one that counts", async () => {
  const engine = new ReplaceableEngine();
  const store = unopenedNote(engine);
  await store.setText("Shopping: milk.");
  await store.setText("Shopping: milk. Bread.");
  expect(store.getSnapshot()).toMatchObject({
    text: "Shopping: milk. Bread.",
    unsaved: "refused",
  });
  engine.store(NOTE, { text: "Shopping:" });
  await store.setText("Shopping: milk. Bread. Eggs.");
  expect(engine.text(NOTE)).toBe("Shopping: milk. Bread. Eggs.");
  expect(store.getSnapshot().unsaved).toBeUndefined();
});

test("text for a note that loses its first engine is merged into what the note holds", async () => {
  const engine = new ReplaceableEngine();
  engine.store(NOTE, { text: "Shopping:" });
  const store = unopenedNote(engine);
  engine.nextEdits.push("lost-before");
  const first = store.setText("Shopping: milk.");
  await Promise.all([first, store.setText("Shopping: milk. Bread.")]);
  expect(engine.text(NOTE)).toBe("Shopping: milk. Bread.");
});

test("text for a note that opens as read-only is not shown as typed", async () => {
  const engine = new ReplaceableEngine();
  engine.store(NOTE, { canWrite: false, text: "Shopping: milk." });
  const store = unopenedNote(engine);
  await store.setText("Something else.");
  expect(store.getSnapshot().text).toBe("Shopping: milk.");
  expect(store.getSnapshot().unsaved).toBeUndefined();
});

test("text for a read-only note does not wait for an engine", async () => {
  const engine = new ReplaceableEngine();
  engine.store(NOTE, { canWrite: false, text: "Shopping: milk." });
  const store = getOrCreateEngineDocumentStore(
    engine.client,
    NOTE,
    makeDocumentsRuntime(),
  );
  const release = store.retainSession();
  expect(await store.ensureInitialized()).toBe(true);
  // The note is closed, so an edit would have to open it again.
  release();
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
  engine.isRunning = false;
  await store.setText("Something else.");
  expect(store.getSnapshot().text).toBe("Shopping: milk.");
  expect(readEngineUnsavedDocuments(engine.client)).toBe("none");
  expect(engine.edits).toEqual([]);
});

test("a note found deleted at the last attempt is shown as deleted", async () => {
  const { engine, store } = await openNote();
  engine.nextEdits.push("lost-before", "lost-before");
  let openings = 0;
  engine.onOpened = () => {
    openings += 1;
    if (openings === 2) engine.disk.delete(NOTE);
  };
  await store.setText("Shopping: milk. Bread.");
  expect(store.getSnapshot()).toMatchObject({
    text: "Shopping: milk. Bread.",
    unsaved: "deleted",
  });
});

test("an edit that needs something missing fails while the note is still there", async () => {
  const { engine, store } = await openNote();
  engine.nextEdits.push(...Array<"part-missing">(10).fill("part-missing"));
  await expect(store.setText("Shopping: milk. Bread.")).rejects.toThrow(
    "blob not found",
  );
  expect(store.getSnapshot()).toMatchObject({
    text: "Shopping: milk. Bread.",
    unsaved: "refused",
  });
});

test("text for a note that could not be opened stays in view", async () => {
  const engine = new ReplaceableEngine();
  const store = getOrCreateEngineDocumentStore(
    engine.client,
    NOTE,
    makeDocumentsRuntime(),
    { createIfMissing: false },
  );
  store.retainSession();
  await store.setText("Shopping: milk.");
  expect(store.getSnapshot()).toMatchObject({
    text: "Shopping: milk.",
    unsaved: "refused",
  });
});
