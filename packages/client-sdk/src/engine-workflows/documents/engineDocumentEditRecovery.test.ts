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

  const realDigest = crypto.subtle.digest.bind(crypto.subtle);
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let intercepted = false;
  const spy = spyOn(crypto.subtle, "digest").mockImplementation(
    async (algorithm, data) => {
      const result = await realDigest(algorithm, data);
      if (!intercepted) {
        intercepted = true;
        started.resolve();
        await gate.promise;
      }
      return result;
    },
  );
  try {
    engine.nextEdits.push("lost-before");
    const replacementBytes = new TextEncoder().encode("two");
    const replacing = store.replaceAttachment("slot-1", {
      bytes: replacementBytes,
      mimeType: "text/plain",
      name: "a.txt",
    });
    await started.promise;
    // The engine restarts with the replacement already stored while WebCrypto
    // is still hashing the attachment.
    engine.store("note-1", {
      attachments: [
        { ...(await heldFile("slot-1", "two")), mimeType: "text/plain" },
      ],
      text: "Note",
    });
    engine.replace();
    gate.resolve();
    await replacing;
    expect(store.getSnapshot().attachments[0]?.contentSha256).toBe(
      await toFingerprint(replacementBytes),
    );
    expect(engine.edits).toHaveLength(0);
  } finally {
    spy.mockRestore();
  }
});
