import { expect, test } from "bun:test";
import { projectDocumentWithRust } from "../../utils/rustDocumentProjector.testUtils";
import { getDocumentFieldOptionLabel } from "../shared/documentFieldOptions";
import {
  type EquipmentDocumentFields,
  readEquipmentFieldsFromRecord,
} from "../shared/equipmentDocumentDefinition";
import {
  APPLIANCE_DOCUMENT_KIND,
  APPLIANCE_TYPE_OPTIONS,
} from "./applianceDocumentDefinition";

function projectAppliance(fields: Partial<EquipmentDocumentFields>) {
  return projectDocumentWithRust({
    documentKind: APPLIANCE_DOCUMENT_KIND,
    rows: [],
    structuredFields: fields,
    text: "",
  });
}

test("appliance fields project cleanly with a human title", () => {
  expect(
    projectAppliance({
      equipmentType: "dishwasher",
      make: "Bosch",
      model: "SHPM88Z75N",
      purchaseDate: "2024-05-01",
      serialNumber: "FD9912345678",
      warrantyExpirationDate: "2027-05-01",
    }),
  ).toMatchObject({
    fieldValidationIssues: [],
    structuredFields: {
      equipmentType: "dishwasher",
      make: "Bosch",
      model: "SHPM88Z75N",
      purchaseDate: "2024-05-01",
      serialNumber: "FD9912345678",
      warrantyExpirationDate: "2027-05-01",
    },
    title: "Dishwasher Bosch SHPM88Z75N",
  });
});

test("the requested appliance types are all in the dropdown", () => {
  const labels = APPLIANCE_TYPE_OPTIONS.map((option) => option.label);

  expect(labels).toContain("Washing Machine");
  expect(labels).toContain("Microwave");
  expect(labels).toContain("Dishwasher");
  expect(labels).toContain("Refrigerator");
  expect(
    new Set(APPLIANCE_TYPE_OPTIONS.map((option) => option.value)).size,
  ).toBe(APPLIANCE_TYPE_OPTIONS.length);
});

test("appliance title humanizes a type outside the option list", () => {
  expect(
    projectAppliance({ equipmentType: "wine_cooler", make: "LG" }).title,
  ).toBe("Wine Cooler LG");
  expect(projectAppliance({ equipmentType: "microwave" }).title).toBe(
    "Microwave",
  );
  expect(projectAppliance({}).title).toBe("Untitled appliance");
});

test("type labels resolve from the option list or the stored value", () => {
  expect(
    getDocumentFieldOptionLabel(APPLIANCE_TYPE_OPTIONS, "washing_machine"),
  ).toBe("Washing Machine");
  expect(getDocumentFieldOptionLabel(APPLIANCE_TYPE_OPTIONS, " dryer ")).toBe(
    "Dryer",
  );
  expect(getDocumentFieldOptionLabel(APPLIANCE_TYPE_OPTIONS, "heat-pump")).toBe(
    "Heat Pump",
  );
  expect(getDocumentFieldOptionLabel(APPLIANCE_TYPE_OPTIONS, "   ")).toBe("");
});

test("non-string equipment fields are reported and blanked", () => {
  expect(
    readEquipmentFieldsFromRecord({
      equipmentType: "oven",
      make: 42,
      serialNumber: null,
    }),
  ).toEqual({
    fields: {
      equipmentType: "oven",
      make: "",
      model: "",
      purchaseDate: "",
      serialNumber: "",
      warrantyExpirationDate: "",
    },
    issues: [
      {
        field: "make",
        message: "Expected a string value.",
        value: 42,
      },
    ],
  });
});

test("equipment purchase and warranty dates are validated", () => {
  expect(
    readEquipmentFieldsFromRecord({
      purchaseDate: "2024-02-30",
      warrantyExpirationDate: "bad-date",
    }).issues.map((issue) => issue.field),
  ).toEqual(["purchaseDate", "warrantyExpirationDate"]);
  expect(
    readEquipmentFieldsFromRecord({
      purchaseDate: "2026-06-01",
      warrantyExpirationDate: "2025-06-01",
    }).issues.map((issue) => issue.field),
  ).toEqual(["warrantyExpirationDate"]);
  expect(
    readEquipmentFieldsFromRecord({
      purchaseDate: " 2026-06-01 ",
      warrantyExpirationDate: " 2025-06-01 ",
    }).issues.map((issue) => issue.field),
  ).toEqual(["purchaseDate", "warrantyExpirationDate"]);
});
