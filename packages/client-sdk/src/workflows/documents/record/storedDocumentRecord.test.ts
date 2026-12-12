import { expect, test } from "bun:test";
import { createDocument } from "@tearleads/loro";
import {
  createDocumentProjectorRegistry,
  initializeStoredDocumentKind,
} from "../../../data/documents/documentKinds";
import type { StoredDocumentRecord } from "../../../data/persistence/documents/types";
import { buildStoredDocumentRecord } from "./storedDocumentRecord";

// A kind whose projector always reports an avatar, beside the default note.
const registry = createDocumentProjectorRegistry([
  {
    kind: "badge",
    label: "badge",
    project: () => ({
      avatarSlotId: "photo",
      fieldValidationIssues: [],
      structuredFields: {},
      title: "Badge",
    }),
    untitledTitle: "Untitled badge",
  },
]);

function stored(documentKind: string): StoredDocumentRecord {
  return {
    accessEpoch: 1,
    containerId: null,
    documentId: null,
    documentKind,
    id: "doc-1",
    snapshotEndVersion: "",
    text: "",
    title: "",
  };
}

function avatarOf(
  currentDoc: Awaited<ReturnType<typeof createDocument>>,
  previousKind: string | null,
) {
  return buildStoredDocumentRecord({
    currentDoc,
    currentRecord: previousKind === null ? null : stored(previousKind),
    documentProjectors: registry,
    localId: "doc-1",
    patch: {},
  }).record.avatarSlotId;
}

test("a save records the projected avatar, and clears one a kind change left", async () => {
  const note = await createDocument("record-avatar-note");
  // A kind without avatars records nothing, so its save writes no avatar row.
  expect(avatarOf(note, null)).toBeUndefined();
  expect(avatarOf(note, "note")).toBeUndefined();
  // A document that turned into such a kind removes the row its old kind left.
  expect(avatarOf(note, "badge")).toBeNull();

  const badge = await createDocument("record-avatar-badge");
  initializeStoredDocumentKind(badge, "badge", registry);
  expect(avatarOf(badge, "badge")).toBe("photo");
});
