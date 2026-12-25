import { expect, test } from "bun:test";
import { projectDocumentWithRust } from "../../utils/rustDocumentProjector.testUtils";
import type { EquipmentDocumentFields } from "../shared/equipmentDocumentDefinition";
import {
  TOOL_DOCUMENT_KIND,
  TOOL_TYPE_OPTIONS,
} from "./toolDocumentDefinition";

function projectTool(fields: Partial<EquipmentDocumentFields>) {
  return projectDocumentWithRust({
    documentKind: TOOL_DOCUMENT_KIND,
    rows: [],
    structuredFields: fields,
    text: "",
  });
}

test("tool fields project cleanly with a human title", () => {
  expect(
    projectTool({
      equipmentType: "leaf_blower",
      make: "Ego",
      model: "LB6504",
      purchaseDate: "2025-03-10",
      serialNumber: "SN-0001",
      warrantyExpirationDate: "2030-03-10",
    }),
  ).toMatchObject({
    fieldValidationIssues: [],
    structuredFields: {
      equipmentType: "leaf_blower",
      make: "Ego",
      model: "LB6504",
      purchaseDate: "2025-03-10",
      serialNumber: "SN-0001",
      warrantyExpirationDate: "2030-03-10",
    },
    title: "Leaf Blower Ego LB6504",
  });
});

test("the requested tool types are all in the dropdown", () => {
  const labels = TOOL_TYPE_OPTIONS.map((option) => option.label);

  expect(labels).toContain("Lawn Mower");
  expect(labels).toContain("Weed Wacker");
  expect(labels).toContain("Leaf Blower");
  expect(labels).toContain("Chainsaw");
  expect(new Set(TOOL_TYPE_OPTIONS.map((option) => option.value)).size).toBe(
    TOOL_TYPE_OPTIONS.length,
  );
});

test("tool title falls back through type, make, and model", () => {
  expect(projectTool({ equipmentType: "drill", make: "Makita" }).title).toBe(
    "Drill Makita",
  );
  expect(projectTool({ equipmentType: "lawn_mower" }).title).toBe("Lawn Mower");
  expect(projectTool({ make: "Stihl", model: "MS 261" }).title).toBe(
    "Stihl MS 261",
  );
  expect(projectTool({ equipmentType: "snow_blower" }).title).toBe(
    "Snow Blower",
  );
  expect(projectTool({}).title).toBe("Untitled tool");
});
