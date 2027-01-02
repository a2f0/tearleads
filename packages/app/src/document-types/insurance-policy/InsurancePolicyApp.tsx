import {
  getInsurancePolicyFieldLabel,
  INSURANCE_POLICY_DOCUMENT_KIND,
  INSURANCE_POLICY_FIELDS,
  INSURANCE_POLICY_SLOTS,
  INSURANCE_POLICY_TYPE_OPTIONS,
  type InsurancePolicyDocumentFields,
  readInsurancePolicyFieldValues,
} from "@tearleads/app-domain/document-types/insurance-policy/insurancePolicyDocumentDefinition";
import { createAttachedDocumentApp } from "../shared/structured/createAttachedDocumentApp";
import type { StructuredDocumentFieldsProps } from "../shared/structured/StructuredInputFields";
import type { StructuredDocumentLayout } from "../shared/structured/structuredDocumentLayout";
import {
  VariantDocumentFields,
  type VariantDocumentTypeField,
} from "../shared/VariantDocumentFields";

const POLICY_TYPE_FIELD: VariantDocumentTypeField<"policyType"> = {
  ariaLabel: "Policy type",
  key: "policyType",
  label: "Policy Type",
  options: INSURANCE_POLICY_TYPE_OPTIONS,
};

const INSURANCE_POLICY_LAYOUT: StructuredDocumentLayout<
  keyof InsurancePolicyDocumentFields
> = {
  sections: [
    {
      fields: [
        "policyType",
        "insurer",
        "planName",
        "policyNumber",
        "policyholder",
        "insured",
      ],
      title: "Policy",
    },
    {
      fields: ["memberId", "groupNumber", "rxBin", "rxPcn", "rxGroup"],
      title: "Member & Pharmacy",
    },
    {
      fields: ["effectiveDate", "expirationDate", "agentName", "agentPhone"],
      title: "Coverage & Contact",
    },
  ],
};

/** The policy's fields, read or edited; the type decides the variant fields. */
export function InsurancePolicyFields(
  params: StructuredDocumentFieldsProps<InsurancePolicyDocumentFields>,
) {
  return (
    <VariantDocumentFields
      {...params}
      definitions={INSURANCE_POLICY_FIELDS}
      getLabel={getInsurancePolicyFieldLabel}
      layout={INSURANCE_POLICY_LAYOUT}
      typeField={POLICY_TYPE_FIELD}
    />
  );
}

export const InsurancePolicyDocumentApp = createAttachedDocumentApp({
  documentLabel: "insurance policy",
  Fields: InsurancePolicyFields,
  kind: INSURANCE_POLICY_DOCUMENT_KIND,
  readFields: readInsurancePolicyFieldValues,
  slots: INSURANCE_POLICY_SLOTS,
});
