import { expect, test } from "bun:test";
import {
  addDocumentAttachments,
  initializeStoredDocumentKind,
  readStoredDocumentState,
  writeStoredDocumentFields,
} from "@tearleads/client-sdk";
import { createDocument } from "@tearleads/loro";
import { APP_DOCUMENT_TYPE_PROJECTOR_DEFINITIONS } from "../document-projectors/appDocumentProjectors";
import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "./projectors";

async function documentWithChosenPhoto(kind: string, photoSlotId: string) {
  const doc = await createDocument(`avatar-${kind}`);
  initializeStoredDocumentKind(doc, kind, APP_DOCUMENT_PROJECTOR_DEFINITIONS);
  addDocumentAttachments(doc, [
    {
      byteLength: 4096,
      contentSha256: "a".repeat(64),
      mimeType: "image/jpeg",
      name: "face.jpg",
      slotId: photoSlotId,
    },
  ]);
  writeStoredDocumentFields(
    doc,
    kind,
    { avatarPhotoSlotId: photoSlotId },
    APP_DOCUMENT_PROJECTOR_DEFINITIONS,
  );
  return doc;
}

test("every gallery kind reads attachments and records its avatar", async () => {
  const galleries = APP_DOCUMENT_TYPE_PROJECTOR_DEFINITIONS.flatMap(
    (definition) =>
      definition.photos
        ? [[definition, definition.photos.slotId] as const]
        : [],
  );
  expect(galleries.map(([definition]) => definition.kind).sort()).toEqual([
    "appliance",
    "contact",
    "tool",
    "vehicle",
  ]);
  for (const [definition, gallery] of galleries) {
    const slot = `${gallery}:1`;
    const doc = await documentWithChosenPhoto(definition.kind, slot);
    expect([
      definition.kind,
      definition.readsAttachments,
      readStoredDocumentState(doc, APP_DOCUMENT_PROJECTOR_DEFINITIONS)
        .avatarSlotId,
    ]).toEqual([definition.kind, true, slot]);
  }
});

test("a kind without a gallery records no avatar", async () => {
  const note = await createDocument("avatar-note");
  expect(
    readStoredDocumentState(note, APP_DOCUMENT_PROJECTOR_DEFINITIONS)
      .avatarSlotId,
  ).toBeUndefined();
});
