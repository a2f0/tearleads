import { expect, test } from "bun:test";
import { createEngineClient, EngineClosedError } from "../../engine";
import { getOrCreateEngineDocumentStore } from "./engineDocumentStore";
import { makeDocumentsRuntime } from "./replaceableEngine.testUtils";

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

test("a note that is to open after its engine was closed logs no error", async () => {
  const { client, logged, store } = openNoteOverSlowEngine();
  await client.close();
  expect(await store.ensureInitialized()).toBe(false);
  expect(logged).toEqual([]);
  await expect(client.dispatch({ method: "version" })).rejects.toBeInstanceOf(
    EngineClosedError,
  );
});

test("text typed into a note whose engine was closed is logged as lost", async () => {
  const { client, logged, store } = openNoteOverSlowEngine();
  await client.close();
  await store.setText("Typed too late");
  expect(logged).toEqual([expect.any(EngineClosedError)]);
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
    expect(await store.ensureInitialized()).toBe(false);
    expect(logged).toEqual([expect.any(EngineClosedError)]);
  },
);

test("a note that the engine refuses to open logs why", async () => {
  const { answer, logged, store } = openNoteOverSlowEngine();
  const opened = store.ensureInitialized();
  const refusal = new Error("The engine refused it.");
  answer(refusal);
  expect(await opened).toBe(false);
  expect(logged).toEqual([refusal]);
});
