import {
  DOCUMENT_SEARCH_MAX_ATTACHMENT_CHARS,
  DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS,
  type DocumentFieldValidationIssue,
  type DocumentSearchProjection,
  type DocumentSearchProjectionInput,
  joinDocumentSearchParts,
  readStringDocumentField,
  type StoredDocumentKind,
  type ValidatedDocumentFields,
} from "@tearleads/client-sdk";
import { AddressBookIcon, UserIcon } from "../../components/icons/themedIcons";
import { createBirthdayCalendarExtractor } from "../shared/documentCalendarExtractors";
import {
  addDateOnlyFormatIssue,
  structuredFieldsProjector,
} from "../shared/documentFieldUtils";
import type { DocumentPhotoCapability } from "../shared/documentPhotos";
import type { AppDocumentProjectorDefinition } from "../types";

export const CONTACT_DOCUMENT_KIND = "contact" satisfies StoredDocumentKind;

// A person reads as a silhouette until a photo is chosen, not as the
// address-book glyph that stands for the document kind.
export const CONTACT_PHOTOS: DocumentPhotoCapability = {
  slotId: "contact-photos",
  avatarFallbackIcon: UserIcon,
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

function deriveContactTitle(fields: ContactDocumentFields): string {
  const nickname = fields.nickname.trim();
  if (nickname.length > 0) {
    return nickname;
  }

  const fullName = `${fields.firstName} ${fields.lastName}`.trim();
  if (fullName.length > 0) {
    return fullName;
  }

  // The Tearleads user ID stays out of display titles.
  return "Untitled contact";
}

export function readContactFieldsFromRecord(
  source: Readonly<Record<string, unknown>>,
): ValidatedDocumentFields<ContactDocumentFields> {
  const issues: DocumentFieldValidationIssue[] = [];
  const fields: ContactDocumentFields = {
    birthday: readStringDocumentField(source, "birthday", issues),
    encapsulationPublicKey: readStringDocumentField(
      source,
      "encapsulationPublicKey",
      issues,
    ),
    firstName: readStringDocumentField(source, "firstName", issues),
    isSelf: readStringDocumentField(source, "isSelf", issues),
    lastName: readStringDocumentField(source, "lastName", issues),
    nickname: readStringDocumentField(source, "nickname", issues),
    userId: readStringDocumentField(source, "userId", issues),
  };
  addDateOnlyFormatIssue(issues, "birthday", fields.birthday);
  return { fields, issues };
}

function extractContactSearchText(
  input: DocumentSearchProjectionInput,
): DocumentSearchProjection {
  const { fields } = readContactFieldsFromRecord(input.structuredFields);
  // Exclude internal cryptographic and identity metadata (`encapsulationPublicKey`,
  // `userId`, `isSelf`) so snippets stay human-readable and avoid noisy key text.
  const rowValues = (input.rows ?? []).flatMap((row) =>
    Object.entries(row.fields).flatMap(([key, value]) =>
      key === "recordType" ? [] : [value],
    ),
  );
  return {
    attachmentText: joinDocumentSearchParts(
      input.attachments.map((attachment) => attachment.name),
      DOCUMENT_SEARCH_MAX_ATTACHMENT_CHARS,
    ),
    bodyText: input.text,
    structuredText: joinDocumentSearchParts(
      [
        fields.firstName,
        fields.lastName,
        fields.nickname,
        fields.birthday,
        ...rowValues,
      ],
      DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS,
    ),
    title: input.title,
  };
}

export const contactDocumentProjectorDefinition: AppDocumentProjectorDefinition =
  {
    photos: CONTACT_PHOTOS,
    createIcon: AddressBookIcon,
    createLabel: "Contact",
    extractCalendarItems: createBirthdayCalendarExtractor({
      fieldKey: "birthday",
      resolveSubject: ({ structuredFields }) => {
        const { fields } = readContactFieldsFromRecord(structuredFields);
        const nickname = fields.nickname.trim();
        if (nickname.length > 0) return nickname;
        return `${fields.firstName} ${fields.lastName}`.trim();
      },
    }),
    extractSearchText: extractContactSearchText,
    kind: CONTACT_DOCUMENT_KIND,
    label: "contact",
    project: structuredFieldsProjector(
      readContactFieldsFromRecord,
      deriveContactTitle,
      CONTACT_PHOTOS,
    ),
    untitledTitle: "Untitled contact",
  };
