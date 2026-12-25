import { expect, test } from "bun:test";
import { projectDocumentWithRust } from "../../utils/rustDocumentProjector.testUtils";
import {
  BIRTH_CERTIFICATE_DOCUMENT_KIND,
  readBirthCertificateFieldsFromRecord,
} from "./birthCertificateDocumentDefinition";

function projectBirthCertificate(fields: Readonly<Record<string, unknown>>) {
  return projectDocumentWithRust({
    documentKind: BIRTH_CERTIFICATE_DOCUMENT_KIND,
    rows: [],
    structuredFields: fields,
    text: "",
  });
}

test("birth certificate fields project cleanly with a human title", () => {
  const fields = {
    certificateNumber: "UT-B-1991-0314-042",
    fullName: "Maya Elena Reyes",
    dateOfBirth: "1991-03-14",
    placeOfBirth: "Aurelia, Utopia",
    parentNames: "Rosa María Reyes",
    issuingAuthority: "Aurelia Civil Registry, Utopia",
    issueDate: "1991-03-20",
  };
  expect(projectBirthCertificate(fields)).toMatchObject({
    fieldValidationIssues: [],
    title: "Birth Certificate Maya Elena Reyes",
    structuredFields: fields,
  });
});

test("empty and number-only birth certificates have useful titles", () => {
  expect(projectBirthCertificate({}).title).toBe("Untitled birth certificate");
  expect(
    projectBirthCertificate({ certificateNumber: "  BC-42  " }).title,
  ).toBe("Birth Certificate BC-42");
});

test("birth and issue dates must be real calendar dates while empty fields are allowed", () => {
  expect(readBirthCertificateFieldsFromRecord({}).issues).toEqual([]);
  expect(
    readBirthCertificateFieldsFromRecord({
      dateOfBirth: "2024-02-29",
      issueDate: "2024-03-01",
    }).issues,
  ).toEqual([]);
  expect(
    readBirthCertificateFieldsFromRecord({
      dateOfBirth: "2023-02-29",
      issueDate: "2024-13-01",
      fullName: 42,
    }).issues.map((issue) => issue.field),
  ).toEqual(["fullName", "dateOfBirth", "issueDate"]);
});

test("legacy dateIssued key is ignored after flag-day rename to issueDate", () => {
  const parsed = readBirthCertificateFieldsFromRecord({
    dateIssued: "1991-03-20",
  });
  expect(parsed.fields.issueDate).toBe("");
  expect(parsed.issues).toEqual([]);
});
