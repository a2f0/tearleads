import {
  PASSPORT_ATTACHMENT_SLOTS,
  type PassportDocumentFields,
  readPassportFields,
} from "@tearleads/app-domain/document-types/passport/passportDocument";
import { PASSPORT_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/passport/passportDocumentDefinition";
import { createAttachedDocumentApp } from "../shared/structured/createAttachedDocumentApp";
import {
  type StructuredDocumentFieldsProps,
  type StructuredInputDefinition,
  StructuredInputFields,
} from "../shared/structured/StructuredInputFields";

const PASSPORT_INPUTS: ReadonlyArray<
  StructuredInputDefinition<keyof PassportDocumentFields>
> = [
  {
    ariaLabel: "Passport full name",
    autoComplete: "name",
    key: "fullName",
    label: "Full Name",
    placeholder: "Ada Lovelace",
  },
  {
    ariaLabel: "Passport number",
    autoComplete: "off",
    key: "passportNumber",
    label: "Passport Number",
    placeholder: "P1234567",
  },
  {
    ariaLabel: "Passport issuing country",
    autoComplete: "country-name",
    key: "issuingCountry",
    label: "Issuing Country",
    placeholder: "United States",
  },
  {
    ariaLabel: "Passport expiration date",
    key: "expirationDate",
    label: "Expiration Date",
    type: "date",
  },
];

export function PassportFields(
  params: StructuredDocumentFieldsProps<PassportDocumentFields>,
) {
  return <StructuredInputFields {...params} definitions={PASSPORT_INPUTS} />;
}

export const PassportDocumentApp = createAttachedDocumentApp({
  documentLabel: "passport",
  Fields: PassportFields,
  kind: PASSPORT_DOCUMENT_KIND,
  readFields: readPassportFields,
  slots: PASSPORT_ATTACHMENT_SLOTS,
});
