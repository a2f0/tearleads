import { expect, test } from "bun:test";
import { projectFieldsWithRust } from "../../utils/rustDocumentProjector.testUtils";
import { getVisibleVariantFields } from "../shared/variantDocumentFieldModel";
import {
  getLicenseFieldLabel,
  LICENSE_DOCUMENT_KIND,
  LICENSE_FIELDS,
  readLicenseFields,
} from "./licenseDocumentDefinition";

const projectLicense = (fields: Readonly<Record<string, unknown>>) =>
  projectFieldsWithRust(LICENSE_DOCUMENT_KIND, fields);

test("a hunting license projection keeps its wildlife details", () => {
  expect(projectLicense({}).title).toBe("Untitled license");
  const fields = {
    licenseType: "hunting",
    holderName: "Alex Rivera",
    jurisdiction: "Montana",
    issuer: "Fish, Wildlife and Parks",
    licenseNumber: "2026-HNT-448812",
    customerId: "ALS 01234567",
    residency: "resident",
    privileges: "Deer archery, upland bird",
    restrictions: "",
    issueDate: "2026-03-01",
    expirationDate: "2027-02-28",
  };
  expect(projectLicense(fields)).toMatchObject({
    fieldValidationIssues: [],
    structuredFields: fields,
    title: "Montana Hunting License",
  });
});

test("titles name where and what, never a whole identifier", () => {
  const cases: ReadonlyArray<
    readonly [Readonly<Record<string, string>>, string]
  > = [
    [
      { jurisdiction: "Texas", licenseType: "fishing" },
      "Texas Fishing License",
    ],
    [{ licenseType: "concealed_carry" }, "Concealed Carry Permit"],
    [{ licenseType: "hunter_education" }, "Hunter Education Certificate"],
    [{ jurisdiction: "Ohio", licenseType: "other" }, "Ohio License"],
    [{ jurisdiction: "Ohio" }, "Ohio License"],
    // A type written by a newer client still reads as a type.
    [
      { jurisdiction: "Idaho", licenseType: "falconry_permit" },
      "Idaho Falconry Permit",
    ],
    [{ licenseNumber: "FOID 1234 5678" }, "License ending 5678"],
    [
      { customerId: "ALS01234567", licenseType: "other" },
      "License ending 4567",
    ],
    // An identifier of four characters or fewer would be whole in the title.
    [{ licenseNumber: "A 12" }, "Untitled license"],
    [
      { customerId: "ALS01234567", licenseNumber: "4821" },
      "License ending 4567",
    ],
  ];
  for (const [fields, expectedTitle] of cases) {
    expect(projectLicense(fields).title).toBe(expectedTitle);
  }
});

test("partial licenses accept blank values and flag malformed stored fields", () => {
  expect(readLicenseFields({}).issues).toEqual([]);
  expect(
    readLicenseFields({
      expirationDate: "next season",
      holderName: 7,
      issueDate: "2026-02-30",
    }).issues.map((issue) => issue.field),
  ).toEqual(["holderName", "issueDate", "expirationDate"]);
});

test("an expiration before the issue date is flagged", () => {
  expect(
    readLicenseFields({
      expirationDate: "2026-02-28",
      issueDate: "2026-03-01",
    }).issues,
  ).toEqual([
    {
      field: "expirationDate",
      message: "Expected an expiration date on or after the issue date.",
      value: "2026-02-28",
    },
  ]);
  expect(
    readLicenseFields({
      expirationDate: "2026-03-01",
      issueDate: "2026-03-01",
    }).issues,
  ).toEqual([]);
});

test("variant fields follow the type but never hide a recorded value", () => {
  const keysFor = (source: Record<string, string>) => {
    const { fields } = readLicenseFields(source);
    return getVisibleVariantFields(
      LICENSE_FIELDS,
      fields.licenseType,
      fields,
    ).map((field) => field.key);
  };

  expect(keysFor({ licenseType: "fishing" })).toEqual(
    expect.arrayContaining(["customerId", "residency", "privileges"]),
  );
  expect(keysFor({ licenseType: "fishing" })).not.toContain("restrictions");
  expect(keysFor({ licenseType: "hunter_education" })).toContain("customerId");
  expect(keysFor({ licenseType: "hunter_education" })).not.toContain(
    "residency",
  );
  expect(keysFor({ licenseType: "concealed_carry" })).toContain("restrictions");
  expect(keysFor({ licenseType: "concealed_carry" })).not.toContain(
    "privileges",
  );
  expect(keysFor({ licenseType: "boating" })).toEqual([
    "holderName",
    "jurisdiction",
    "issuer",
    "licenseNumber",
    "issueDate",
    "expirationDate",
  ]);
  expect(
    keysFor({ licenseType: "firearm", privileges: "Deer archery" }),
  ).toContain("privileges");
});

test("the number's label names the credential the type issues", () => {
  const numberField = LICENSE_FIELDS.find(
    (field) => field.key === "licenseNumber",
  );
  if (numberField === undefined) {
    throw new Error("Expected the license number field.");
  }
  expect(getLicenseFieldLabel(numberField, "hunting")).toBe("License Number");
  expect(getLicenseFieldLabel(numberField, "concealed_carry")).toBe(
    "Permit Number",
  );
  expect(getLicenseFieldLabel(numberField, " hunter_education ")).toBe(
    "Certificate Number",
  );
});
