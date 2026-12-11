import { afterEach, expect, test } from "bun:test";
import {
  CONTACT_PHOTOS,
  contactDocumentProjectorDefinition,
} from "@tearleads/app-domain/document-types/contact/contactDocumentDefinition";
import { AVATAR_PHOTO_FIELD } from "@tearleads/app-domain/document-types/shared/documentPhotos";
import type {
  BlobStore,
  DocumentAttachment,
  DocumentStore,
} from "@tearleads/client-sdk";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { DocumentContext } from "../../../stores/documents/DocumentsProvider";
import { DocumentAvatar } from "./DocumentAvatar";

afterEach(cleanup);

const photo: DocumentAttachment = {
  byteLength: 4_000_000,
  contentSha256: "a".repeat(64),
  mimeType: "image/jpeg",
  name: "portrait.jpg",
  slotId: `${CONTACT_PHOTOS.slotId}:1`,
};
const crop: DocumentAttachment = {
  byteLength: 90_000,
  contentSha256: "b".repeat(64),
  mimeType: "image/png",
  name: `${photo.contentSha256}.png`,
  slotId: `avatar-crop:${photo.slotId}`,
};

function documentStore(): DocumentStore {
  const snapshot = {
    attachments: [photo, crop],
    attachmentStatusBySlotId: {},
    attachmentStorageKeyBySlotId: {},
    canAttach: false,
    canWrite: false,
    currentAuthorId: null,
    documentId: "contact-1",
    documentKind: "contact" as const,
    effectiveAccessLevel: "read" as const,
    fieldValidationIssues: [],
    icon: null,
    ready: true,
    rows: [],
    structuredFields: { [AVATAR_PHOTO_FIELD]: photo.slotId },
    syncing: false,
    text: "",
    title: "Ada Lovelace",
  };
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => undefined,
  } as unknown as DocumentStore;
}

test("shows the crop as the avatar and zooms into the photo it was cut from", () => {
  const view = render(
    <DocumentContext.Provider value={documentStore()}>
      <DocumentAvatar
        blobStore={{} as BlobStore}
        definition={contactDocumentProjectorDefinition}
        displayName="Ada Lovelace"
        imageUrlBySlotId={{
          [crop.slotId]: "blob:crop",
          [photo.slotId]: "blob:original",
        }}
        isEditing={false}
      />
    </DocumentContext.Provider>,
  );
  expect(view.getByAltText("Avatar for Ada Lovelace").getAttribute("src")).toBe(
    "blob:crop",
  );

  fireEvent.click(view.getByRole("button", { name: "View Avatar" }));

  expect(
    view
      .getByRole("dialog", { name: "Avatar for Ada Lovelace" })
      .querySelector("img")
      ?.getAttribute("src"),
  ).toBe("blob:original");
});
