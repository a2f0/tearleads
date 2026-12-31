import { afterEach, beforeAll, expect, test } from "bun:test";
import { createEngineClient, createWorkerEngineTransport } from "../../engine";
import { createCoLocatedRustEngineCoordinator } from "../../sqlite/engine-worker/coLocatedRustEngineCoordinator";
import { createInMemoryEngineBlobStore } from "../../sqlite/engine-worker/coLocatedRustEngineWorker";
import {
  LocalBroadcastHub,
  TestLockManager,
  waitUntil,
} from "../../sqlite/engine-worker/tests/coLocatedEngine.testUtils";
import {
  compileEngineWasm,
  createSharedDatabaseBackend,
  InProcessRustEngineWorker,
} from "../../sqlite/engine-worker/tests/inProcessRustEngineWorker.testUtils";
import { getOrCreateEngineDocumentStore } from "./engineDocumentStore";
import { makeDocumentsRuntime } from "./replaceableEngine.testUtils";

const NOTE = "note-1";
const FOLDER = "c-1";

let wasmModule: WebAssembly.Module;
beforeAll(async () => {
  wasmModule = await compileEngineWasm();
});

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

/** Tabs of one browser: one lock, one channel and one database. */
function browser() {
  const hub = new LocalBroadcastHub();
  const locks = new TestLockManager();
  const backend = createSharedDatabaseBackend();
  const blobs = createInMemoryEngineBlobStore();
  const workers: InProcessRustEngineWorker[] = [];
  const openTab = async (tabId: string) => {
    const coordinator = createCoLocatedRustEngineCoordinator({
      createBroadcastChannel: (name) => hub.create(name),
      createWorker: () => {
        const worker = new InProcessRustEngineWorker(
          wasmModule,
          backend,
          blobs,
        );
        workers.push(worker);
        return worker;
      },
      locks,
      openOptions: {
        cipher: "chacha20",
        dbName: "engine-replaced",
        key: "d".repeat(64),
        persistence: "memory",
        runtimePeerSeed: "engine-replaced-seed",
        scopeKey: "scope-1",
      },
      retryBaseDelayMs: 1,
      tabId,
    });
    const client = createEngineClient(createWorkerEngineTransport(coordinator));
    let restarts = 0;
    client.onEngineRestart?.(() => {
      restarts += 1;
    });
    closers.push(async () => {
      await client.close();
      await coordinator.close();
    });
    coordinator.start();
    await waitUntil(() =>
      ["follower", "leader"].includes(coordinator.getState().status),
    );
    return { client, coordinator, restarts: () => restarts };
  };
  return { openTab, workers };
}
type Tab = Awaited<ReturnType<ReturnType<typeof browser>["openTab"]>>;

async function openNote({ client }: Tab, text: string) {
  await client.dispatch({
    method: "upsertContainer",
    params: { displayName: "Notes", id: FOLDER, organizationId: "org-1" },
  });
  const store = getOrCreateEngineDocumentStore(
    client,
    NOTE,
    makeDocumentsRuntime(),
    { containerId: FOLDER, initialDocumentKind: "note" },
  );
  store.retainSession();
  expect(await store.ensureInitialized()).toBe(true);
  await store.setText(text);
  return store;
}

async function storedText({ client }: Tab): Promise<string> {
  const result = await client.dispatch({
    method: "openDocumentSession",
    params: { createIfMissing: false, localId: NOTE },
  });
  if (result.kind !== "documentSessionSnapshot") throw new Error(result.kind);
  return result.snapshot.text;
}

test("a note stays editable when the tab with the engine is closed", async () => {
  const { openTab, workers } = browser();
  const first = await openTab("first");
  const second = await openTab("second");
  const store = await openNote(second, "One.");

  await first.coordinator.close();
  await store.setText("One. Two.");
  await store.setText("One. Two. Three.");

  expect(workers).toHaveLength(2);
  expect(store.getSnapshot()).toMatchObject({ text: "One. Two. Three." });
  expect(store.getSnapshot().unsaved).toBeUndefined();
  expect(await storedText(second)).toBe("One. Two. Three.");
  expect([first.restarts(), second.restarts()]).toEqual([0, 1]);
});

test("a note in a third tab goes on with the second tab's engine", async () => {
  const { openTab } = browser();
  const first = await openTab("first");
  const second = await openTab("second");
  const third = await openTab("third");
  const store = await openNote(third, "One.");

  await first.coordinator.close();
  await store.setText("One. Two.");

  expect(second.coordinator.getState().status).toBe("leader");
  expect(third.coordinator.getState().status).toBe("follower");
  expect(await storedText(second)).toBe("One. Two.");
  expect(third.restarts()).toBe(1);
});

test("edits on their way when the engine crashes are stored once", async () => {
  const { openTab, workers } = browser();
  const only = await openTab("only");
  const store = await openNote(only, "One.");

  const edits = ["One. Two.", "One. Two. Three.", "One. Two. Three. Four."].map(
    (text) => store.setText(text),
  );
  await Promise.resolve();
  workers[0]?.crash();
  await Promise.all(edits);

  expect(workers).toHaveLength(2);
  expect(await storedText(only)).toBe("One. Two. Three. Four.");
  expect(store.getSnapshot()).toMatchObject({ text: "One. Two. Three. Four." });
  expect(only.restarts()).toBe(1);
});

test("another tab's edits still arrive after the engine was replaced", async () => {
  const { openTab } = browser();
  const first = await openTab("first");
  const second = await openTab("second");
  const third = await openTab("third");
  const mine = await openNote(third, "List.");
  const theirs = getOrCreateEngineDocumentStore(
    second.client,
    NOTE,
    makeDocumentsRuntime(),
  );
  theirs.retainSession();
  await theirs.ensureInitialized();

  await first.coordinator.close();
  await theirs.setText("Monday: List.");
  await waitUntil(() => mine.getSnapshot().text === "Monday: List.");
  await mine.setText("Monday: List. Milk.");
  await waitUntil(() => theirs.getSnapshot().text === "Monday: List. Milk.");

  expect(await storedText(second)).toBe("Monday: List. Milk.");
});

test("views are read again from the new engine", async () => {
  const { openTab } = browser();
  const first = await openTab("first");
  const second = await openTab("second");
  await openNote(second, "One.");
  second.client.subscribe("explorer", () => undefined);
  await waitUntil(
    () => second.client.getSnapshot("explorer").status === "ready",
  );
  const before = second.client.getSnapshot("explorer");

  await first.coordinator.close();
  await waitUntil(() => {
    const now = second.client.getSnapshot("explorer");
    return now.status === "ready" && now !== before;
  });
  expect(second.client.getSnapshot("explorer").state?.containers).toHaveLength(
    1,
  );
});

test("restore, relink, and kind-save finish across a real engine worker crash", async () => {
  const { openTab, workers } = browser();
  const only = await openTab("only");
  const store = await openNote(only, "Before.");
  await only.client.dispatch({
    method: "upsertContainer",
    params: { displayName: "Archive", id: "c-2", organizationId: "org-1" },
  });

  const restorePromise = store.restoreContent({
    rows: [{ fields: { done: "no" }, id: "old-row-1" }],
    structuredFields: {},
    text: "Restored.",
  });
  await Promise.resolve();
  workers[0]?.crash();
  expect(await restorePromise).toBe(true);
  expect(await storedText(only)).toBe("Restored.");
  expect(store.getSnapshot().rows).toHaveLength(1);
  expect(store.getSnapshot().rows[0]?.fields).toEqual({ done: "no" });

  const relinkPromise = store.relink({
    accessEpoch: 1,
    containerId: "c-2",
    documentId: null,
    localId: NOTE,
  });
  await Promise.resolve();
  workers[1]?.crash();
  const moved = await relinkPromise;
  expect(moved).toMatchObject({ containerId: "c-2", id: NOTE });

  const savePromise = store.setStructuredFields("contact", { name: "Ada" });
  await Promise.resolve();
  workers[2]?.crash();
  await savePromise;
  const raw = await only.client.dispatch({
    localId: NOTE,
    method: "readDocument",
  });
  expect(raw.kind).toBe("documentRead");
  if (raw.kind === "documentRead") {
    expect(raw.document.fields).toMatchObject({ name: "Ada" });
  }
  expect(store.getSnapshot().unsaved).toBeUndefined();

  // Structured contact restore verifies against raw fields (not padded projection).
  const contact = getOrCreateEngineDocumentStore(
    only.client,
    "contact-1",
    makeDocumentsRuntime(),
    { containerId: FOLDER, initialDocumentKind: "contact" },
  );
  contact.retainSession();
  expect(await contact.ensureInitialized()).toBe(true);
  await contact.setStructuredFields("contact", { firstName: "Grace" });
  const restoreContact = contact.restoreContent({
    rows: [],
    structuredFields: { firstName: "Ada" },
    text: "Bio.",
  });
  await Promise.resolve();
  workers[3]?.crash();
  expect(await restoreContact).toBe(true);
  expect(contact.getSnapshot()).toMatchObject({
    documentKind: "contact",
    structuredFields: { firstName: "Ada" },
    text: "Bio.",
  });
});
