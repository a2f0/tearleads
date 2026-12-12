import { expect, test } from "bun:test";
import {
  addDocumentAttachments,
  initializeStoredDocumentKind,
  readStoredDocumentState,
  writeStoredDocumentFields,
} from "@tearleads/client-sdk";
import { createDocument } from "@tearleads/loro";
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

test("saving a gallery kind through the app's projectors records its avatar", async () => {
  const contact = await documentWithChosenPhoto("contact", "contact-photos:1");
  expect(
    readStoredDocumentState(contact, APP_DOCUMENT_PROJECTOR_DEFINITIONS)
      .avatarSlotId,
  ).toBe("contact-photos:1");
});

test("a kind without a gallery records no avatar", async () => {
  const note = await createDocument("avatar-note");
  expect(
    readStoredDocumentState(note, APP_DOCUMENT_PROJECTOR_DEFINITIONS)
      .avatarSlotId,
  ).toBeUndefined();
});
