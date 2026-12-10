import type {
  StoredDocumentKind,
  ValidatedDocumentFields,
} from "@tearleads/client-sdk";
import {
  extractDocumentCalendarWithRust,
  extractDocumentSearchWithRust,
  projectDocumentWithRust,
  readProjectedFieldsWithRust,
} from "../../utils/rustDocumentProjector";
import type { DocumentPhotoSlotCapability } from "../shared/documentPhotos";
import type { AppDocumentProjectorDefinition } from "../types";

export const CONTACT_DOCUMENT_KIND = "contact" satisfies StoredDocumentKind;

// A person reads as a silhouette until a photo is chosen, not as the
// address-book glyph that stands for the document kind.
export const CONTACT_PHOTOS: DocumentPhotoSlotCapability = {
  slotId: "contact-photos",
};

export type ContactDocumentFields = {
  birthday: string;
  encapsulationPublicKey: string;
  firstName: string;
  isSelf: string;
  lastName: string;
  nickname: string;
  userId: string;
};

export function readContactFieldsFromRecord(
  source: Readonly<Record<string, unknown>>,
): ValidatedDocumentFields<ContactDocumentFields> {
  return readProjectedFieldsWithRust(
    CONTACT_DOCUMENT_KIND,
    source,
    (get) => ({
      birthday: get("birthday"),
      encapsulationPublicKey: get("encapsulationPublicKey"),
      firstName: get("firstName"),
      isSelf: get("isSelf"),
      lastName: get("lastName"),
      nickname: get("nickname"),
      userId: get("userId"),
    }),
    { stripAvatarPhotoField: true },
  );
}

export const contactDocumentProjectorDefinition: AppDocumentProjectorDefinition =
  {
    photos: CONTACT_PHOTOS,
    createLabel: "Contact",
    extractCalendarItems: extractDocumentCalendarWithRust,
    extractSearchText: extractDocumentSearchWithRust,
    kind: CONTACT_DOCUMENT_KIND,
    label: "contact",
    project: projectDocumentWithRust,
    searchAliases: ["contacts"],
    untitledTitle: "Untitled contact",
  };
