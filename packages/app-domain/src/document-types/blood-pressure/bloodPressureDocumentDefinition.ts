import { DocumentValueKind } from "@tearleads/core";
import {
  projectDocumentWithRust,
  validateDocumentValueWithRust,
} from "../../utils/rustDocumentProjector";
import type { AppDocumentProjectorDefinition } from "../types";

export const BLOOD_PRESSURE_DOCUMENT_KIND = "blood_pressure";
// The tracker name lives in a flat structured field (not the row list).
export const BLOOD_PRESSURE_TRACKER_NAME_FIELD = "trackerName";
// Row-field keys for a reading row in the document's first-class row list.
export const BLOOD_PRESSURE_SYSTOLIC_FIELD = "systolic";
export const BLOOD_PRESSURE_DIASTOLIC_FIELD = "diastolic";
export const BLOOD_PRESSURE_PULSE_FIELD = "pulse";
export const BLOOD_PRESSURE_MEASURED_AT_FIELD = "measuredAt";
export const BLOOD_PRESSURE_NOTES_FIELD = "notes";
// Shown for a tracker that was never named — the document type's own name rather
// than a generic "Untitled …" placeholder.
const BLOOD_PRESSURE_DEFAULT_TITLE = "Blood Pressure Tracker";

export function isValidBloodPressureMeasurement(value: string): boolean {
  return validateDocumentValueWithRust(
    DocumentValueKind.BLOOD_PRESSURE_MEASUREMENT,
    value,
  ).valid;
}

export const bloodPressureDocumentProjectorDefinition: AppDocumentProjectorDefinition =
  {
    createLabel: "Blood Pressure",
    kind: BLOOD_PRESSURE_DOCUMENT_KIND,
    label: "blood pressure tracker",
    project: projectDocumentWithRust,
    searchAliases: ["trackers"],
    untitledTitle: BLOOD_PRESSURE_DEFAULT_TITLE,
  };
