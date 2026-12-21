import { expect, test } from "bun:test";
import type { EngineClient } from "../../engine";
import {
  fileDocumentWhenFolderIsKnown,
  setUnfiledDocumentFolder,
} from "./engineUnfiledDocuments";

type Command = Parameters<EngineClient["dispatch"]>[0];

/** An engine that holds `folders`: the folder of each document, or null. */
function createEngine(folders: Map<string, string | null>) {
  const errors: string[] = [];
  const uploaded = new Set<string>();
  let afterLook: (() => void) | null = null;
  let failNext = false;
  const client = {
    async dispatch(command: Command) {
      if (command.method === "loadDocumentSummary") {
        const { localId } = command;
        const containerId = folders.get(localId);
        const documentId = uploaded.has(localId) ? `remote-${localId}` : null;
        const answer = {
          document:
            containerId === undefined
              ? null
              : { containerId, documentId, localId },
          kind: "documentSummary",
        };
        const change = afterLook;
        afterLook = null;
        change?.();
        return answer;
      }
      if (command.method !== "relinkDocument")
        throw new Error(`unexpected command: ${command.method}`);
      if (failNext) {
        failNext = false;
        throw new Error("busy");
      }
      const { localId = "", targetContainerId = "" } = command.params;
      if (folders.get(localId) !== null)
        throw new Error("cannot link an unsynced document to two folders");
      folders.set(localId, targetContainerId);
      return { kind: "documentRelinked", result: {} };
    },
  } as unknown as EngineClient;
  const logError = (message: string) => void errors.push(message);
  const knowNow = (organizationId: string | null, containerId: string | null) =>
    setUnfiledDocumentFolder(
      client,
      {
        containerId,
        isOwn: organizationId === null || organizationId === "own-org",
        organizationId,
      },
      logError,
    );
  return {
    afterNextLook(change: () => void) {
      afterLook = change;
    },
    client,
    errors,
    uploaded,
    failNextRelink() {
      failNext = true;
    },
    async make(localId: string, organizationId: string | null) {
      folders.set(localId, null);
      fileDocumentWhenFolderIsKnown(
        client,
        { localId, organizationId },
        logError,
      );
      await Bun.sleep(0);
    },
    async settle() {
      await Bun.sleep(0);
    },
    async stop() {
      setUnfiledDocumentFolder(client, null, logError);
      await Bun.sleep(0);
    },
    /** Says where documents go without waiting for what follows. */
    knowNow,
    async know(organizationId: string | null, containerId: string | null) {
      knowNow(organizationId, containerId);
      await Bun.sleep(0);
    },
  };
}

test("a document waits for the root of the organization it was made in", async () => {
  const folders = new Map<string, string | null>();
  const engine = createEngine(folders);
  await engine.know("bobs-org", null);
  await engine.make("note", "bobs-org");
  expect(folders.get("note")).toBeNull();
  await engine.know("own-org", "own-root");
  expect(folders.get("note")).toBeNull();
  await engine.know("bobs-org", "bobs-root");
  expect(folders.get("note")).toBe("bobs-root");
});

test("a document made just after the root became known is filed at once", async () => {
  const folders = new Map<string, string | null>();
  const engine = createEngine(folders);
  await engine.know("bobs-org", "bobs-root");
  await engine.make("note", "bobs-org");
  expect(folders.get("note")).toBe("bobs-root");
});

test("a document that the user filed or deleted meanwhile is left alone", async () => {
  const folders = new Map<string, string | null>();
  const engine = createEngine(folders);
  await engine.make("filed", "bobs-org");
  await engine.make("deleted", "bobs-org");
  folders.set("filed", "a-subfolder");
  folders.delete("deleted");
  await engine.know("bobs-org", "bobs-root");
  expect([...folders]).toEqual([["filed", "a-subfolder"]]);
  expect(engine.errors).toEqual([]);
});

test("a document filed and uploaded, then taken out again, is left alone", async () => {
  const folders = new Map<string, string | null>();
  const engine = createEngine(folders);
  await engine.make("note", "bobs-org");
  engine.uploaded.add("note");
  await engine.know("bobs-org", "bobs-root");
  expect(folders.get("note")).toBeNull();
});

test("a document that another tab files at the same time keeps that folder", async () => {
  const folders = new Map<string, string | null>();
  const engine = createEngine(folders);
  await engine.make("note", "bobs-org");
  engine.afterNextLook(() => folders.set("note", "a-subfolder"));
  await engine.know("bobs-org", "bobs-root");
  await engine.know("bobs-org", "bobs-root");
  expect(folders.get("note")).toBe("a-subfolder");
});

test("switching back and forth before the root is known files it once", async () => {
  const folders = new Map<string, string | null>();
  const engine = createEngine(folders);
  await engine.know("bobs-org", null);
  await engine.make("first", "bobs-org");
  await engine.know("own-org", "own-root");
  await engine.make("own", "own-org");
  await engine.know("bobs-org", null);
  await engine.make("second", "bobs-org");
  await engine.know("own-org", "own-root");
  await engine.know("bobs-org", "bobs-root");
  folders.set("first", "a-subfolder");
  await engine.know("own-org", "own-root");
  await engine.know("bobs-org", "bobs-root");
  expect([...folders]).toEqual([
    ["first", "a-subfolder"],
    ["own", "own-root"],
    ["second", "bobs-root"],
  ]);
});

test("a failure keeps the document and is tried again", async () => {
  const folders = new Map<string, string | null>();
  const engine = createEngine(folders);
  await engine.make("note", "bobs-org");
  engine.failNextRelink();
  await engine.know("bobs-org", "bobs-root");
  expect(folders.get("note")).toBeNull();
  expect(engine.errors).toHaveLength(1);
  await engine.know("bobs-org", "bobs-root");
  expect(folders.get("note")).toBe("bobs-root");
});

test("a document that cannot be filed is reported once", async () => {
  const folders = new Map<string, string | null>();
  const engine = createEngine(folders);
  await engine.make("note", "bobs-org");
  for (let attempt = 0; attempt < 3; attempt += 1) {
    engine.failNextRelink();
    await engine.know("bobs-org", "bobs-root");
  }
  expect(engine.errors).toHaveLength(1);
  await engine.know("bobs-org", "bobs-root");
  expect(folders.get("note")).toBe("bobs-root");
});

test("an error while the session ends does not hide a later one", async () => {
  const folders = new Map<string, string | null>();
  const engine = createEngine(folders);
  await engine.make("note", "bobs-org");
  engine.afterNextLook(() => {
    void engine.stop();
    throw new Error("the engine is gone");
  });
  await engine.know("bobs-org", "bobs-root");
  expect(engine.errors).toEqual([]);
  engine.failNextRelink();
  await engine.know("bobs-org", "bobs-root");
  expect(engine.errors).toHaveLength(1);
});

test("a root that is replaced during the look takes no document", async () => {
  const folders = new Map<string, string | null>();
  const engine = createEngine(folders);
  await engine.make("note", "bobs-org");
  engine.afterNextLook(() => engine.knowNow("bobs-org", null));
  await engine.know("bobs-org", "stale-root");
  expect(folders.get("note")).toBeNull();

  engine.afterNextLook(() => engine.knowNow("bobs-org", "bobs-root"));
  await engine.know("bobs-org", "stale-root");
  await engine.settle();
  expect(folders.get("note")).toBe("bobs-root");
});

test("a root that is dropped before a switch takes no document", async () => {
  const folders = new Map<string, string | null>();
  const engine = createEngine(folders);
  await engine.make("note", "bobs-org");
  engine.afterNextLook(() => {
    engine.knowNow("bobs-org", null);
    engine.knowNow("own-org", "own-root");
  });
  await engine.know("bobs-org", "stale-root");
  expect(folders.get("note")).toBeNull();
  await engine.know("bobs-org", "bobs-root");
  expect(folders.get("note")).toBe("bobs-root");
});

test("a session that ended during the look reports nothing, and files only if the new binding knows its folder", async () => {
  for (const [fails, nextOrg, nextRoot, expected] of [
    [false, "own-org", "own-root", null],
    [true, "own-org", "own-root", null],
    [false, "bobs-org", "bobs-root-2", "bobs-root-2"],
    [true, "bobs-org", "bobs-root-2", "bobs-root-2"],
  ] as const) {
    const folders = new Map<string, string | null>();
    const engine = createEngine(folders);
    await engine.make("note", "bobs-org");
    engine.afterNextLook(() => {
      void engine.stop();
      engine.knowNow(nextOrg, nextRoot);
      if (fails) throw new Error("the engine is gone");
    });
    await engine.know("bobs-org", "bobs-root");
    await engine.settle();
    expect(folders.get("note")).toBe(expected);
    expect(engine.errors).toEqual([]);
    if (expected === null) {
      await engine.know("bobs-org", "bobs-root");
      expect(folders.get("note")).toBe("bobs-root");
    }
  }
});

test("a document made before any session goes to the user's own root only", async () => {
  const folders = new Map<string, string | null>();
  const engine = createEngine(folders);
  await engine.make("note", null);
  await engine.know("bobs-org", "bobs-root");
  expect(folders.get("note")).toBeNull();
  await engine.know("own-org", "own-root");
  expect(folders.get("note")).toBe("own-root");
});

test("a switch during the look keeps its org, and signing into own org replaces a pre-sign-in local root", async () => {
  for (const [org, firstRoot, expected] of [
    ["bobs-org", "bobs-root", "bobs-root"],
    [null, "local-root", "own-root"],
  ] as const) {
    const folders = new Map<string, string | null>();
    const engine = createEngine(folders);
    await engine.make("note", org);
    engine.afterNextLook(() => engine.knowNow("own-org", "own-root"));
    await engine.know(org, firstRoot);
    await engine.settle();
    expect(folders.get("note")).toBe(expected);
    expect(engine.errors).toEqual([]);
  }
});

test("a document waits again when its session ends during the look", async () => {
  const folders = new Map<string, string | null>();
  const engine = createEngine(folders);
  await engine.make("note", "bobs-org");
  engine.afterNextLook(() => void engine.stop());
  await engine.know("bobs-org", "bobs-root");
  expect(folders.get("note")).toBeNull();
  expect(engine.errors).toEqual([]);
  await engine.know("bobs-org", "bobs-root");
  expect(folders.get("note")).toBe("bobs-root");
});
