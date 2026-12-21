import { expect, test } from "bun:test";
import type { DocumentsRuntime } from "../../workflows/shared/shellRuntimeTypes";
import { getOrCreateEngineDocumentStore } from "./engineDocumentStore";
import {
  makeDocumentsRuntime,
  ReplaceableEngine,
} from "./replaceableEngine.testUtils";

function pageIn(
  organizationId: string,
  documentContainerId: string | null,
): DocumentsRuntime {
  const runtime = makeDocumentsRuntime();
  return {
    ...runtime,
    auth: { ...runtime.auth, organizationId },
    state: { ...runtime.state, documentContainerId },
  };
}

async function openInBobsOrg(folder: string | null) {
  const engine = new ReplaceableEngine();
  engine.folder = folder;
  const store = getOrCreateEngineDocumentStore(
    engine.client,
    "note",
    pageIn("bobs-org", null),
  );
  store.retainSession();
  expect(await store.ensureInitialized()).toBe(true);
  return { engine, store };
}

test("a note without a folder stays out of the next organization's root", async () => {
  const { engine, store } = await openInBobsOrg(null);
  store.updateRuntime(pageIn("own-org", "own-root"));
  await store.setStructuredFields("contact", { name: "Ada" });
  expect(engine.saves).toHaveLength(1);
  expect(engine.saves[0]).not.toHaveProperty("containerId");
});

test("nor does it go there when it is opened again", async () => {
  const { engine, store } = await openInBobsOrg(null);
  engine.isRunning = false;
  engine.forgetSessions();
  const typed = store.setText("One.");
  await Bun.sleep(5);
  store.joinOpen({ containerId: "own-root" });
  store.updateRuntime(pageIn("own-org", "own-root"));
  engine.replace();
  await typed;
  expect(engine.openedIn.at(-1)).toBe("own-root");
  await store.setStructuredFields("contact", { name: "Ada" });
  expect(engine.saves).toHaveLength(1);
  expect(engine.saves[0]).not.toHaveProperty("containerId");
});

test("a note with a folder keeps that one", async () => {
  const { engine, store } = await openInBobsOrg("bobs-root");
  store.updateRuntime(pageIn("own-org", "own-root"));
  await store.setStructuredFields("contact", { name: "Ada" });
  expect(engine.saves).toMatchObject([{ containerId: "bobs-root" }]);
});

test("a note that is not stored yet takes the root once it is known", async () => {
  const engine = new ReplaceableEngine();
  const store = getOrCreateEngineDocumentStore(
    engine.client,
    "note",
    pageIn("bobs-org", null),
  );
  store.updateRuntime(pageIn("bobs-org", "bobs-root"));
  engine.folder = "bobs-root";
  await store.setStructuredFields("contact", { name: "Ada" });
  expect(engine.openedIn).toEqual(["bobs-root"]);
});
