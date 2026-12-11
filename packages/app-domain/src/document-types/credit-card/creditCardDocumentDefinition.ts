import type {
  StoredDocumentKind,
  ValidatedDocumentFields,
} from "@tearleads/client-sdk";
import {
  extractDocumentCalendarWithRust,
  extractDocumentSearchWithRust,
  projectDocumentWithRust,
  readProjectedFieldsWithRust,
} from "../../utils/rustDocumentProjector";
import type { AppDocumentProjectorDefinition } from "../types";

export const CREDIT_CARD_DOCUMENT_KIND =
  "credit_card" satisfies StoredDocumentKind;

export type CreditCardDocumentFields = {
  cardNumber: string;
  cvvCode: string;
  expirationDate: string;
  issuer: string;
  nameOnCard: string;
};

export function readCreditCardFieldsFromRecord(
  source: Readonly<Record<string, unknown>>,
): ValidatedDocumentFields<CreditCardDocumentFields> {
  return readProjectedFieldsWithRust(
    CREDIT_CARD_DOCUMENT_KIND,
    source,
    (get) => ({
      cardNumber: get("cardNumber"),
      cvvCode: get("cvvCode"),
      expirationDate: get("expirationDate"),
      issuer: get("issuer"),
      nameOnCard: get("nameOnCard"),
    }),
  );
}

export const creditCardDocumentProjectorDefinition: AppDocumentProjectorDefinition =
  {
    createLabel: "Credit Card",
    extractCalendarItems: extractDocumentCalendarWithRust,
    extractSearchText: extractDocumentSearchWithRust,
    kind: CREDIT_CARD_DOCUMENT_KIND,
    label: "credit card",
    project: projectDocumentWithRust,
    searchAliases: ["cards"],
    untitledTitle: "Untitled credit card",
  };
