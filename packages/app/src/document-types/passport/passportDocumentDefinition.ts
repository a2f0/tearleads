import {
  type DocumentFieldValidationIssue,
  readStringDocumentField,
  type StoredDocumentKind,
  type ValidatedDocumentFields,
} from "@tearleads/client-sdk";
import { BookOpenUserIcon } from "../../components/icons/themedIcons";
import { createExpirationCalendarExtractor } from "../shared/documentCalendarExtractors";
import {
  addDateOnlyFormatIssue,
  structuredFieldsProjector,
} from "../shared/documentFieldUtils";
import type { AppDocumentProjectorDefinition } from "../types";

export const PASSPORT_DOCUMENT_KIND = "passport" satisfies StoredDocumentKind;

export type PassportDocumentFields = {
  expirationDate: string;
  fullName: string;
  issuingCountry: string;
  passportNumber: string;
};

function derivePassportTitle(fields: PassportDocumentFields): string {
  const trimmedPassportNumber = fields.passportNumber.trim();
  if (trimmedPassportNumber.length > 0) {
    return `Passport ${trimmedPassportNumber}`;
  }

  const trimmedFullName = fields.fullName.trim();
  return trimmedFullName.length > 0
    ? `Passport ${trimmedFullName}`
    : "Untitled passport";
}

export function readPassportFieldsFromRecord(
  source: Readonly<Record<string, unknown>>,
): ValidatedDocumentFields<PassportDocumentFields> {
  const issues: DocumentFieldValidationIssue[] = [];
  const fields = {
    expirationDate: readStringDocumentField(source, "expirationDate", issues),
    fullName: readStringDocumentField(source, "fullName", issues),
    issuingCountry: readStringDocumentField(source, "issuingCountry", issues),
    passportNumber: readStringDocumentField(source, "passportNumber", issues),
  };
  addDateOnlyFormatIssue(issues, "expirationDate", fields.expirationDate);
  return { fields, issues };
}

export const passportDocumentProjectorDefinition: AppDocumentProjectorDefinition =
  {
    createIcon: BookOpenUserIcon,
    createLabel: "Passport",
    extractCalendarItems: createExpirationCalendarExtractor({
      fieldKey: "expirationDate",
    }),
    kind: PASSPORT_DOCUMENT_KIND,
    label: "passport",
    project: structuredFieldsProjector(
      readPassportFieldsFromRecord,
      derivePassportTitle,
    ),
    untitledTitle: "Untitled passport",
  };
