import {
  DRIVER_LICENSE_ATTACHMENT_SLOTS,
  readDriverLicenseFields,
} from "@tearleads/app-domain/document-types/drivers-license/driverLicenseDocument";
import {
  DRIVER_LICENSE_DOCUMENT_KIND,
  type DriverLicenseDocumentFields,
} from "@tearleads/app-domain/document-types/drivers-license/driverLicenseDocumentDefinition";
import { createAttachedDocumentApp } from "../shared/structured/createAttachedDocumentApp";
import {
  type StructuredDocumentFieldsProps,
  type StructuredInputDefinition,
  StructuredInputFields,
} from "../shared/structured/StructuredInputFields";

const DRIVER_LICENSE_INPUTS: ReadonlyArray<
  StructuredInputDefinition<keyof DriverLicenseDocumentFields>
> = [
  {
    ariaLabel: "Driver's license ID number",
    key: "licenseId",
    label: "License ID Number",
    placeholder: "DL-1234567",
  },
  {
    ariaLabel: "Driver's license expiration date",
    key: "expirationDate",
    label: "Expiration Date",
    type: "date",
  },
];

export function DriverLicenseFields(
  params: StructuredDocumentFieldsProps<DriverLicenseDocumentFields>,
) {
  return (
    <StructuredInputFields {...params} definitions={DRIVER_LICENSE_INPUTS} />
  );
}

export const DriverLicenseDocumentApp = createAttachedDocumentApp({
  documentLabel: "driver's license",
  Fields: DriverLicenseFields,
  kind: DRIVER_LICENSE_DOCUMENT_KIND,
  readFields: readDriverLicenseFields,
  slots: DRIVER_LICENSE_ATTACHMENT_SLOTS,
});
