import { expect, test } from "bun:test";
import type { DocumentSummary } from "@tearleads/client-sdk";
import { createCanonicalSelfContactIdentity } from "./canonicalSelfContact.testUtils";
import { canMoveDocumentToContainerByRules } from "./containerRules";
import {
  CONTACTS_CONTAINER_ID,
  createTestContainers,
  createTestRulesContext,
  documentSummary,
} from "./containerRules.testUtils";

const selfContactIdentity = await createCanonicalSelfContactIdentity("abc");

const rulesContext = createTestRulesContext({ selfContactIdentity });

// No access level has loaded for these folders, which counts as writable.
const { contactsContainer, trashContainer, userContainer } =
  createTestContainers({ effectiveAccessLevel: undefined });

function contactDocument(overrides: Partial<DocumentSummary>): DocumentSummary {
  return documentSummary({
    containerId: CONTACTS_CONTAINER_ID,
    documentKind: "contact",
    id: "local-contact-2",
    ...overrides,
  });
}

test("contacts contents can only move to trash from the contacts container", () => {
  const contact = contactDocument({});
  expect(
    canMoveDocumentToContainerByRules(
      rulesContext,
      contactsContainer,
      trashContainer,
      contact,
    ),
  ).toBe(true);
  expect(
    canMoveDocumentToContainerByRules(
      rulesContext,
      contactsContainer,
      userContainer,
      contact,
    ),
  ).toBe(false);
});

test("the contacts-to-trash exception does not apply to the self contact", () => {
  const selfContact = contactDocument({
    id: "self_contact_v1_abc",
    documentId: selfContactIdentity.identity.documentId,
  });
  expect(
    canMoveDocumentToContainerByRules(
      rulesContext,
      contactsContainer,
      trashContainer,
      selfContact,
    ),
  ).toBe(false);
});

test("documents without a source container can move into writable destinations", () => {
  const document = contactDocument({ containerId: null, documentKind: "note" });
  expect(
    canMoveDocumentToContainerByRules(
      rulesContext,
      null,
      userContainer,
      document,
    ),
  ).toBe(true);
});

test("missing source containers still fail closed", () => {
  const document = contactDocument({ documentKind: "note" });
  expect(
    canMoveDocumentToContainerByRules(
      rulesContext,
      undefined,
      userContainer,
      document,
    ),
  ).toBe(false);
});
