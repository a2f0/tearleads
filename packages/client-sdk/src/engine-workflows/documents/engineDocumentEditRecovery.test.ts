import { expect, test } from "bun:test";
import type {
  EngineDocumentSessionEdit,
  EngineDocumentSessionSnapshot,
} from "@tearleads/core/engine-wasm";
import { sha256Hex } from "@tearleads/crypto";
import { remainingDocumentEdit } from "./engineDocumentEditRecovery";

/** A file that an edit attaches. */
const file = (slotId: string, content: string) => ({
  data: new TextEncoder().encode(content),
  mimeType: null,
  name: "a.txt",
  slotId,
});

/** The same file as the document has it. */
const heldFile = (slotId: string, content: string) => {
  const { data, ...attachment } = file(slotId, content);
  return {
    ...attachment,
    byteLength: data.byteLength,
    contentSha256: sha256Hex(data),
  };
};

/** The document as the next engine reads it. */
const session = (deferInitialUpdate = false) =>
  ({
    attachments: [heldFile("slot-1", "one")],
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

test.each(stored)("nothing is left of %s that was stored", (_, edit) => {
  expect(remainingDocumentEdit(edit, session())).toBeNull();
  const edits = [edit, edit];
  expect(remainingDocumentEdit({ edits, kind: "batch" }, session())).toBeNull();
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

test.each(missing)("%s that was not stored is sent again", (_, edit) => {
  expect(remainingDocumentEdit(edit, session())).toEqual(edit);
});

test("only the missing part of an edit is sent again", () => {
  const left = (edit: EngineDocumentSessionEdit) =>
    remainingDocumentEdit(edit, session());
  expect(
    left({ kind: "patchFields", patch: { city: "Bern", zip: "3000" } }),
  ).toEqual({ kind: "patchFields", patch: { zip: "3000" } });
  expect(
    left({
      attachments: [file("slot-1", "one"), file("slot-2", "two")],
      kind: "addAttachments",
    }),
  ).toEqual({ attachments: [file("slot-2", "two")], kind: "addAttachments" });
  expect(
    left({ kind: "removeAttachments", slotIds: ["slot-1", "slot-2"] }),
  ).toEqual({ kind: "removeAttachments", slotIds: ["slot-1"] });
});

test("a document that still waits for its file is sent with the stored one", () => {
  const replaced: EngineDocumentSessionEdit = {
    attachment: file("slot-1", "one"),
    kind: "replaceAttachment",
    settleDeferredInitialUpdate: true,
  };
  expect(remainingDocumentEdit(replaced, session(true))).toEqual(replaced);
  expect(remainingDocumentEdit(replaced, session())).toBeNull();
  const added: EngineDocumentSessionEdit = {
    attachments: [file("slot-1", "one")],
    kind: "addAttachments",
    settleDeferredInitialUpdate: true,
  };
  expect(remainingDocumentEdit(added, session(true))).toEqual({
    ...added,
    attachments: [],
  });
});
