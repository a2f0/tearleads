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
import type { StructuredDocumentLayout } from "../shared/structured/structuredDocumentLayout";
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

const LICENSE_LAYOUT: StructuredDocumentLayout<keyof LicenseDocumentFields> = {
  sections: [
    {
      fields: [
        "licenseType",
        "holderName",
        "jurisdiction",
        "issuer",
        "licenseNumber",
        "customerId",
      ],
      title: "Credential",
    },
    {
      fields: [
        "issueDate",
        "expirationDate",
        "residency",
        "privileges",
        "restrictions",
      ],
      title: "Validity & Terms",
    },
  ],
  spans: {
    privileges: "full",
    restrictions: "full",
  },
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
      layout={LICENSE_LAYOUT}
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
