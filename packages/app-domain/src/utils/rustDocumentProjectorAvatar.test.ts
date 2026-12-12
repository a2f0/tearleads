import { expect, test } from "bun:test";
import type { DocumentAttachment } from "@tearleads/client-sdk";
import { APP_DOCUMENT_TYPE_PROJECTOR_DEFINITIONS } from "../document-projectors/appDocumentProjectors";
import { projectDocumentWithRust } from "./rustDocumentProjector";

const photoSha = "a".repeat(64);
const photo: DocumentAttachment = {
  byteLength: 4096,
  contentSha256: photoSha,
  mimeType: "image/jpeg",
  name: "face.jpg",
  slotId: "contact-photos:1",
};
const crop: DocumentAttachment = {
  byteLength: 1024,
  contentSha256: "c".repeat(64),
  mimeType: "image/png",
  name: `${photoSha}.png`,
  slotId: "avatar-crop:contact-photos:1",
};

function avatarOf(
  documentKind: string,
  attachments: ReadonlyArray<DocumentAttachment> | undefined,
  avatarPhotoSlotId: string | null = "contact-photos:1",
) {
  return projectDocumentWithRust({
    attachments,
    documentKind,
    structuredFields: avatarPhotoSlotId === null ? {} : { avatarPhotoSlotId },
    text: "",
  }).avatarSlotId;
}

test("the projector resolves the attachment a list shows as the avatar", () => {
  expect(avatarOf("contact", [photo, crop])).toBe(crop.slotId);
  expect(avatarOf("contact", [photo])).toBe(photo.slotId);
  // A photo with no MIME type crosses as an absent field, so it is no image.
  expect(avatarOf("contact", [{ ...photo, mimeType: null }])).toBeNull();
  expect(avatarOf("contact", [photo, crop], null)).toBeNull();
  expect(avatarOf("contact", undefined)).toBeNull();
  // A kind without a photo gallery has no avatar to record at all.
  expect(avatarOf("note", [photo, crop])).toBeUndefined();
});

test("the Rust projector knows every app kind's photo gallery, and no other", () => {
  for (const definition of APP_DOCUMENT_TYPE_PROJECTOR_DEFINITIONS) {
    const slotId = definition.photos ? `${definition.photos.slotId}:1` : "x:1";
    const avatar = avatarOf(definition.kind, [{ ...photo, slotId }], slotId);
    expect([definition.kind, avatar]).toEqual([
      definition.kind,
      definition.photos ? slotId : undefined,
    ]);
  }
});
