import { expect, test } from "bun:test";
import { createEngineClient, EngineClosedError } from "../../engine";
import { getOrCreateEngineDocumentStore } from "./engineDocumentStore";
import { makeDocumentsRuntime } from "./replaceableEngine.testUtils";

const CLOSED = [expect.any(EngineClosedError)];

/** A note whose engine holds every command until `answer` is called. */
function openNoteOverSlowEngine(
  options?: Parameters<typeof getOrCreateEngineDocumentStore>[3],
) {
  let answer: (error: Error) => void = () => undefined;
  const client = createEngineClient({
    execute: () =>
      new Promise((_resolve, reject) => {
        answer = reject;
      }),
  });
  const runtime = makeDocumentsRuntime();
  const logged: unknown[] = [];
  const store = getOrCreateEngineDocumentStore(
    client,
    "note-1",
    {
      ...runtime,
      util: {
        ...runtime.util,
        logError: (_message, error) => void logged.push(error),
      },
    },
    options,
  );
  return { answer: (error: Error) => answer(error), client, logged, store };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("a note that is only shown logs nothing if its engine was closed on purpose", async () => {
  const { client, logged, store } = openNoteOverSlowEngine();
  await client.close();
  store.retainSession();
  await settle();
  expect(await store.ensureInitialized({ nothingToLose: true })).toBe(false);
  expect(logged).toEqual([]);
});

test("neither the check of its files nor a sync of a shown note is logged", async () => {
  const { client, logged, store } = openNoteOverSlowEngine();
  await client.close();
  store.retainSession();
  await store.checkHeldAttachments();
  expect(await store.requestRemoteSyncAndWait()).toBe(false);
  expect(logged).toEqual([]);
});

test("a caller that may have something to save is logged by default", async () => {
  const { client, logged, store } = openNoteOverSlowEngine();
  await client.close();
  store.retainSession();
  expect(await store.ensureInitialized()).toBe(false);
  expect(logged).toEqual(CLOSED);
});

test("text typed into a note whose engine was closed is logged as lost", async () => {
  const { client, logged, store } = openNoteOverSlowEngine();
  await client.close();
  store.retainSession();
  await store.setText("Typed too late");
  expect(logged).toEqual(CLOSED);
});

test.each([
  ["text", { initialText: "From a template" }],
  ["rows", { initialRows: [{ done: "no" }] }],
  ["fields", { initialStructuredFields: { place: "Bern" } }],
])(
  "a new note whose initial %s cannot be stored is logged",
  async (_, options) => {
    const { client, logged, store } = openNoteOverSlowEngine(options);
    await client.close();
    store.retainSession();
    await settle();
    expect(logged).toEqual(CLOSED);
  },
);

test("a note that the engine refuses to open logs why", async () => {
  const { answer, logged, store } = openNoteOverSlowEngine();
  store.retainSession();
  const refusal = new Error("The engine refused it.");
  answer(refusal);
  await settle();
  expect(logged).toEqual([refusal]);
});
