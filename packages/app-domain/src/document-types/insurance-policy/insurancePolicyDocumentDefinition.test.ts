import { expect, test } from "bun:test";
import { projectDocumentWithRust } from "../../utils/rustDocumentProjector.testUtils";
import { getVisibleVariantFields } from "../shared/variantDocumentFieldModel";
import {
  INSURANCE_POLICY_DOCUMENT_KIND,
  INSURANCE_POLICY_FIELDS,
  readInsurancePolicyFields,
} from "./insurancePolicyDocumentDefinition";

function projectPolicy(fields: Readonly<Record<string, unknown>>) {
  return projectDocumentWithRust({
    documentKind: INSURANCE_POLICY_DOCUMENT_KIND,
    rows: [],
    structuredFields: fields,
    text: "",
  });
}

test("a health card projection keeps its member and prescription details", () => {
  expect(projectPolicy({}).title).toBe("Untitled insurance policy");
  const fields = {
    policyType: "health",
    insurer: "Acme Mutual",
    planName: "Gold PPO",
    policyNumber: "",
    memberId: "XJH123456789",
    groupNumber: "004512",
    rxBin: "610014",
    rxPcn: "MEDDPRIME",
    rxGroup: "RX4512",
    policyholder: "Alex Rivera",
    insured: "Alex Rivera, Sam Rivera",
    effectiveDate: "2026-01-01",
    expirationDate: "2026-12-31",
    agentName: "Member Services",
    agentPhone: "+1 800 555 0100",
  };
  expect(projectPolicy(fields)).toMatchObject({
    fieldValidationIssues: [],
    structuredFields: fields,
    title: "Acme Mutual Health Insurance",
  });
});

test("titles name the insurer and type, never a whole identifier", () => {
  expect(projectPolicy({ insurer: "Acme", policyType: "auto" }).title).toBe(
    "Acme Auto Insurance",
  );
  expect(projectPolicy({ policyType: "renters" }).title).toBe(
    "Renters Insurance",
  );
  expect(projectPolicy({ insurer: "Acme", policyType: "other" }).title).toBe(
    "Acme Insurance",
  );
  // A type written by a newer client still reads as a type.
  expect(projectPolicy({ policyType: "pet_health" }).title).toBe(
    "Pet Health Insurance",
  );
  expect(projectPolicy({ policyNumber: "HO-99 1234" }).title).toBe(
    "Insurance Policy ending 1234",
  );
  expect(projectPolicy({ memberId: "XJH123456789" }).title).toBe(
    "Insurance Policy ending 6789",
  );
  // An identifier of four characters or fewer would be whole in the title.
  expect(projectPolicy({ policyNumber: "12 34" }).title).toBe(
    "Untitled insurance policy",
  );
  expect(
    projectPolicy({ memberId: "XJH123456789", policyNumber: "1234" }).title,
  ).toBe("Insurance Policy ending 6789");
});

test("partial policies accept blank values and flag malformed stored fields", () => {
  expect(readInsurancePolicyFields({}).issues).toEqual([]);
  expect(
    readInsurancePolicyFields({
      effectiveDate: "2026-02-30",
      expirationDate: "soon",
      insurer: 7,
      rxBin: "61001",
    }).issues.map((issue) => issue.field),
  ).toEqual(["insurer", "effectiveDate", "expirationDate", "rxBin"]);
});

test("an expiration before the effective date is flagged", () => {
  expect(
    readInsurancePolicyFields({
      effectiveDate: "2026-06-01",
      expirationDate: "2026-05-31",
    }).issues,
  ).toEqual([
    {
      field: "expirationDate",
      message: "Expected an expiration date on or after the effective date.",
      value: "2026-05-31",
    },
  ]);
  expect(
    readInsurancePolicyFields({
      effectiveDate: "2026-06-01",
      expirationDate: "2026-06-01",
    }).issues,
  ).toEqual([]);
});

test("variant fields follow the type but never hide a recorded value", () => {
  const keysFor = (source: Record<string, string>) => {
    const { fields } = readInsurancePolicyFields(source);
    return getVisibleVariantFields(
      INSURANCE_POLICY_FIELDS,
      fields.policyType,
      fields,
    ).map((field) => field.key);
  };

  expect(keysFor({ policyType: "health" })).toContain("rxBin");
  expect(keysFor({ policyType: "dental" })).toContain("memberId");
  expect(keysFor({ policyType: "dental" })).not.toContain("rxBin");
  expect(keysFor({ policyType: "auto" })).not.toContain("memberId");
  expect(keysFor({ policyType: "auto", rxBin: "610014" })).toContain("rxBin");
});
