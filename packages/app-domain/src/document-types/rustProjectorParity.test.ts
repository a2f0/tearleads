import { describe, expect, test } from "bun:test";
import { projectDocumentWithRust } from "../utils/rustDocumentProjector.testUtils";
import {
  APPLIANCE_DOCUMENT_KIND,
  APPLIANCE_TYPE_OPTIONS,
} from "./appliance/applianceDocumentDefinition";
import {
  INSURANCE_POLICY_DOCUMENT_KIND,
  INSURANCE_POLICY_TYPE_OPTIONS,
} from "./insurance-policy/insurancePolicyDocumentDefinition";
import {
  LICENSE_DOCUMENT_KIND,
  LICENSE_TYPE_OPTIONS,
} from "./license/licenseDocumentDefinition";
import { MEDICATION_DOCUMENT_KIND } from "./medication/medicationDocumentDefinition";
import { MEDICATION_INTAKE_LOG } from "./medication/medicationIntakeLog";
import { getRowLogCellIssue, type RowLogField } from "./shared/rowLogModel";
import {
  TOOL_DOCUMENT_KIND,
  TOOL_TYPE_OPTIONS,
} from "./tool/toolDocumentDefinition";
import { VEHICLE_DOCUMENT_KIND } from "./vehicle/vehicleDocumentDefinition";
import { VEHICLE_SERVICE_LOG } from "./vehicle/vehicleServiceLog";

function expectedRowIssues(
  fields: ReadonlyArray<RowLogField>,
  cells: Readonly<Record<string, string>>,
) {
  return fields.flatMap((field) => {
    const value = cells[field.key] ?? "";
    const message = getRowLogCellIssue(field, value);
    return message === null
      ? []
      : [{ field: `rows[0].${field.key}`, message, value }];
  });
}

describe("Rust projector UI option and row-log parity", () => {
  test("Rust title labels stay in parity with TS dropdown option tables", () => {
    for (const option of TOOL_TYPE_OPTIONS) {
      const projected = projectDocumentWithRust({
        documentKind: TOOL_DOCUMENT_KIND,
        structuredFields: { equipmentType: option.value },
        text: "",
      });
      expect(projected.title).toBe(option.label);
    }

    for (const option of APPLIANCE_TYPE_OPTIONS) {
      const projected = projectDocumentWithRust({
        documentKind: APPLIANCE_DOCUMENT_KIND,
        structuredFields: { equipmentType: option.value },
        text: "",
      });
      expect(projected.title).toBe(option.label);
    }

    for (const option of INSURANCE_POLICY_TYPE_OPTIONS) {
      const projected = projectDocumentWithRust({
        documentKind: INSURANCE_POLICY_DOCUMENT_KIND,
        structuredFields: { policyType: option.value },
        text: "",
      });
      const expectedTitle =
        option.value === "other"
          ? "Untitled insurance policy"
          : `${option.label} Insurance`;
      expect(projected.title).toBe(expectedTitle);
    }

    for (const option of LICENSE_TYPE_OPTIONS) {
      const projected = projectDocumentWithRust({
        documentKind: LICENSE_DOCUMENT_KIND,
        structuredFields: { licenseType: option.value },
        text: "",
      });
      const expectedTitle =
        option.value === "other" ? "Untitled license" : option.label;
      expect(projected.title).toBe(expectedTitle);
    }
  });

  test("Rust vehicle and medication row validation matches rowLogModel rules", () => {
    const invalidServiceRow = {
      cost: "120,00",
      currency: "usd",
      odometer: "72 000",
      odometerUnit: "miles",
      serviceDate: "2026-02-30",
      work: "",
    };
    const vehicleProjection = projectDocumentWithRust({
      documentKind: VEHICLE_DOCUMENT_KIND,
      rows: [{ fields: invalidServiceRow, id: "svc-1" }],
      structuredFields: { make: "Toyota" },
      text: "",
    });
    expect(vehicleProjection.fieldValidationIssues).toEqual(
      expectedRowIssues(VEHICLE_SERVICE_LOG.fields, invalidServiceRow),
    );

    const missingDoseTimeRow = {
      dose: "10 mg",
      notes: "morning",
      takenAt: "",
    };
    const invalidDoseTimeRow = {
      dose: "10 mg",
      notes: "evening",
      takenAt: "2026-02-30T25:99",
    };
    for (const rowCells of [missingDoseTimeRow, invalidDoseTimeRow]) {
      const medProjection = projectDocumentWithRust({
        documentKind: MEDICATION_DOCUMENT_KIND,
        rows: [{ fields: rowCells, id: "dose-1" }],
        structuredFields: { medicationName: "Lisinopril" },
        text: "",
      });
      expect(medProjection.fieldValidationIssues).toEqual(
        expectedRowIssues(MEDICATION_INTAKE_LOG.fields, rowCells),
      );
    }
  });
});
