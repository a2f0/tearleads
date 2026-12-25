import { expect, test } from "bun:test";
import { projectDocumentWithRust } from "../../utils/rustDocumentProjector.testUtils";
import {
  EYEGLASS_PRESCRIPTION_DOCUMENT_KIND,
  readPrescriptionFields,
} from "./eyeglassPrescriptionDocumentDefinition";

function projectPrescription(fields: Readonly<Record<string, unknown>>) {
  return projectDocumentWithRust({
    documentKind: EYEGLASS_PRESCRIPTION_DOCUMENT_KIND,
    rows: [],
    structuredFields: fields,
    text: "",
  });
}

test("a prescription projection keeps each eye's notation and the split PD", () => {
  expect(projectPrescription({}).title).toBe("Untitled eyeglass prescription");
  const fields = {
    patientName: "Alex Rivera",
    prescriber: "Dr. Lee",
    issueDate: "2026-01-01",
    expirationDate: "2027-01-01",
    rightSphere: "PL",
    rightCylinder: "-0.50",
    rightAxis: "005",
    rightAdd: "+1.25",
    rightPrism: "1 BI",
    leftSphere: "+1.00",
    leftCylinder: "-0.25",
    leftAxis: "175",
    leftAdd: "+1.50",
    leftPrism: "2 BU",
    pupillaryDistance: "31 / 32",
  };
  expect(projectPrescription(fields)).toMatchObject({
    structuredFields: fields,
    title: "Eyeglass Prescription Alex Rivera · 2026-01-01",
    fieldValidationIssues: [],
  });
});

test("partial prescriptions accept blank values and flag malformed stored fields", () => {
  expect(readPrescriptionFields({}).issues).toEqual([]);
  expect(
    readPrescriptionFields({
      issueDate: "2026-02-29",
      expirationDate: "tomorrow",
      rightAxis: 5,
    }).issues.map((issue) => issue.field),
  ).toEqual(["issueDate", "expirationDate", "rightAxis"]);
  expect(
    readPrescriptionFields({
      issueDate: "2027-01-01",
      expirationDate: "2026-01-01",
    }).issues.map((issue) => issue.field),
  ).toEqual(["expirationDate"]);
});

test("legacy dateIssued key is ignored after flag-day rename to issueDate", () => {
  const parsed = readPrescriptionFields({ dateIssued: "2026-01-01" });
  const { issueDate } = parsed.fields;
  expect(issueDate).toBe("");
  expect(parsed.issues).toEqual([]);
});
