import type {
  StoredDocumentKind,
  ValidatedDocumentFields,
} from "@tearleads/client-sdk";
import {
  extractDocumentCalendarWithRust,
  projectDocumentWithRust,
  readProjectedFieldsWithRust,
} from "../../utils/rustDocumentProjector";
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

export function readBirthCertificateFieldsFromRecord(
  source: Readonly<Record<string, unknown>>,
): ValidatedDocumentFields<BirthCertificateDocumentFields> {
  return readProjectedFieldsWithRust(
    BIRTH_CERTIFICATE_DOCUMENT_KIND,
    source,
    (get) => ({
      certificateNumber: get("certificateNumber"),
      dateOfBirth: get("dateOfBirth"),
      fullName: get("fullName"),
      issueDate: get("issueDate"),
      issuingAuthority: get("issuingAuthority"),
      parentNames: get("parentNames"),
      placeOfBirth: get("placeOfBirth"),
    }),
  );
}

export const birthCertificateDocumentProjectorDefinition: AppDocumentProjectorDefinition =
  {
    createLabel: "Birth Certificate",
    extractCalendarItems: extractDocumentCalendarWithRust,
    kind: BIRTH_CERTIFICATE_DOCUMENT_KIND,
    label: "birth certificate",
    project: projectDocumentWithRust,
    searchAliases: ["certificates"],
    untitledTitle: "Untitled birth certificate",
  };
