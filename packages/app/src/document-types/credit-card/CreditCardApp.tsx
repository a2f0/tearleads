import { CREDIT_CARD_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/credit-card/creditCardDocumentDefinition";
import { createDocumentTypeApp } from "../shared/createDocumentTypeApp";
import { CreditCard } from "./CreditCard";

export const CreditCardDocumentApp = createDocumentTypeApp(
  CREDIT_CARD_DOCUMENT_KIND,
  CreditCard,
);
