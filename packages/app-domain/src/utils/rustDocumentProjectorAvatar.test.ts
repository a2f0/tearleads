import { expect, test } from "bun:test";
import type { DocumentAttachment } from "@tearleads/client-sdk";
import { AVATAR_GALLERY_SLOT_BY_KIND } from "@tearleads/core";
import { APP_DOCUMENT_TYPE_PROJECTOR_DEFINITIONS } from "../document-projectors/appDocumentProjectors";
import {
  findAvatarCrop,
  findDocumentAvatar,
} from "../document-types/shared/documentPhotos";
import { projectDocumentWithRust } from "./rustDocumentProjector.testUtils";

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
  const appPhotoSlots: Record<string, string> = {};
  for (const definition of APP_DOCUMENT_TYPE_PROJECTOR_DEFINITIONS) {
    if (definition.photos) {
      appPhotoSlots[definition.kind] = definition.photos.slotId;
    }
    const slotId = definition.photos ? `${definition.photos.slotId}:1` : "x:1";
    const avatar = avatarOf(definition.kind, [{ ...photo, slotId }], slotId);
    expect([definition.kind, avatar]).toEqual([
      definition.kind,
      definition.photos ? slotId : undefined,
    ]);
  }
  expect(appPhotoSlots).toEqual(AVATAR_GALLERY_SLOT_BY_KIND);
});

// What an open contact shows as its avatar: the chosen photo's crop, else it.
function openDocumentAvatar(attachments: ReadonlyArray<DocumentAttachment>) {
  const snapshot = {
    attachments: [...attachments],
    structuredFields: { avatarPhotoSlotId: photo.slotId },
  };
  const chosen = findDocumentAvatar({ slotId: "contact-photos" }, snapshot);
  return chosen
    ? (findAvatarCrop(snapshot.attachments, chosen) ?? chosen).slotId
    : null;
}

test("lists and open documents show the same avatar", () => {
  const cases: ReadonlyArray<[string, ReadonlyArray<DocumentAttachment>]> = [
    ["a current crop", [photo, crop]],
    ["a crop named for other bytes", [photo, { ...crop, name: "old.png" }]],
    ["a crop that is not a PNG", [photo, { ...crop, mimeType: "image/jpeg" }]],
    [
      "a later copy of the photo",
      [photo, crop, { ...photo, contentSha256: "b".repeat(64) }],
    ],
    ["a crop without its photo", [crop]],
    [
      "a photo that is not an image",
      [{ ...photo, mimeType: "application/pdf" }],
    ],
  ];
  for (const [label, attachments] of cases) {
    expect([label, avatarOf("contact", attachments)]).toEqual([
      label,
      openDocumentAvatar(attachments),
    ]);
  }
});
