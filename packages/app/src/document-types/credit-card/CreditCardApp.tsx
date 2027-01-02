import {
  CREDIT_CARD_ATTACHMENT_SLOTS,
  readCreditCardFields,
} from "@tearleads/app-domain/document-types/credit-card/creditCardDocument";
import { CREDIT_CARD_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/credit-card/creditCardDocumentDefinition";
import { createAttachedDocumentApp } from "../shared/structured/createAttachedDocumentApp";
import { CreditCardFields } from "./CreditCard";

export const CreditCardDocumentApp = createAttachedDocumentApp({
  documentLabel: "credit card",
  Fields: CreditCardFields,
  kind: CREDIT_CARD_DOCUMENT_KIND,
  readFields: readCreditCardFields,
  slots: CREDIT_CARD_ATTACHMENT_SLOTS,
});
