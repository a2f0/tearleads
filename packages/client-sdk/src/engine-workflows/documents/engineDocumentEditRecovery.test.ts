import { expect, spyOn, test } from "bun:test";
import { resolve } from "node:path";
import type {
  EngineDocumentSessionEdit,
  EngineDocumentSessionSnapshot,
} from "@tearleads/core/engine-wasm";
import { toFingerprint } from "@tearleads/crypto";
import { remainingDocumentEdit } from "./engineDocumentEditRecovery";
import { getOrCreateEngineDocumentStore } from "./engineDocumentStore";
import {
  createDocumentStoreLifecycle,
  createInitialStoreState,
} from "./engineDocumentStoreLifecycle";
import { createEngineDocumentWriter } from "./engineDocumentWrites";
import {
  makeDocumentsRuntime,
  ReplaceableEngine,
} from "./replaceableEngine.testUtils";

/** A file that an edit attaches. */
const file = (slotId: string, content: string) => ({
  data: new TextEncoder().encode(content),
  mimeType: null,
  name: "a.txt",
  slotId,
});

/** The same file as the document has it. */
const heldFile = async (slotId: string, content: string) => {
  const { data, ...attachment } = file(slotId, content);
  return {
    ...attachment,
    byteLength: data.byteLength,
    contentSha256: await toFingerprint(data),
  };
};

/** The document as the next engine reads it. */
const session = async (deferInitialUpdate = false) =>
  ({
    attachments: [await heldFile("slot-1", "one")],
    deferInitialUpdate,
    icon: "lucide:star",
    rows: [{ fields: { title: "One", unit: "kg" }, id: "row-1" }],
    structuredFields: { city: "Bern" },
    text: "Milk.",
  }) as unknown as EngineDocumentSessionSnapshot;

const stored: ReadonlyArray<readonly [string, EngineDocumentSessionEdit]> = [
  ["text", { kind: "setText", text: "Milk." }],
  ["a field", { key: "city", kind: "setField", value: "Bern" }],
  ["a removed field", { key: "zip", kind: "setField", value: null }],
  ["fields", { kind: "patchFields", patch: { city: "Bern", zip: null } }],
  ["an icon", { icon: "lucide:star", kind: "setIcon" }],
  ["a row", { fields: { title: "One" }, kind: "upsertRow", rowId: "row-1" }],
  ["a deleted row", { kind: "deleteRow", rowId: "row-2" }],
  ["a file", { attachments: [file("slot-1", "x")], kind: "addAttachments" }],
  [
    "another file in its place",
    { attachment: file("slot-1", "one"), kind: "replaceAttachment" },
  ],
  ["a removed file", { kind: "removeAttachments", slotIds: ["slot-2"] }],
];

test.each(stored)("nothing is left of %s that was stored", async (_, edit) => {
  const snapshot = await session();
  expect(await remainingDocumentEdit(edit, snapshot)).toBeNull();
  const edits = [edit, edit];
  expect(
    await remainingDocumentEdit({ edits, kind: "batch" }, snapshot),
  ).toBeNull();
});

const missing: ReadonlyArray<readonly [string, EngineDocumentSessionEdit]> = [
  ["text", { kind: "setText", text: "Milk. Bread." }],
  ["a field", { key: "city", kind: "setField", value: "Basel" }],
  ["an icon", { icon: null, kind: "setIcon" }],
  ["a row", { fields: { title: "Two" }, kind: "upsertRow", rowId: "row-1" }],
  ["a deleted row", { kind: "deleteRow", rowId: "row-1" }],
  [
    "another file in its place",
    { attachment: file("slot-1", "two"), kind: "replaceAttachment" },
  ],
  [
    "another name for the same file",
    {
      attachment: { ...file("slot-1", "one"), name: "b.txt" },
      kind: "replaceAttachment",
    },
  ],
  [
    "another type for the same file",
    {
      attachment: { ...file("slot-1", "one"), mimeType: "text/plain" },
      kind: "replaceAttachment",
    },
  ],
];

test.each(missing)("%s that was not stored is sent again", async (_, edit) => {
  expect(await remainingDocumentEdit(edit, await session())).toEqual(edit);
});

test("only the missing part of an edit is sent again", async () => {
  const snapshot = await session();
  const left = (edit: EngineDocumentSessionEdit) =>
    remainingDocumentEdit(edit, snapshot);
  expect(
    await left({ kind: "patchFields", patch: { city: "Bern", zip: "3000" } }),
  ).toEqual({ kind: "patchFields", patch: { zip: "3000" } });
  expect(
    await left({
      attachments: [file("slot-1", "one"), file("slot-2", "two")],
      kind: "addAttachments",
    }),
  ).toEqual({ attachments: [file("slot-2", "two")], kind: "addAttachments" });
  expect(
    await left({ kind: "removeAttachments", slotIds: ["slot-1", "slot-2"] }),
  ).toEqual({ kind: "removeAttachments", slotIds: ["slot-1"] });
});

test("a document that still waits for its file is sent with the stored one", async () => {
  const replaced: EngineDocumentSessionEdit = {
    attachment: file("slot-1", "one"),
    kind: "replaceAttachment",
    settleDeferredInitialUpdate: true,
  };
  expect(await remainingDocumentEdit(replaced, await session(true))).toEqual(
    replaced,
  );
  expect(await remainingDocumentEdit(replaced, await session())).toBeNull();
  const added: EngineDocumentSessionEdit = {
    attachments: [file("slot-1", "one")],
    kind: "addAttachments",
    settleDeferredInitialUpdate: true,
  };
  expect(await remainingDocumentEdit(added, await session(true))).toEqual({
    ...added,
    attachments: [],
  });
});

test("edit recovery bundles without pulling in page-WASM transport", async () => {
  const build = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "engineDocumentEditRecovery.ts")],
    minify: false,
    target: "browser",
  });
  expect(build.success).toBe(true);
  const bundled = await Promise.all(build.outputs.map((out) => out.text()));
  expect(bundled.join("\n")).not.toContain("defaultCoreTransport");
});

function pauseFirstDigest() {
  const realDigest = crypto.subtle.digest.bind(crypto.subtle);
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  const spy = spyOn(crypto.subtle, "digest").mockImplementation(
    async (algorithm, data) => {
      calls += 1;
      const result = await realDigest(algorithm, data);
      if (calls === 1) {
        started.resolve();
        await gate.promise;
      }
      return result;
    },
  );
  return {
    calls: () => calls,
    release: () => gate.resolve(),
    restore: () => spy.mockRestore(),
    started: started.promise,
  };
}

test("replacement recovery rechecks if the engine restarts while hashing", async () => {
  const engine = new ReplaceableEngine();
  const initial = {
    ...(await heldFile("slot-1", "one")),
    mimeType: "text/plain",
  };
  engine.store("note-1", { attachments: [initial], text: "Note" });
  const store = getOrCreateEngineDocumentStore(
    engine.client,
    "note-1",
    makeDocumentsRuntime(),
  );
  store.retainSession();
  expect(await store.ensureInitialized()).toBe(true);

  const updatedAttachment = {
    ...(await heldFile("slot-1", "two")),
    mimeType: "text/plain",
  };
  const digest = pauseFirstDigest();
  try {
    engine.nextEdits.push("lost-before");
    const replacementBytes = new TextEncoder().encode("two");
    const replacing = store.replaceAttachment("slot-1", {
      bytes: replacementBytes,
      mimeType: "text/plain",
      name: "a.txt",
    });
    await digest.started;
    // The engine restarts with the replacement already stored while WebCrypto
    // is still hashing the attachment.
    engine.store("note-1", {
      attachments: [updatedAttachment],
      text: "Note",
    });
    engine.replace();
    digest.release();
    await replacing;
    expect(store.getSnapshot().attachments[0]?.contentSha256).toBe(
      updatedAttachment.contentSha256,
    );
    expect(engine.edits).toHaveLength(0);
    // The cached digest is reused across the post-restart recheck.
    expect(digest.calls()).toBe(1);
  } finally {
    digest.restore();
  }
});

async function openWriterWithAttachment() {
  const engine = new ReplaceableEngine();
  const initial = {
    ...(await heldFile("slot-1", "one")),
    mimeType: "text/plain",
  };
  engine.store("note-1", { attachments: [initial], text: "Note" });
  const state = createInitialStoreState(makeDocumentsRuntime(), {});
  state.retainCount = 1;
  const lifecycle = createDocumentStoreLifecycle(
    engine.client,
    "note-1",
    state,
    {
      onIdleUnused: () => {},
      onSynced: () => {},
      onSyncReady: () => {},
    },
  );
  expect(await lifecycle.openSession()).toBe("open");
  const writer = createEngineDocumentWriter(
    engine.client,
    "note-1",
    state,
    lifecycle,
  );
  const replacement: EngineDocumentSessionEdit = {
    attachment: {
      data: new TextEncoder().encode("two"),
      mimeType: "text/plain",
      name: "a.txt",
      slotId: "slot-1",
    },
    kind: "replaceAttachment",
  };
  return { engine, lifecycle, replacement, state, writer };
}

test("replacement recovery skips dispatch if stillCurrent turns false while hashing", async () => {
  const { engine, replacement, writer } = await openWriterWithAttachment();
  const digest = pauseFirstDigest();
  try {
    let current = true;
    const applied = writer.applyEdit(replacement, {
      mayAlreadyBeStored: true,
      stillCurrent: () => current,
    });
    await digest.started;
    current = false;
    digest.release();
    expect(await applied).toBe(false);
    expect(engine.edits).toHaveLength(0);
  } finally {
    digest.restore();
  }
});

test("replacement recovery re-evaluates and reuses digest if engineSession refreshes while hashing", async () => {
  const { engine, lifecycle, replacement, state, writer } =
    await openWriterWithAttachment();
  const updatedAttachment = {
    ...(await heldFile("slot-1", "two")),
    mimeType: "text/plain",
  };
  const digest = pauseFirstDigest();
  try {
    const applied = writer.applyEdit(replacement, { mayAlreadyBeStored: true });
    await digest.started;
    // Same open session receives a newer snapshot that already holds the replacement.
    if (!state.engineSession) throw new Error("Expected open engine session");
    lifecycle.applySessionSnapshot({
      ...state.engineSession,
      attachments: [updatedAttachment],
    });
    digest.release();
    expect(await applied).toBe(true);
    expect(engine.edits).toHaveLength(0);
    expect(digest.calls()).toBe(1);
  } finally {
    digest.restore();
  }
});
