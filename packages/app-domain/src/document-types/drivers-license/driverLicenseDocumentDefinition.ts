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

export const DRIVER_LICENSE_DOCUMENT_KIND =
  "drivers_license" satisfies StoredDocumentKind;

export type DriverLicenseDocumentFields = {
  expirationDate: string;
  licenseId: string;
};

export function readDriverLicenseFieldsFromRecord(
  source: Readonly<Record<string, unknown>>,
): ValidatedDocumentFields<DriverLicenseDocumentFields> {
  return readProjectedFieldsWithRust(
    DRIVER_LICENSE_DOCUMENT_KIND,
    source,
    (get) => ({
      expirationDate: get("expirationDate"),
      licenseId: get("licenseId"),
    }),
  );
}

export const driverLicenseDocumentProjectorDefinition: AppDocumentProjectorDefinition =
  {
    createLabel: "Driver's License",
    extractCalendarItems: extractDocumentCalendarWithRust,
    kind: DRIVER_LICENSE_DOCUMENT_KIND,
    label: "driver's license",
    project: projectDocumentWithRust,
    searchAliases: ["drivers license", "licenses"],
    untitledTitle: "Untitled driver's license",
  };
