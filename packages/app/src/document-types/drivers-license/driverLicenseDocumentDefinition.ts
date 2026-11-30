import {
  type DocumentFieldValidationIssue,
  readStringDocumentField,
  type StoredDocumentKind,
  type ValidatedDocumentFields,
} from "@tearleads/client-sdk";
import { IdentificationCardIcon } from "../../components/icons/themedIcons";
import { createExpirationCalendarExtractor } from "../shared/documentCalendarExtractors";
import {
  addDateOnlyFormatIssue,
  structuredFieldsProjector,
} from "../shared/documentFieldUtils";
import type { AppDocumentProjectorDefinition } from "../types";

export const DRIVER_LICENSE_DOCUMENT_KIND =
  "drivers_license" satisfies StoredDocumentKind;

export type DriverLicenseDocumentFields = {
  expirationDate: string;
  licenseId: string;
};

function deriveDriverLicenseTitle(fields: DriverLicenseDocumentFields): string {
  const trimmedLicenseId = fields.licenseId.trim();
  return trimmedLicenseId.length > 0
    ? `Driver's License ${trimmedLicenseId}`
    : "Untitled driver's license";
}

export function readDriverLicenseFieldsFromRecord(
  source: Readonly<Record<string, unknown>>,
): ValidatedDocumentFields<DriverLicenseDocumentFields> {
  const issues: DocumentFieldValidationIssue[] = [];
  const fields = {
    expirationDate: readStringDocumentField(source, "expirationDate", issues),
    licenseId: readStringDocumentField(source, "licenseId", issues),
  };
  addDateOnlyFormatIssue(issues, "expirationDate", fields.expirationDate);
  return { fields, issues };
}

export const driverLicenseDocumentProjectorDefinition: AppDocumentProjectorDefinition =
  {
    createIcon: IdentificationCardIcon,
    createLabel: "Driver's License",
    extractCalendarItems: createExpirationCalendarExtractor({
      fieldKey: "expirationDate",
    }),
    kind: DRIVER_LICENSE_DOCUMENT_KIND,
    label: "driver's license",
    project: structuredFieldsProjector(
      readDriverLicenseFieldsFromRecord,
      deriveDriverLicenseTitle,
    ),
    untitledTitle: "Untitled driver's license",
  };
