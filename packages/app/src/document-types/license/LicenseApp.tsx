import {
  getLicenseFieldLabel,
  LICENSE_DOCUMENT_KIND,
  LICENSE_FIELDS,
  LICENSE_SLOTS,
  LICENSE_TYPE_OPTIONS,
  type LicenseDocumentFields,
  readLicenseFieldValues,
} from "@tearleads/app-domain/document-types/license/licenseDocumentDefinition";
import { createAttachedDocumentApp } from "../shared/structured/createAttachedDocumentApp";
import type { StructuredDocumentFieldsProps } from "../shared/structured/StructuredInputFields";
import {
  VariantDocumentFields,
  type VariantDocumentTypeField,
} from "../shared/VariantDocumentFields";

const LICENSE_TYPE_FIELD: VariantDocumentTypeField<"licenseType"> = {
  ariaLabel: "License type",
  key: "licenseType",
  label: "License Type",
  options: LICENSE_TYPE_OPTIONS,
};

/** The license's fields, read or edited; the type decides the variant fields. */
export function LicenseFields(
  params: StructuredDocumentFieldsProps<LicenseDocumentFields>,
) {
  return (
    <VariantDocumentFields
      {...params}
      definitions={LICENSE_FIELDS}
      getLabel={getLicenseFieldLabel}
      typeField={LICENSE_TYPE_FIELD}
    />
  );
}

export const LicenseDocumentApp = createAttachedDocumentApp({
  documentLabel: "license",
  Fields: LicenseFields,
  kind: LICENSE_DOCUMENT_KIND,
  readFields: readLicenseFieldValues,
  slots: LICENSE_SLOTS,
});
