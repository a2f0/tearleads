import { expect, test } from "bun:test";
import type { DocumentSnapshot, EngineSliceView } from "@tearleads/client-sdk";
import { applyDocumentSessionEngineSlice } from "./useDocumentSessionEngineSlice";

const STORED: EngineSliceView<"document-session"> = {
  error: null,
  revision: 1,
  slice: "document-session",
  state: {
    containerIds: ["c-1"],
    document: {
      attachments: [],
      documentKind: "contact",
      fields: { city: "Bern", name: "Ada" },
      localId: "card-1",
      rows: [],
      text: "As stored",
      versionVector: "{}",
    },
    localId: "card-1",
  },
  status: "ready",
};

/** What the page shows of a document whose store could not open it. */
function shown(typed: Partial<DocumentSnapshot>) {
  const unopened: DocumentSnapshot = {
    attachmentStatusBySlotId: {},
    attachmentStorageKeyBySlotId: {},
    attachments: [],
    canAttach: false,
    canWrite: false,
    currentAuthorId: "user-1",
    documentId: null,
    documentKind: "contact",
    effectiveAccessLevel: "read",
    fieldValidationIssues: [],
    icon: null,
    ready: false,
    rows: [],
    structuredFields: {},
    syncing: false,
    text: "",
    title: "",
    ...typed,
  };
  const { structuredFields, text } = applyDocumentSessionEngineSlice(
    unopened,
    STORED,
  );
  return { structuredFields, text };
}

test("a document that is not open yet is shown as it is stored", () => {
  expect(shown({})).toEqual({
    structuredFields: { city: "Bern", name: "Ada" },
    text: "As stored",
  });
});

test("what could not be stored before the document opened stays in view", () => {
  const fields = { structuredFields: { city: "Basel" }, text: null };
  expect(shown({ unsaved: "refused", unsavedInput: fields })).toEqual({
    structuredFields: { city: "Basel", name: "Ada" },
    text: "As stored",
  });
  const text = { structuredFields: {}, text: "As typed" };
  expect(shown({ unsaved: "refused", unsavedInput: text })).toEqual({
    structuredFields: { city: "Bern", name: "Ada" },
    text: "As typed",
  });
});

test("what was cleared before the document opened stays cleared", () => {
  const unsavedInput = { structuredFields: { city: null }, text: "" };
  expect(shown({ unsaved: "refused", unsavedInput })).toEqual({
    structuredFields: { name: "Ada" },
    text: "",
  });
});
