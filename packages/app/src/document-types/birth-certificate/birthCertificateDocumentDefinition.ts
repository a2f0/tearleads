import {
  type DocumentFieldValidationIssue,
  readStringDocumentField,
  type StoredDocumentKind,
  type ValidatedDocumentFields,
} from "@tearleads/client-sdk";
import { CertificateIcon } from "../../components/icons/themedIcons";
import { createBirthdayCalendarExtractor } from "../shared/documentCalendarExtractors";
import {
  addDateOnlyFormatIssue,
  structuredFieldsProjector,
} from "../shared/documentFieldUtils";
import type { AppDocumentProjectorDefinition } from "../types";

export const BIRTH_CERTIFICATE_DOCUMENT_KIND =
  "birth_certificate" satisfies StoredDocumentKind;

export type BirthCertificateDocumentFields = {
  certificateNumber: string;
  fullName: string;
  dateOfBirth: string;
  placeOfBirth: string;
  parentNames: string;
  issuingAuthority: string;
  issueDate: string;
};

function deriveBirthCertificateTitle(
  fields: BirthCertificateDocumentFields,
): string {
  const name = fields.fullName.trim();
  const number = fields.certificateNumber.trim();
  return name || number
    ? `Birth Certificate ${name || number}`
    : "Untitled birth certificate";
}

export function readBirthCertificateFieldsFromRecord(
  source: Readonly<Record<string, unknown>>,
): ValidatedDocumentFields<BirthCertificateDocumentFields> {
  const issues: DocumentFieldValidationIssue[] = [];
  const fields = {
    certificateNumber: readStringDocumentField(
      source,
      "certificateNumber",
      issues,
    ),
    fullName: readStringDocumentField(source, "fullName", issues),
    dateOfBirth: readStringDocumentField(source, "dateOfBirth", issues),
    placeOfBirth: readStringDocumentField(source, "placeOfBirth", issues),
    parentNames: readStringDocumentField(source, "parentNames", issues),
    issuingAuthority: readStringDocumentField(
      source,
      "issuingAuthority",
      issues,
    ),
    issueDate: readStringDocumentField(source, "issueDate", issues),
  };
  addDateOnlyFormatIssue(issues, "dateOfBirth", fields.dateOfBirth);
  addDateOnlyFormatIssue(issues, "issueDate", fields.issueDate);
  return { fields, issues };
}

export const birthCertificateDocumentProjectorDefinition: AppDocumentProjectorDefinition =
  {
    createIcon: CertificateIcon,
    createLabel: "Birth Certificate",
    extractCalendarItems: createBirthdayCalendarExtractor({
      fieldKey: "dateOfBirth",
      resolveSubject: ({ structuredFields, title }) => {
        const { fullName } = structuredFields;
        return typeof fullName === "string" && fullName.trim().length > 0
          ? fullName.trim()
          : title;
      },
    }),
    kind: BIRTH_CERTIFICATE_DOCUMENT_KIND,
    label: "birth certificate",
    project: structuredFieldsProjector(
      readBirthCertificateFieldsFromRecord,
      deriveBirthCertificateTitle,
    ),
    untitledTitle: "Untitled birth certificate",
  };
