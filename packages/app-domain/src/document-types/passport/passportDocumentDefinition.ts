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

export const PASSPORT_DOCUMENT_KIND = "passport" satisfies StoredDocumentKind;

export type PassportDocumentFields = {
  expirationDate: string;
  fullName: string;
  issuingCountry: string;
  passportNumber: string;
};

export function readPassportFieldsFromRecord(
  source: Readonly<Record<string, unknown>>,
): ValidatedDocumentFields<PassportDocumentFields> {
  return readProjectedFieldsWithRust<PassportDocumentFields>(
    PASSPORT_DOCUMENT_KIND,
    source,
  );
}

export const passportDocumentProjectorDefinition: AppDocumentProjectorDefinition =
  {
    createLabel: "Passport",
    extractCalendarItems: extractDocumentCalendarWithRust,
    kind: PASSPORT_DOCUMENT_KIND,
    label: "passport",
    project: projectDocumentWithRust,
    searchAliases: ["passports"],
    untitledTitle: "Untitled passport",
  };
