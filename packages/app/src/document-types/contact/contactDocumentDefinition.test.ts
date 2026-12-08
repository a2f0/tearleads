import { expect, test } from "bun:test";
import { contactDocumentProjectorDefinition } from "@tearleads/app-domain/document-types/contact/contactDocumentDefinition";
import {
  contactEntryToStructuredFieldPatch,
  contactFieldsToEntry,
  readContactFields,
} from "./contactDocumentModel";

// Addresses stay in generic rows, not the scalar contact projection schema.
for (const rows of [
  undefined,
  [],
  [
    {
      id: "postal",
      fields: {
        recordType: "postalAddress",
        postalCode: "00123",
        countryCode: "日本",
      },
    },
    { id: "future", fields: { recordType: "future" } },
  ],
]) {
  test("contact scalar projection tolerates optional and unknown row types", () => {
    const project = contactDocumentProjectorDefinition.project;
    if (!project) throw new Error("Missing contact projector");
    const projected = project({
      documentKind: "contact",
      structuredFields: { firstName: "Ada", nickname: "Countess" },
      text: "",
      rows,
    });
    expect(projected.title).toBe("Countess");
    expect(projected.fieldValidationIssues).toEqual([]);
    expect(projected.structuredFields).toEqual({
      birthday: "",
      firstName: "Ada",
      lastName: "",
      nickname: "Countess",
      isSelf: "",
      userId: "",
      encapsulationPublicKey: "",
    });
  });
}

test("contact birthday validates calendar dates", () => {
  const project = contactDocumentProjectorDefinition.project;
  if (!project) throw new Error("Missing contact projector");
  expect(
    project({
      documentKind: "contact",
      structuredFields: { birthday: "1815-12-10", firstName: "Ada" },
      text: "",
    }).fieldValidationIssues,
  ).toEqual([]);
  expect(
    project({
      documentKind: "contact",
      structuredFields: { birthday: "2023-02-29", firstName: "Ada" },
      text: "",
    }).fieldValidationIssues.map((issue) => issue.field),
  ).toEqual(["birthday"]);
});

test("contact model maps birthday between stored fields and contact entries", () => {
  const withBirthday = contactFieldsToEntry(
    "contact-1",
    readContactFields({ birthday: " 1815-12-10 ", firstName: "Ada" }),
  );
  expect(withBirthday.birthday).toBe("1815-12-10");

  const withoutBirthday = contactFieldsToEntry(
    "contact-2",
    readContactFields({ birthday: "   ", firstName: "Ada" }),
  );
  expect(withoutBirthday.birthday).toBeUndefined();

  expect(
    contactEntryToStructuredFieldPatch({ birthday: " 1815-12-10 " }),
  ).toEqual({ birthday: "1815-12-10" });
  expect(contactEntryToStructuredFieldPatch({ birthday: "   " })).toEqual({
    birthday: "",
  });
});
