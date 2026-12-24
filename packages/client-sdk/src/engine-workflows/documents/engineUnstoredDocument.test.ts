import { expect, test } from "bun:test";
import type { EngineClientCommandResult } from "../../engine";
import {
  readEngineUnstoredDocuments,
  subscribeEngineUnsavedDocuments,
} from "../engineDocumentWritesRegistry";
import {
  type EngineDocumentSessionState,
  transitionEngineDocumentSession,
} from "./engineDocumentSessionMachine";
import {
  type EngineDocumentStoreOptions,
  getOrCreateEngineDocumentStore,
  isOpenEngineDocumentBlank,
} from "./engineDocumentStore";
import {
  makeDocumentsRuntime,
  ReplaceableEngine,
} from "./replaceableEngine.testUtils";

const NOTE = "note-1";
const FIRST_WRITE = { createOnFirstWrite: true } as const;

function storeOf(
  engine: ReplaceableEngine,
  options: EngineDocumentStoreOptions = FIRST_WRITE,
) {
  return getOrCreateEngineDocumentStore(
    engine.client,
    NOTE,
    makeDocumentsRuntime(),
    options,
  );
}

async function turns(count = 30): Promise<void> {
  for (let turn = 0; turn < count; turn += 1) await Promise.resolve();
}

async function openBlank(engine = new ReplaceableEngine()) {
  const store = storeOf(engine);
  const release = store.retainSession();
  await turns();
  return { engine, release, store };
}

test("a blank document can be written at once and is not stored", async () => {
  const { engine, release, store } = await openBlank();
  expect(store.getSnapshot()).toMatchObject({
    canAttach: true,
    canWrite: true,
    ready: true,
    text: "",
  });
  store.requestSync();
  await store.checkHeldAttachments();
  await turns();
  expect(isOpenEngineDocumentBlank(engine.client, NOTE)).toBe(true);
  release();
  await turns();
  expect(engine.disk.size).toBe(0);
  expect(engine.openings).toEqual([false]);
  expect(isOpenEngineDocumentBlank(engine.client, NOTE)).toBe(false);
});

test.each([
  { initialText: "Milk" },
  { initialRows: [{ name: "Milk" }] },
  { initialStructuredFields: { name: "Milk" } },
])("a document with content is stored on opening: %j", async (content) => {
  const engine = new ReplaceableEngine();
  storeOf(engine, { ...FIRST_WRITE, ...content }).retainSession();
  await turns();
  expect(engine.openings).toEqual([true]);
  expect(isOpenEngineDocumentBlank(engine.client, NOTE)).toBe(false);
});

test.each([
  { initialText: "" },
  { initialRows: [] },
  { initialStructuredFields: {} },
])(
  "empty content does not store a document on opening: %j",
  async (content) => {
    const engine = new ReplaceableEngine();
    storeOf(engine, { ...FIRST_WRITE, ...content }).retainSession();
    await turns();
    expect(engine.openings).toEqual([false]);
    expect(isOpenEngineDocumentBlank(engine.client, NOTE)).toBe(true);
  },
);

/** Another window can show the document before it has opened. */
test.each<EngineDocumentStoreOptions>([
  {},
  { ...FIRST_WRITE, initialText: "Milk" },
])(
  "a second opener does not take back the creation of the first: %j",
  async (first) => {
    const engine = new ReplaceableEngine();
    const store = storeOf(engine, first);
    const empty = { initialRows: [], initialStructuredFields: {} };
    store.joinOpen({ ...FIRST_WRITE, ...empty, initialText: "" });
    store.retainSession();
    await turns();
    expect(engine.openings).toEqual([true]);
    expect(engine.text(NOTE)).toBe(first.initialText ?? "");
  },
);

test.each(["attach", "replace"] as const)(
  "a file that cannot be read leaves a blank document unstored: %s",
  async (change) => {
    const { engine, store } = await openBlank();
    const broken = new Blob(["x"]);
    broken.arrayBuffer = () => Promise.reject(new Error("unreadable"));
    broken.slice = () => broken;
    broken.stream = () => {
      throw new Error("unreadable");
    };
    const file = { bytes: broken, mimeType: "text/plain", name: "a.txt" };
    const reported = () => readEngineUnstoredDocuments(engine.client);
    const seen: boolean[] = [];
    store.subscribe(() => {
      seen.push(isOpenEngineDocumentBlank(engine.client, NOTE));
    });
    const write =
      change === "attach"
        ? store.attachFiles([file])
        : store.replaceAttachment("slot-1", file);
    // It is neither blank nor stored in the meantime.
    expect(reported()).toMatchObject([{ localId: NOTE }]);
    await expect(write).rejects.toThrow("unreadable");
    await turns();
    expect(reported()).toEqual([]);
    expect(engine.disk.size).toBe(0);
    expect(engine.openings).toEqual([false]);
    // Whoever watches it hears both.
    expect(seen).toContain(false);
    expect(seen.at(-1)).toBe(true);
  },
);

test("the first key stores the document with its text in one request", async () => {
  const { engine, store } = await openBlank();
  const write = store.setText("M");
  expect(isOpenEngineDocumentBlank(engine.client, NOTE)).toBe(false);
  await write;
  expect(engine.text(NOTE)).toBe("M");
  expect(engine.openings).toEqual([false, true]);
  expect(engine.edits).toEqual([]);
  expect(store.getSnapshot()).toMatchObject({ text: "M", unsaved: undefined });
  expect(isOpenEngineDocumentBlank(engine.client, NOTE)).toBe(false);
});

test("fast typing makes one document with every key", async () => {
  for (let pause = 0; pause < 12; pause += 1) {
    const { engine, store } = await openBlank();
    const writes: Promise<void>[] = [];
    for (const text of ["M", "Mi", "Mil", "Milk", "Milk."]) {
      writes.push(store.setText(text));
      await turns(pause);
    }
    await Promise.all(writes);
    expect(engine.text(NOTE)).toBe("Milk.");
    expect(store.getSnapshot().text).toBe("Milk.");
    expect(engine.openings).toEqual([false, true]);
  }
});

test("typing before the document has opened is stored", async () => {
  const engine = new ReplaceableEngine();
  const store = storeOf(engine);
  store.retainSession();
  await store.setText("Milk.");
  expect(engine.text(NOTE)).toBe("Milk.");
});

test("a page that is left right after the first key has stored it", async () => {
  const { engine, release, store } = await openBlank();
  const write = store.setText("Milk.");
  release();
  await write;
  expect(engine.text(NOTE)).toBe("Milk.");
});

test("the first row stores the document as well", async () => {
  const { engine, store } = await openBlank();
  await store.addRow({ name: "Milk" });
  expect(engine.disk.get(NOTE)?.rows).toHaveLength(1);
  expect(engine.openings).toEqual([false, true]);
});

test("another engine finds the blank document as unstored again", async () => {
  const { engine, store } = await openBlank();
  engine.replace();
  await turns();
  expect(store.getSnapshot()).toMatchObject({ canWrite: true, ready: true });
  expect(engine.disk.size).toBe(0);
  await store.setText("Milk.");
  expect(engine.text(NOTE)).toBe("Milk.");
});

test("another engine that has the document shows it", async () => {
  const { engine, store } = await openBlank();
  engine.store(NOTE, { text: "From the phone." });
  engine.replace();
  await turns();
  expect(store.getSnapshot().text).toBe("From the phone.");
});

test.each(["lost-before", "lost-after"] as const)(
  "an engine lost at the creation (%s) stores the text once",
  async (fate) => {
    const { engine, store } = await openBlank();
    engine.nextCreations.push(fate);
    await Promise.all([store.setText("Milk"), store.setText("Milk.")]);
    expect(engine.text(NOTE)).toBe("Milk.");
    expect(store.getSnapshot()).toMatchObject({
      text: "Milk.",
      unsaved: undefined,
    });
  },
);

test("text whose creation is refused stays in view and is stored later", async () => {
  const { engine, store } = await openBlank();
  engine.nextCreations.push("refused");
  await store.setText("Milk.");
  expect(store.getSnapshot()).toMatchObject({
    text: "Milk.",
    unsaved: "refused",
  });
  await store.setText("Milk. Bread.");
  expect(engine.text(NOTE)).toBe("Milk. Bread.");
  expect(store.getSnapshot().unsaved).toBeUndefined();
});

test.each(["From the phone.", "Milk. Broth."])(
  "a document that somebody else stored (%s) keeps both texts",
  async (other) => {
    const { engine, store } = await openBlank();
    engine.store(NOTE, { text: other });
    await store.setText("Milk. Bread.");
    expect(engine.text(NOTE)).toContain(other);
    expect(engine.text(NOTE)).toContain("Milk. Bread.");
    expect(store.getSnapshot().text).toBe(engine.text(NOTE) ?? "");
  },
);

test("early typing keeps what somebody else stores before its creation", async () => {
  const engine = new ReplaceableEngine();
  const store = storeOf(engine);
  store.retainSession();
  const write = store.setText("Milk.");
  while (engine.openings.length === 0) await Promise.resolve();
  engine.store(NOTE, { text: "From the phone." });
  await write;
  expect(engine.openings).toEqual([false, true]);
  expect(engine.text(NOTE)).toContain("From the phone.");
  expect(engine.text(NOTE)).toContain("Milk.");
});

/** Whose text is so near to the typed one that it could pass for it. */
const OTHER = "milk.";

test.each(["refused", "lost-before"] as const)(
  "a creation that is %s leaves no trace when somebody else creates it next",
  async (fate) => {
    const { engine, store } = await openBlank();
    engine.nextCreations.push(fate);
    // The next look finds nothing, and then somebody else is first.
    engine.onMissing = () => engine.store(NOTE, { text: OTHER });
    await store.setText("Buy milk.");
    if (fate === "refused") await store.setText("Buy milk. Bread.");
    expect(engine.openings).toEqual([false, true, false, true]);
    expect(engine.text(NOTE)).toContain(OTHER);
    expect(engine.text(NOTE)).toContain("Buy ");
  },
);

test("a refused creation leaves no trace when the document is there next", async () => {
  const { engine, store } = await openBlank();
  engine.nextCreations.push("refused");
  await store.setText("Buy milk.");
  engine.store(NOTE, { text: OTHER });
  await store.setText("Buy milk. Bread.");
  expect(engine.text(NOTE)).toContain(OTHER);
  expect(engine.text(NOTE)).toContain("Buy ");
});

test("text whose opening was refused is new to the document", async () => {
  const engine = new ReplaceableEngine();
  engine.refusedOpenings = 1;
  const store = storeOf(engine);
  store.retainSession();
  await store.setText("Buy milk.");
  expect(store.getSnapshot().unsaved).toBe("refused");
  engine.replace();
  await turns();
  expect(engine.openings).toEqual([false, false]);
  engine.store(NOTE, { text: OTHER });
  await store.setText("Buy milk. Bread.");
  expect(engine.text(NOTE)).toContain(OTHER);
  expect(engine.text(NOTE)).toContain("Buy ");
});

test("a stored document is not blank while it opens, or if that is refused", async () => {
  const engine = new ReplaceableEngine();
  engine.store(NOTE, { text: "Milk." });
  engine.refusedOpenings = 1;
  const store = storeOf(engine);
  store.retainSession();
  expect(isOpenEngineDocumentBlank(engine.client, NOTE)).toBe(false);
  await turns();
  expect(store.getSnapshot().ready).toBe(false);
  expect(isOpenEngineDocumentBlank(engine.client, NOTE)).toBe(false);
});

test.each(["refusal", "find"] as const)(
  "a late %s says nothing of the request that came after it",
  async (answer) => {
    const { engine, store } = await openBlank();
    const late = Promise.withResolvers<EngineClientCommandResult>();
    const found = await engine.client.dispatch({
      method: "openDocumentSession",
      params: { createIfMissing: true, localId: "note-2" },
    });
    if (found.kind !== "documentSessionSnapshot")
      throw new Error("No session.");
    const { dispatch } = engine.client;
    engine.client.dispatch = () => late.promise;
    const writes = [store.setText("M")];
    await turns();
    writes.push(store.setText("Milk"));
    engine.client.dispatch = dispatch;
    // The next engine stores the text, and is lost before it can say so.
    engine.nextCreations.push("lost-after");
    engine.replace();
    if (answer === "find") {
      late.resolve({
        ...found,
        snapshot: { ...found.snapshot, created: false },
      });
    } else {
      late.reject(new Error("[INTERNAL] [repo_error] disk failure"));
    }
    await turns();
    expect(engine.text(NOTE)).toBe("Milk");
    engine.store(NOTE, { text: "Milk!" });
    writes.push(store.setText("Milk and bread"));
    await Promise.all(writes);
    expect(engine.text(NOTE)).toBe("Milk! and bread");
  },
);

test("a document with text is reported until it is stored", async () => {
  const engine = new ReplaceableEngine();
  const place = { containerId: "c-2", documentId: "server-1" };
  const store = storeOf(engine, { ...FIRST_WRITE, ...place });
  const reported = () => readEngineUnstoredDocuments(engine.client);
  const changes: unknown[] = [];
  subscribeEngineUnsavedDocuments(engine.client, () =>
    changes.push(reported()),
  );
  const release = store.retainSession();
  await turns();
  expect(reported()).toEqual([]);
  engine.nextCreations.push("refused");
  const write = store.setText("M");
  const unstored = [{ ...place, documentKind: "note", localId: NOTE }];
  expect(reported()).toEqual(unstored);
  await write;
  release();
  await turns();
  expect(reported()).toEqual(unstored);
  store.retainSession();
  await store.setText("Milk");
  expect(reported()).toEqual([]);
  expect(changes.at(-1)).toEqual([]);
  // One that was stored and is deleted now can never be stored again.
  engine.disk.delete(NOTE);
  await store.setText("Milk and bread");
  expect(store.getSnapshot().unsaved).toBe("deleted");
  expect(reported()).toEqual([]);

  // Only a document that waits for its first write is missing in every list.
  const other = getOrCreateEngineDocumentStore(
    engine.client,
    "note-2",
    makeDocumentsRuntime(),
  );
  engine.nextCreations.push("refused");
  await other.setText("Bread");
  expect(other.getSnapshot().unsaved).toBe("refused");
  expect(reported()).toEqual([]);
});

test("a document with an unsaved field is not blank", async () => {
  const { engine, store } = await openBlank();
  engine.nextCreations.push("refused");
  await store.setStructuredFields("contact", { name: "Ada" });
  expect(store.getSnapshot().unsaved).toBe("refused");
  engine.replace();
  await turns();
  expect(engine.openings).toEqual([false, true, false]);
  expect(isOpenEngineDocumentBlank(engine.client, NOTE)).toBe(false);
});

test("a document deleted while it is open is not created by typing", async () => {
  const { engine, store } = await openBlank();
  await store.setText("Milk.");
  engine.disk.delete(NOTE);
  await store.setText("Milk. Bread.").catch(() => undefined);
  await store.setText("Milk. Bread. Eggs.").catch(() => undefined);
  await store.addRow({ name: "Milk" }).catch(() => undefined);
  expect(engine.disk.size).toBe(0);
  expect(store.getSnapshot()).toMatchObject({
    text: "Milk. Bread. Eggs.",
    unsaved: "deleted",
  });
});

test.each([FIRST_WRITE, {}, { initialText: "Milk" }])(
  "a document deleted after it was closed is not created again: %j",
  async (first) => {
    const engine = new ReplaceableEngine();
    const store = storeOf(engine, first);
    // A listener keeps the store when its session is closed.
    store.subscribe(() => undefined);
    const release = store.retainSession();
    await turns();
    await store.setText("Milk.");
    release();
    await turns();
    engine.disk.delete(NOTE);
    store.joinOpen(FIRST_WRITE);
    store.retainSession();
    await turns();
    await store.setText("Milk. Bread.").catch(() => undefined);
    expect(engine.disk.size).toBe(0);
    expect(store.getSnapshot().text).toBe("Milk. Bread.");
  },
);

test("a page that creates a deleted document gets none of its first text", async () => {
  const engine = new ReplaceableEngine();
  const store = storeOf(engine, { initialText: "Milk" });
  store.subscribe(() => undefined);
  const release = store.retainSession();
  await turns();
  release();
  await turns();
  engine.disk.delete(NOTE);
  store.joinOpen({ initialText: "" });
  store.retainSession();
  await turns();
  expect(engine.text(NOTE)).toBe("");
});

test("only a document that is known to be unstored is created", () => {
  const create = { requestId: 7, type: "create-requested" } as const;
  const from = (state: EngineDocumentSessionState) =>
    transitionEngineDocumentSession(state, create);
  expect(from({ status: "unstored" }).state).toMatchObject({
    creating: true,
    status: "opening",
  });
  // The page was left in between, so this has to look again.
  const reopened = from({ status: "idle" });
  expect(reopened.effect).toEqual({ kind: "dispatch-open", requestId: 7 });
  expect(reopened.state).not.toHaveProperty("creating");
  expect(from({ status: "gone" }).state).toEqual({ status: "gone" });
});

test("an opener that wants the document created gets it", async () => {
  const { engine } = await openBlank();
  const same = storeOf(engine, {});
  same.joinOpen({});
  expect(await same.ensureInitialized()).toBe(true);
  expect(engine.disk.has(NOTE)).toBe(true);
});

test("without the option the document is created when it opens", async () => {
  const engine = new ReplaceableEngine();
  const store = storeOf(engine, {});
  store.retainSession();
  await turns();
  expect(engine.openings).toEqual([true]);
  expect(engine.disk.has(NOTE)).toBe(true);
});
