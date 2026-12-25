import { expect, test } from "bun:test";
import { projectDocumentWithRust } from "../../utils/rustDocumentProjector.testUtils";
import {
  CREDIT_CARD_DOCUMENT_KIND,
  type CreditCardDocumentFields,
  readCreditCardFieldsFromRecord,
} from "./creditCardDocumentDefinition";

function projectCreditCard(fields: Partial<CreditCardDocumentFields>) {
  return projectDocumentWithRust({
    documentKind: CREDIT_CARD_DOCUMENT_KIND,
    rows: [],
    structuredFields: fields,
    text: "",
  });
}

test("credit card fields project cleanly with a masked title", () => {
  const projected = projectCreditCard({
    cardNumber: "4111 1111 1111 1234",
    cvvCode: "123",
    expirationDate: "2030-05",
    issuer: "Bank of Example",
    nameOnCard: "Ada Lovelace",
  });

  expect(readCreditCardFieldsFromRecord(projected.structuredFields)).toEqual({
    fields: {
      cardNumber: "4111 1111 1111 1234",
      cvvCode: "123",
      expirationDate: "2030-05",
      issuer: "Bank of Example",
      nameOnCard: "Ada Lovelace",
    },
    issues: [],
  });
  expect(projected.title).toBe("Bank of Example ending in 1234");
});

test("credit card title names the issuer and the last four digits", () => {
  expect(
    projectCreditCard({
      cardNumber: "4111 1111 1111 1234",
      issuer: "  Bank of Example  ",
    }).title,
  ).toBe("Bank of Example ending in 1234");
});

test("credit card title keeps the generic label without an issuer", () => {
  expect(projectCreditCard({ cardNumber: "4111 1111 1111 1234" }).title).toBe(
    "Credit Card ending in 1234",
  );
  expect(
    projectCreditCard({
      cardNumber: "4111 1111 1111 1234",
      issuer: "   ",
    }).title,
  ).toBe("Credit Card ending in 1234");
});

test("credit card title degrades a step at a time", () => {
  // Fewer than four digits cannot name the card, so the issuer alone does.
  expect(
    projectCreditCard({
      cardNumber: "411",
      issuer: "Bank of Example",
    }).title,
  ).toBe("Bank of Example");
  expect(projectCreditCard({ nameOnCard: "Ada Lovelace" }).title).toBe(
    "Credit Card Ada Lovelace",
  );
  expect(projectCreditCard({}).title).toBe("Untitled credit card");
});
