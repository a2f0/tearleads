import { expect, test } from "bun:test";
import { createEngineClient, EngineClosedError } from "../../engine";
import { getOrCreateEngineDocumentStore } from "./engineDocumentStore";
import { makeDocumentsRuntime } from "./replaceableEngine.testUtils";

/** A note whose engine holds every command until `answer` is called. */
function openNoteOverSlowEngine() {
  let answer: (error: Error) => void = () => undefined;
  const client = createEngineClient({
    execute: () =>
      new Promise((_resolve, reject) => {
        answer = reject;
      }),
  });
  const runtime = makeDocumentsRuntime();
  const logged: unknown[] = [];
  const store = getOrCreateEngineDocumentStore(client, "note-1", {
    ...runtime,
    util: {
      ...runtime.util,
      logError: (_message, error) => void logged.push(error),
    },
  });
  return { answer: (error: Error) => answer(error), client, logged, store };
}

test("a note that opens as its engine is closed on purpose logs no error", async () => {
  const { client, logged, store } = openNoteOverSlowEngine();
  await client.close();
  expect(await store.ensureInitialized()).toBe(false);
  expect(logged).toEqual([]);
  await expect(client.dispatch({ method: "version" })).rejects.toBeInstanceOf(
    EngineClosedError,
  );
});

test("a note that the engine refuses to open logs why", async () => {
  const { answer, logged, store } = openNoteOverSlowEngine();
  const opened = store.ensureInitialized();
  const refusal = new Error("The engine refused it.");
  answer(refusal);
  expect(await opened).toBe(false);
  expect(logged).toEqual([refusal]);
});
